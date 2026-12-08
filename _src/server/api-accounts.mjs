import { ApiError } from "./api-http.mjs";

export async function transaction(pool, fn, { readOnly = false } = {}) {
  const db = await pool.connect();
  let releaseError;
  try {
    await db.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    await db.query("SET LOCAL statement_timeout = '8s'");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await db.query("ROLLBACK");
    } catch (rollbackError) {
      releaseError = rollbackError;
    }
    throw error;
  } finally {
    db.release(releaseError);
  }
}

async function clerkLock(db, clerkId) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [clerkId]);
}

async function syncProfile(db, profile, applicationAuth, activity) {
  const { clerkId, email, emailVerified, firstName, lastName, status, createdAt, updatedAt, lastSignInAt } = profile;
  await clerkLock(db, clerkId);
  const { rows: [existing] } = await db.query(
    `SELECT id, account_status, clerk_updated_at FROM public.users WHERE clerk_user_id = $1 FOR UPDATE`, [clerkId],
  );
  if (existing?.account_status === "deleted") return existing;
  const fresh = !existing?.clerk_updated_at || updatedAt >= existing.clerk_updated_at;
  // A disable wins a tie on the provider's millisecond revision. Only a
  // strictly newer Clerk profile can reactivate an already-disabled account.
  const applyProfile = fresh && (existing?.account_status !== "disabled" || status === "disabled" ||
    updatedAt > existing.clerk_updated_at);
  if (!existing) {
    const { rows: [created] } = await db.query(
      "INSERT INTO public.users (clerk_user_id, account_status) VALUES ($1, $2) RETURNING id", [clerkId, status],
    );
    await audit(db, created.id, "account", "account_created");
  }
  // Use database time after the lock is acquired so racing transactions cannot
  // move timestamps backwards. An older upstream snapshot cannot undo a profile change.
  const { rows: [account] } = await db.query(
    `WITH observed AS (SELECT clock_timestamp() AS ts)
     UPDATE public.users SET
       primary_email = CASE WHEN $10 THEN $2 ELSE primary_email END,
       email_verified = CASE WHEN $10 THEN $3 ELSE email_verified END,
       first_name = CASE WHEN $10 THEN $4 ELSE first_name END,
       last_name = CASE WHEN $10 THEN $5 ELSE last_name END,
       account_status = CASE WHEN $10 THEN $6 ELSE account_status END,
       clerk_created_at = COALESCE(clerk_created_at, $7),
       clerk_updated_at = GREATEST(clerk_updated_at, $8),
       clerk_last_sign_in_at = GREATEST(clerk_last_sign_in_at, $9),
       profile_synced_at = CASE WHEN $10 THEN GREATEST(profile_synced_at, ts) ELSE profile_synced_at END,
       first_app_auth_at = CASE WHEN $11 THEN COALESCE(first_app_auth_at, ts) ELSE first_app_auth_at END,
       last_app_auth_at = CASE WHEN $11 THEN GREATEST(last_app_auth_at, ts) ELSE last_app_auth_at END,
       last_activity_at = CASE WHEN $12 THEN GREATEST(last_activity_at, ts) ELSE last_activity_at END,
       updated_at = GREATEST(updated_at, ts)
     FROM observed WHERE clerk_user_id = $1
     RETURNING id, account_status, primary_email, email_verified, first_name, last_name,
       COALESCE(clerk_created_at, created_at) AS registered_at, first_app_auth_at,
       last_app_auth_at, clerk_last_sign_in_at`,
    [clerkId, email, emailVerified, firstName, lastName, status, createdAt, updatedAt, lastSignInAt, applyProfile,
      applicationAuth && status === "active" && (applyProfile || existing?.account_status === "active"),
      activity && status === "active" && (applyProfile || existing?.account_status === "active")],
  );
  return account;
}

export async function getAccount(pool, profile, applicationAuth) {
  if (!profile) throw new ApiError(403, "account_unavailable");
  const account = await transaction(pool, (db) => syncProfile(db, profile, applicationAuth, true));
  // Persist the disabled state even though this request is rejected.
  if (profile.status !== "active") throw new ApiError(403, "account_unavailable");
  return assertActive(account);
}

export async function syncClerkEvent(pool, eventId, type, profile) {
  await transaction(pool, async (db) => {
    if (!await beginEvent(db, "clerk", eventId, type)) return;
    if (profile) await syncProfile(db, profile, false, false);
    await finishEvent(db, "clerk", eventId);
  });
}

function assertActive(account) {
  if (account?.account_status !== "active") throw new ApiError(403, "account_unavailable");
  return account;
}

export async function lockAccount(db, accountId, requireVerifiedEmail = false) {
  const account = (await db.query("SELECT account_status, email_verified FROM public.users WHERE id = $1 FOR UPDATE", [accountId])).rows[0];
  assertActive(account);
  if (requireVerifiedEmail && !account.email_verified) throw new ApiError(403, "email_verification_required");
  return account;
}

export async function getSubscription(db, accountId) {
  return (await db.query("SELECT * FROM public.subscriptions WHERE user_id = $1", [accountId])).rows[0];
}

export async function audit(db, accountId, category, type) {
  await db.query("INSERT INTO public.audit_events (user_id, event_category, event_type) VALUES ($1, $2, $3)",
    [accountId, category, type]);
}

export async function readPreferences(db, accountId, includeProfile = false) {
  const { rows } = await db.query(
    `SELECT p.preferences ->> 'theme' AS theme, p.company_name, p.job_title, p.account_type,
            p.tokenization_inquiry_at IS NOT NULL AS tokenization_inquiry
       FROM public.user_preferences p JOIN public.users u ON p.user_id = u.id
      WHERE p.user_id = $1 AND u.account_status = 'active'`, [accountId],
  );
  const row = rows[0];
  return {
    theme: row?.theme ?? "system",
    ...(includeProfile ? {
      companyName: row?.company_name ?? null, jobTitle: row?.job_title ?? null,
      accountType: row?.account_type ?? null, tokenizationInquiry: row?.tokenization_inquiry ?? false,
    } : {}),
  };
}

export async function setPreferences(pool, accountId, patch, includeProfile) {
  return transaction(pool, async (db) => {
    await lockAccount(db, accountId);
    const current = await readPreferences(db, accountId, true);
    const next = { ...current, ...patch };
    if (Object.keys(patch).every((key) => next[key] === current[key])) {
      return includeProfile ? current : { theme: current.theme };
    }
    const { rowCount } = await db.query(
      `INSERT INTO public.user_preferences
        (user_id, preferences, company_name, job_title, account_type, tokenization_inquiry_at)
       VALUES ($1, jsonb_build_object('theme', $2::text), $3, $4, $5, CASE WHEN $6 THEN now() END)
       ON CONFLICT (user_id) DO UPDATE SET preferences = public.user_preferences.preferences || EXCLUDED.preferences,
         company_name = EXCLUDED.company_name, job_title = EXCLUDED.job_title, account_type = EXCLUDED.account_type,
         tokenization_inquiry_at = CASE WHEN $6 THEN
           COALESCE(public.user_preferences.tokenization_inquiry_at, EXCLUDED.tokenization_inquiry_at) ELSE NULL END,
         updated_at = now()`,
      [accountId, next.theme, next.companyName, next.jobTitle, next.accountType, next.tokenizationInquiry],
    );
    if (rowCount) await audit(db, accountId, "account", "settings_changed");
    return includeProfile ? next : { theme: next.theme };
  });
}

export async function beginEvent(db, provider, eventId, type) {
  await db.query(
    `INSERT INTO public.webhook_events (provider, external_event_id, event_type, processing_status)
     VALUES ($1, $2, $3, 'processing') ON CONFLICT DO NOTHING`,
    [provider, eventId, type],
  );
  const { rows } = await db.query(
    "SELECT processing_status FROM public.webhook_events WHERE provider = $1 AND external_event_id = $2 FOR UPDATE",
    [provider, eventId],
  );
  return rows[0].processing_status !== "processed";
}

export async function finishEvent(db, provider, eventId) {
  await db.query(
    `UPDATE public.webhook_events SET processing_status = 'processed', processed_at = now()
     WHERE provider = $1 AND external_event_id = $2`,
    [provider, eventId],
  );
}

export async function deleteAccount(pool, stripe, eventId, clerkId) {
  // Commit the tombstone before contacting Stripe, so even a provider outage
  // cannot leave the account usable. Only mark the event processed after cleanup.
  const accountId = await transaction(pool, async (db) => {
    if (!await beginEvent(db, "clerk", eventId, "user.deleted")) return null;
    await clerkLock(db, clerkId);
    const { rows } = await db.query(
      `INSERT INTO public.users (clerk_user_id, account_status, clerk_deleted_at) VALUES ($1, 'deleted', now())
       ON CONFLICT (clerk_user_id) DO UPDATE SET account_status = 'deleted', updated_at = now(),
         clerk_deleted_at = COALESCE(public.users.clerk_deleted_at, now()), primary_email = NULL, email_verified = false,
         first_name = NULL, last_name = NULL, clerk_created_at = NULL, clerk_updated_at = NULL,
         clerk_last_sign_in_at = NULL, profile_synced_at = NULL, first_app_auth_at = NULL,
         last_app_auth_at = NULL, last_activity_at = NULL
       RETURNING id`,
      [clerkId],
    );
    const { id } = rows[0];
    await db.query("DELETE FROM public.entitlements WHERE user_id = $1", [id]);
    await db.query("DELETE FROM public.user_preferences WHERE user_id = $1", [id]);
    await db.query("UPDATE public.audit_events SET user_id = NULL WHERE user_id = $1", [id]);
    return id;
  });
  if (!accountId) return;

  await transaction(pool, async (db) => {
    if (!await beginEvent(db, "clerk", eventId, "user.deleted")) return;
    await db.query("SELECT id FROM public.users WHERE id = $1 FOR UPDATE", [accountId]);
    const subscription = await getSubscription(db, accountId);
    if (subscription && !stripe) throw new ApiError(503, "billing_cleanup_unavailable");
    if (subscription) {
      try {
        await stripe.customers.del(subscription.billing_provider_customer_id);
      } catch (error) {
        if (error.code !== "resource_missing") throw error;
      }
      await db.query("DELETE FROM public.subscriptions WHERE user_id = $1", [accountId]);
    }
    await finishEvent(db, "clerk", eventId);
  });
}
