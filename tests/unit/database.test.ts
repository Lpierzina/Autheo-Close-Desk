import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
// @ts-expect-error The Node-only database module is native ESM JavaScript.
import { createPool } from "../../server/db.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../../scripts/db.mjs", import.meta.url));
const filename = "0001_phase1_accounts.sql";
const migration = new URL(`../../migrations/${filename}`, import.meta.url);
const columns = {
  users: ["id", "clerk_user_id", "account_status", "created_at", "updated_at"],
  subscriptions: ["id", "user_id", "billing_provider_customer_id", "billing_provider_subscription_id", "plan_identifier",
    "subscription_status", "current_billing_period_end", "cancel_at_period_end", "created_at", "updated_at"],
  entitlements: ["user_id", "plan_identifier", "feature_identifier", "feature_limit", "entitlement_status", "valid_from",
    "valid_until", "updated_at"],
  user_preferences: ["user_id", "preferences", "created_at", "updated_at"],
  webhook_events: ["provider", "external_event_id", "event_type", "processing_status", "received_at", "processed_at"],
  audit_events: ["user_id", "event_category", "event_type", "created_at", "metadata"],
};

function run(command: string, env: NodeJS.ProcessEnv) {
  return exec(process.execPath, [script, command], { env, timeout: 20_000 });
}

describe("Phase 1 database setup", () => {
  it("defines the baseline tables and exact columns in the migration", async () => {
    const sql = await readFile(migration, "utf8");
    const tables = Object.fromEntries([...sql.matchAll(/CREATE TABLE public\.(\w+) \(\n([\s\S]*?)\n\);/g)].map(
      ([, name, body]) => [name, [...body!.matchAll(/^  (\w+) (?:uuid|text|timestamptz|boolean|integer|jsonb)\b/gm)].map(([, column]) => column)],
    ));
    expect(tables).toEqual(columns);
  });

  it("requires verified TLS by default and supports a private CA and scoped overrides", async () => {
    const url = "postgresql://test:p%40ss@db.example.test/close%20desk?sslmode=require";
    const pool = createPool({
      DATABASE_URL: url,
      DATABASE_SSL_CA: "-----BEGIN CERTIFICATE-----\\nexample\\n-----END CERTIFICATE-----",
      DATABASE_POOL_MAX: "3",
      DATABASE_CONNECT_TIMEOUT_MS: "1500",
    });
    const local = createPool({ DATABASE_URL: url }, "postgres://test@127.0.0.1/db?sslmode=disable");
    try {
      expect(pool.options).toMatchObject({
        host: "db.example.test", database: "close desk", port: 5432, max: 3, connectionTimeoutMillis: 1500,
        ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2", ca: "-----BEGIN CERTIFICATE-----\nexample\n-----END CERTIFICATE-----" },
      });
      expect(pool.options.ssl.checkServerIdentity("attacker.example", { subjectaltname: "DNS:db.example.test" })).toBeUndefined();
      expect(pool.options.ssl.checkServerIdentity("db.example.test", { subjectaltname: "DNS:attacker.example" })).toHaveProperty("code", "ERR_TLS_CERT_ALTNAME_INVALID");
      expect(local.options).toMatchObject({ host: "127.0.0.1", database: "db", ssl: false });
    } finally {
      await Promise.all([pool.end(), local.end()]);
    }
  });

  it("rejects TLS verification bypasses, unsupported options and invalid pool settings", () => {
    const url = "postgres://test@db.example.test/db";
    expect(() => createPool({ DATABASE_URL: `${url}?sslmode=no-verify` })).toThrow(/sslmode/);
    expect(() => createPool({ DATABASE_URL: `${url}?sslmode=require&sslmode=disable` })).toThrow(/repeated/);
    expect(() => createPool({ DATABASE_URL: `${url}?sslrootcert=unsafe` })).toThrow(/unsupported/);
    expect(() => createPool({ DATABASE_URL: `${url}?channel_binding=require` })).toThrow(/cannot enforce/);
    expect(() => createPool({ DATABASE_URL: url, DATABASE_SSL_MODE: "disable", DATABASE_SSL_CA: "ca" })).toThrow(/DATABASE_SSL_CA/);
    expect(() => createPool({ DATABASE_URL: url, DATABASE_POOL_MAX: "1.5" })).toThrow(/DATABASE_POOL_MAX/);
  });

  it("does not print raw connection URLs or secrets when validation fails", async () => {
    const result = run("check", { ...process.env, DATABASE_URL: "postgres://test:never-display-this@127.0.0.1/db?sslmode=no-verify" });
    await expect(result).rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/^db:check: PostgreSQL sslmode/) });
    await expect(result).rejects.toHaveProperty("stderr", expect.not.stringContaining("never-display-this"));
  });
});

const localPostgres = process.env.PHASE1_TEST_DATABASE_URL;

async function withDatabase(test: (context: { admin: ReturnType<typeof createPool>; env: NodeJS.ProcessEnv }) => Promise<void>) {
  const url = new URL(localPostgres!);
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) throw new Error("Tests require a local PostgreSQL cluster.");
  const env = { ...process.env, DATABASE_SSL_MODE: "disable", DATABASE_SSL_CA: "" };
  const control = createPool(env, url.href);
  const name = `close_desk_test_${randomBytes(8).toString("hex")}`;
  try {
    await control.query(`CREATE DATABASE ${name}`);
    url.pathname = `/${name}`;
    const admin = createPool(env, url.href);
    try {
      await test({ admin, env: { ...env, DATABASE_URL: url.href, DATABASE_MIGRATION_URL: "" } });
    } finally {
      await admin.end();
      await control.query(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  } finally {
    await control.end();
  }
}

describe.skipIf(!localPostgres)("Phase 1 migrations on a disposable local PostgreSQL database", () => {
  it("keeps check/status read-only and serializes repeated migrations with checksums", async () => {
    await withDatabase(async ({ admin, env }) => {
      const readOnlyEnv = { ...env, PGOPTIONS: "-c default_transaction_read_only=on" };
      const migrationEnv = { ...env, DATABASE_URL: "bad-url", DATABASE_MIGRATION_URL: env.DATABASE_URL };
      expect((await run("check", { ...readOnlyEnv, DATABASE_MIGRATION_URL: "bad-url" })).stdout).toContain("read-only");
      expect((await run("status", { ...migrationEnv, PGOPTIONS: readOnlyEnv.PGOPTIONS })).stdout.trim()).toBe(`pending ${filename}`);
      expect((await admin.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger).toBeNull();

      const result = await Promise.all([run("migrate", migrationEnv), run("migrate", env), run("migrate", env)]);
      expect(result.map(({ stdout }) => stdout.trim()).sort()).toEqual([
        "No pending migrations.", "No pending migrations.", `applied ${filename}`,
      ]);
      expect((await run("status", readOnlyEnv)).stdout.trim()).toBe(`applied ${filename}`);
      const checksum = createHash("sha256").update(await readFile(migration)).digest("hex");
      expect((await admin.query("SELECT name, checksum FROM public.schema_migrations")).rows).toEqual([{ name: filename, checksum }]);

      const { rows } = await admin.query(
        "SELECT table_name, array_agg(column_name::text ORDER BY ordinal_position) AS columns FROM information_schema.columns " +
        "WHERE table_schema = 'public' AND table_name <> 'schema_migrations' GROUP BY table_name",
      );
      expect(Object.fromEntries(rows.map((row: { table_name: string; columns: string[] }) =>
        [row.table_name, row.columns]))).toEqual(columns);

      await admin.query("UPDATE public.schema_migrations SET checksum = 'changed'");
      for (const command of ["status", "migrate"]) {
        await expect(run(command, env)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(`Checksum mismatch for ${filename}`) });
      }
    });
  });

  it("enforces foreign keys and business keys without preventing deletion tombstones", async () => {
    await withDatabase(async ({ admin, env }) => {
      await run("migrate", env);
      const { rows: [{ id, account_status }] } = await admin.query("INSERT INTO public.users (clerk_user_id) VALUES ('clerk-1') RETURNING id, account_status");
      expect(id).toMatch(/^[a-f0-9-]{36}$/);
      expect(account_status).toBe("active");
      await expect(admin.query("INSERT INTO public.users (clerk_user_id) VALUES ('clerk-1')")).rejects.toHaveProperty("code", "23505");
      const { rows: [{ id: otherId }] } = await admin.query("INSERT INTO public.users (clerk_user_id) VALUES ('clerk-2') RETURNING id");
      const subscription = "INSERT INTO public.subscriptions (user_id, billing_provider_customer_id, billing_provider_subscription_id, plan_identifier, subscription_status) VALUES ($1, $2, $3, 'standard', 'pending_provider_review') RETURNING id";
      expect((await admin.query(subscription, [id, "customer-1", null])).rows[0].id).toMatch(/^[a-f0-9-]{36}$/);
      await expect(admin.query(subscription, [id, "customer-2", null])).rejects.toHaveProperty("code", "23505");
      await expect(admin.query(subscription, [otherId, "customer-1", null])).rejects.toHaveProperty("code", "23505");
      await expect(admin.query(subscription, [otherId, null, null])).rejects.toHaveProperty("code", "23502");
      await expect(admin.query(subscription, ["00000000-0000-0000-0000-000000000000", "customer-2", null])).rejects.toHaveProperty("code", "23503");
      await admin.query(subscription, [otherId, "customer-2", null]);
      await admin.query("UPDATE public.subscriptions SET billing_provider_subscription_id = 'provided-subscription' WHERE user_id = $1", [id]);
      await expect(admin.query("UPDATE public.subscriptions SET billing_provider_subscription_id = 'provided-subscription' WHERE user_id = $1", [otherId])).rejects.toHaveProperty("code", "23505");

      const entitlement = "INSERT INTO public.entitlements (user_id, plan_identifier, feature_identifier, entitlement_status) VALUES ($1, $2, 'export', 'enabled')";
      await admin.query(entitlement, [id, "standard"]);
      await expect(admin.query(entitlement, [id, "pro"])).rejects.toHaveProperty("code", "23505");
      const webhook = "INSERT INTO public.webhook_events (provider, external_event_id, event_type, processing_status) VALUES ($1, 'event-1', 'created', 'processed')";
      await admin.query(webhook, ["clerk"]);
      await admin.query(webhook, ["stripe"]);
      await expect(admin.query(webhook, ["stripe"])).rejects.toHaveProperty("code", "23505");

      await admin.query("INSERT INTO public.user_preferences (user_id) VALUES ($1)", [id]);
      await admin.query("INSERT INTO public.audit_events (user_id, event_category, event_type) VALUES ($1, 'account', 'created')", [id]);
      await admin.query("UPDATE public.users SET account_status = 'deleted', updated_at = now() WHERE id = $1", [id]);
      await admin.query("UPDATE public.audit_events SET user_id = NULL WHERE user_id = $1", [id]);
      expect((await admin.query("SELECT account_status FROM public.users WHERE id = $1", [id])).rows[0].account_status).toBe("deleted");
    });
  });

  it("rolls back both schema and ledger on a failed migration, then retries cleanly", async () => {
    await withDatabase(async ({ admin, env }) => {
      await admin.query("CREATE TABLE public.entitlements (placeholder text)");
      await expect(run("migrate", env)).rejects.toMatchObject({ code: 1, stderr: `db:migrate: ${filename} failed (error code 42P07). The migration batch was not committed.\n` });
      const { rows } = await admin.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
      expect(rows).toEqual([{ tablename: "entitlements" }]);
      expect((await run("status", env)).stdout.trim()).toBe(`pending ${filename}`);
      await admin.query("DROP TABLE public.entitlements");
      expect((await run("migrate", env)).stdout.trim()).toBe(`applied ${filename}`);
    });
  });
});
