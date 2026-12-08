import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createPool } from "../server/db.mjs";

const migrationDir = new URL("../migrations/", import.meta.url);
// Reserved for Close Desk migrations; advisory locks are scoped to this database.
const lockIds = [1129071699, 1146309453];
const reportingViews = ["account_summary", "registrations_daily", "subscription_summary"];
const expectedConstraints = {
  schema_migrations: { schema_migrations_pkey: "p" },
  users: {
    users_pkey: "p", users_clerk_user_id_key: "u", users_account_status_check: "c",
    users_verified_email_check: "c", users_app_auth_order_check: "c",
  },
  subscriptions: {
    subscriptions_pkey: "p", subscriptions_user_id_fkey: "f", subscriptions_user_id_key: "u",
    subscriptions_billing_provider_customer_id_key: "u", subscriptions_billing_provider_subscription_id_key: "u",
  },
  entitlements: { entitlements_user_id_fkey: "f", entitlements_user_id_feature_identifier_key: "u" },
  user_preferences: {
    user_preferences_pkey: "p", user_preferences_user_id_fkey: "f", user_preferences_marketing_consent_check: "c",
    user_preferences_company_name_check: "c", user_preferences_job_title_check: "c", user_preferences_account_type_check: "c",
  },
  webhook_events: { webhook_events_pkey: "p" },
  audit_events: { audit_events_user_id_fkey: "f" },
};
const extraColumns = {
  schema_migrations: ["name", "checksum", "applied_at"],
  user_preferences: ["created_at", "marketing_consent", "marketing_consented_at", "marketing_withdrawn_at", "marketing_policy_version"],
  webhook_events: ["received_at"],
  audit_events: ["created_at", "metadata"],
  subscriptions: ["id", "created_at"],
};
const runtimeAccess = {
  users: {
    SELECT: "id clerk_user_id account_status created_at updated_at primary_email email_verified first_name last_name clerk_created_at clerk_updated_at clerk_last_sign_in_at profile_synced_at first_app_auth_at last_app_auth_at last_activity_at clerk_deleted_at",
    INSERT: "clerk_user_id account_status clerk_deleted_at",
    UPDATE: "account_status updated_at primary_email email_verified first_name last_name clerk_created_at clerk_updated_at clerk_last_sign_in_at profile_synced_at first_app_auth_at last_app_auth_at last_activity_at clerk_deleted_at",
  },
  subscriptions: {
    DELETE: true,
    SELECT: "id user_id billing_provider_customer_id billing_provider_subscription_id plan_identifier subscription_status current_billing_period_end cancel_at_period_end created_at updated_at activated_at current_billing_period_start",
    INSERT: "user_id billing_provider_customer_id plan_identifier subscription_status",
    UPDATE: "billing_provider_subscription_id subscription_status current_billing_period_end cancel_at_period_end updated_at activated_at current_billing_period_start",
  },
  entitlements: {
    DELETE: true,
    SELECT: "user_id plan_identifier feature_identifier feature_limit entitlement_status valid_from valid_until",
    INSERT: "user_id plan_identifier feature_identifier feature_limit entitlement_status valid_until",
    UPDATE: "plan_identifier feature_limit entitlement_status valid_until updated_at",
  },
  user_preferences: {
    DELETE: true,
    SELECT: "user_id preferences company_name job_title account_type tokenization_inquiry_at",
    INSERT: "user_id preferences company_name job_title account_type tokenization_inquiry_at",
    UPDATE: "preferences company_name job_title account_type tokenization_inquiry_at updated_at",
  },
  webhook_events: {
    SELECT: "provider external_event_id processing_status",
    INSERT: "provider external_event_id event_type processing_status",
    UPDATE: "processing_status processed_at",
  },
  audit_events: { SELECT: "user_id event_type", INSERT: "user_id event_category event_type", UPDATE: "user_id" },
};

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
    await client.query("SET LOCAL search_path TO pg_catalog");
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

async function verifyRole(client, role) {
  const { rows: [result] } = await client.query(`
    SELECT current_user = $1 AND session_user = $1
      AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT has_database_privilege(current_database(), 'CREATE, TEMPORARY')
      AND NOT EXISTS (
        SELECT FROM pg_roles AS other WHERE other.oid <> r.oid AND pg_has_role(r.oid, other.oid, 'MEMBER')
      ) AS isolated
    FROM pg_roles AS r WHERE r.rolname = current_user
  `, [role]);
  if (!result.isolated) {
    throw new MigrationError(`Use the unprivileged ${role} login with no inherited roles, database CREATE or TEMP access.`);
  }
}

async function verifyAccess(client, expected, scope) {
  // Inspect *effective* grants, including database/schema ownership, PUBLIC
  // and column privileges (pg_stats can reveal values of any readable column).
  const { rows: schemas } = await client.query(`
    SELECT nspname, has_schema_privilege(oid, 'USAGE') AS usage, has_schema_privilege(oid, 'CREATE') AS create
    FROM pg_namespace WHERE nspname IN ('public', 'close_desk_diagnostics')
  `);
  if (schemas.length !== 2 || schemas.some((row) => row.create || row.usage !== (row.nspname === scope))) {
    throw new MigrationError(`Incorrect schema access for ${scope}. Apply the Close Desk bootstrap and grants SQL.`);
  }
  const { rows } = await client.query(`
    SELECT n.nspname AS schema, c.relname AS relation, c.relkind AS kind,
           has_table_privilege(c.oid, p.name) AS whole,
           ARRAY(SELECT a.attname::text FROM pg_attribute AS a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   AND CASE WHEN p.name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                            THEN has_column_privilege(c.oid, a.attnum, p.name) ELSE false END) AS columns,
           p.name AS privilege
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(name)
    WHERE n.nspname IN ('public', 'close_desk_diagnostics')
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  `);
  const found = new Set();
  for (const { schema, relation, kind, privilege, whole, columns } of rows) {
    const granted = schema === scope && Object.hasOwn(expected, relation) ? expected[relation] : undefined;
    if (granted && kind === (scope === "public" ? "r" : "v")) found.add(relation);
    const wanted = granted?.[privilege];
    if (whole !== (wanted === true) ||
        (!whole && columns.sort().join(" ") !== (typeof wanted === "string" ? wanted.split(" ").sort().join(" ") : ""))) {
      throw new MigrationError(`Unexpected ${privilege} access for a relation; apply the Close Desk grants SQL.`);
    }
  }
  if (found.size !== Object.keys(expected).length) {
    throw new MigrationError(`Required relations are missing from ${scope}. Apply the Close Desk migrations.`);
  }
}

async function verify(runtimePool, diagnosticsPool) {
  await readOnly(runtimePool, async (client) => {
    await verifyRole(client, "close_desk_runtime");
    await verifyAccess(client, runtimeAccess, "public");
    await verifySchema(client);
  });
  await readOnly(diagnosticsPool, async (client) => {
    await verifyRole(client, "close_desk_diagnostics");
    await verifyAccess(client, Object.fromEntries(reportingViews.map((view) => [view, { SELECT: true }])),
      "close_desk_diagnostics");
    const { rows: [stats] } = await client.query(`
      SELECT has_any_column_privilege('pg_catalog.pg_statistic', 'SELECT')
        OR has_any_column_privilege('pg_catalog.pg_statistic_ext_data', 'SELECT')
        OR EXISTS (
        SELECT FROM pg_stats WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
      ) AS visible
    `);
    if (stats.visible) throw new MigrationError("The diagnostics login can see non-system column statistics.");
    for (const view of reportingViews) await client.query(`SELECT * FROM close_desk_diagnostics.${view} LIMIT 0`);
  });
}

async function verifySchema(client) {
  // Use catalogs rather than granting the runtime login access to the ledger
  // or to columns it does not normally need to read.
  const { rows: relations } = await client.query(`
    SELECT c.relname AS relation, c.relkind AS kind,
           ARRAY(SELECT a.attname::text FROM pg_attribute a
                 WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'f', 'm')
  `);
  if (relations.length !== Object.keys(expectedConstraints).length ||
      relations.some((row) => row.kind !== "r" || !Object.hasOwn(expectedConstraints, row.relation))) {
    throw new MigrationError("Public schema does not match the Close Desk application table allowlist.");
  }
  for (const { relation, columns } of relations) {
    const expected = new Set(extraColumns[relation] ?? []);
    for (const grant of Object.values(runtimeAccess[relation] ?? {})) {
      if (typeof grant === "string") for (const name of grant.split(" ")) expected.add(name);
    }
    if ([...expected].some((column) => !columns.includes(column))) {
      throw new MigrationError("Required account columns are missing.");
    }
  }
  const { rows: constraints } = await client.query(`
    SELECT c.relname AS relation, k.conname AS name, k.contype AS type
      FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND k.convalidated
  `);
  const actual = new Set(constraints.map(({ relation, name, type }) => `${relation}:${name}:${type}`));
  if (Object.entries(expectedConstraints).some(([relation, entries]) =>
    Object.entries(entries).some(([name, type]) => !actual.has(`${relation}:${name}:${type}`)))) {
    throw new MigrationError("Required account constraints are missing or invalid.");
  }
  const { rows: indexes } = await client.query(`
    SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND i.indisvalid AND i.indisready
  `);
  if (["audit_events_user_created_at_idx", "users_active_activity_idx", "users_registration_idx"].some(
    (name) => !indexes.some((index) => index.name === name),
  )) throw new MigrationError("Required account indexes are missing or invalid.");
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

function requiredConnection(env, name) {
  if (!env[name]?.trim()) throw new MigrationError(`Set ${name} for this command.`);
  return env[name];
}

async function main(command, env) {
  const isMigrationCommand = command === "status" || command === "migrate";
  const url = requiredConnection(env, isMigrationCommand ? "DATABASE_MIGRATION_URL" : "DATABASE_URL");
  const diagnosticsUrl = command === "verify" ? requiredConnection(env, "DATABASE_DIAGNOSTICS_URL") : null;
  const verificationMigrationUrl = command === "verify" ? requiredConnection(env, "DATABASE_MIGRATION_URL") : null;
  const migrations = isMigrationCommand || verificationMigrationUrl ? await loadMigrations() : [];
  const pool = createPool(env, url);
  let diagnosticsPool;
  let migrationPool;
  try {
    if (command === "check") {
      await readOnly(pool, (client) => client.query("SELECT 1"));
      console.log("PostgreSQL connection OK (read-only check).");
    } else if (command === "status") {
      const applied = await readOnly(pool, async (client) =>
        (await ledgerExists(client)) ? validateHistory(client, migrations) : 0);
      migrations.forEach(({ name }, i) => console.log(`${i < applied ? "applied" : "pending"} ${name}`));
    } else if (command === "verify") {
      diagnosticsPool = createPool(env, diagnosticsUrl);
      migrationPool = createPool(env, verificationMigrationUrl);
      await readOnly(migrationPool, async (client) => {
        if (!(await ledgerExists(client)) || await validateHistory(client, migrations) !== migrations.length) {
          throw new MigrationError("Close Desk migrations are pending.");
        }
      });
      await verify(pool, diagnosticsPool);
      console.log("Close Desk runtime grants and diagnostics views OK; schema and migration history match (read-only verification).");
    } else {
      const applied = await migrate(pool, migrations);
      if (!applied.length) console.log("No pending migrations.");
      applied.forEach(({ name }) => console.log(`applied ${name}`));
    }
  } finally {
    await Promise.all([pool.end(), diagnosticsPool?.end(), migrationPool?.end()]);
  }
}

const command = process.argv[2];
if (process.argv.length !== 3 || !["check", "status", "migrate", "verify"].includes(command)) {
  console.error("Usage: node scripts/db.mjs <check|status|migrate|verify>");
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
