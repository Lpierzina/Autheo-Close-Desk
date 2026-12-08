import { sha256 } from "@/domain/sha256";
import { isEmptySession, viewOf, type SessionState } from "@/session/engine";
import { restoreSession, snapshotSession, type SessionSnapshot } from "@/session/snapshot";
import { assessReadiness } from "@/professional/readiness";
import { makeBackup, readBackup } from "./backup";
import {
  isBox, isWrappedKey, makeKey, MAX_BACKUP_PAYLOAD_BYTES, MAX_DEAL_BYTES, openJson, sealJson, unlockKey, VaultError,
  type CipherBox,
} from "./crypto";
import type { EncryptedVault, VaultStorage } from "./storage";

const MAX_CATALOG_BYTES = 96 * 1024;
// Reserve space for the portable backup's per-deal metadata and JSON framing,
// so every vault within its storage limit can be exported as a full backup.
const MAX_VAULT_BYTES = MAX_BACKUP_PAYLOAD_BYTES - 128 * 1024;
export const MAX_STORED_DEALS = 100;
export const MAX_ACTIVE_DEALS = 10;

const STATUSES = ["Not started", "In progress", "Blocked", "Needs review", "Ready to confirm", "Confirmed"] as const;
export type DealStatus = typeof STATUSES[number];
export const DEAL_TYPES = ["Multifamily equity", "Other real estate", "Other"] as const;
export type DealType = typeof DEAL_TYPES[number];
const OWNERSHIP = ["Not started", "In review", "Ready to confirm", "Confirmed"] as const;
const READINESS = ["Not ready", "Review required", "Operationally ready for further assessment"] as const;
interface DealReview {
  issues: number;
  ownership: typeof OWNERSHIP[number];
  readiness: typeof READINESS[number];
}
export interface DealSummary {
  id: string;
  revision: string;
  name: string;
  archived: boolean;
  status: DealStatus;
  updatedAt: string;
  type?: DealType;
  review?: DealReview;
}

export function activeDealLimit(limit: number) {
  return Number.isSafeInteger(limit) ? Math.min(MAX_ACTIVE_DEALS, Math.max(0, limit)) : 0;
}

function assertCapacity(deals: DealSummary[], limit: number, active: number, total: number) {
  if (active > 0 && deals.filter((deal) => !deal.archived).length + active > activeDealLimit(limit)) {
    throw new VaultError(`This account can keep up to ${activeDealLimit(limit)} active deals. Archive an active deal or restore the backup as archived.`, "limit");
  }
  if (deals.length + total > MAX_STORED_DEALS) {
    throw new VaultError(`This vault can hold ${MAX_STORED_DEALS} deals including archives. Back up and delete a deal to make room.`, "limit");
  }
}

export function validateDealName(name: string): string {
  const cleaned = name.trim();
  if (!cleaned || cleaned.length > 120 || /[\u0000-\u001f\u007f]/.test(cleaned)) {
    throw new VaultError("Enter a deal label of 1 to 120 characters.");
  }
  return cleaned;
}

function statusOf(state: SessionState, view: ReturnType<typeof viewOf>): DealStatus {
  if (view.approved) return "Confirmed";
  if (view.openBlockers > 0) return "Blocked";
  if (view.openReviews > 0) return "Needs review";
  if (view.canApprove) return "Ready to confirm";
  return isEmptySession({ ...state, dealName: "" }) ? "Not started" : "In progress";
}

export function vaultAccountNamespace(accountId: string): string {
  return sha256(JSON.stringify(["Autheo Close Desk local vault account v1", accountId]));
}

const keyScope = (account: string, keyId: string) => JSON.stringify(["local vault key", 1, account, keyId]);
const catalogScope = (account: string, keyId: string, commit: string) => JSON.stringify(["local vault catalog", 1, account, keyId, commit]);
const dealScope = (account: string, keyId: string, id: string, revision: string) => JSON.stringify(["local vault deal", 1, account, keyId, id, revision]);

const uuid = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value);
const stamp = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value));
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
const validName = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 120 && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
const validType = (value: unknown): value is DealType => DEAL_TYPES.some((type) => type === value);
const validReview = (value: unknown): value is DealReview => object(value) && Object.keys(value).length === 3 &&
  typeof value.issues === "number" && Number.isSafeInteger(value.issues) && value.issues >= 0 &&
  OWNERSHIP.some((status) => status === value.ownership) && READINESS.some((status) => status === value.readiness);

function validateVault(vault: EncryptedVault) {
  if (!object(vault) || vault.version !== 1 || !uuid(vault.keyId) || !uuid(vault.commit) ||
    !isWrappedKey(vault.wrapped) || !isBox(vault.catalog, MAX_CATALOG_BYTES) || !object(vault.deals)) {
    throw new VaultError("This browser vault has invalid or unsupported metadata.");
  }
  const entries = Object.entries(vault.deals);
  if (entries.length > MAX_STORED_DEALS || entries.some(([id, box]) => !uuid(id) || !isBox(box, MAX_DEAL_BYTES)) ||
    entries.reduce((sum, [, box]) => sum + box.data.byteLength, 0) > MAX_VAULT_BYTES) {
    throw new VaultError("This browser vault has invalid or oversized deal data.");
  }
}

function validateCatalog(value: unknown, vault: EncryptedVault): DealSummary[] {
  if (!Array.isArray(value) || value.length !== Object.keys(vault.deals).length ||
    !value.every((item) => object(item) && Object.keys(item).every((key) => ["id", "revision", "name", "archived", "status", "updatedAt", "type", "review"].includes(key)) &&
      uuid(item.id) && uuid(item.revision) && (item.type === undefined || validType(item.type)) &&
      (item.review === undefined || validReview(item.review)) &&
      validName(item.name) && typeof item.archived === "boolean" &&
      STATUSES.some((status) => status === item.status) && stamp(item.updatedAt) && Object.hasOwn(vault.deals, item.id)) ||
    new Set(value.map((item) => item.id)).size !== value.length) {
    throw new VaultError("The deal catalog does not match the encrypted records.");
  }
  return value;
}

interface BackupEntry {
  name: string;
  archived: boolean;
  snapshot: SessionSnapshot;
  type?: DealType;
}

function backupEntries(value: unknown): { name: string; archived: boolean; state: SessionState; type?: DealType }[] {
  if (!object(value) || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.deals) ||
    value.deals.length === 0 || value.deals.length > MAX_STORED_DEALS) {
    throw new VaultError("The backup's deal list is invalid or unsupported.");
  }
  return value.deals.map((entry) => {
    if (!object(entry) || !Object.keys(entry).every((key) => ["name", "archived", "snapshot", "type"].includes(key)) ||
        !validName(entry.name) || typeof entry.archived !== "boolean" || (entry.type !== undefined && !validType(entry.type))) {
      throw new VaultError("The backup contains an invalid deal.");
    }
    return { name: entry.name, archived: entry.archived, type: entry.type, state: restoreSession(entry.snapshot) };
  });
}

function getDeal(deals: DealSummary[], id: string, revision?: string): DealSummary {
  const deal = deals.find((item) => item.id === id);
  if (!deal || (revision && revision !== deal.revision)) {
    throw new VaultError("This deal was changed or removed in another tab. Reopen the latest version, or save your work as a new deal.", "conflict");
  }
  return deal;
}

/** Unlocked handle. Callers drop it on lock and abort in-flight writes using the lifetime signal. */
export class DealVault {
  private constructor(
    private readonly crypto: Crypto,
    private readonly storage: VaultStorage,
    private readonly account: string,
    private readonly keyId: string,
    private readonly key: CryptoKey,
    private readonly signal?: AbortSignal,
  ) {}

  static async create(crypto: Crypto, storage: VaultStorage, accountId: string, passphrase: string, signal?: AbortSignal): Promise<DealVault> {
    const account = vaultAccountNamespace(accountId);
    const keyId = crypto.randomUUID();
    const commit = crypto.randomUUID();
    const { key, wrapped } = await makeKey(crypto, passphrase, keyScope(account, keyId));
    const catalog = await sealJson(crypto, key, catalogScope(account, keyId, commit), [], MAX_CATALOG_BYTES);
    await storage.write(account, null, { version: 1, keyId, commit, wrapped, catalog, deals: {} }, signal);
    return new DealVault(crypto, storage, account, keyId, key, signal);
  }

  static async unlock(crypto: Crypto, storage: VaultStorage, accountId: string, passphrase: string, signal?: AbortSignal) {
    const account = vaultAccountNamespace(accountId);
    const vault = await storage.read(account);
    if (!vault) throw new VaultError("No encrypted vault was found for this account in this browser.", "storage");
    validateVault(vault);
    const key = await unlockKey(crypto, passphrase, keyScope(account, vault.keyId), vault.wrapped);
    const handle = new DealVault(crypto, storage, account, vault.keyId, key, signal);
    const { deals } = await handle.read();
    return { handle, deals };
  }

  private assertUnlocked() {
    if (this.signal?.aborted) throw new VaultError("The vault was locked.", "locked");
  }

  private async read() {
    this.assertUnlocked();
    const vault = await this.storage.read(this.account);
    if (!vault || vault.keyId !== this.keyId) {
      throw new VaultError("The local vault is missing or has changed. Lock and unlock it to continue.", "conflict");
    }
    validateVault(vault);
    const catalog = await openJson(this.crypto, this.key, catalogScope(this.account, this.keyId, vault.commit), vault.catalog, MAX_CATALOG_BYTES);
    this.assertUnlocked();
    return { vault, deals: validateCatalog(catalog, vault) };
  }

  private async update(vault: EncryptedVault, deals: DealSummary[], boxes: Record<string, CipherBox>) {
    this.assertUnlocked();
    if (Object.values(boxes).reduce((sum, box) => sum + box.data.byteLength, 0) > MAX_VAULT_BYTES) {
      throw new VaultError("This vault has reached its encrypted size limit. Back up and delete a deal to make room.", "limit");
    }
    const commit = this.crypto.randomUUID();
    const catalog = await sealJson(this.crypto, this.key, catalogScope(this.account, this.keyId, commit), deals, MAX_CATALOG_BYTES);
    this.assertUnlocked();
    await this.storage.write(this.account, vault.commit, { ...vault, commit, catalog, deals: boxes }, this.signal);
    return deals;
  }

  private async state(vault: EncryptedVault, deal: DealSummary) {
    const snapshot = await openJson(this.crypto, this.key, dealScope(this.account, this.keyId, deal.id, deal.revision), this.boxOf(vault, deal.id), MAX_DEAL_BYTES);
    this.assertUnlocked();
    return restoreSession(snapshot);
  }

  private boxOf(vault: EncryptedVault, id: string): CipherBox {
    const box = vault.deals[id];
    if (!box) throw new VaultError("The deal catalog does not match the encrypted records.");
    return box;
  }

  private seal(deal: DealSummary, state: SessionState) {
    this.assertUnlocked();
    return sealJson(this.crypto, this.key, dealScope(this.account, this.keyId, deal.id, deal.revision), snapshotSession(state), MAX_DEAL_BYTES);
  }

  private summary(name: string, state: SessionState, archived = false, id = this.crypto.randomUUID(), type: DealType = "Multifamily equity"): DealSummary {
    if (!validType(type)) throw new VaultError("Select a supported deal type.");
    const view = viewOf(state);
    const readiness = assessReadiness(view);
    return {
      id, revision: this.crypto.randomUUID(), name, type, status: statusOf(state, view), archived, updatedAt: new Date().toISOString(),
      review: {
        issues: view.openBlockers + view.openReviews,
        ownership: view.approved ? "Confirmed" : view.canApprove ? "Ready to confirm" : view.filesAdded ? "In review" : "Not started",
        readiness: READINESS.find((label) => label === readiness.label) ?? "Not ready",
      },
    };
  }

  async list() {
    return (await this.read()).deals;
  }

  async open(id: string) {
    const { vault, deals } = await this.read();
    const deal = getDeal(deals, id);
    if (deal.archived) throw new VaultError("Unarchive this deal before opening it.");
    return { deal, deals, state: await this.state(vault, deal) };
  }

  async create(name: string, state: SessionState, limit: number, type?: DealType) {
    const { vault, deals } = await this.read();
    assertCapacity(deals, limit, 1, 1);
    const deal = this.summary(validateDealName(name), state, false, undefined, type);
    const box = await this.seal(deal, state);
    return { deal, deals: await this.update(vault, [deal, ...deals], { ...vault.deals, [deal.id]: box }) };
  }

  async save(target: Pick<DealSummary, "id" | "revision">, state: SessionState) {
    const { vault, deals } = await this.read();
    const existing = getDeal(deals, target.id, target.revision);
    if (existing.archived) throw new VaultError("Unarchive this deal before saving.");
    const deal = this.summary(existing.name, state, false, existing.id, existing.type);
    const box = await this.seal(deal, state);
    return { deal, deals: await this.update(vault, deals.map((item) => item.id === deal.id ? deal : item), { ...vault.deals, [deal.id]: box }) };
  }

  async duplicate(target: DealSummary, name: string, limit: number) {
    const { vault, deals } = await this.read();
    assertCapacity(deals, limit, 1, 1);
    const existing = getDeal(deals, target.id, target.revision);
    const state = await this.state(vault, existing);
    const deal = this.summary(validateDealName(name), state, false, undefined, existing.type);
    const box = await this.seal(deal, state);
    return this.update(vault, [deal, ...deals], { ...vault.deals, [deal.id]: box });
  }

  async change(target: DealSummary, patch: { name?: string; archived?: boolean; type?: DealType }, limit: number) {
    const { vault, deals } = await this.read();
    const existing = getDeal(deals, target.id, target.revision);
    const name = patch.name === undefined ? existing.name : validateDealName(patch.name);
    const archived = patch.archived ?? existing.archived;
    const type = patch.type ?? existing.type;
    if (type !== undefined && !validType(type)) throw new VaultError("Select a supported deal type.");
    if (existing.archived && !archived) assertCapacity(deals, limit, 1, 0);
    if (name === existing.name && archived === existing.archived && type === existing.type) return { deal: existing, deals };
    const deal = { ...existing, name, archived, type, revision: this.crypto.randomUUID(), updatedAt: new Date().toISOString() };
    const box = await this.seal(deal, await this.state(vault, existing));
    return { deal, deals: await this.update(vault, deals.map((item) => item.id === deal.id ? deal : item), { ...vault.deals, [deal.id]: box }) };
  }

  async delete(target: DealSummary) {
    const { vault, deals } = await this.read();
    getDeal(deals, target.id, target.revision);
    const boxes = { ...vault.deals };
    delete boxes[target.id];
    return this.update(vault, deals.filter((item) => item.id !== target.id), boxes);
  }

  async backup(passphrase: string, target?: DealSummary) {
    const { vault, deals } = await this.read();
    const selected = target ? [getDeal(deals, target.id, target.revision)] : deals;
    if (selected.length === 0) throw new VaultError("Save a deal before creating a backup.");
    // The total of encrypted record sizes is a cheap upper-bound check before opening any records.
    if (selected.reduce((sum, deal) => sum + this.boxOf(vault, deal.id).data.byteLength - 16, 0) > MAX_BACKUP_PAYLOAD_BYTES) {
      throw new VaultError("These deals are too large for one backup. Download individual deal backups instead.", "limit");
    }
    const entries: BackupEntry[] = [];
    for (const deal of selected) {
      entries.push({ name: deal.name, type: deal.type, archived: deal.archived, snapshot: snapshotSession(await this.state(vault, deal)) });
    }
    const result = await makeBackup(this.crypto, passphrase, { version: 1, deals: entries });
    this.assertUnlocked();
    return result;
  }

  async restore(file: Blob, passphrase: string, limit: number, archiveAll = false) {
    this.assertUnlocked();
    const backup = await readBackup(this.crypto, passphrase, file);
    this.assertUnlocked();
    const restored = backupEntries(backup);
    const { vault, deals } = await this.read();
    assertCapacity(deals, limit, archiveAll ? 0 : restored.filter((item) => !item.archived).length, restored.length);
    const boxes = { ...vault.deals };
    const entries: DealSummary[] = [];
    for (const entry of restored) {
      const deal = this.summary(entry.name, entry.state, archiveAll || entry.archived, undefined, entry.type);
      boxes[deal.id] = await this.seal(deal, entry.state);
      entries.push(deal);
    }
    return { count: entries.length, deals: await this.update(vault, [...entries, ...deals], boxes) };
  }
}
