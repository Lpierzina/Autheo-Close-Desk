"use client";

import type { Clerk } from "@clerk/clerk-js/no-rhc";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

interface PublicConfig {
  clerkPublishableKey: string | null;
  professionalEnabled: boolean;
  billingEnabled: boolean;
}

interface Entitlements {
  professional: boolean;
  dealLimit: number;
  validUntil: string | null;
}

type Status = "loading" | "unavailable" | "signed-out" | "signed-in" | "error";
type ReadPath = "/api/subscription" | "/api/me" | "/api/entitlements" | "/api/preferences";
type MutationPath = "/api/billing/checkout" | "/api/billing/portal" | "/api/me/preferences";
type AccountTheme = "light" | "dark" | "system";

export const accountTypes = {
  real_estate_sponsor: "Real estate sponsor",
  investor_operations: "Investor operations",
  fund_administrator: "Fund administrator",
  capital_partner: "Capital partner",
  asset_manager: "Asset manager",
  other: "Other",
} as const;

export type AccountType = keyof typeof accountTypes;
export type BusinessProfile = {
  companyName: string | null;
  jobTitle: string | null;
  accountType: AccountType | null;
};
type PreferencePatch = Partial<BusinessProfile & { theme: AccountTheme; tokenizationInquiry: boolean }>;

interface AccountContext {
  status: Status;
  accountId: string | null;
  billingEnabled: boolean;
  professional: boolean;
  dealLimit: number;
  refresh: () => void;
  signIn: () => Promise<unknown>;
  signUp: () => Promise<unknown>;
  signOut: () => Promise<unknown>;
  manage: () => Promise<unknown>;
  read: (path: ReadPath) => Promise<unknown>;
  billing: (action: "checkout" | "portal") => Promise<void>;
  savePreferences: (preferences: PreferencePatch) => Promise<unknown>;
}

const Account = createContext<AccountContext | null>(null);
const noAccess: Entitlements = { professional: false, dealLimit: 0, validUntil: null };
const verificationInterval = 60_000;

function entitlementFrom(value: unknown): Entitlements {
  if (!value || typeof value !== "object") return noAccess;
  const { professional, dealLimit, validUntil } = value as Partial<Entitlements>;
  if (professional !== true || !Number.isInteger(dealLimit) || !dealLimit || dealLimit < 1 ||
      typeof validUntil !== "string" || !(Date.parse(validUntil) > Date.now())) return noAccess;
  return { professional: true, dealLimit: Math.min(10, dealLimit), validUntil };
}

// Keep the identity SDK and all outgoing requests at the account boundary. Never pass it
// a workspace session, deal identifier, file name, logo, error from a deal, or return URL.
async function request(clerk: Clerk, path: ReadPath | MutationPath, method = "GET", preferences?: PreferencePatch): Promise<unknown> {
  const session = clerk.session;
  const token = await session?.getToken();
  if (!token || session?.id !== clerk.session?.id || session?.user.id !== clerk.session?.user.id) {
    throw new Error("Please sign in again.");
  }
  const response = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(preferences ? { "Content-Type": "application/json" } : {}) },
    body: preferences ? JSON.stringify(preferences) : undefined,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error("The account service could not complete this request. Please try again.");
  return response.json();
}

let initialization: Promise<{ clerk: Clerk; config: PublicConfig } | null> | undefined;
function initialize() {
  return initialization ??= (async () => {
    try {
      const response = await fetch("/api/config", { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8_000) });
      // Static-only hosts either return 404 or serve the HTML homepage as a successful fallback.
      if (response.status === 404 ||
          (response.ok && /^text\/html(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))) return null;
      if (!response.ok) throw new Error("Could not load account configuration.");
      const config: PublicConfig = await response.json();
      if (config?.professionalEnabled === false) return null;
      if (config?.professionalEnabled !== true || typeof config.billingEnabled !== "boolean" ||
          typeof config.clerkPublishableKey !== "string" || !config.clerkPublishableKey) {
        throw new Error("Invalid account configuration.");
      }
      const { Clerk } = await import("@clerk/clerk-js/no-rhc");
      const clerk = new Clerk(config.clerkPublishableKey);
      const returnUrl = `${window.location.origin}/account/`;
      await clerk.load({
        telemetry: false,
        allowedRedirectOrigins: [window.location.origin],
        allowedRedirectProtocols: [window.location.protocol.replace(":", "")],
        signInForceRedirectUrl: returnUrl,
        signUpForceRedirectUrl: returnUrl,
        afterSignOutUrl: returnUrl,
      });
      return { clerk, config };
    } catch (error) {
      initialization = undefined;
      throw error;
    }
  })();
}

export function AccountProvider({ children, onSignOut }: { children: ReactNode; onSignOut: () => void }) {
  const clerk = useRef<Clerk | null>(null);
  const identity = useRef<string | null>(null);
  const version = useRef(0);
  const signingOut = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Status>("loading");
  const [accountId, setAccountId] = useState<string | null>(null);
  const [billingEnabled, setBillingEnabled] = useState(false);
  const [access, setAccess] = useState(noAccess);
  const invalidate = useCallback(() => { ++version.current; }, []);

  const verify = useCallback(async () => {
    const sdk = clerk.current;
    if (!sdk || signingOut.current) return;
    const id = sdk.session?.user.id ?? null;
    const ticket = ++version.current;
    if (identity.current !== id) {
      if (identity.current) onSignOut();
      identity.current = id;
      setAccountId(id);
      setAccess(noAccess);
      if (id) setStatus("loading");
    }
    if (!id) {
      setStatus("signed-out");
      return;
    }
    try {
      const result = await request(sdk, "/api/entitlements");
      if (ticket !== version.current) return;
      setAccess(entitlementFrom(result));
      setStatus("signed-in");
    } catch {
      if (ticket !== version.current) return;
      setAccess(noAccess);
      setStatus("error");
    }
  }, [onSignOut]);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    void initialize().then((result) => {
      if (!active) return;
      if (!result) {
        setStatus("unavailable");
        return;
      }
      clerk.current = result.clerk;
      setBillingEnabled(result.config.billingEnabled === true);
      unsubscribe = result.clerk.addListener((resources) => {
        if ((resources.session?.user.id ?? null) !== identity.current) void verify();
      }, { skipInitialEmit: true });
      void verify();
    }).catch(() => { if (active) setStatus("error"); });
    const onVisible = () => { if (!document.hidden) void verify(); };
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(() => { if (!document.hidden) void verify(); }, verificationInterval);
    return () => {
      active = false;
      invalidate();
      unsubscribe?.();
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [verify, attempt, invalidate]);

  useEffect(() => {
    if (!access.validUntil) return;
    const expires = Date.parse(access.validUntil);
    let timer: number;
    const check = () => {
      const remaining = expires - Date.now();
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 2_147_483_647));
      else {
        setAccess(noAccess);
        void verify();
      }
    };
    check();
    return () => window.clearTimeout(timer);
  }, [access.validUntil, verify]);

  function sdk() {
    if (!clerk.current) throw new Error("Sign in is unavailable.");
    return clerk.current;
  }

  const read = useCallback((path: ReadPath) => {
    if (!clerk.current) return Promise.reject(new Error("Sign in is unavailable."));
    return request(clerk.current, path);
  }, []);

  return <Account.Provider value={{
    status, accountId, billingEnabled,
    professional: status === "signed-in" && access.professional,
    dealLimit: access.dealLimit,
    refresh: () => {
      if (clerk.current) {
        signingOut.current = false;
        void verify();
      } else {
        initialization = undefined;
        setAttempt((n) => n + 1);
      }
    },
    signIn: async () => sdk().redirectToSignIn({ redirectUrl: `${window.location.origin}/account/` }),
    signUp: async () => sdk().redirectToSignUp({ redirectUrl: `${window.location.origin}/account/` }),
    manage: async () => sdk().redirectToUserProfile(),
    signOut: async () => {
      signingOut.current = true;
      ++version.current;
      identity.current = null;
      onSignOut();
      setAccountId(null);
      setAccess(noAccess);
      setStatus("signed-out");
      try {
        await sdk().signOut({ redirectUrl: `${window.location.origin}/account/` });
        signingOut.current = false;
      } catch {
        // Keep the vault locked and do not silently re-enable it after a failed sign-out.
        setAccountId(clerk.current?.session?.user.id ?? null);
        setStatus("error");
      }
    },
    read,
    savePreferences: (preferences) => {
      // Intentionally construct the body from only the supported account preference fields.
      const { companyName, jobTitle, accountType, theme, tokenizationInquiry } = preferences;
      return request(sdk(), "/api/me/preferences", "PATCH", { companyName, jobTitle, accountType, theme, tokenizationInquiry });
    },
    billing: async (action) => {
      const result = await request(sdk(), action === "checkout" ? "/api/billing/checkout" : "/api/billing/portal", "POST");
      const url = new URL((result as { url?: string })?.url ?? "");
      if (url.protocol !== "https:" || url.username || url.password ||
          url.hostname !== (action === "checkout" ? "checkout.stripe.com" : "billing.stripe.com")) {
        throw new Error("The billing service returned an unexpected destination.");
      }
      window.location.assign(url.href);
    },
  }}>{children}</Account.Provider>;
}

export function useAccount() {
  const context = useContext(Account);
  if (!context) throw new Error("AccountProvider is required.");
  return context;
}
