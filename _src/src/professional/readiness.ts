import { cmp, isPositive } from "@/domain/money";
import { FILE_KIND_LABEL, FILE_KINDS, idKey } from "@/domain/types";
import type { SessionView } from "@/session/engine";

export const READINESS_CTA = "Interested in tokenizing this asset?";
export const READINESS_CONTACT_NOTE = "Custom Autheo tokenization services are coming soon. This link opens an information page and does not send deal information to Autheo.";
export const EVIDENCE_DISCLAIMER =
  "For reconciliation and review evidence only. Uploaded records are not independently verified. Not the official legal register, legal or regulatory advice, or authorization to issue or transfer tokens or units.";

export interface ReadinessCheck {
  id: "sources" | "agreements" | "funding" | "allocations" | "duplicates" | "exceptions" | "register" | "confirmation";
  label: string;
  met: boolean;
  detail: string;
}

export interface ReadinessAssessment {
  score: number;
  status: "not_started" | "needs_attention" | "ready_for_discussion";
  label: string;
  checks: ReadinessCheck[];
  openBlockers: number;
  openReviews: number;
  acknowledgedExceptions: number;
  resolvedExceptions: number;
}

/** Equally weighted checks. Approval does not cure an acknowledged exception. */
export function assessReadiness(view: SessionView): ReadinessAssessment {
  let acknowledgedExceptions = 0;
  let resolvedExceptions = 0;
  for (const row of view.result.rows) {
    for (const exception of row.exceptions) {
      if (exception.state === "documented") acknowledgedExceptions++;
      if (exception.state === "resolved") resolvedExceptions++;
    }
  }

  const missing = view.missingFiles.map((kind) => FILE_KIND_LABEL[kind]);
  const withoutValidRows = FILE_KINDS.filter((kind) => view.latestBatch[kind]?.counts.validCount === 0)
    .map((kind) => FILE_KIND_LABEL[kind]);
  const skippedRows = FILE_KINDS.reduce((count, kind) => count + (view.latestBatch[kind]?.counts.invalidCount ?? 0), 0);
  const sourceNotes = [
    missing.length ? `Missing: ${missing.join(", ")}.` : "",
    withoutValidRows.length ? `Latest file has no validated rows: ${withoutValidRows.join(", ")}.` : "",
    skippedRows ? `Invalid rows left out of the latest files: ${skippedRows}.` : "",
  ].filter(Boolean);
  const sourcesMet = sourceNotes.length === 0;
  const hasRows = view.result.rows.length > 0;
  const subscriptions = view.result.rows.filter((row) => row.kind === "subscription");
  const signed = subscriptions.filter((row) => row.signatureStatus === "signed");
  const missingSignatures = subscriptions.length - signed.length;
  const mismatchedFunding = signed.filter((row) =>
    row.netCleared === null || row.approvedAmount === null || cmp(row.netCleared, row.approvedAmount) !== 0).length;
  const inconsistentAllocations = signed.filter((row) => !row.allocation || !row.approvedUnits ||
    !isPositive(row.approvedUnits) || !row.approvedAmount || !row.requestedAmount ||
    cmp(row.approvedAmount, row.requestedAmount) > 0).length;
  const unmatchedAllocations = view.result.rows.filter((row) => row.kind === "allocation").length;
  const investorCounts = new Map<string, number>();
  for (const { investorRef } of subscriptions) {
    if (investorRef) {
      const key = idKey(investorRef);
      investorCounts.set(key, (investorCounts.get(key) ?? 0) + 1);
    }
  }
  const repeatedInvestors = [...investorCounts.values()].filter((count) => count > 1).length;
  const summary = view.result.summary;
  const registerLines = view.result.register.length;
  const confirmed = view.approved && view.reasons.length === 0;
  const checks: ReadinessCheck[] = [
    { id: "sources", label: "Validated source files", met: sourcesMet,
      detail: sourcesMet ? "All three latest files have validated rows and no skipped invalid rows." : sourceNotes.join(" ") },
    { id: "agreements", label: "Agreement completeness", met: signed.length > 0 && missingSignatures === 0,
      detail: `${signed.length}/${subscriptions.length} subscription rows are marked signed. Review unsigned or missing agreements against the source.` },
    { id: "funding", label: "Funding reconciliation", met: signed.length > 0 && mismatchedFunding === 0 &&
        !isPositive(summary.pendingFunding) && !isPositive(summary.unmatchedCleared) && summary.otherCurrencies.length === 0,
      detail: `${mismatchedFunding} signed rows do not match approved capital to recorded net cleared funds. Check pending and unmatched funds and currency differences before further assessment.` },
    { id: "allocations", label: "Allocation consistency", met: signed.length > 0 && inconsistentAllocations === 0 && unmatchedAllocations === 0,
      detail: `${inconsistentAllocations} signed rows have missing or inconsistent approved allocations; ${unmatchedAllocations} allocation rows have no subscription. Confirm against approved source records.` },
    { id: "duplicates", label: "Potential duplicate investors", met: subscriptions.length > 0 && repeatedInvestors === 0,
      detail: `${repeatedInvestors} investor references appear on multiple subscription rows. Repeated references may be legitimate; inspect them before proceeding.` },
    { id: "exceptions", label: "Outstanding exceptions", met: hasRows && view.openBlockers + view.openReviews + acknowledgedExceptions === 0,
      detail: hasRows
        ? `${view.openBlockers} blockers, ${view.openReviews} awaiting review, ${acknowledgedExceptions} acknowledged but not cured, and ${resolvedExceptions} resolved and still visible. Correct sources where underlying exceptions remain.`
        : "Add source rows to distinguish acknowledged and resolved exceptions." },
    { id: "register", label: "Ownership register completeness", met: signed.length > 0 && registerLines === signed.length && signed.every((row) => row.inRegister),
      detail: `${registerLines} eligible register lines for ${signed.length} signed subscription rows. Review any missing lines and ownership evidence.` },
    { id: "confirmation", label: "Reviewed snapshot confirmed", met: confirmed,
      detail: confirmed ? "The current snapshot is confirmed." : view.reasons.join(" ") || "Confirm the current reviewed snapshot." },
  ];
  const score = Math.round(checks.filter((check) => check.met).length * 100 / checks.length);
  const status = view.filesAdded === 0 ? "not_started" : score === 100 ? "ready_for_discussion" : "needs_attention";
  return {
    score,
    status,
    label: status === "not_started" || !sourcesMet ? "Not ready" : status === "ready_for_discussion"
      ? "Operationally ready for further assessment" : "Review required",
    checks,
    openBlockers: view.openBlockers,
    openReviews: view.openReviews,
    acknowledgedExceptions,
    resolvedExceptions,
  };
}
