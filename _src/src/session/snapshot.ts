import { MAX_CELL_LENGTH, MAX_IMPORT_BYTES, MAX_IMPORT_COLUMNS, MAX_IMPORT_ROWS } from "@/domain/csv";
import { IMPORT_FIELDS } from "@/domain/import-fields";
import { contentHash, recordKey } from "@/domain/import-normalize";
import { FILE_KINDS, idKey, type FileKind, type RecordData } from "@/domain/types";
import { approve, viewOf, type SessionState } from "./engine";

type Confirmation = Pick<NonNullable<SessionState["approval"]>, "approvedAt" | "note" | "registerSha256" | "exceptionsSha256">;

/** Do not persist derived tables or ready-to-download CSV. Rebuild them with the engine. */
export interface SessionSnapshot {
  version: 1;
  work: Omit<SessionState, "approval">;
  confirmation: Confirmation | null;
}

export function snapshotSession(state: SessionState): SessionSnapshot {
  const { approval, ...work } = state;
  return {
    version: 1,
    work,
    confirmation: approval && {
      approvedAt: approval.approvedAt,
      note: approval.note,
      registerSha256: approval.registerSha256,
      exceptionsSha256: approval.exceptionsSha256,
    },
  };
}

type Dict = Record<string, unknown>;
const object = (value: unknown): value is Dict => typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const shape = (value: unknown, fields: string): value is Dict => {
  const keys = fields.split(" ");
  return object(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};
const text = (value: unknown, max: number, min = 0): value is string => typeof value === "string" && value.length >= min && value.length <= max;
const clean = (value: unknown, max: number): value is string => text(value, max, 1) && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const match = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
const hash = (value: unknown): value is string => match(value, /^[a-f0-9]{64}$/);
const currency = (value: unknown): value is string => match(value, /^[A-Z]{3}$/);
const money = (value: unknown): value is string => match(value, /^(?:0|[1-9]\d{0,14})\.\d{2}$/);
const units = (value: unknown): value is string => match(value, /^(?:0|[1-9]\d{0,14})(?:\.\d{0,7}[1-9])?$/);
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const anyOf = (value: unknown, choices: readonly string[]): value is string => typeof value === "string" && choices.includes(value);
const kind = (value: unknown): value is FileKind => anyOf(value, FILE_KINDS);
const stamp = (value: unknown): value is string => text(value, 32, 1) && Number.isFinite(Date.parse(value));
const seqId = (value: unknown, prefix: string): value is string =>
  text(value, 25, prefix.length + 2) && value.startsWith(`${prefix}-`) &&
  /^[1-9]\d*$/.test(value.slice(prefix.length + 1)) && integer(Number(value.slice(prefix.length + 1)), 1);
const array = (value: unknown, max: number): value is unknown[] => Array.isArray(value) && value.length <= max;
const filename = (value: unknown): value is string =>
  text(value, 200, 1) && /\.csv$/i.test(value) && !/[\u0000-\u001f\u007f/\\]/.test(value);

function mapping(value: unknown, fileKind: FileKind, headers?: string[]): boolean {
  if (!object(value)) return false;
  const fields = IMPORT_FIELDS[fileKind].map((field) => field.key);
  const headerSet = headers && new Set(headers);
  return Object.entries(value).every(([key, header]) =>
    fields.includes(key) && (header === null || (text(header, 200_000, 1) && (!headerSet || headerSet.has(header)))),
  );
}

function stagedFile(value: unknown, fileKind: FileKind): boolean {
  if (!shape(value, "kind filename byteSize sha256 parsed mapping skipInvalidRows sample") ||
    value.kind !== fileKind || !filename(value.filename) || !integer(value.byteSize, 1, MAX_IMPORT_BYTES) ||
    !hash(value.sha256) || typeof value.skipInvalidRows !== "boolean" || typeof value.sample !== "boolean" ||
    !shape(value.parsed, "headers rows")) return false;
  const { headers, rows } = value.parsed;
  if (!array(headers, MAX_IMPORT_COLUMNS) || headers.length === 0 || !headers.every((header): header is string => text(header, 200_000, 1)) ||
    new Set(headers.map((header) => header.toLowerCase())).size !== headers.length ||
    !mapping(value.mapping, fileKind, headers) || !array(rows, MAX_IMPORT_ROWS) || rows.length === 0) return false;
  const headerSet = new Set(headers);
  let lastRow = 1;
  return rows.every((row) => {
    if (!shape(row, "rowNumber columnCount cells") || !integer(row.rowNumber, lastRow + 1, MAX_IMPORT_BYTES + 1) ||
      !integer(row.columnCount, 1, MAX_IMPORT_BYTES + 1) || !object(row.cells)) return false;
    lastRow = row.rowNumber;
    // The CSV parser's plain object cannot store a header named "__proto__" as an own property.
    return Object.keys(row.cells).length === headers.length - Number(headerSet.has("__proto__")) &&
      Object.entries(row.cells).every(([key, cell]) => key !== "__proto__" && headerSet.has(key) && text(cell, MAX_CELL_LENGTH * 4));
  });
}

function batch(value: unknown): value is SessionState["batches"][number] {
  if (!shape(value, "id kind filename byteSize sha256 addedAt mapping counts totals invalidRows sample") ||
    !seqId(value.id, "batch") || !kind(value.kind) || !filename(value.filename) || !integer(value.byteSize, 1, MAX_IMPORT_BYTES) ||
    !hash(value.sha256) || !stamp(value.addedAt) || !mapping(value.mapping, value.kind) || typeof value.sample !== "boolean" ||
    !shape(value.counts, "rowCount validCount invalidCount newCount unchangedCount conflictCount duplicateCount") ||
    !Object.values(value.counts).every((count) => integer(count, 0, MAX_IMPORT_ROWS))) return false;
  const counts = value.counts as unknown as SessionState["batches"][number]["counts"];
  if (counts.rowCount !== counts.validCount + counts.invalidCount ||
    counts.validCount !== counts.newCount + counts.unchangedCount + counts.conflictCount + counts.duplicateCount ||
    !array(value.invalidRows, 500) || value.invalidRows.length !== Math.min(500, counts.invalidCount) ||
    !value.invalidRows.every((row) => shape(row, "rowNumber errors") && integer(row.rowNumber, 2, MAX_IMPORT_BYTES + 1) &&
      array(row.errors, 60) && row.errors.every((error) => text(error, 10_000, 1)))) return false;
  const totals = value.totals;
  return shape(totals, "totals units breakdown") &&
    array(totals.totals, MAX_IMPORT_ROWS * 4) && totals.totals.every((total) => shape(total, "currency label amount") &&
      currency(total.currency) && text(total.label, 150, 1) && match(total.amount, /^-?\d{1,24}\.\d{2}$/)) &&
    array(totals.units, MAX_IMPORT_ROWS) && totals.units.every((total) => shape(total, "shareClass units") &&
      clean(total.shareClass, 64) && match(total.units, /^\d{1,24}(?:\.\d{1,8})?$/)) &&
    array(totals.breakdown, 60) && totals.breakdown.every((item) => shape(item, "label count") &&
      text(item.label, 150, 1) && integer(item.count, 1, MAX_IMPORT_ROWS));
}

function recordData(value: unknown, fileKind: FileKind): value is RecordData {
  if (!object(value) || !currency(value.currency)) return false;
  const optional = (v: unknown, max: number) => v === null || clean(v, max);
  switch (fileKind) {
    case "subscriptions":
      return shape(value, "subscription_id investor_ref share_class requested_amount currency signature_status payment_reference") &&
        clean(value.subscription_id, 64) && clean(value.investor_ref, 64) && clean(value.share_class, 64) &&
        money(value.requested_amount) && value.requested_amount !== "0.00" &&
        anyOf(value.signature_status, ["signed", "pending", "declined"]) && optional(value.payment_reference, 140);
    case "funding":
      return shape(value, "transaction_ref subscription_id payment_reference amount currency settlement_status settled_at original_transaction_ref") &&
        clean(value.transaction_ref, 100) && optional(value.subscription_id, 64) && optional(value.payment_reference, 140) &&
        money(value.amount) && value.amount !== "0.00" && anyOf(value.settlement_status, ["cleared", "pending", "failed", "reversed"]) &&
        (value.settled_at === null || stamp(value.settled_at)) && optional(value.original_transaction_ref, 100) &&
        (value.settlement_status !== "cleared" || value.settled_at !== null) &&
        (value.original_transaction_ref === null ||
          (typeof value.original_transaction_ref === "string" && idKey(value.transaction_ref) !== idKey(value.original_transaction_ref)));
    case "allocations":
      return shape(value, "subscription_id share_class approved_amount approved_units currency") &&
        clean(value.subscription_id, 64) && clean(value.share_class, 64) && money(value.approved_amount) && units(value.approved_units) &&
        (value.approved_amount === "0.00") === (value.approved_units === "0");
  }
}

function decision(value: unknown): value is SessionState["decisions"][number] {
  return shape(value, "id subjectKind subjectKey exceptionCode action note fingerprint payload decidedBy decidedAt") &&
    seqId(value.id, "decision") && anyOf(value.subjectKind, ["row", "funding", "conflict"]) &&
    text(value.subjectKey, 600, 1) && (value.exceptionCode === null || match(value.exceptionCode, /^[A-Z_]{1,80}$/)) &&
    anyOf(value.action, ["acknowledge", "link", "exclude", "accept_incoming", "keep_existing", "revoke"]) &&
    text(value.note, 2_000, 10) && (value.fingerprint === null || hash(value.fingerprint)) &&
    object(value.payload) && Object.entries(value.payload).every(([key, entry]) =>
      ["rowKey", "subscriptionKey", "revokesDecisionId", "supersededRecordId"].includes(key) && text(entry, 600, 1),
    ) &&
    shape(value.decidedBy, "id email name") && text(value.decidedBy.id, 254, 1) && text(value.decidedBy.email, 254) &&
    (value.decidedBy.name === null || text(value.decidedBy.name, 254)) && stamp(value.decidedAt);
}

export function restoreSession(value: unknown): SessionState {
  const invalid = () => new Error("The saved reconciliation has an invalid or unsupported format.");
  if (!shape(value, "version work confirmation") || value.version !== 1 ||
    !shape(value.work, "nextSeq dealName currency staged batches records decisions voidedApproval")) throw invalid();
  const work = value.work;
  if (!integer(work.nextSeq, 1) || !text(work.dealName, 120) || /[\u0000-\u001f\u007f]/.test(work.dealName) || !currency(work.currency) ||
    !object(work.staged) || !Object.entries(work.staged).every(([key, staged]) => kind(key) && stagedFile(staged, key)) ||
    !array(work.batches, 20_000) || !array(work.records, 300_000) || !array(work.decisions, 100_000) ||
    (work.voidedApproval !== null && (!shape(work.voidedApproval, "approvedAt reason") ||
      !stamp(work.voidedApproval.approvedAt) || !text(work.voidedApproval.reason, 2_000, 1)))) throw invalid();

  const sequences = new Set<number>();
  const limit = work.nextSeq;
  function claim(id: string) {
    const seq = Number(id.slice(id.indexOf("-") + 1));
    if (seq >= limit || sequences.has(seq)) return false;
    sequences.add(seq);
    return true;
  }

  const batches = new Map<string, FileKind>();
  for (const item of work.batches) {
    if (!batch(item) || !claim(item.id)) throw invalid();
    batches.set(item.id, item.kind);
  }
  const versions = new Set<string>();
  const active = new Set<string>();
  for (const item of work.records) {
    if (!shape(item, "id seq kind key state contentHash data batchId rowNumber") || !seqId(item.id, "record") ||
      item.id !== `record-${item.seq}` || typeof item.seq !== "number" || !claim(item.id) ||
      !kind(item.kind) || !seqId(item.batchId, "batch") || batches.get(item.batchId) !== item.kind ||
      !integer(item.rowNumber, 2, MAX_IMPORT_BYTES + 1) || !anyOf(item.state, ["active", "conflict", "superseded", "rejected"]) ||
      !text(item.key, 600, 1) || !hash(item.contentHash) || !recordData(item.data, item.kind) ||
      item.key !== recordKey(item.kind, item.data) || item.contentHash !== contentHash(item.kind, item.data)) throw invalid();
    const key = `${item.kind}\u0000${item.key}`;
    const version = `${key}\u0000${item.contentHash}`;
    if (versions.has(version) || (item.state === "active" && active.has(key))) throw invalid();
    versions.add(version);
    if (item.state === "active") active.add(key);
  }
  for (const item of work.decisions) {
    if (!decision(item) || !claim(item.id)) throw invalid();
  }

  const state = { ...work, approval: null } as unknown as SessionState;
  const confirmation = value.confirmation;
  if (confirmation === null) return state;
  if (!shape(confirmation, "approvedAt note registerSha256 exceptionsSha256") || !stamp(confirmation.approvedAt) ||
    (confirmation.note !== null && !text(confirmation.note, 2_000)) || !hash(confirmation.registerSha256) ||
    !hash(confirmation.exceptionsSha256) || work.voidedApproval !== null) throw invalid();
  const view = viewOf(state);
  if (!view.canApprove) throw invalid();
  const restored = approve(state, { expectedFingerprint: view.fingerprint, note: confirmation.note ?? undefined }, confirmation.approvedAt);
  if (restored.approval?.registerSha256 !== confirmation.registerSha256 ||
    restored.approval.exceptionsSha256 !== confirmation.exceptionsSha256) throw invalid();
  return restored;
}
