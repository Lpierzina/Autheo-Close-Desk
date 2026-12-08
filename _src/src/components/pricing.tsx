import Link from "next/link";
import { Pill } from "./ui";

const plans = [
  { name: "Free", price: "$0", copy: "No account needed", features: ["One active deal per workspace", "Try with synthetic sample data", "Reconciliation and allocation review", "Reviewed register and exceptions CSVs"], link: "/reconcile/", action: "Open Free workspace" },
  { name: "Professional", price: "$99", copy: "For repeat closings", features: ["Up to 10 active deals on this device", "Encrypted save, resume, backup and restore", "Branded PDF reports", "Tokenization readiness checks", "Account and billing management"], link: "/account/#billing", action: "Get Professional" },
  { name: "Business", copy: "For deal teams", features: ["Team collaboration", "Approval workflows", "Shared encrypted storage", "Organization-level audit trails", "Portfolio management"] },
  { name: "Enterprise", copy: "For organizations", features: ["Custom integrations", "Dedicated deployments", "Enterprise security controls", "API access", "Tokenization services"] },
] as const;

export function Pricing() {
  return <>
    <section id="pricing" aria-labelledby="pricing-heading" className="mx-auto max-w-[1200px] scroll-mt-5 px-4 py-10 sm:px-6">
      <p className="text-xs font-semibold uppercase tracking-[0.14em] text-accent-strong">Pricing</p>
      <h2 id="pricing-heading" className="mt-2 text-3xl font-semibold tracking-tight text-heading">From a first close to repeat deals</h2>
      <div className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {plans.map((plan) => (
          <article key={plan.name} className={`flex flex-col gap-3 rounded-lg border p-5 ${plan.name === "Professional" ? "border-accent-line bg-accent-soft/50" : "border-line bg-surface"}`}>
            <div className="flex flex-wrap items-center gap-2"><h3 className="font-semibold text-heading">{plan.name}</h3>{!("price" in plan) && <Pill>Coming soon</Pill>}</div>
            <p className="text-sm text-ink-2">{plan.copy}</p>
            {"price" in plan && <p className="text-xs text-ink-2"><span className="num text-3xl font-semibold text-heading">{plan.price}</span> USD / month</p>}
            <ul className="list-disc space-y-2 pl-4 text-[13px] leading-relaxed text-ink-2">{plan.features.map((feature) => <li key={feature}>{feature}</li>)}</ul>
            {"link" in plan && <Link prefetch={false} href={plan.link} className={`mt-auto rounded-md border px-3 py-2 text-center text-sm font-medium ${plan.name === "Professional" ? "border-strong bg-strong text-on-strong" : "border-line-strong bg-surface text-ink"}`}>{plan.action}</Link>}
          </article>
        ))}
      </div>
    </section>
    <section id="privacy" aria-labelledby="privacy-heading" className="border-y border-line bg-surface">
      <div className="mx-auto max-w-[1200px] px-4 py-9 sm:px-6">
        <h2 id="privacy-heading" className="text-xl font-semibold text-heading">Privacy and security</h2>
        <p className="mt-3 max-w-3xl text-sm leading-relaxed text-ink-2">Your financial records are processed in your browser. Close Desk does not send your deal files, investor records, or reconciliation results to a server. You can use the Free workspace without an account.</p>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-ink-2">Free deals stay in the open tab. Professional saves are encrypted on this device and don’t sync when you sign in elsewhere. Keep a portable encrypted backup and remember its passphrase; Autheo cannot recover it for you.</p>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-ink-2">If you create an account, Clerk handles sign-in and identity, and Stripe handles payments. Close Desk stores account information, subscription status, and preferences you save—including any optional business profile details—separately from private deal records.</p>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-ink-2">Registering an account or indicating interest in tokenization does not subscribe you to marketing emails. Account deletion clears the Close Desk profile and preferences, while retaining a minimal identity record to prevent deleted accounts from being restored by old events. It does not erase encrypted deals or backups you hold on your devices.</p>
      </div>
    </section>
  </>;
}
