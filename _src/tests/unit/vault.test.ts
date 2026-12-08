import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { emptySession, setDeal, viewOf } from "@/session/engine";
import { startSampleSession } from "@/session/sample";
import { restoreSession, snapshotSession } from "@/session/snapshot";
import { readBackup, makeBackup } from "@/vault/backup";
import { DealVault, vaultAccountNamespace } from "@/vault/deals";
import { MAX_BACKUP_FILE_BYTES, VaultError } from "@/vault/crypto";
import { type EncryptedVault, type VaultStorage } from "@/vault/storage";
import { confirm, resolvedDemo } from "../support/session";

const crypto = webcrypto as unknown as Crypto;
const vaultPass = "local paper lantern garden";
const backupPass = "portable blue sky forest";
const account = "account-a";
const rival = "account-b";
const sensitive = "Confidential Elm Street Offering";
const state = setDeal(emptySession(), { dealName: sensitive, currency: "CAD" });

class MemoryStorage implements VaultStorage {
  records = new Map<string, EncryptedVault>();
  fail = false;
  async read(key: string) { return structuredClone(this.records.get(key) ?? null); }
  async write(key: string, expected: string | null, next: EncryptedVault, signal?: AbortSignal) {
    if (signal?.aborted) throw new VaultError("Aborted.", "locked");
    if (this.fail) throw new VaultError("No space.", "storage");
    if ((this.records.get(key)?.commit ?? null) !== expected) throw new VaultError("Another tab saved.", "conflict");
    this.records.set(key, structuredClone(next));
  }
}

describe("reconciliation snapshots", () => {
  it("round trips staged previews and restores the exact confirmed exports from source and decisions", () => {
    const staged = startSampleSession();
    expect(restoreSession(JSON.parse(JSON.stringify(snapshotSession(staged))))).toEqual(staged);

    const approved = confirm(resolvedDemo());
    const snapshot = JSON.parse(JSON.stringify(snapshotSession(approved)));
    expect(snapshot.confirmation.registerCsv).toBeUndefined();
    const recovered = restoreSession(snapshot);
    expect(recovered).toEqual(approved);
    expect(viewOf(recovered).approved).toBe(true);

    snapshot.confirmation.registerSha256 = "0".repeat(64);
    expect(() => restoreSession(snapshot)).toThrow(/invalid/);
  });

  it("rejects malformed business data, invalid staged cells, and references inconsistent with the record hash", () => {
    const snapshot = JSON.parse(JSON.stringify(snapshotSession(resolvedDemo())));
    snapshot.work.records[0].data.requested_amount = "NaN";
    expect(() => restoreSession(snapshot)).toThrow(/invalid/);
    snapshot.work.records[0].data.requested_amount = "5.00";
    expect(() => restoreSession(snapshot)).toThrow(/invalid/);

    const staged = JSON.parse(JSON.stringify(snapshotSession(startSampleSession())));
    const cells = staged.work.staged.subscriptions.parsed.rows[0].cells;
    cells[Object.keys(cells)[0]!] = [];
    expect(() => restoreSession(staged)).toThrow(/invalid/);
  });
});

describe("encrypted local deal vault", () => {
  it("keeps labels and snapshots encrypted and binds ciphertext and key wrapping to the correct account", async () => {
    const storage = new MemoryStorage();
    const vault = await DealVault.create(crypto, storage, account, vaultPass);
    const { deal } = await vault.create(sensitive, state, 10);
    const key = vaultAccountNamespace(account);
    const raw = storage.records.get(key)!;
    expect(raw.catalog.data).toBeInstanceOf(ArrayBuffer);
    expect(raw.deals[deal.id]?.data).toBeInstanceOf(ArrayBuffer);
    expect(Object.keys(raw)).toEqual(["version", "keyId", "commit", "wrapped", "catalog", "deals"]);
    for (const box of [raw.wrapped.box, raw.catalog, ...Object.values(raw.deals)]) {
      expect(new TextDecoder().decode(box.data)).not.toContain(sensitive);
    }
    await expect(DealVault.unlock(crypto, storage, account, backupPass)).rejects.toMatchObject({ code: "authentication" });
    await expect(DealVault.unlock(crypto, storage, rival, vaultPass)).rejects.toMatchObject({ code: "storage" });
    storage.records.set(vaultAccountNamespace(rival), structuredClone(raw));
    await expect(DealVault.unlock(crypto, storage, rival, vaultPass)).rejects.toMatchObject({ code: "authentication" });
    const { handle } = await DealVault.unlock(crypto, storage, account, vaultPass);
    await expect(handle.open(deal.id)).resolves.toMatchObject({ state });

    const tampered = new Uint8Array(raw.deals[deal.id]!.data);
    tampered[0] = tampered[0]! ^ 1;
    await expect(handle.open(deal.id)).rejects.toMatchObject({ code: "authentication" });
  });

  it("enforces active limits, archives and duplicates saved versions, and refuses stale edits", async () => {
    const storage = new MemoryStorage();
    const one = await DealVault.create(crypto, storage, account, vaultPass);
    const original = (await one.create("First", state, 1)).deal;
    await expect(one.create("Second", state, 1)).rejects.toMatchObject({ code: "limit" });
    const archived = (await one.change(original, { archived: true }, 1)).deal;
    await expect(one.open(original.id)).rejects.toThrow(/Unarchive/);
    const [copy] = await one.duplicate(archived, "Copy", 1);
    await expect(one.open(copy!.id)).resolves.toMatchObject({ state });
    await expect(one.change(archived, { archived: false }, 1)).rejects.toMatchObject({ code: "limit" });
    const { handle: two } = await DealVault.unlock(crypto, storage, account, vaultPass);
    const renamed = (await two.change(copy!, { name: "Latest label" }, 1)).deal;
    await expect(one.save(copy!, emptySession())).rejects.toMatchObject({ code: "conflict" });
    await expect(one.open(copy!.id)).resolves.toMatchObject({ deal: renamed, state });

    storage.fail = true;
    await expect(two.delete(renamed)).rejects.toMatchObject({ code: "storage" });
    expect(await one.list()).toHaveLength(2);
    storage.fail = false;
    await one.delete(renamed);
    expect(await one.list()).toEqual([archived]);
  });

  it("can only commit one competing write from the same storage revision", async () => {
    const storage = new MemoryStorage();
    const a = await DealVault.create(crypto, storage, account, vaultPass);
    const { handle: b } = await DealVault.unlock(crypto, storage, account, vaultPass);
    const result = await Promise.allSettled([a.create("Tab 1", state, 1), b.create("Tab 2", state, 1)]);
    expect(result.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(result).toContainEqual(expect.objectContaining({ status: "rejected", reason: expect.objectContaining({ code: "conflict" }) }));
    expect(await a.list()).toHaveLength(1);
  });

  it("refuses operations from a locked handle", async () => {
    const lifetime = new AbortController();
    const vault = await DealVault.create(crypto, new MemoryStorage(), account, vaultPass, lifetime.signal);
    lifetime.abort();
    await expect(vault.create("Locked", state, 10)).rejects.toMatchObject({ code: "locked" });
    await expect(vault.list()).rejects.toMatchObject({ code: "locked" });
  });
});

describe("portable encrypted backups", () => {
  it("authenticates backups, restores as copies across account vaults, and handles capacity atomically", async () => {
    const storage = new MemoryStorage();
    const source = await DealVault.create(crypto, storage, account, vaultPass);
    const sourceDeal = (await source.create(sensitive, state, 10, "Other real estate")).deal;
    const another = (await source.create("Archive", emptySession(), 10)).deal;
    await source.change(another, { archived: true }, 10);
    const single = await source.backup(backupPass, sourceDeal);
    const all = await source.backup(backupPass);
    expect(single).not.toContain(sensitive);
    expect(single).not.toContain(account);
    expect(single).not.toContain(sourceDeal.id);
    const target = await DealVault.create(crypto, storage, rival, "separate account passphrase");
    const existing = (await target.create("Existing", state, 1)).deal;
    await expect(target.restore(new Blob([all]), vaultPass, 10)).rejects.toMatchObject({ code: "authentication" });
    await expect(target.restore(new Blob([all]), backupPass, 1)).rejects.toMatchObject({ code: "limit" });
    expect(await target.list()).toEqual([existing]);
    await expect(target.restore(new Blob([all]), backupPass, 1, true)).resolves.toMatchObject({ count: 2 });
    expect((await target.list()).filter((item) => item.archived)).toHaveLength(2);
    await expect(target.restore(new Blob([single]), backupPass, 10)).resolves.toMatchObject({ count: 1 });
    const imported = (await target.list()).find((item) => item.name === sensitive && !item.archived);
    expect(imported?.id).not.toEqual(sourceDeal.id);
    expect(imported).toMatchObject({ type: "Other real estate", review: { issues: 0, ownership: "Not started", readiness: "Not ready" } });
    await expect(target.open(imported!.id)).resolves.toMatchObject({ state });
  });

  it("rejects unsupported, oversized, tampered, and malformed authenticated backups", async () => {
    const storage = new MemoryStorage();
    const vault = await DealVault.create(crypto, storage, account, vaultPass);
    const legitimate = await makeBackup(crypto, backupPass, { version: 1, deals: [{ name: "Valid", archived: false, snapshot: snapshotSession(state) }] });
    const doc = JSON.parse(legitimate);
    doc.payload.data = `${doc.payload.data.startsWith("A") ? "B" : "A"}${doc.payload.data.slice(1)}`;
    await expect(vault.restore(new Blob([JSON.stringify(doc)]), backupPass, 10)).rejects.toMatchObject({ code: "authentication" });
    doc.key.iterations = 2_000_000_000;
    await expect(readBackup(crypto, backupPass, new Blob([JSON.stringify(doc)]))).rejects.toThrow(/not a supported/);
    const invalid = await makeBackup(crypto, backupPass, {
      version: 1,
      deals: [{ name: "Valid", archived: false, snapshot: snapshotSession(state) }, { name: "Invalid", archived: false, snapshot: {} }],
    });
    await expect(vault.restore(new Blob([invalid]), backupPass, 10)).rejects.toThrow(/invalid/);
    expect(await vault.list()).toEqual([]);
    await expect(readBackup(crypto, backupPass, { size: MAX_BACKUP_FILE_BYTES + 1 } as Blob)).rejects.toMatchObject({ code: "limit" });
  });
});
