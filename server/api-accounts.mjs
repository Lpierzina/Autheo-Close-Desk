import { ApiError } from "./api-http.mjs";

export async function transaction(pool, fn) {
  const db = await pool.connect();
  let releaseError;
  try {
    await db.query("BEGIN");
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

export async function getAccount(pool, clerkId) {
  const existing = (await pool.query(
    "SELECT id, account_status FROM public.users WHERE clerk_user_id = $1", [clerkId],
  )).rows[0];
  if (existing) return assertActive(existing);
  return transaction(pool, async (db) => {
    await clerkLock(db, clerkId);
    const inserted = (await db.query(
      "INSERT INTO public.users (clerk_user_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id", [clerkId],
    )).rows[0];
    if (inserted) await audit(db, inserted.id, "account", "account_created");
    return assertActive((await db.query(
      "SELECT id, account_status FROM public.users WHERE clerk_user_id = $1", [clerkId],
    )).rows[0]);
  });
}

function assertActive(account) {
  if (account?.account_status !== "active") throw new ApiError(403, "account_unavailable");
  return account;
}

export async function lockAccount(db, accountId) {
  const account = (await db.query("SELECT account_status FROM public.users WHERE id = $1 FOR UPDATE", [accountId])).rows[0];
  return assertActive(account);
}

export async function getSubscription(db, accountId) {
  return (await db.query("SELECT * FROM public.subscriptions WHERE user_id = $1", [accountId])).rows[0];
}

export async function audit(db, accountId, category, type) {
  await db.query("INSERT INTO public.audit_events (user_id, event_category, event_type) VALUES ($1, $2, $3)",
    [accountId, category, type]);
}

export async function readPreferences(db, accountId) {
  const { rows } = await db.query(
    `SELECT p.preferences ->> 'theme' AS theme
       FROM public.user_preferences p JOIN public.users u ON p.user_id = u.id
      WHERE p.user_id = $1 AND u.account_status = 'active'`, [accountId],
  );
  return { theme: rows[0]?.theme ?? "system" };
}

export async function setThemePreference(pool, accountId, theme) {
  return transaction(pool, async (db) => {
    await lockAccount(db, accountId);
    const { rowCount } = await db.query(
      `INSERT INTO public.user_preferences (user_id, preferences) VALUES ($1, jsonb_build_object('theme', $2::text))
       ON CONFLICT (user_id) DO UPDATE SET preferences = public.user_preferences.preferences || EXCLUDED.preferences, updated_at = now()
       WHERE public.user_preferences.preferences ->> 'theme' IS DISTINCT FROM $2::text`,
      [accountId, theme],
    );
    if (rowCount) await audit(db, accountId, "account", "settings_changed");
    return { theme };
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
      `INSERT INTO public.users (clerk_user_id, account_status) VALUES ($1, 'deleted')
       ON CONFLICT (clerk_user_id) DO UPDATE SET account_status = 'deleted', updated_at = now()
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
