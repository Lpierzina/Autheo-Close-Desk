import { verifyToken } from "@clerk/backend";
import { verifyWebhook } from "@clerk/backend/webhooks";
import Stripe from "stripe";
import { deleteAccount, getAccount, readPreferences, setThemePreference, transaction } from "./api-accounts.mjs";
import { readEntitlements, readSubscription, reconcileStripeEvent, startCheckout, startPortal } from "./api-billing.mjs";
import { readApiConfig } from "./api-config.mjs";
import { ApiError, assertEmptyBody, assertJson, assertOrigin, minuteLimiter, readBody, sendJson } from "./api-http.mjs";
import { createPool } from "./db.mjs";

const METHODS = new Map([
  ["/api/config", "GET"],
  ["/api/health", "GET"],
  ["/api/ready", "GET"],
  ["/api/me", "GET"],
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

async function clerkWebhook(req, pool, stripe, config) {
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
  if (event.type !== "user.deleted") return;
  const eventId = headers.get("svix-id");
  const clerkId = event.data?.id;
  if (!CLERK_EVENT_ID.test(eventId) || typeof clerkId !== "string" || !CLERK_USER_ID.test(clerkId)) {
    throw new ApiError(400, "invalid_event");
  }
  await deleteAccount(pool, stripe, eventId, clerkId);
}

async function themePreference(req) {
  assertJson(req);
  const raw = await readBody(req, 64);
  let value;
  try { value = JSON.parse(raw.toString("utf8")); } catch { throw new ApiError(400, "invalid_preference"); }
  if (!value || Object.keys(value).length !== 1 || !["light", "dark", "system"].includes(value.theme)) {
    throw new ApiError(400, "invalid_preference");
  }
  return value.theme;
}

export function createApi({ env = process.env } = {}) {
  const config = readApiConfig(env);
  const { professionalEnabled, billingEnabled } = config.publicConfig;
  const publicConfig = Object.freeze(config.publicConfig);
  const pool = professionalEnabled ? createPool(env) : null;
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
          if (pool) await transaction(pool, (db) => db.query(
            `SELECT to_regclass('public.users') IS NOT NULL AND
                    to_regclass('public.subscriptions') IS NOT NULL AND
                    to_regclass('public.entitlements') IS NOT NULL AND
                    to_regclass('public.user_preferences') IS NOT NULL AND
                    to_regclass('public.audit_events') IS NOT NULL AND
                    to_regclass('public.webhook_events') IS NOT NULL AS ready`,
          ).then(({ rows }) => {
            if (!rows[0]?.ready) throw new Error("Missing schema");
          }));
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
        else if (path === "/api/webhooks/clerk" && config.clerkWebhookSecret) await clerkWebhook(req, pool, stripe, config);
        else throw new ApiError(404, "not_found");
        return sendJson(res, 200, { received: true });
      }

      if (method === "POST") {
        if (path !== "/api/preferences/theme" && !stripe) throw new ApiError(404, "not_found");
        assertOrigin(req, config.appOrigin);
      }
      limit(`peer:${peer}`, 600);
      const clerkId = await clerkUser(req, config);
      limit(`clerk:${clerkId}`, 120);
      let theme;
      if (method === "POST") {
        limit(`mutation:${clerkId}`, 10);
        if (path === "/api/preferences/theme") theme = await themePreference(req);
        else await assertEmptyBody(req);
      }
      const account = await getAccount(pool, clerkId);
      if (path === "/api/me") return sendJson(res, 200, { id: account.id, accountStatus: account.account_status });
      if (path === "/api/entitlements") return sendJson(res, 200, await readEntitlements(pool, account.id));
      if (path === "/api/subscription") return sendJson(res, 200, await readSubscription(pool, account.id));
      if (path === "/api/preferences") return sendJson(res, 200, await readPreferences(pool, account.id));
      if (path === "/api/preferences/theme") return sendJson(res, 200, await setThemePreference(pool, account.id, theme));
      const start = path === "/api/billing/checkout" ? startCheckout : startPortal;
      return sendJson(res, 200, await start(pool, stripe, config, account.id));
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      const known = error instanceof ApiError;
      if (!known) console.error("API request failed", method ? path : "unknown");
      return sendJson(res, known ? error.status : 503, { error: known ? error.code : "service_unavailable" }, {
        ...(req.method === "POST" && !req.readableEnded ? { Connection: "close" } : {}),
        ...(known && error.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
        ...(known && error.status === 429 ? { "Retry-After": "60" } : {}),
      });
    }
  }

  return { handle, publicConfig, close: async () => { if (pool) await pool.end(); } };
}
