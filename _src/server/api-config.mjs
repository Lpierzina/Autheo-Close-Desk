import { createPublicKey } from "node:crypto";

function flag(env, name) {
  const value = env[name];
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new Error(`${name} must be true or false`);
}

function required(env, name, pattern) {
  if (!pattern.test(env[name] ?? "")) throw new Error(`${name} is missing or invalid`);
  return env[name];
}

function origin(value, name, allowLocal = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an origin`);
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(allowLocal && loopback && url.protocol === "http:")) ||
    (value !== url.origin && value !== `${url.origin}/`)
  ) {
    throw new Error(`${name} must be an HTTPS origin (HTTP loopback is allowed only in development)`);
  }
  return url.origin;
}

export function readApiConfig(env) {
  const professionalEnabled = flag(env, "ENABLE_PROFESSIONAL");
  const billingEnabled = flag(env, "ENABLE_BILLING");
  const liveMode = flag(env, "STRIPE_LIVE_MODE");
  if (billingEnabled && !professionalEnabled) {
    throw new Error("ENABLE_BILLING requires ENABLE_PROFESSIONAL");
  }

  const config = {
    publicConfig: {
      professionalEnabled,
      billingEnabled,
      clerkPublishableKey: null,
      clerkFrontendOrigin: null,
    },
    liveMode,
  };
  if (professionalEnabled) {
    required(env, "DATABASE_URL", /^postgres(?:ql)?:\/\//);
    config.appOrigin = origin(env.APP_URL, "APP_URL", env.NODE_ENV !== "production");
    const publishableKey = required(env, "CLERK_PUBLISHABLE_KEY", /^pk_(?:test|live)_[A-Za-z0-9+/_=-]+$/);
    const clerkMode = publishableKey.split("_")[1];
    config.clerkSecretKey = required(env, "CLERK_SECRET_KEY", new RegExp(`^sk_${clerkMode}_[A-Za-z0-9_-]+$`));
    const host = Buffer.from(publishableKey.slice(8), "base64").toString("utf8");
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]*\$$/.test(host)) {
      throw new Error("CLERK_PUBLISHABLE_KEY is invalid");
    }
    const frontend = origin(`https://${host.slice(0, -1)}`, "Clerk Frontend API");
    config.clerkIssuer = origin(env.CLERK_ISSUER || frontend, "CLERK_ISSUER");
    if (config.clerkIssuer !== frontend) {
      throw new Error("CLERK_ISSUER must match the Frontend API in CLERK_PUBLISHABLE_KEY");
    }
    if (env.CLERK_JWT_KEY) {
      try {
        const key = env.CLERK_JWT_KEY.replace(/\\n/g, "\n");
        if (!key.startsWith("-----BEGIN PUBLIC KEY-----") || createPublicKey(key).asymmetricKeyType !== "rsa") {
          throw new Error("Expected an RSA public key");
        }
        config.clerkJwtKey = key;
      } catch {
        throw new Error("CLERK_JWT_KEY must be an RSA public key");
      }
    }
    config.publicConfig.clerkPublishableKey = publishableKey;
    config.publicConfig.clerkFrontendOrigin = frontend;
    if (!env.CLERK_WEBHOOK_SIGNING_SECRET && (env.NODE_ENV === "production" || billingEnabled)) {
      throw new Error("CLERK_WEBHOOK_SIGNING_SECRET is required for account deletion");
    }
    if (env.CLERK_WEBHOOK_SIGNING_SECRET) {
      config.clerkWebhookSecret = required(env, "CLERK_WEBHOOK_SIGNING_SECRET", /^whsec_[A-Za-z0-9+/_=-]+$/);
    }
  }
  if (billingEnabled) {
    const mode = liveMode ? "live" : "test";
    config.stripeSecretKey = required(env, "STRIPE_SECRET_KEY", new RegExp(`^(?:sk|rk)_${mode}_[A-Za-z0-9]+$`));
    config.stripePriceId = required(env, "STRIPE_PROFESSIONAL_PRICE_ID", /^price_[A-Za-z0-9]+$/);
    config.stripeWebhookSecret = required(env, "STRIPE_WEBHOOK_SECRET", /^whsec_[A-Za-z0-9]+$/);
  }
  return config;
}
