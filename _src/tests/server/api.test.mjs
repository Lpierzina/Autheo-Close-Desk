import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createConnection, createServer as createTcpServer } from "node:net";
import test from "node:test";
import Stripe from "stripe";
import { createApi } from "../../server/api.mjs";
import { deleteAccount } from "../../server/api-accounts.mjs";
import { projectSubscriptions, reconcileStripeEvent, startCheckout, startPortal } from "../../server/api-billing.mjs";
import { createPool } from "../../server/db.mjs";

const app = "https://desk.example.test";
const issuer = "https://desk-clerk.example.test";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const dbEnv = {
  DATABASE_URL: process.env.API_TEST_DATABASE_URL ?? "postgresql://test@localhost/test",
  DATABASE_SSL_MODE: process.env.API_TEST_DATABASE_SSL_MODE ?? "disable",
};
const env = {
  ...dbEnv,
  APP_URL: app,
  ENABLE_PROFESSIONAL: "true",
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from(`${new URL(issuer).hostname}$`).toString("base64")}`,
  CLERK_SECRET_KEY: "sk_test_dummy",
  CLERK_JWT_KEY: publicKey.export({ format: "pem", type: "spki" }),
  CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
};
const billing = {
  ENABLE_BILLING: "true",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET: "whsec_dummy",
  STRIPE_PROFESSIONAL_PRICE_ID: "price_phase1",
};

function token(claims = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", typ: "JWT", kid: "local", cat: "cl_B7d4PD111AAA" });
  const payload = encode({
    iss: issuer, azp: app, sub: "user_test", sid: "sess_test", iat: now, nbf: now - 1, exp: now + 60,
    ...claims,
  });
  const message = `${header}.${payload}`;
  return `${message}.${sign("sha256", Buffer.from(message), key).toString("base64url")}`;
}

async function serve(t, settings, fetchIdentity) {
  const api = createApi({ env: settings, fetchIdentity });
  const server = createServer(api.handle).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await api.close();
  });
  return (path, options = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
}

function stripeRequest(event, changes = {}) {
  const payload = JSON.stringify(event);
  const signature = new Stripe(billing.STRIPE_SECRET_KEY).webhooks.generateTestHeaderString({
    payload, secret: billing.STRIPE_WEBHOOK_SECRET, ...changes,
  });
  return {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": signature },
    body: payload,
  };
}

function clerkDeletion(clerkId, eventId, secret = env.CLERK_WEBHOOK_SIGNING_SECRET) {
  return clerkEvent("user.deleted", { id: clerkId, deleted: true }, eventId, secret);
}

function clerkEvent(type, data, eventId, secret = env.CLERK_WEBHOOK_SIGNING_SECRET) {
  const body = JSON.stringify({ type, data });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${eventId}.${timestamp}.${body}`).digest("base64");
  return {
    method: "POST",
    headers: {
      "content-type": "application/json", "svix-id": eventId, "svix-timestamp": `${timestamp}`,
      "svix-signature": `v1,${signature}`,
    },
    body,
  };
}

function identity(id, overrides = {}) {
  return {
    id, first_name: "Synthetic", last_name: "Customer", created_at: 1700000000000,
    updated_at: 1700000000001, last_sign_in_at: 1700000000001, primary_email_address_id: "idn_primary",
    email_addresses: [
      { id: "idn_secondary", email_address: "secondary@example.test", verification: { status: "verified" } },
      { id: "idn_primary", email_address: "primary@example.test", verification: { status: "verified" } },
    ], ...overrides,
  };
}

function clerkBackend(profiles = new Map()) {
  return async (url, options) => {
    assert.equal(new URL(url).origin, "https://api.clerk.com");
    assert.equal(options.headers.Authorization, `Bearer ${env.CLERK_SECRET_KEY}`);
    const id = url.split("/").at(-1);
    return Response.json(profiles.has(id) ? profiles.get(id) : identity(id));
  };
}

test("disabled account features preserve public health and configuration", async (t) => {
  const request = await serve(t, {});
  const config = await request("/api/config");
  assert.equal(config.headers.get("cache-control"), "no-store");
  assert.deepEqual(await config.json(), {
    professionalEnabled: false, billingEnabled: false, clerkPublishableKey: null, clerkFrontendOrigin: null,
  });
  for (const endpoint of ["/api/health", "/api/ready"]) {
    assert.deepEqual(await (await request(endpoint)).json(), { ok: true });
    const wrongMethod = await request(endpoint, { method: "POST" });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("allow"), "GET, HEAD");
  }
  assert.equal((await request("/api/me")).status, 404);
  assert.equal((await request("/api/unknown")).status, 404);
  const wrongMethod = await request("/api/config", { method: "POST" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");
  assert.equal((await request("/api/config", { method: "HEAD" })).status, 405);
});

test("GET and HEAD stay unready if the enabled Professional database is unavailable", async (t) => {
  // Fail PostgreSQL connections deterministically without relying on DNS or a real database.
  const unavailable = createTcpServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
  await once(unavailable, "listening");
  t.after(() => new Promise((resolve) => unavailable.close(resolve)));
  const request = await serve(t, {
    ...env, DATABASE_URL: `postgresql://test@127.0.0.1:${unavailable.address().port}/test`,
    DATABASE_SSL_MODE: "disable",
  });
  for (const method of ["GET", "HEAD"]) {
    assert.equal((await request("/api/health", { method })).status, 200);
    const ready = await request("/api/ready", { method });
    assert.equal(ready.status, 503);
    assert.equal(ready.headers.get("cache-control"), "no-store");
    assert.equal(await ready.text(), method === "HEAD" ? "" : '{"error":"not_ready"}');
  }
});

test("validates deployment flags, Clerk origins, and Stripe key mode at startup", async () => {
  assert.throws(() => createApi({ env: { ENABLE_PROFESSIONAL: "yes" } }), /ENABLE_PROFESSIONAL/);
  assert.throws(() => createApi({ env: { ENABLE_BILLING: "true" } }), /requires ENABLE_PROFESSIONAL/);
  assert.throws(() => createApi({ env: { ...env, APP_URL: "http://localhost:3000", NODE_ENV: "production" } }), /APP_URL/);
  assert.throws(() => createApi({ env: { ...env, CLERK_ISSUER: "https://different.example.test" } }), /CLERK_ISSUER/);
  const enabled = createApi({ env: { ...env, ...billing } });
  assert.equal(enabled.publicConfig.clerkFrontendOrigin, issuer);
  assert.equal(enabled.publicConfig.billingEnabled, true);
  assert.equal(Object.keys(enabled.publicConfig).length, 4);
  await enabled.close();
  assert.throws(() => createApi({ env: { ...env, ...billing, CLERK_WEBHOOK_SIGNING_SECRET: "" } }), /account deletion/);
  assert.throws(() => createApi({ env: { ...env, ...billing, STRIPE_SECRET_KEY: "sk_live_dummy" } }), /STRIPE_SECRET_KEY/);
  const live = createApi({ env: { ...env, ...billing, STRIPE_SECRET_KEY: "sk_live_dummy", STRIPE_LIVE_MODE: "true" } });
  await live.close();
});

test("validates signed Clerk claims, origin, and billing body before accessing account data", async (t) => {
  const request = await serve(t, { ...env, ...billing });
  const invalid = [
    null, token({}, stranger), token({ azp: "https://elsewhere.example.test" }), token({ azp: undefined }),
    token({ iss: "https://elsewhere.example.test" }), token({ exp: Math.floor(Date.now() / 1000) - 1 }),
    token({ exp: undefined }), token({ sid: undefined }),
  ];
  for (const value of invalid) {
    const response = await request("/api/me", { headers: value ? { authorization: `Bearer ${value}` } : {} });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
    assert.deepEqual(await response.json(), { error: "unauthenticated" });
  }
  const headers = { authorization: `Bearer ${token()}`, "content-type": "application/json" };
  assert.equal((await request("/api/billing/checkout", { method: "POST", headers })).status, 403);
  assert.equal((await request("/api/billing/portal", { method: "POST", headers: { ...headers, origin: app, "sec-fetch-site": "cross-site" } })).status, 403);
  for (const body of ['{"customer":"cus_other"}', '"checkout"', '{']) {
    assert.equal((await request("/api/billing/checkout", {
      method: "POST", headers: { ...headers, origin: app }, body,
    })).status, 400);
  }
  assert.equal((await request("/api/billing/checkout", {
    method: "POST", headers: { ...headers, origin: app }, body: " ".repeat(1025),
  })).status, 413);
  assert.equal((await request("/api/preferences/theme", {
    method: "POST", headers: { ...headers, origin: app }, body: '{"theme":"light","payload":"synthetic"}',
  })).status, 400);
});

test("verifies raw webhook signatures, freshness, and Stripe mode", async (t) => {
  const request = await serve(t, { ...env, ...billing });
  const path = "/api/webhooks/stripe";
  const event = { type: "ignored.event", id: "evt_test", livemode: false };
  const valid = stripeRequest(event);
  assert.deepEqual(await (await request(path, valid)).json(), { received: true });
  assert.equal((await request(path, { ...valid, body: `${valid.body}\n` })).status, 400);
  assert.equal((await request(path, stripeRequest(event, { timestamp: Math.floor(Date.now() / 1000) - 600 }))).status, 400);
  assert.equal((await request(path, stripeRequest({ ...event, livemode: true }))).status, 400);
  assert.equal((await request("/api/webhooks/clerk", clerkDeletion("user_test", "msg_test", "whsec_different"))).status, 400);
  assert.equal((await request(path, { ...valid, body: " ".repeat(256 * 1024 + 1) })).status, 413);
});

function subscription(status, { price = billing.STRIPE_PROFESSIONAL_PRICE_ID, id = "sub_phase1", end, cancelAt } = {}) {
  return {
    id, status, created: 1, cancel_at: cancelAt,
    items: { data: [{ price: { id: price }, current_period_end: end ?? Math.floor(Date.now() / 1000) + 3600 }] },
  };
}

test("applies only the configured Stripe price and expires access at its period or scheduled cancellation", () => {
  const price = billing.STRIPE_PROFESSIONAL_PRICE_ID;
  assert.equal(projectSubscriptions([subscription("active", { price: "price_other" })], price).validUntil, null);
  assert.equal(projectSubscriptions([subscription("past_due")], price).validUntil, null);
  assert.equal(projectSubscriptions([subscription("trialing")], price).validUntil, null);
  assert.equal(projectSubscriptions([subscription("active", { end: 100 })], price, 100000).validUntil, null);
  const projection = projectSubscriptions([
    subscription("canceled", { id: "sub_old" }), subscription("active", { end: 300, cancelAt: 200 }),
  ], price, 100000);
  assert.equal(projection.id, "sub_phase1");
  assert.equal(projection.cancelAtPeriodEnd, true);
  assert.equal(projection.validUntil.toISOString(), "1970-01-01T00:03:20.000Z");
});

test("migrated PostgreSQL serializes Stripe reconciliation and preserves Clerk tombstones", {
  skip: !process.env.API_TEST_DATABASE_URL,
}, async (t) => {
  const request = await serve(t, env, clerkBackend());
  const pool = createPool(dbEnv);
  const cleanupPool = process.env.API_TEST_ADMIN_DATABASE_URL
    ? createPool({ ...dbEnv, DATABASE_URL: process.env.API_TEST_ADMIN_DATABASE_URL }) : pool;
  const tag = randomBytes(10).toString("hex");
  const clerkId = `user_${tag}`;
  const deletedBeforeSignupId = `user_early${tag}`;
  const otherClerkId = `user_other${tag}`;
  const testIds = [clerkId, deletedBeforeSignupId, otherClerkId];
  const customer = `cus_${tag}`;
  const event = (id, status, owner = customer) => ({
    id: `evt_${id}${tag}`, livemode: false, type: "customer.subscription.updated",
    data: { object: { customer: owner, status, metadata: { clerk_id: clerkId } } },
  });
  t.after(async () => {
    for (const table of ["entitlements", "subscriptions", "user_preferences", "audit_events"]) {
      await cleanupPool.query(`DELETE FROM public.${table} WHERE user_id IN (SELECT id FROM public.users WHERE clerk_user_id = ANY($1))`, [testIds]);
    }
    await cleanupPool.query("DELETE FROM public.users WHERE clerk_user_id = ANY($1)", [testIds]);
    await cleanupPool.query("DELETE FROM public.webhook_events WHERE external_event_id LIKE $1", [`%${tag}`]);
    if (cleanupPool !== pool) await cleanupPool.end();
    await pool.end();
  });

  const auth = { headers: { authorization: `Bearer ${token({ sub: clerkId })}` } };
  assert.equal((await request("/api/ready")).status, 200);
  const account = await (await request("/api/me", auth)).json();
  assert.equal(account.accountStatus, "active");
  assert.deepEqual(await (await request("/api/preferences", auth)).json(), { theme: "system" });
  assert.deepEqual(await (await request("/api/preferences/theme", {
    method: "POST", headers: { ...auth.headers, origin: app, "content-type": "application/json" }, body: '{"theme":"dark"}',
  })).json(), { theme: "dark" });
  const other = { headers: { authorization: `Bearer ${token({ sub: otherClerkId })}` } };
  assert.deepEqual(await (await request(`/api/preferences?account=${account.id}`, other)).json(), { theme: "system" });
  assert.notEqual((await (await request(`/api/me?account=${account.id}`, other)).json()).id, account.id);
  const audit = await cleanupPool.query("SELECT event_type, metadata FROM public.audit_events WHERE user_id = $1 ORDER BY created_at", [account.id]);
  assert.deepEqual(audit.rows, [{ event_type: "account_created", metadata: {} }, { event_type: "settings_changed", metadata: {} }]);
  assert.deepEqual(await (await request("/api/entitlements", auth)).json(), {
    professional: false, dealLimit: 1, validUntil: null,
  });
  await pool.query(
    `INSERT INTO public.subscriptions (user_id, billing_provider_customer_id, plan_identifier, subscription_status)
     VALUES ($1,$2,'professional','none')`,
    [account.id, customer],
  );
  let current = [subscription("active", { id: `sub_${tag}` })];
  let listCalls = 0;
  const stripe = { subscriptions: { list: (query) => ({ autoPagingToArray: async () => {
    assert.equal(query.customer, customer);
    listCalls++;
    return current;
  } }) } };
  const config = { liveMode: false, stripePriceId: billing.STRIPE_PROFESSIONAL_PRICE_ID, appOrigin: app };
  const active = event("active", "active");
  await Promise.all([reconcileStripeEvent(pool, stripe, config, active), reconcileStripeEvent(pool, stripe, config, active)]);
  assert.equal(listCalls, 1);
  const access = await (await request("/api/entitlements", auth)).json();
  assert.equal(access.professional, true);
  assert.equal(access.dealLimit, 10);
  assert.equal((await (await request("/api/subscription", auth)).json()).status, "active");

  const checkout = { ...stripe, checkout: { sessions: { list: async () => ({ data: [], has_more: false }) } } };
  await assert.rejects(() => startCheckout(pool, checkout, config, account.id), { code: "subscription_already_exists" });

  current = [subscription("canceled", { id: `sub_${tag}` })];
  await reconcileStripeEvent(pool, stripe, config, event("delayed", "active"));
  assert.equal((await (await request("/api/entitlements", auth)).json()).professional, false);
  await reconcileStripeEvent(pool, stripe, config, event("unowned", "active", "cus_unowned"));
  assert.equal(listCalls, 3);

  let createdSessions = 0;
  let openSession;
  let price = 100;
  checkout.prices = { retrieve: async (id) => {
    assert.equal(id, config.stripePriceId);
    return {
      active: true, livemode: false, type: "recurring", currency: "usd", unit_amount: price,
      recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
    };
  } };
  checkout.checkout.sessions.list = async (params) => {
    assert.equal(params.customer, customer);
    return { data: openSession ? [openSession] : [], has_more: false };
  };
  checkout.checkout.sessions.create = async (params, options) => {
    assert.equal(params.customer, customer);
    assert.equal(params.success_url, `${app}/account/?billing=success`);
    assert.deepEqual(params.line_items, [{ price: config.stripePriceId, quantity: 1 }]);
    assert.match(options.idempotencyKey, /-first$/);
    createdSessions++;
    openSession = { ...params, url: "https://checkout.stripe.com/example", status: "open" };
    return openSession;
  };
  await assert.rejects(() => startCheckout(pool, checkout, config, account.id), { code: "billing_price_unavailable" });
  assert.equal(createdSessions, 0);
  price = 9900;
  const sessions = await Promise.all([
    startCheckout(pool, checkout, config, account.id), startCheckout(pool, checkout, config, account.id),
  ]);
  assert.equal(createdSessions, 1);
  assert.deepEqual(sessions, [{ url: openSession.url }, { url: openSession.url }]);
  const portal = { billingPortal: { sessions: { create: async (params) => {
    assert.deepEqual(params, { customer, return_url: `${app}/account/` });
    return { url: "https://billing.stripe.com/example" };
  } } } };
  assert.deepEqual(await startPortal(pool, portal, config, account.id), { url: "https://billing.stripe.com/example" });

  // This deployment can't clean up billing while its Stripe integration is off.
  // The failure is retryable, but the committed tombstone blocks all future access.
  const deletionEventId = `msg_${tag}`;
  const deletion = await request("/api/webhooks/clerk", clerkDeletion(clerkId, deletionEventId));
  assert.equal(deletion.status, 503);
  const afterCheckout = listCalls;
  await reconcileStripeEvent(pool, stripe, config, event("postdelete", "active"));
  assert.equal(listCalls, afterCheckout);
  assert.equal((await request("/api/me", auth)).status, 403);
  let cleanupCalls = 0;
  const cleanup = { customers: { del: async (id) => {
    assert.equal(id, customer);
    cleanupCalls++;
    return { deleted: true };
  } } };
  await deleteAccount(pool, cleanup, deletionEventId, clerkId);
  await deleteAccount(pool, cleanup, deletionEventId, clerkId);
  assert.equal(cleanupCalls, 1);
  assert.equal((await pool.query("SELECT id FROM public.subscriptions WHERE user_id = $1", [account.id])).rowCount, 0);
  const first = await request("/api/webhooks/clerk", clerkDeletion(deletedBeforeSignupId, `msg_early${tag}`));
  assert.equal(first.status, 200);
  assert.equal((await request("/api/me", { headers: { authorization: `Bearer ${token({ sub: deletedBeforeSignupId })}` } })).status, 403);
});

test("real PostgreSQL records trusted profiles, rejects stale identity and survives a database interruption", {
  skip: !process.env.API_TEST_DATABASE_URL,
}, async (t) => {
  const upstream = new URL(dbEnv.DATABASE_URL);
  const destination = { host: upstream.hostname, port: Number(upstream.port || 5432) };
  const sockets = new Set();
  let peakConnections = 0;
  let available = true;
  const proxy = createTcpServer((socket) => {
    if (!available) return socket.destroy();
    const database = createConnection(destination);
    sockets.add(socket);
    peakConnections = Math.max(peakConnections, sockets.size);
    socket.on("close", () => { sockets.delete(socket); database.destroy(); });
    database.on("close", () => socket.destroy());
    socket.on("error", () => database.destroy());
    database.on("error", () => socket.destroy());
    socket.pipe(database).pipe(socket);
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => proxy.close(resolve));
  });
  upstream.host = `127.0.0.1:${proxy.address().port}`;
  const profiles = new Map();
  const request = await serve(t, { ...env, DATABASE_URL: upstream.href, DATABASE_POOL_MAX: "2" }, clerkBackend(profiles));
  const pool = createPool({
    ...dbEnv, DATABASE_URL: process.env.API_TEST_ADMIN_DATABASE_URL ?? dbEnv.DATABASE_URL,
  });
  const suffix = randomBytes(8).toString("hex");
  const id = `user_postgresqa${suffix}`;
  const otherId = `user_otherqa${suffix}`;
  const auth = { headers: { authorization: `Bearer ${token({ sub: id })}` } };
  const authOther = { headers: { authorization: `Bearer ${token({ sub: otherId })}` } };
  t.after(async () => {
    for (const table of ["entitlements", "subscriptions", "user_preferences", "audit_events"]) {
      await pool.query(`DELETE FROM public.${table} WHERE user_id IN (SELECT id FROM public.users WHERE clerk_user_id = ANY($1))`, [[id, otherId]]);
    }
    await pool.query("DELETE FROM public.users WHERE clerk_user_id = ANY($1)", [[id, otherId]]);
    await pool.query("DELETE FROM public.webhook_events WHERE external_event_id LIKE $1", [`%${suffix}`]);
    await pool.end();
  });

  const signup = clerkEvent("user.created", { id, email: "not-an-authoritative-field@example.test" }, `msg_signup${suffix}`);
  assert.equal((await request("/api/webhooks/clerk", signup)).status, 200);
  assert.equal((await pool.query("SELECT first_app_auth_at FROM public.users WHERE clerk_user_id = $1", [id])).rows[0].first_app_auth_at, null);
  // The other user has no prior webhook; these requests race its first INSERT.
  const results = await Promise.all(Array.from({ length: 10 }, async () => {
    const response = await request("/api/me", authOther);
    assert.equal(response.status, 200);
    return response.json();
  }));
  assert.equal(new Set(results.map((result) => result.id)).size, 1);
  assert.ok(peakConnections >= 1 && peakConnections <= 2);
  const account = await (await request("/api/me", auth)).json();
  assert.notEqual(account.id, results[0].id); // Same email, separate Clerk IDs.
  assert.equal(account.primaryEmail, "primary@example.test");
  assert.equal(account.emailVerified, true);
  assert.equal(account.createdAt, new Date(1700000000000).toISOString());
  assert.ok(account.firstApplicationAuthAt);
  const returning = await (await request("/api/me", { headers: {
    authorization: `Bearer ${token({ sub: id, sid: "sess_return" })}`,
  } })).json();
  assert.equal(account.id, returning.id);
  assert.equal(account.firstApplicationAuthAt, returning.firstApplicationAuthAt);
  assert.ok(returning.lastApplicationAuthAt >= account.lastApplicationAuthAt);
  const recorded = (await pool.query(
    `SELECT id, primary_email, email_verified, clerk_created_at, profile_synced_at,
            last_app_auth_at > first_app_auth_at AS auth_advanced
     FROM public.users WHERE clerk_user_id = $1`, [id],
  )).rows;
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].id, account.id);
  assert.equal(recorded[0].primary_email, "primary@example.test");
  assert.equal(recorded[0].email_verified, true);
  assert.equal(recorded[0].clerk_created_at.toISOString(), account.createdAt);
  assert.ok(recorded[0].profile_synced_at);
  assert.equal(recorded[0].auth_advanced, true);
  t.diagnostic("Disposable PostgreSQL: synthetic customer row_count=1; UUID reused; primary email matched; verified=true; creation/sync timestamps present; app-auth timestamp advanced. No customer identifiers printed.");

  const patch = (body) => ({
    method: "PATCH", headers: { ...auth.headers, origin: app, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const preferences = { companyName: "Example Operations", jobTitle: "Fund ops", accountType: "fund_administrator", tokenizationInquiry: true };
  assert.deepEqual(await (await request("/api/me/preferences", patch(preferences))).json(), { theme: "system", ...preferences });
  assert.equal((await request("/api/me/preferences", patch({ emailVerified: true, professional: true }))).status, 400);
  assert.equal((await request("/api/me/preferences", patch({ accountType: "admin" }))).status, 400);
  assert.equal((await request("/api/me/preferences", { ...patch({ theme: "light" }), headers: { ...patch({}).headers, origin: "https://evil.example.test" } })).status, 403);
  assert.equal((await (await request("/api/me", authOther)).json()).preferences.companyName, null);
  assert.equal((await request("/api/admin/accounts", auth)).status, 404);
  assert.equal((await request("/api/billing/checkout", { method: "POST", headers: { ...auth.headers, origin: app } })).status, 404);

  profiles.set(id, identity(id, { first_name: "Updated", updated_at: 1700000000002, email_addresses: [
    { id: "idn_primary", email_address: "changed@example.test", verification: { status: "unverified" } },
  ] }));
  const change = clerkEvent("user.updated", { id }, `msg_change${suffix}`);
  assert.deepEqual(await Promise.all([request("/api/webhooks/clerk", change), request("/api/webhooks/clerk", change)]).then(
    (responses) => responses.map(({ status }) => status),
  ), [200, 200]);
  // Simulate an older provider snapshot on another instance.
  profiles.delete(id);
  const changed = await (await request("/api/me", auth)).json();
  assert.equal(changed.primaryEmail, "changed@example.test");
  assert.equal(changed.emailVerified, false);
  assert.equal(changed.firstName, "Updated");
  await pool.query(`INSERT INTO public.entitlements
    (user_id, plan_identifier, feature_identifier, feature_limit, entitlement_status, valid_until)
    VALUES ($1,'professional','deal_limit',10,'active',now()+interval '1 hour')`, [account.id]);
  assert.equal((await (await request("/api/entitlements", auth)).json()).professional, false);

  available = false;
  for (const socket of sockets) socket.destroy();
  assert.equal((await request("/api/health")).status, 200);
  assert.equal((await request("/api/ready")).status, 503);
  assert.deepEqual(await (await request("/api/me", auth)).json(), { error: "service_unavailable" });
  available = true;
  assert.equal((await request("/api/ready")).status, 200);
  assert.equal((await (await request("/api/me", auth)).json()).id, account.id);

  profiles.set(id, identity(id, { banned: true, updated_at: 1700000000003 }));
  assert.equal((await request("/api/me", auth)).status, 403);
  profiles.set(id, identity(id, { updated_at: 1700000000003 }));
  assert.equal((await request("/api/me", auth)).status, 403);
  profiles.delete(id);
  assert.equal((await request("/api/me", auth)).status, 403);
  assert.equal((await request("/api/webhooks/clerk", clerkDeletion(id, `msg_delete${suffix}`))).status, 200);
  assert.equal((await request("/api/webhooks/clerk", clerkEvent("user.updated", { id }, `msg_after${suffix}`))).status, 200);
  const { rows } = await pool.query(`SELECT account_status, primary_email, first_name,
    first_app_auth_at, clerk_deleted_at IS NOT NULL AS tombstone FROM public.users WHERE clerk_user_id = $1`, [id]);
  assert.deepEqual(rows, [{
    account_status: "deleted", primary_email: null, first_name: null, first_app_auth_at: null, tombstone: true,
  }]);
  assert.equal((await request("/api/me", auth)).status, 403);
});
