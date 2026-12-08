import { FILE_KIND_LABEL, FILE_KINDS, type DecisionRecord, type SourceRef } from "@/domain/types";
import { isPositive, sub, sumMoney, sumUnits } from "@/domain/money";
import type { Approval, SessionState, SessionView } from "@/session/engine";
import { assessReadiness, EVIDENCE_DISCLAIMER, READINESS_CONTACT_NOTE, READINESS_CTA } from "./readiness";

export const MAX_COMPANY_NAME = 100;

export const REPORT_TITLES = {
  closing: "Closing summary",
  reconciliation: "Investor reconciliation",
  register: "Reviewed ownership register",
  readiness: "Tokenization readiness",
} as const;

export type ReportKind = keyof typeof REPORT_TITLES;

export interface ReportBlock {
  heading: string;
  lines: string[];
}

export interface ProfessionalReport {
  title: string;
  filename: string;
  companyName: string;
  dealName: string;
  status: "Draft" | "Confirmed snapshot";
  fingerprint: string;
  disclaimer: string;
  blocks: Iterable<ReportBlock>;
}

export function currentApproval(state: SessionState, view: SessionView): Approval | null {
  return view.approved && state.approval?.fingerprint === view.fingerprint ? state.approval : null;
}

function amount(value: string | null, currency: string | null): string {
  return value == null ? "Not available" : [currency, value].filter(Boolean).join(" ");
}

function source(ref: SourceRef): string {
  return `${ref.filename}, row ${ref.rowNumber}`;
}

const ACTION_LABEL: Record<DecisionRecord["action"], string> = {
  acknowledge: "Acknowledged (underlying facts unchanged)",
  link: "Linked funding",
  exclude: "Excluded funding",
  accept_incoming: "Accepted incoming record",
  keep_existing: "Kept existing record",
  revoke: "Revoked prior decision",
};

function* reportBlocks(kind: ReportKind, state: SessionState, view: SessionView, approval: Approval | null): Iterable<ReportBlock> {
  const { rows, summary, register } = view.result;
  const money = (value: string) => amount(value, summary.currency);
  if (approval) {
    yield { heading: "Reviewed snapshot", lines: [
      `Confirmed at ${approval.approvedAt}`,
      ...(approval.note ? [`Confirmation note: ${approval.note}`] : []),
    ] };
  } else if (view.reasons.length) {
    yield { heading: "Why the snapshot is not confirmed", lines: view.reasons };
  }

  if (kind === "closing") {
    const readiness = assessReadiness(view);
    const subscriptions = rows.filter((row) => row.kind === "subscription");
    const outstanding = sumMoney(subscriptions.flatMap((row) => {
      if (row.signatureStatus !== "signed" || row.currency !== summary.currency || row.requestedAmount === null) return [];
      const difference = sub(row.requestedAmount, row.netCleared ?? "0");
      return isPositive(difference) ? [difference] : [];
    }));
    yield { heading: "Closing totals", lines: [
      `Signed commitments: ${money(summary.signedCommitments)}`,
      `Net cleared funding: ${money(summary.netClearedFunding)}`,
      `Outstanding against signed commitments (no cross-investor offsets): ${money(outstanding)}`,
      `Approved allocations: ${money(summary.approvedAllocations)}`,
      `${subscriptions.filter((row) => row.signatureStatus === "signed").length}/${subscriptions.length} subscription rows marked signed.`,
      `${subscriptions.filter((row) => row.allocation).length}/${subscriptions.length} subscription rows with an approved allocation record.`,
      `Pending funding: ${money(summary.pendingFunding)}`,
      `Unmatched cleared funding: ${money(summary.unmatchedCleared)}`,
      `Excess over approved: ${money(summary.excessOverApproved)}`,
      `Eligible register: ${summary.registerLineCount} lines, ${money(summary.registerAmount)}`,
      `Rows: ${summary.counts.total} total; ${summary.counts.ready} ready; ${summary.counts.needsReview} need review; ${summary.counts.blocked} blocked.`,
      `Exceptions: ${readiness.openBlockers} open blockers; ${readiness.openReviews} awaiting review; ${readiness.acknowledgedExceptions} acknowledged, not cured; ${readiness.resolvedExceptions} resolved and still visible.`,
    ] };
    for (const item of summary.unitsByClass) {
      yield { heading: item.shareClass, lines: [`Approved: ${money(item.approvedAmount)}; units: ${item.approvedUnits}.`] };
    }
    for (const item of summary.otherCurrencies) {
      yield { heading: item.label, lines: [`${amount(item.amount, item.currency)} (not netted with ${summary.currency})`] };
    }
    for (const kind of FILE_KINDS) {
      const batch = view.latestBatch[kind];
      yield { heading: `Latest ${FILE_KIND_LABEL[kind].toLowerCase()} file`, lines: batch ? [
        `${batch.filename} | added ${batch.addedAt}`,
        `${batch.counts.validCount} validated rows; ${batch.counts.invalidCount} invalid rows left out.`,
        `Source file SHA-256: ${batch.sha256}`,
      ] : ["Not added."] };
    }
  }

  if (kind === "closing" || kind === "register") {
    for (const row of rows) {
      for (const exception of row.exceptions) {
        if (exception.state !== "resolved") yield { heading: `${exception.title} · ${row.key}`, lines: [
          exception.state === "documented" ? `Acknowledged, not cured: ${exception.message}` : `Outstanding: ${exception.message}`,
        ] };
      }
    }
  }

  if (kind === "reconciliation") {
    const currentDecisionIds = new Set<string>();
    for (const row of rows) {
      yield { heading: `${row.investorRef ? `${row.investorRef} | ` : ""}${row.subscriptionId ?? row.transactionRef ?? row.key}${row.shareClass ? ` | ${row.shareClass}` : ""}`, lines: [
        `Record: ${row.kind} | Status: ${row.status.replaceAll("_", " ")} | Included in ${approval ? "reviewed" : "draft"} register: ${row.inRegister ? "yes" : "no"}`,
        ...(row.signatureStatus ? [`Signature: ${row.signatureStatus}`] : []),
        `Requested: ${amount(row.requestedAmount, row.currency)} | Net cleared: ${amount(row.netCleared, row.currency)} | Pending: ${amount(row.pendingAmount, row.currency)}`,
        `Approved: ${amount(row.approvedAmount, row.currency)} | Approved units: ${row.approvedUnits ?? "Not available"}`,
        ...(row.variance != null ? [`Variance vs ${row.varianceBasis ?? "baseline"}: ${amount(row.variance, row.currency)}`] : []),
        ...(row.subscription ? [`Subscription source: ${source(row.subscription.source)}`] : []),
        ...(row.allocation ? [`Allocation source: ${source(row.allocation.source)}`] : []),
      ] };
      for (const funding of row.funding) {
        const { data } = funding.record;
        if (funding.decision) currentDecisionIds.add(funding.decision.id);
        yield { heading: `Funding: ${data.transaction_ref}`, lines: [
          `${data.settlement_status} | ${amount(data.amount, data.currency)} | ${funding.treatment.replaceAll("_", " ")} | Net effect: ${amount(funding.effect, data.currency)}`,
          ...(funding.matchedBy ? [`Matched by ${funding.matchedBy.replaceAll("_", " ")}`] : []),
          `Source: ${source(funding.record.source)}`,
          ...(funding.decision ? [`Applied decision: ${funding.decision.id}`] : []),
        ] };
      }
      for (const exception of row.exceptions) {
        if (exception.decision) currentDecisionIds.add(exception.decision.id);
        yield { heading: `${exception.title} (${exception.code})`, lines: [
          `${exception.severity} | ${exception.state === "documented" ? "Acknowledged, not cured" : exception.state}`,
          exception.message,
          ...(exception.decision ? [`Applied decision: ${exception.decision.id}`] : []),
        ] };
      }
    }
    yield { heading: "Reviewer decision history", lines: [state.decisions.length
      ? "Includes historical decisions; the current reconciliation identifies decisions still applied to visible items."
      : "No reviewer decisions recorded."] };
    for (const decision of state.decisions) {
      yield { heading: `${ACTION_LABEL[decision.action]} | ${decision.id}`, lines: [
        `${decision.decidedAt} | ${decision.subjectKind}: ${decision.subjectKey}${decision.exceptionCode ? ` | ${decision.exceptionCode}` : ""}`,
        ...(decision.payload.rowKey ? [`Reconciliation row: ${decision.payload.rowKey}`] : []),
        ...(decision.payload.subscriptionKey ? [`Target subscription: ${decision.payload.subscriptionKey}`] : []),
        ...(decision.payload.revokesDecisionId ? [`Revoked decision: ${decision.payload.revokesDecisionId}`] : []),
        ...(decision.payload.supersededRecordId ? [`Replaced source record: ${decision.payload.supersededRecordId}`] : []),
        ...(currentDecisionIds.has(decision.id) ? ["Applied to an item visible in the current reconciliation."] : []),
        `Note: ${decision.note}`,
      ] };
    }
  }

  if (kind === "register" && approval) {
    const classes = new Map<string, string[]>();
    for (const line of register) {
      if (!classes.has(line.shareClass)) classes.set(line.shareClass, []);
      classes.get(line.shareClass)?.push(line.approvedUnits);
    }
    yield { heading: "Register totals and verification", lines: [
      `Reviewed register lines: ${approval.summary.registerLineCount}`,
      `Approved amount in the reviewed register: ${money(approval.summary.registerAmount)}`,
      `Reviewed register CSV SHA-256: ${approval.registerSha256}`,
      ...[...classes].map(([shareClass, units]) => `${shareClass}: ${sumUnits(units)} reviewed units`),
    ] };
    for (const line of register) {
      yield { heading: `${line.investorRef} | ${line.shareClass} | ${line.subscriptionId}`,
        lines: [`Approved amount: ${amount(line.approvedAmount, line.currency)} | Approved units: ${line.approvedUnits}`] };
    }
  }

  if (kind === "readiness") {
    const readiness = assessReadiness(view);
    yield { heading: `${readiness.score}/100 | ${readiness.label}`, lines: [
      `Based on ${readiness.checks.length} equally weighted evidence checks in the current workspace. This is an off-chain data assessment, not an issuance decision.`,
    ] };
    for (const check of readiness.checks) {
      yield { heading: `${check.met ? "Met" : "Not met"}: ${check.label}`, lines: [check.detail] };
    }
    yield { heading: READINESS_CTA, lines: [READINESS_CONTACT_NOTE] };
  }
}

export function buildProfessionalReport(kind: ReportKind, state: SessionState, view: SessionView, company: string): ProfessionalReport {
  const approval = currentApproval(state, view);
  if (kind === "register" && !approval) throw new Error("Confirm the current reviewed snapshot before downloading a reviewed ownership register.");
  const slug = state.dealName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "close-desk";
  const title = REPORT_TITLES[kind];
  return {
    title,
    filename: `${slug}-${title.toLowerCase().replaceAll(" ", "-")}${approval ? "" : "-DRAFT"}.pdf`,
    companyName: company.trim().slice(0, MAX_COMPANY_NAME),
    dealName: state.dealName,
    status: approval ? "Confirmed snapshot" : "Draft",
    fingerprint: view.fingerprint,
    disclaimer: EVIDENCE_DISCLAIMER,
    blocks: { [Symbol.iterator]: () => reportBlocks(kind, state, view, approval)[Symbol.iterator]() },
  };
}
