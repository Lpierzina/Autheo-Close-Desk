"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { accountTypes, useAccount, type AccountType, type BusinessProfile } from "@/account/provider";
import { TokenizationInquiry } from "@/components/professional/tokenization-inquiry";
import { Button, Callout, Field, inputClass, Pill } from "@/components/ui";
import { getThemeChoice, setThemeChoice } from "@/theme/preference";

const subscriptionLabels: Record<string, string> = {
  active: "Active", canceled: "Cancelled", past_due: "Payment past due",
  unpaid: "Unpaid", incomplete: "Payment pending", incomplete_expired: "Checkout expired",
  paused: "Paused", trialing: "Trial", none: "No subscription",
};

type Subscription = { status?: string | null; cancelAtPeriodEnd?: boolean; currentPeriodEnd?: string | null } | null;
type Identity = {
  primaryEmail?: string | null;
  emailVerified?: boolean;
  firstName?: string | null;
  lastName?: string | null;
  status?: string;
  accountStatus?: string;
  createdAt?: string | null;
};
type Resource<T> = { value: T } | { error: true } | null;

function useAccountResource<T>(path: "/api/me" | "/api/subscription", parse: (value: unknown) => T) {
  const { read } = useAccount();
  const [result, setResult] = useState<Resource<T>>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void read(path).then(parse).then(
      (value) => { if (active) setResult({ value }); },
      () => { if (active) setResult({ error: true }); },
    );
    return () => { active = false; };
  }, [path, parse, read, revision]);
  return {
    result,
    reload: (retain = false) => { if (!retain) setResult(null); setRevision((n) => n + 1); },
  };
}

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid account data");
  return value as Record<string, unknown>;
}

function parseIdentity(value: unknown) {
  const root = fields(value);
  const preferences = fields(root.preferences ?? {});
  return { person: root as Identity, profile: parsePreferences(preferences), inquired: preferences.tokenizationInquiry === true };
}

function parsePreferences(value: unknown): BusinessProfile {
  const { companyName, jobTitle, accountType } = fields(value);
  return {
    companyName: typeof companyName === "string" ? companyName : null,
    jobTitle: typeof jobTitle === "string" ? jobTitle : null,
    accountType: typeof accountType === "string" && Object.hasOwn(accountTypes, accountType) ? accountType as AccountType : null,
  };
}

function parseSubscription(value: unknown) {
  const root = fields(value);
  return ("subscription" in root ? root.subscription : root) as Subscription;
}

function displayDate(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toLocaleDateString();
}

export function AccountPage() {
  const account = useAccount();
  return <AccountSettings key={account.accountId ?? "guest"} />;
}

function AccountSettings() {
  const account = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    setError(false);
    try { await action(); } catch { setError(true); } finally { setBusy(false); }
  }

  return (
    <main className="mx-auto max-w-[920px] px-4 py-10 sm:px-6">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-accent-strong">Autheo Close Desk</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-heading">Account settings</h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed text-ink-2">Your Close Desk account is separate from your private deal records. Signing in on another device does not sync deals.</p>
      {account.status === "signed-in" ? <SignedInSettings /> : (
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          <section className={sectionClass} aria-labelledby="account-heading">
            <h2 id="account-heading" className="font-semibold text-heading">Close Desk account</h2>
            {account.status === "loading" && <p role="status" className="text-sm text-ink-2">Checking account availability…</p>}
            {account.status === "unavailable" && <p className="text-sm text-ink-2">Sign-in is not available on this deployment. You can still use the Free workspace without an account.</p>}
            {account.status === "error" && <>
              <p role="alert" className="text-sm text-ink-2">The account service is temporarily unavailable. The Free workspace is still available.</p>
              <Button onClick={account.refresh}>Retry</Button>
              {account.accountId && <Button disabled={busy} onClick={() => void perform(account.signOut)}>Sign out</Button>}
            </>}
            {account.status === "signed-out" && <>
              <p className="text-sm text-ink-2">Sign in or create an account to subscribe. Clerk handles identity, email verification, password recovery, and security settings.</p>
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" disabled={busy} onClick={() => void perform(account.signIn)}>Sign in</Button>
                <Button disabled={busy} onClick={() => void perform(account.signUp)}>Create account</Button>
              </div>
            </>}
          </section>
          <section id="billing" className={sectionClass} aria-labelledby="billing-heading">
            <h2 id="billing-heading" className="font-semibold text-heading">Billing</h2>
            <p className="text-sm text-ink-2">Professional is $99 USD per month. Stripe handles payments and billing details.</p>
            <p className="text-sm text-ink-2">Sign in to subscribe or manage your subscription.</p>
          </section>
        </div>
      )}
      {error && <Callout role="alert" tone="warn" className="mt-4" title="Could not complete the request">Please try again.</Callout>}
      <p className="mt-6 flex flex-wrap gap-5 text-sm font-medium text-accent-strong">
        <Link prefetch={false} href="/deals/" className="underline underline-offset-2">My Deals</Link>
        <Link prefetch={false} href="/reconcile/" className="underline underline-offset-2">Open the Free workspace</Link>
        <Link prefetch={false} href="/#privacy" className="underline underline-offset-2">Privacy and security</Link>
      </p>
    </main>
  );
}

const sectionClass = "space-y-4 rounded-lg border border-line bg-surface p-5";

function SignedInSettings() {
  const account = useAccount();
  const identity = useAccountResource("/api/me", parseIdentity);
  const subscription = useAccountResource("/api/subscription", parseSubscription);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const details = identity.result && "value" in identity.result ? identity.result.value : null;
  const person = details?.person;
  const name = [person?.firstName, person?.lastName].filter(Boolean).join(" ");
  const memberSince = displayDate(person?.createdAt);
  const accountStatus = person?.status ?? person?.accountStatus;
  const plan = subscription.result && "value" in subscription.result ? subscription.result.value : null;
  const periodEnd = displayDate(plan?.currentPeriodEnd);
  const canUseBilling = account.billingEnabled && person?.emailVerified === true;

  async function perform(action: () => Promise<unknown>, failure: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); } catch { setError(failure); } finally { setBusy(false); }
  }

  return (
    <div className="mt-6 grid items-start gap-4 md:grid-cols-2">
      <section className={sectionClass} aria-labelledby="account-heading">
        <h2 id="account-heading" className="font-semibold text-heading">Close Desk account</h2>
        {!identity.result && <p role="status" className="text-sm text-ink-2">Loading identity…</p>}
        {identity.result && "error" in identity.result && (
          <Callout role="alert" tone="warn" title="Could not load identity">
            <Button size="sm" onClick={() => identity.reload()}>Retry identity</Button>
          </Callout>
        )}
        {person && <dl className="space-y-2 break-words text-sm text-ink-2">
          {name && <IdentityField label="Name">{name}</IdentityField>}
          {person.primaryEmail && <IdentityField label="Email">
            {person.primaryEmail}
            {typeof person.emailVerified === "boolean" && <Pill className="ml-2" tone={person.emailVerified ? "ok" : "warn"}>
              {person.emailVerified ? "Verified" : "Not verified"}
            </Pill>}
          </IdentityField>}
          {accountStatus && <IdentityField label="Account status"><span className="capitalize">{accountStatus.replaceAll("_", " ")}</span></IdentityField>}
          {memberSince && <IdentityField label="Member since"><time dateTime={person.createdAt ?? undefined}>{memberSince}</time></IdentityField>}
        </dl>}
        <p className="text-sm text-ink-2">Manage your name, email verification, password, and security settings in Clerk.</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => void perform(account.manage, "Could not open Clerk profile and security.")}>Manage profile and security</Button>
          <Button disabled={busy} onClick={() => void perform(account.signOut, "Could not sign out.")}>Sign out</Button>
        </div>
      </section>
      <section id="billing" className={sectionClass} aria-labelledby="billing-heading">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="billing-heading" className="font-semibold text-heading">Subscription and features</h2>
          <Pill tone={account.professional ? "ok" : "neutral"}>{account.professional ? "Professional" : "Free"}</Pill>
        </div>
        {subscription.result && "error" in subscription.result
          ? <p role="alert" className="text-sm text-ink-2">Could not load subscription status.</p>
          : <p role="status" className="text-sm text-ink-2">
            {!subscription.result ? "Checking subscription…" : plan?.status ? subscriptionLabels[plan.status] ?? "Unknown subscription status" : "No subscription"}
            {plan?.cancelAtPeriodEnd ? " · Cancels at period end" : ""}
            {periodEnd ? ` · Period ends ${periodEnd}` : ""}
          </p>}
        <ul className="list-disc space-y-1 pl-5 text-sm text-ink-2">
          <li>CSV reconciliation, allocation review, and reviewed register and exceptions exports</li>
          {account.professional && <>
            <li>Up to {account.dealLimit} active {account.dealLimit === 1 ? "deal" : "deals"} on this device, with encrypted save, resume, backup and restore</li>
            <li>Branded PDF reports and tokenization readiness checks</li>
          </>}
          {!account.professional && <li>One active deal in the open tab</li>}
        </ul>
        <p className="text-sm text-ink-2">Professional is $99 USD per month. Stripe handles payments and billing details.</p>
        <div className="flex flex-wrap gap-2">
          {account.billingEnabled && !account.professional && <Button variant="primary" disabled={busy || !canUseBilling} onClick={() => void perform(() => account.billing("checkout"), "Could not open Checkout.")}>Subscribe to Professional</Button>}
          {account.billingEnabled && <Button disabled={busy || !canUseBilling} onClick={() => void perform(() => account.billing("portal"), "Could not open the billing portal.")}>Open billing portal</Button>}
          <Button disabled={busy || !subscription.result} onClick={() => {
            subscription.reload();
            identity.reload(true);
            account.refresh();
          }}>Check subscription status</Button>
        </div>
        <p className="text-xs text-ink-3">{!account.billingEnabled
          ? "Online billing is not available right now."
          : person?.emailVerified === false
            ? "Verify your email in Clerk before subscribing or opening the billing portal."
            : "After Checkout, activation may take a moment while Stripe confirms your subscription."}</p>
      </section>
      <BusinessProfileCard profile={details?.profile ?? null} loadFailed={Boolean(identity.result && "error" in identity.result)} retry={() => identity.reload()} />
      <section className={sectionClass} aria-labelledby="pref-heading">
        <h2 id="pref-heading" className="font-semibold text-heading">Account theme preference</h2>
        <p className="text-sm text-ink-2">Save this browser’s Light, Dark, or System choice to your account, or apply the saved theme on this device.</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy} onClick={() => void perform(async () => {
            await account.savePreferences({ theme: getThemeChoice() });
            setNotice("Theme saved to your account.");
          }, "Could not save your theme.")}>Save current theme to account</Button>
          <Button disabled={busy} onClick={() => void perform(async () => {
            const value = fields(await account.read("/api/preferences"));
            const { theme } = value.preferences ? fields(value.preferences) : value;
            if (theme !== "light" && theme !== "dark" && theme !== "system") throw new Error("Invalid theme");
            setThemeChoice(theme);
            setNotice("Account theme applied on this device.");
          }, "Could not apply your saved theme.")}>Apply saved account theme</Button>
        </div>
        {notice && <p role="status" className="text-sm text-ink-2">{notice}</p>}
      </section>
      <TokenizationInquiry requested={details?.inquired ?? null} />
      {error && <Callout role="alert" tone="warn" className="md:col-span-2" title={error}>Please try again.</Callout>}
    </div>
  );
}

function IdentityField({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><dt className="font-medium text-ink">{label}</dt><dd>{children}</dd></div>;
}

function BusinessProfileCard({ profile: loaded, loadFailed, retry }: {
  profile: BusinessProfile | null; loadFailed: boolean; retry: () => void;
}) {
  const { savePreferences } = useAccount();
  const [saved, setSaved] = useState<BusinessProfile | null>(null);
  const [draft, setDraft] = useState<BusinessProfile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState("");
  const profile = saved ?? loaded;
  const hasProfile = Boolean(profile?.companyName || profile?.jobTitle || profile?.accountType);
  const [skipped, setSkipped] = useState(false);
  const showingForm = draft ?? (!skipped && !hasProfile ? profile : null);

  return <section className={sectionClass} aria-labelledby="business-profile-heading">
    <h2 id="business-profile-heading" className="font-semibold text-heading">Business profile <span className="text-sm font-normal text-ink-3">(optional)</span></h2>
    <p className="text-sm text-ink-2">These details are saved to your Close Desk account. You can skip this step and use Close Desk. Do not enter deal or investor information.</p>
    {!profile && !loadFailed && <p role="status" className="text-sm text-ink-2">Loading business profile…</p>}
    {!profile && loadFailed && (
      <Callout role="alert" tone="warn" title="Could not load your business profile">
        <Button size="sm" onClick={retry}>Retry business profile</Button>
      </Callout>
    )}
    {showingForm && profile && (
      <form className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        const next = {
          companyName: showingForm.companyName?.trim() || null,
          jobTitle: showingForm.jobTitle?.trim() || null,
          accountType: showingForm.accountType,
        };
        const changes = {
          companyName: next.companyName !== profile.companyName ? next.companyName : undefined,
          jobTitle: next.jobTitle !== profile.jobTitle ? next.jobTitle : undefined,
          accountType: next.accountType !== profile.accountType ? next.accountType : undefined,
        };
        if (Object.values(changes).every((value) => value === undefined)) {
          setDraft(null);
          setSkipped(true);
          setError(false);
          setNotice("No changes to save.");
          return;
        }
        setBusy(true);
        setError(false);
        setNotice("");
        void savePreferences(changes).then(() => {
          setSaved(next);
          setDraft(null);
          setSkipped(true);
          setNotice("Business profile saved.");
        }, () => setError(true)).finally(() => setBusy(false));
      }}>
        <Field label="Company name" htmlFor="account-company" optional>
          <input id="account-company" className={inputClass} autoComplete="organization" maxLength={120} disabled={busy} value={showingForm.companyName ?? ""}
            onChange={(event) => setDraft({ ...showingForm, companyName: event.target.value })} />
        </Field>
        <Field label="Job title" htmlFor="account-title" optional>
          <input id="account-title" className={inputClass} autoComplete="organization-title" maxLength={120} disabled={busy} value={showingForm.jobTitle ?? ""}
            onChange={(event) => setDraft({ ...showingForm, jobTitle: event.target.value })} />
        </Field>
        <Field label="Account type" htmlFor="account-type" optional>
          <select id="account-type" className={inputClass} disabled={busy} value={showingForm.accountType ?? ""}
            onChange={(event) => setDraft({ ...showingForm, accountType: event.target.value as AccountType || null })}>
            <option value="">Not specified</option>
            {Object.entries(accountTypes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" disabled={busy}>{busy ? "Saving…" : "Save business profile"}</Button>
          <Button disabled={busy} onClick={() => { setDraft(null); setSkipped(true); setError(false); setNotice(""); }}>{hasProfile ? "Cancel" : "Skip for now"}</Button>
        </div>
      </form>
    )}
    {profile && !showingForm && <>
      {hasProfile && <dl className="space-y-2 break-words text-sm text-ink-2">
        {profile.companyName && <IdentityField label="Company name">{profile.companyName}</IdentityField>}
        {profile.jobTitle && <IdentityField label="Job title">{profile.jobTitle}</IdentityField>}
        {profile.accountType && <IdentityField label="Account type">{accountTypes[profile.accountType]}</IdentityField>}
      </dl>}
      <Button onClick={() => { setDraft(profile); setNotice(""); }}>{hasProfile ? "Edit business profile" : "Add business details"}</Button>
    </>}
    {notice && <p role="status" className="text-sm text-ink-2">{notice}</p>}
    {error && <Callout role="alert" tone="warn" title="Could not save your business profile">Your changes are still here. Please try again.</Callout>}
  </section>;
}
