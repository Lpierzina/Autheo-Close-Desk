import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
// @ts-expect-error The Node-only database module is native ESM JavaScript.
import { createPool } from "../../server/db.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../../scripts/db.mjs", import.meta.url));
const filename = "0001_phase1_accounts.sql";
const migration = new URL(`../../migrations/${filename}`, import.meta.url);
const migrationDir = new URL("../../migrations/", import.meta.url);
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

async function expectedHistory(status: "applied" | "pending") {
  const files = (await readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort();
  return files.map((name) => `${status} ${name}`).join("\n");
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

  it("does not fall back to the runtime credential for migrations or history", async () => {
    for (const command of ["migrate", "status"]) {
      await expect(run(command, { ...process.env, DATABASE_URL: "invalid", DATABASE_MIGRATION_URL: "" }))
        .rejects.toMatchObject({ code: 1, stderr: `db:${command}: Set DATABASE_MIGRATION_URL for this command.\n` });
    }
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
      await test({ admin, env: { ...env, DATABASE_URL: url.href, DATABASE_MIGRATION_URL: url.href } });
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
      expect((await run("status", { ...migrationEnv, PGOPTIONS: readOnlyEnv.PGOPTIONS })).stdout.trim()).toBe(await expectedHistory("pending"));
      expect((await admin.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger).toBeNull();

      // Hold the CLI's actual transaction lock so all three processes reach the
      // serialization point before any of them can create the ledger.
      const blocker = await admin.connect();
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(1129071699, 1146309453)");
      const concurrent = Promise.all([run("migrate", migrationEnv), run("migrate", env), run("migrate", env)]);
      try {
        await expect.poll(async () => (await admin.query(`
          SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory'
            AND classid = 1129071699 AND objid = 1146309453 AND objsubid = 2 AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        `)).rows[0].waiting).toBe(3);
        expect((await admin.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger).toBeNull();
      } finally {
        await blocker.query("ROLLBACK");
        blocker.release();
      }
      const result = await concurrent;
      expect(result.map(({ stdout }) => stdout.trim()).sort()).toEqual([
        "No pending migrations.", "No pending migrations.", await expectedHistory("applied"),
      ]);
      expect((await run("status", readOnlyEnv)).stdout.trim()).toBe(await expectedHistory("applied"));
      const checksum = createHash("sha256").update(await readFile(migration)).digest("hex");
      expect((await admin.query("SELECT name, checksum FROM public.schema_migrations WHERE name = $1", [filename])).rows)
        .toEqual([{ name: filename, checksum }]);

      const { rows } = await admin.query(
        "SELECT table_name, array_agg(column_name::text ORDER BY ordinal_position) AS columns FROM information_schema.columns " +
        "WHERE table_schema = 'public' AND table_name <> 'schema_migrations' GROUP BY table_name",
      );
      expect(Object.fromEntries(rows.map((row: { table_name: keyof typeof columns; columns: string[] }) =>
        [row.table_name, row.columns.slice(0, columns[row.table_name].length)]))).toEqual(columns);

      await admin.query("UPDATE public.schema_migrations SET checksum = 'changed' WHERE name = $1", [filename]);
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
      expect((await run("status", env)).stdout.trim()).toBe(await expectedHistory("pending"));
      await admin.query("DROP TABLE public.entitlements");
      expect((await run("migrate", env)).stdout.trim()).toBe(await expectedHistory("applied"));
    });
  });

  it("upgrades Phase 1 without replacing users, billing records, preferences or tombstones", async () => {
    await withDatabase(async ({ admin, env }) => {
      const sql = await readFile(migration, "utf8");
      await admin.query(sql);
      await admin.query(`CREATE TABLE public.schema_migrations (
        name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      await admin.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
        [filename, createHash("sha256").update(sql).digest("hex")]);
      const { rows: [{ id }] } = await admin.query(
        "INSERT INTO public.users (clerk_user_id) VALUES ('user_legacy') RETURNING id",
      );
      await admin.query("INSERT INTO public.users (clerk_user_id, account_status) VALUES ('user_deleted', 'deleted')");
      await admin.query("INSERT INTO public.user_preferences (user_id, preferences) VALUES ($1, '{\"theme\":\"dark\"}')", [id]);
      await admin.query(`INSERT INTO public.subscriptions
        (user_id, billing_provider_customer_id, billing_provider_subscription_id, plan_identifier, subscription_status)
        VALUES ($1, 'cus_fixture', 'sub_fixture', 'professional', 'active')`, [id]);
      await run("migrate", env);
      expect((await run("status", env)).stdout.trim()).toBe(await expectedHistory("applied"));
      expect((await admin.query(`SELECT u.id, u.primary_email, u.email_verified, u.clerk_created_at, u.first_app_auth_at,
        s.billing_provider_subscription_id, p.preferences FROM public.users u
        JOIN public.user_preferences p ON p.user_id = u.id JOIN public.subscriptions s ON s.user_id = u.id
        WHERE u.clerk_user_id = 'user_legacy'`)).rows).toEqual([{
        id, primary_email: null, email_verified: false, clerk_created_at: null, first_app_auth_at: null,
        billing_provider_subscription_id: "sub_fixture", preferences: { theme: "dark" },
      }]);
      expect((await admin.query(`SELECT clerk_deleted_at = updated_at AS preserved
        FROM public.users WHERE clerk_user_id = 'user_deleted'`)).rows).toEqual([{ preserved: true }]);
    });
  });
});

// For the grants test, the disposable cluster must already have the three
// Close Desk login roles. Their URLs supply credentials, not the database name.
const roleUrls = [process.env.DATABASE_URL, process.env.DATABASE_MIGRATION_URL, process.env.DATABASE_DIAGNOSTICS_URL];

function useScratchDatabase(roleUrl: string, databaseUrl: string) {
  const url = new URL(roleUrl);
  const scratch = new URL(databaseUrl);
  if (url.hostname !== scratch.hostname || (url.port || "5432") !== (scratch.port || "5432")) {
    throw new Error("The Close Desk role URLs must point at the same local cluster as PHASE1_TEST_DATABASE_URL.");
  }
  url.pathname = scratch.pathname;
  return url.href;
}

function applyAdminSql(file: string, adminUrl: string) {
  const url = new URL(adminUrl);
  return exec("psql", ["-Xw", "-f", fileURLToPath(new URL(`../../scripts/${file}`, import.meta.url))], {
    env: {
      ...process.env,
      PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
      PGPORT: url.port || "5432",
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
      PGSSLMODE: "disable",
    },
    timeout: 20_000,
  });
}

describe.skipIf(!localPostgres || !roleUrls.every(Boolean))("Close Desk least privilege on disposable PostgreSQL", () => {
  it("limits diagnostics to aggregate views and denies base-column statistics even when analyzed", async () => {
    await withDatabase(async ({ admin, env }) => {
      const [DATABASE_URL, DATABASE_MIGRATION_URL, DATABASE_DIAGNOSTICS_URL] = roleUrls.map(
        (url) => useScratchDatabase(url!, env.DATABASE_URL!),
      );
      const roleEnv = { ...env, DATABASE_URL, DATABASE_MIGRATION_URL, DATABASE_DIAGNOSTICS_URL };
      await applyAdminSql("db-bootstrap.sql", env.DATABASE_URL!);
      const baseline = await readFile(migration);
      await admin.query(baseline.toString("utf8"));
      await admin.query(
        "CREATE TABLE public.schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      await admin.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)",
        [filename, createHash("sha256").update(baseline).digest("hex")]);
      await admin.query("INSERT INTO public.users (clerk_user_id, account_status) VALUES ('clerk_legacy_deleted', 'deleted')");
      await applyAdminSql("db-adopt-phase1.sql", env.DATABASE_URL!);
      await run("migrate", roleEnv);
      await applyAdminSql("db-grants.sql", env.DATABASE_URL!);
      expect((await admin.query("SELECT clerk_deleted_at IS NOT NULL AS tombstone FROM public.users WHERE clerk_user_id = 'clerk_legacy_deleted'")).rows)
        .toEqual([{ tombstone: true }]);

      const runtime = createPool(roleEnv);
      const diagnostics = createPool(roleEnv, DATABASE_DIAGNOSTICS_URL);
      try {
        const { rows: [{ id }] } = await runtime.query(
          "INSERT INTO public.users (clerk_user_id) VALUES ('clerk_test') RETURNING id",
        );
        await runtime.query("UPDATE public.users SET primary_email = 'account@example.invalid' WHERE id = $1", [id]);
        await runtime.query("INSERT INTO public.user_preferences (user_id, company_name) VALUES ($1, 'Test Company')", [id]);
        await runtime.query(`INSERT INTO public.subscriptions (user_id, billing_provider_customer_id, plan_identifier, subscription_status)
          VALUES ($1, 'customer_test', 'professional', 'none')`, [id]);
        expect((await runtime.query("SELECT * FROM public.subscriptions WHERE user_id = $1", [id])).rowCount).toBe(1);
        await admin.query("ANALYZE public.users, public.user_preferences");
        const statsSql = "SELECT tablename, attname FROM pg_catalog.pg_stats WHERE schemaname = 'public'";
        expect((await admin.query(statsSql)).rows).toContainEqual({ tablename: "users", attname: "primary_email" });
        expect((await diagnostics.query(statsSql)).rows).toEqual([]);
        const { rows: [counts] } = await diagnostics.query("SELECT registered_accounts FROM account_summary");
        expect(counts.registered_accounts).toBe("1");
        for (const statement of [
          "SELECT primary_email FROM public.users",
          "SELECT company_name FROM public.user_preferences",
          "SELECT checksum FROM public.schema_migrations",
        ]) {
          await expect(diagnostics.query(statement)).rejects.toHaveProperty("code", "42501");
        }
        await expect(runtime.query("DELETE FROM public.users WHERE id = $1", [id])).rejects.toHaveProperty("code", "42501");
        await expect(runtime.query("SELECT checksum FROM public.schema_migrations")).rejects.toHaveProperty("code", "42501");
        expect((await run("verify", { ...roleEnv, PGOPTIONS: "-c default_transaction_read_only=on" })).stdout)
          .toContain("read-only verification");

        // pg_stats can disclose a readable column even without schema USAGE.
        await admin.query("GRANT SELECT (primary_email) ON public.users TO PUBLIC");
        expect((await diagnostics.query(statsSql)).rows).toContainEqual({ tablename: "users", attname: "primary_email" });
        await expect(run("verify", roleEnv)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Unexpected SELECT access") });
        await applyAdminSql("db-grants.sql", env.DATABASE_URL!);
        expect((await diagnostics.query(statsSql)).rows).toEqual([]);
        expect((await run("verify", roleEnv)).stdout).toContain("diagnostics views OK");
      } finally {
        await Promise.all([runtime.end(), diagnostics.end()]);
      }
    });
  }, 20_000);
});
