"use client";

import Link from "next/link";
import { useAccount } from "@/account/provider";
import { DealDashboard } from "./deal-dashboard";

export function DealsPage() {
  const account = useAccount();
  if (account.professional && account.accountId) return <DealDashboard accountId={account.accountId} dealLimit={account.dealLimit} />;

  const description = {
    loading: "Checking access…",
    error: "We couldn’t verify your access. Your encrypted records are still on this device.",
    unavailable: "The Professional vault is not available on this deployment.",
    "signed-out": "Sign in with a Professional account to open your encrypted vault.",
    "signed-in": "A verified Professional subscription is required to manage multiple deals and save progress.",
  }[account.status];

  return (
    <main className="mx-auto max-w-[920px] px-4 py-10 sm:px-6">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-accent-strong">Professional</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-heading">My Deals</h1>
      <div className="mt-6 space-y-3 rounded-lg border border-line bg-surface p-5">
        <p role="status" className="text-sm text-ink-2">{description}</p>
        <p className="text-sm text-ink-2">Your vault is local to this browser. Sign-in does not synchronize private deal records between computers.</p>
        <div className="flex flex-wrap gap-4 text-sm font-medium text-accent-strong">
          <Link prefetch={false} href="/account/" className="underline underline-offset-2">Account and billing</Link>
          <Link prefetch={false} href="/reconcile/" className="underline underline-offset-2">Open the Free workspace</Link>
        </div>
      </div>
    </main>
  );
}
