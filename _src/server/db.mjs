import { checkServerIdentity } from "node:tls";
import pg from "pg";

const { Pool } = pg;

function configError(message) {
  return Object.assign(new Error(message), { code: "DB_CONFIG" });
}

function integerSetting(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw configError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

export function createPool(env = process.env, connectionString = env.DATABASE_URL, { queryTimeout } = {}) {
  if (!connectionString) throw configError("Set DATABASE_URL.");

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw configError("Use a valid PostgreSQL connection URL.");
  }
  if (!["postgresql:", "postgres:"].includes(url.protocol) || !url.hostname ||
      !url.username || url.pathname.length < 2 || url.hash) {
    throw configError("The PostgreSQL URL must specify a host, user, and database.");
  }

  // Pass discrete fields to pg so connection-string or libpq-style SSL options
  // cannot replace the verified TLS configuration.
  const supportedOptions = new Set(["sslmode", "application_name", "channel_binding"]);
  const seen = new Set();
  for (const key of url.searchParams.keys()) {
    if (!supportedOptions.has(key) || seen.has(key)) {
      throw configError("The PostgreSQL URL contains an unsupported or repeated connection option.");
    }
    seen.add(key);
  }

  const urlTls = url.searchParams.get("sslmode");
  const tlsMode = env.DATABASE_SSL_MODE || urlTls || "verify-full";
  if ((urlTls !== null && !["verify-full", "require", "disable"].includes(urlTls)) ||
      !["verify-full", "require", "disable"].includes(tlsMode)) {
    throw configError("PostgreSQL sslmode/DATABASE_SSL_MODE must be verify-full, require, or disable.");
  }
  if (tlsMode === "disable" && env.DATABASE_SSL_CA) {
    throw configError("DATABASE_SSL_CA cannot be used with disabled PostgreSQL TLS.");
  }

  const channelBinding = url.searchParams.get("channel_binding");
  if (channelBinding !== null && !["disable", "prefer"].includes(channelBinding)) {
    throw configError("PostgreSQL channel_binding must be disable or prefer; this client cannot enforce require.");
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : 5432;
  if (!port || /[% ,]/.test(host)) throw configError("Use a single PostgreSQL DNS hostname or IP address and a valid port.");
  let user, password, database;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw configError("The PostgreSQL URL contains invalid percent encoding.");
  }
  if ([user, password, database, url.searchParams.get("application_name") ?? ""].some((value) => value.includes("\0"))) {
    throw configError("The PostgreSQL URL contains a null character.");
  }

  const pool = new Pool({
    host,
    port,
    user,
    password: password || (() => ""),
    database,
    application_name: url.searchParams.get("application_name") || "autheo-close-desk",
    sslnegotiation: "postgres",
    ssl: tlsMode === "disable" ? false : {
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(host, certificate),
      ...(env.DATABASE_SSL_CA ? { ca: env.DATABASE_SSL_CA.replace(/\\n/g, "\n") } : {}),
    },
    enableChannelBinding: tlsMode !== "disable" && channelBinding !== "disable",
    max: integerSetting(env, "DATABASE_POOL_MAX", 5, 1, 100),
    connectionTimeoutMillis: integerSetting(env, "DATABASE_CONNECT_TIMEOUT_MS", 5000, 1, 60000),
    idleTimeoutMillis: 10000,
    keepAlive: true,
    ...(queryTimeout ? { query_timeout: queryTimeout } : {}),
  });
  // An idle client can error independently of any request. Do not exit the
  // server or log driver details (which may contain connection information).
  pool.on("error", () => console.error("An idle PostgreSQL connection failed."));
  return pool;
}
