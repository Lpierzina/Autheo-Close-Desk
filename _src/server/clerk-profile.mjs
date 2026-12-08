import { ApiError } from "./api-http.mjs";

function timestamp(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? new Date(value) : null;
}

function optionalText(value, maxLength) {
  return typeof value === "string" && value.length <= maxLength && !value.includes("\0") ? value.trim() || null : null;
}

// Only this projection of Clerk's Backend API User is persisted. Never read
// browser-supplied identity fields, Clerk metadata, or secondary addresses.
export function projectClerkUser(user, clerkId) {
  const createdAt = timestamp(user?.created_at);
  const updatedAt = timestamp(user?.updated_at);
  if (user?.id !== clerkId || !createdAt || !updatedAt || !Array.isArray(user.email_addresses)) {
    throw new ApiError(503, "identity_unavailable");
  }
  const primary = typeof user.primary_email_address_id === "string" &&
    user.email_addresses.find((address) => address?.id === user.primary_email_address_id);
  const email = optionalText(primary?.email_address, 320);
  return {
    clerkId,
    email,
    emailVerified: Boolean(email && primary.verification?.status === "verified"),
    firstName: optionalText(user.first_name, 256),
    lastName: optionalText(user.last_name, 256),
    status: user.banned || user.locked || user.deprovisioned ? "disabled" : "active",
    createdAt,
    updatedAt,
    lastSignInAt: timestamp(user.last_sign_in_at),
  };
}

export function createClerkProfileReader(secretKey, fetchIdentity = fetch) {
  const pending = new Map();
  async function load(clerkId) {
    try {
      // The Clerk SDK's User API does not expose a per-request abort signal.
      const response = await fetchIdentity(`https://api.clerk.com/v1/users/${encodeURIComponent(clerkId)}`, {
        headers: { Authorization: `Bearer ${secretKey}`, Accept: "application/json" },
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error("Clerk profile request failed");
      return projectClerkUser(await response.json(), clerkId);
    } catch {
      throw new ApiError(503, "identity_unavailable");
    }
  }
  return (clerkId) => {
    // Collapse concurrent requests from initial page hydration without caching
    // deactivation/verification state across requests.
    if (!pending.has(clerkId)) {
      if (pending.size >= 64) throw new ApiError(503, "identity_unavailable");
      pending.set(clerkId, load(clerkId).finally(() => pending.delete(clerkId)));
    }
    return pending.get(clerkId);
  };
}
