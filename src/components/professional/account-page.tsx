"use client";

import Link from "next/link";
import { useState } from "react";
import { useAccount } from "@/account/provider";
import { Button, Callout } from "@/components/ui";
import { getThemeChoice, setThemeChoice } from "@/theme/preference";

const subscriptionLabels: Record<string, string> = {
  active: "Active", canceled: "Cancelled", past_due: "Payment past due",
  unpaid: "Unpaid", incomplete: "Payment pending", incomplete_expired: "Checkout expired",
  paused: "Paused", trialing: "Trial", none: "No subscription",
};

export function AccountPage() {
  const account = useAccount();
  return <AccountSettings key={account.accountId ?? "guest"} />;
}

function AccountSettings() {
  const account = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState("");
  const [subscription, setSubscription] = useState<{ status?: string; cancelAtPeriodEnd?: boolean; currentPeriodEnd?: string } | null>(null);

  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    setError(false);
    setNotice("");
    try { await action(); } catch { setError(true); } finally { setBusy(false); }
  }

  return (
    <main className="mx-auto max-w-[920px] px-4 py-10 sm:px-6">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-accent-strong">Autheo Close Desk</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-heading">Account settings</h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed text-ink-2">Your account is separate from your private deal records. Signing in on another device does not sync deals.</p>
      <div className="mt-6 grid gap-4 md:grid-cols-2">
        <section className="space-y-4 rounded-lg border border-line bg-surface p-5" aria-labelledby="account-heading">
          <h2 id="account-heading" className="font-semibold text-heading">Close Desk account</h2>
          {account.status === "loading" && <p role="status" className="text-sm text-ink-2">Checking account availability…</p>}
          {account.status === "unavailable" && <p className="text-sm text-ink-2">Sign-in is not available on this deployment. You can still use the Free workspace without an account.</p>}
          {account.status === "error" && <>
            <p role="alert" className="text-sm text-ink-2">The account service is temporarily unavailable. The Free workspace is still available.</p>
            <Button onClick={account.refresh}>Retry</Button>
            {account.accountId && <Button disabled={busy} onClick={() => void perform(account.signOut)}>Sign out</Button>}
          </>}
          {account.status === "signed-out" && <>
            <p className="text-sm text-ink-2">Sign in or create an account to subscribe. Password recovery, email verification, and security settings are handled by Clerk.</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" disabled={busy} onClick={() => void perform(account.signIn)}>Sign in</Button>
              <Button disabled={busy} onClick={() => void perform(account.signUp)}>Create account</Button>
            </div>
          </>}
          {account.status === "signed-in" && <>
            <p className="text-sm text-ink-2">Signed in · {account.professional ? "Professional" : "Free"}</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={() => void perform(account.manage)}>Manage profile and security</Button>
              <Button disabled={busy} onClick={() => void perform(async () => { setSubscription(null); await account.signOut(); })}>Sign out</Button>
            </div>
          </>}
        </section>
        <section id="billing" className="space-y-4 rounded-lg border border-line bg-surface p-5" aria-labelledby="billing-heading">
          <h2 id="billing-heading" className="font-semibold text-heading">Billing</h2>
          <p className="text-sm text-ink-2">Professional is $99 USD per month. Stripe handles payments and billing details.</p>
          {account.status !== "signed-in" && <p className="text-sm text-ink-2">Sign in to subscribe or manage your subscription.</p>}
          {account.status === "signed-in" && <>
            <div className="flex flex-wrap gap-2">
              {account.billingEnabled && !account.professional && <Button variant="primary" disabled={busy} onClick={() => void perform(() => account.billing("checkout"))}>Subscribe to Professional</Button>}
              {account.billingEnabled && <Button disabled={busy} onClick={() => void perform(() => account.billing("portal"))}>Open billing portal</Button>}
              <Button disabled={busy} onClick={() => void perform(async () => {
                const result = await account.read("/api/subscription");
                const value = typeof result === "object" && result !== null && "subscription" in result ? result.subscription : result;
                setSubscription((value || { status: "none" }) as NonNullable<typeof subscription>);
                account.refresh();
              })}>Check subscription status</Button>
            </div>
            <p className="text-xs text-ink-3">After Checkout, activation may take a moment while Stripe confirms your subscription.</p>
            {subscription && <p role="status" className="text-sm text-ink-2">
              {subscription.status ? subscriptionLabels[subscription.status] ?? "Not active" : "No subscription"}
              {subscription.cancelAtPeriodEnd ? " · Cancels at period end" : ""}
              {subscription.currentPeriodEnd && Number.isFinite(Date.parse(subscription.currentPeriodEnd))
                ? ` · Period ends ${new Date(subscription.currentPeriodEnd).toLocaleDateString()}` : ""}
            </p>}
          </>}
          {!account.billingEnabled && account.status === "signed-in" && <p className="text-sm text-ink-2">Online billing is not available right now.</p>}
        </section>
      </div>
      {account.status === "signed-in" && (
        <section className="mt-4 space-y-3 rounded-lg border border-line bg-surface p-5" aria-labelledby="pref-heading">
          <h2 id="pref-heading" className="font-semibold text-heading">Account theme preference</h2>
          <p className="text-sm text-ink-2">Save this browser’s theme to your account, or apply the saved theme here. This shares only your Light, Dark or System choice.</p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => void perform(async () => {
              await account.saveTheme(getThemeChoice());
              setNotice("Theme saved to your account.");
            })}>Save current theme to account</Button>
            <Button disabled={busy} onClick={() => void perform(async () => {
              const { theme } = await account.read("/api/preferences") as { theme?: unknown };
              if (theme !== "light" && theme !== "dark" && theme !== "system") throw new Error("Invalid theme");
              setThemeChoice(theme);
              setNotice("Account theme applied on this device.");
            })}>Apply saved account theme</Button>
          </div>
          {notice && <p role="status" className="text-sm text-ink-2">{notice}</p>}
        </section>
      )}
      {error && <div role="alert" className="mt-4"><Callout tone="warn" title="Could not complete the request">Please try again. If you have not subscribed yet, start with Checkout.</Callout></div>}
      <p className="mt-6 flex flex-wrap gap-5 text-sm font-medium text-accent-strong">
        <Link prefetch={false} href="/deals/" className="underline underline-offset-2">My Deals</Link>
        <Link prefetch={false} href="/reconcile/" className="underline underline-offset-2">Open the Free workspace</Link>
        <Link prefetch={false} href="/#privacy" className="underline underline-offset-2">Privacy and security</Link>
      </p>
    </main>
  );
}
