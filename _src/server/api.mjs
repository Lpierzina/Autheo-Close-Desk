import { verifyToken } from "@clerk/backend";
import { verifyWebhook } from "@clerk/backend/webhooks";
import Stripe from "stripe";
import { deleteAccount, getAccount, readPreferences, setPreferences, syncClerkEvent, transaction } from "./api-accounts.mjs";
import { freeEntitlements, readEntitlements, readSubscription, reconcileStripeEvent, startCheckout, startPortal } from "./api-billing.mjs";
import { readApiConfig } from "./api-config.mjs";
import { ApiError, assertEmptyBody, assertJson, assertOrigin, minuteLimiter, readBody, sendJson } from "./api-http.mjs";
import { createClerkProfileReader } from "./clerk-profile.mjs";
import { createPool } from "./db.mjs";

const METHODS = new Map([
  ["/api/config", "GET"],
  ["/api/health", "GET"],
  ["/api/ready", "GET"],
  ["/api/me", "GET"],
  ["/api/me/preferences", "PATCH"],
  ["/api/entitlements", "GET"],
  ["/api/subscription", "GET"],
  ["/api/preferences", "GET"],
  ["/api/preferences/theme", "POST"],
  ["/api/billing/checkout", "POST"],
  ["/api/billing/portal", "POST"],
  ["/api/webhooks/stripe", "POST"],
  ["/api/webhooks/clerk", "POST"],
]);
const CLERK_USER_ID = /^user_[A-Za-z0-9]{1,128}$/;
const STRIPE_EVENT_ID = /^evt_[A-Za-z0-9]{1,128}$/;
const CLERK_EVENT_ID = /^msg_[A-Za-z0-9]{1,128}$/;
const PROFILE_EVENTS = new Set(["user.created", "user.updated", "user.deleted"]);
const ACCOUNT_TYPES = new Set([
  "real_estate_sponsor", "investor_operations", "fund_administrator", "capital_partner", "asset_manager", "other",
]);
const readDatabase = (pool, run) => transaction(pool, run, { readOnly: true });

async function clerkUser(req, config) {
  const authorization = req.headers.authorization;
  const match = typeof authorization === "string" && authorization.length <= 8192 &&
    /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
  if (!match) throw new ApiError(401, "unauthenticated");
  let claims;
  try {
    claims = await verifyToken(match[1], {
      ...(config.clerkJwtKey ? { jwtKey: config.clerkJwtKey } : { secretKey: config.clerkSecretKey }),
      authorizedParties: [config.appOrigin],
    });
  } catch {
    throw new ApiError(401, "unauthenticated");
  }
  if (!claims || claims.iss !== config.clerkIssuer || claims.azp !== config.appOrigin ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() / 1000 ||
      typeof claims.sub !== "string" || !CLERK_USER_ID.test(claims.sub) ||
      typeof claims.sid !== "string" || !claims.sid.startsWith("sess_") ||
      (claims.sts !== undefined && claims.sts !== "active")) {
    throw new ApiError(401, "unauthenticated");
  }
  return claims.sub;
}

async function stripeWebhook(req, pool, stripe, config) {
  assertJson(req);
  const raw = await readBody(req, 256 * 1024);
  let event;
  try {
    event = stripe.webhooks.constructEvent(raw, req.headers["stripe-signature"], config.stripeWebhookSecret);
  } catch {
    throw new ApiError(400, "invalid_signature");
  }
  if (typeof event.id !== "string" || !STRIPE_EVENT_ID.test(event.id)) throw new ApiError(400, "invalid_event");
  await reconcileStripeEvent(pool, stripe, config, event);
}

async function clerkWebhook(req, pool, stripe, config, readProfile) {
  assertJson(req);
  const raw = await readBody(req, 256 * 1024);
  const headers = new Headers();
  for (const name of ["svix-id", "svix-timestamp", "svix-signature"]) {
    const value = req.headers[name];
    if (typeof value !== "string") throw new ApiError(400, "invalid_signature");
    headers.set(name, value);
  }
  let event;
  try {
    // The URL is fixed by server configuration; only Svix headers and the raw body are verified.
    event = await verifyWebhook(new Request(`${config.appOrigin}/api/webhooks/clerk`, {
      method: "POST",
      headers,
      body: raw,
    }), { signingSecret: config.clerkWebhookSecret });
  } catch {
    throw new ApiError(400, "invalid_signature");
  }
  if (!PROFILE_EVENTS.has(event.type)) return;
  const eventId = headers.get("svix-id");
  const clerkId = event.data?.id;
  if (!CLERK_EVENT_ID.test(eventId) || typeof clerkId !== "string" || !CLERK_USER_ID.test(clerkId)) {
    throw new ApiError(400, "invalid_event");
  }
  if (event.type === "user.deleted") {
    if (event.data.deleted !== true) throw new ApiError(400, "invalid_event");
    await deleteAccount(pool, stripe, eventId, clerkId);
  } else {
    // Use the latest Clerk identity even if the notification arrived late.
    // Avoid a provider call for known duplicates without moving external work into a transaction.
    const { rows } = await readDatabase(pool, (db) => db.query(
      `SELECT 1 FROM public.webhook_events WHERE provider = 'clerk'
        AND external_event_id = $1 AND processing_status = 'processed'`, [eventId],
    ));
    if (!rows.length) await syncClerkEvent(pool, eventId, event.type, await readProfile(clerkId));
  }
}

async function preferencesPatch(req, themeOnly) {
  assertJson(req);
  const raw = await readBody(req, themeOnly ? 64 : 2048);
  let value;
  try { value = JSON.parse(raw.toString("utf8")); } catch { throw new ApiError(400, "invalid_preference"); }
  const invalid = () => { throw new ApiError(400, "invalid_preference"); };
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) invalid();
  const patch = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "theme" && ["light", "dark", "system"].includes(field)) patch.theme = field;
    else if (!themeOnly && (key === "companyName" || key === "jobTitle")) {
      if (field !== null && (typeof field !== "string" || field.length > 120 ||
          [...field].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) invalid();
      patch[key] = field?.trim() || null;
    } else if (!themeOnly && key === "accountType" && (field === null || ACCOUNT_TYPES.has(field))) patch.accountType = field;
    else if (!themeOnly && key === "tokenizationInquiry" && typeof field === "boolean") patch.tokenizationInquiry = field;
    else invalid();
  }
  return patch;
}

export function createApi({ env = process.env, fetchIdentity } = {}) {
  const config = readApiConfig(env);
  const { professionalEnabled, billingEnabled } = config.publicConfig;
  const publicConfig = Object.freeze(config.publicConfig);
  const pool = professionalEnabled ? createPool(env, env.DATABASE_URL, { queryTimeout: 10_000 }) : null;
  const readProfile = professionalEnabled ? createClerkProfileReader(config.clerkSecretKey, fetchIdentity) : null;
  const stripe = billingEnabled ? new Stripe(config.stripeSecretKey, { timeout: 8000, maxNetworkRetries: 1 }) : null;
  const limit = minuteLimiter();

  async function handle(req, res) {
    const path = (req.url ?? "").split("?", 1)[0];
    const method = METHODS.get(path);
    try {
      if (!method) throw new ApiError(404, "not_found");
      const probe = path === "/api/health" || path === "/api/ready";
      if (req.method !== method && !(probe && req.method === "HEAD")) {
        return sendJson(res, 405, { error: "method_not_allowed" }, { Allow: probe ? "GET, HEAD" : method, Connection: "close" });
      }

      if (path === "/api/config") return sendJson(res, 200, publicConfig);
      if (path === "/api/health") return sendJson(res, 200, { ok: true });
      if (path === "/api/ready") {
        limit("ready", 120);
        try {
          if (pool) await readDatabase(pool, (db) => db.query(
            `SELECT u.profile_synced_at, u.first_app_auth_at, u.clerk_deleted_at, s.activated_at,
                    e.valid_until, p.company_name, p.tokenization_inquiry_at, a.event_type, w.processing_status
               FROM public.users u, public.subscriptions s, public.entitlements e,
                    public.user_preferences p, public.audit_events a, public.webhook_events w LIMIT 0`,
          ));
        } catch {
          throw new ApiError(503, "not_ready");
        }
        return sendJson(res, 200, { ok: true });
      }

      if (!professionalEnabled) throw new ApiError(404, "not_found");
      const peer = req.socket.remoteAddress ?? "unknown";
      if (path === "/api/webhooks/stripe" || path === "/api/webhooks/clerk") {
        limit(`webhook:${path}:${peer}`, 300);
        if (path === "/api/webhooks/stripe" && stripe) await stripeWebhook(req, pool, stripe, config);
        else if (path === "/api/webhooks/clerk" && config.clerkWebhookSecret) await clerkWebhook(req, pool, stripe, config, readProfile);
        else throw new ApiError(404, "not_found");
        return sendJson(res, 200, { received: true });
      }

      const mutation = method === "POST" || method === "PATCH";
      const preferences = path === "/api/preferences/theme" || path === "/api/me/preferences";
      if (mutation) {
        if (!preferences && !stripe) throw new ApiError(404, "not_found");
        assertOrigin(req, config.appOrigin);
      }
      limit(`peer:${peer}`, 600);
      const clerkId = await clerkUser(req, config);
      limit(`clerk:${clerkId}`, 120);
      let patch;
      if (mutation) {
        limit(`mutation:${clerkId}`, 10);
        if (preferences) patch = await preferencesPatch(req, path === "/api/preferences/theme");
        else await assertEmptyBody(req);
      }
      const profile = await readProfile(clerkId);
      const account = await getAccount(pool, profile, path === "/api/me");
      if (path === "/api/me") return sendJson(res, 200, {
        id: account.id, accountStatus: account.account_status, status: account.account_status,
        primaryEmail: account.primary_email, emailVerified: account.email_verified,
        firstName: account.first_name, lastName: account.last_name, createdAt: account.registered_at,
        firstApplicationAuthAt: account.first_app_auth_at, lastApplicationAuthAt: account.last_app_auth_at,
        clerkLastSignInAt: account.clerk_last_sign_in_at,
        preferences: await readDatabase(pool, (db) => readPreferences(db, account.id, true)),
      });
      if (path === "/api/entitlements") return sendJson(res, 200, profile.emailVerified
        ? await readDatabase(pool, (db) => readEntitlements(db, account.id)) : freeEntitlements());
      if (path === "/api/subscription") return sendJson(res, 200, await readDatabase(pool, (db) => readSubscription(db, account.id)));
      if (path === "/api/preferences") return sendJson(res, 200, await readDatabase(pool, (db) => readPreferences(db, account.id)));
      if (preferences) return sendJson(res, 200, await setPreferences(pool, account.id, patch, path === "/api/me/preferences"));
      if (!profile.emailVerified) throw new ApiError(403, "email_verification_required");
      const start = path === "/api/billing/checkout" ? startCheckout : startPortal;
      return sendJson(res, 200, await start(pool, stripe, config, account.id));
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      const known = error instanceof ApiError;
      if (!known) console.error("API request failed", method ? path : "unknown");
      return sendJson(res, known ? error.status : 503, { error: known ? error.code : "service_unavailable" }, {
        ...(["POST", "PATCH"].includes(req.method) && !req.readableEnded ? { Connection: "close" } : {}),
        ...(known && error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
        ...(known && error.status === 429 ? { "Retry-After": "60" } : {}),
      });
    }
  }

  return { handle, publicConfig, close: async () => { if (pool) await pool.end(); } };
}
