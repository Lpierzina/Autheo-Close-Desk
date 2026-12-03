import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createPool } from "../server/db.mjs";

const migrationDir = new URL("../migrations/", import.meta.url);
// Reserved for Close Desk migrations; advisory locks are scoped to this database.
const lockIds = [1129071699, 1146309453];

class MigrationError extends Error {}

async function loadMigrations() {
  const files = (await readdir(migrationDir)).filter((name) => /\.sql$/i.test(name)).sort();
  const versions = new Set();
  if (!files.length) throw new MigrationError("No migration files were found.");
  return Promise.all(files.map(async (name) => {
    if (!/^\d{4}_[a-z0-9_]+\.sql$/.test(name) || versions.has(name.slice(0, 4))) {
      throw new MigrationError("Use unique migration versions and filenames like 0001_description.sql.");
    }
    versions.add(name.slice(0, 4));
    const bytes = await readFile(new URL(name, migrationDir));
    return { name, sql: bytes.toString("utf8"), checksum: createHash("sha256").update(bytes).digest("hex") };
  }));
}

async function transaction(pool, begin, operation) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(begin);
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

function readOnly(pool, operation) {
  return transaction(pool, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", async (client) => {
    await client.query("SET LOCAL statement_timeout = '10s'");
    return operation(client);
  });
}

async function ledgerExists(client) {
  const { rows } = await client.query("SELECT pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL AS present");
  return rows[0].present;
}

async function validateHistory(client, migrations) {
  const { rows } = await client.query("SELECT name, checksum FROM public.schema_migrations ORDER BY name COLLATE \"C\"");
  if (rows.some((row, i) => row.name !== migrations[i]?.name)) {
    throw new MigrationError("The database migration history does not match the repository order.");
  }
  for (const [i, row] of rows.entries()) {
    if (row.checksum !== migrations[i].checksum) {
      throw new MigrationError(`Checksum mismatch for ${migrations[i].name}. Restore the applied file; do not edit the ledger.`);
    }
  }
  return rows.length;
}

async function migrate(pool, migrations) {
  // READ COMMITTED is intentional: a waiter must see the previous migrator's
  // ledger after acquiring the lock (a pre-lock snapshot could be stale).
  return transaction(pool, "BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE", async (client) => {
    await client.query("SET LOCAL lock_timeout = '30s'");
    // pg_catalog is searched implicitly before public; unqualified DDL still targets public.
    await client.query("SET LOCAL search_path TO public");
    await client.query("SELECT pg_catalog.pg_advisory_xact_lock($1::integer, $2::integer)", lockIds);
    if (!(await ledgerExists(client))) {
      await client.query(`
        CREATE TABLE public.schema_migrations (
          name text PRIMARY KEY,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);
    }
    const pending = migrations.slice(await validateHistory(client, migrations));
    for (const { name, sql, checksum } of pending) {
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
      } catch (error) {
        throw new MigrationError(`${name} failed (${safeReason(error)}). The migration batch was not committed.`);
      }
    }
    return pending;
  });
}

function safeReason(error) {
  // Never print raw driver messages, SQL, connection strings or stack traces.
  switch (error?.code) {
    case "42501": return "insufficient database privileges";
    case "28000":
    case "28P01": return "authentication failed";
    case "3D000": return "database not found";
    case "55P03": return "database lock timed out";
    case "ETIMEDOUT":
    case "ECONNREFUSED":
    case "ENOTFOUND": return "database host could not be reached";
    case "ERR_TLS_CERT_ALTNAME_INVALID":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "CERT_HAS_EXPIRED": return "database TLS certificate verification failed";
    default: return /^[0-9A-Z]{5}$/.test(error?.code ?? "") ? `error code ${error.code}` : "database or migration file error";
  }
}

async function main(command, env) {
  const migrations = command === "check" ? [] : await loadMigrations();
  const url = command === "check" ? env.DATABASE_URL : env.DATABASE_MIGRATION_URL || env.DATABASE_URL;
  const pool = createPool(env, url);
  try {
    if (command === "check") {
      await readOnly(pool, (client) => client.query("SELECT 1"));
      console.log("PostgreSQL connection OK (read-only check).");
    } else if (command === "status") {
      const applied = await readOnly(pool, async (client) =>
        (await ledgerExists(client)) ? validateHistory(client, migrations) : 0);
      migrations.forEach(({ name }, i) => console.log(`${i < applied ? "applied" : "pending"} ${name}`));
    } else {
      const applied = await migrate(pool, migrations);
      if (!applied.length) console.log("No pending migrations.");
      applied.forEach(({ name }) => console.log(`applied ${name}`));
    }
  } finally {
    await pool.end();
  }
}

const command = process.argv[2];
if (process.argv.length !== 3 || !["check", "status", "migrate"].includes(command)) {
  console.error("Usage: node scripts/db.mjs <check|status|migrate>");
  process.exitCode = 1;
} else {
  try {
    await main(command, process.env);
  } catch (error) {
    const reason = error instanceof MigrationError || error?.code === "DB_CONFIG" ? error.message : safeReason(error);
    console.error(`db:${command}: ${reason}`);
    process.exitCode = 1;
  }
}
