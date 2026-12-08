"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Archive, LockKeyhole } from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button, ButtonLink, Callout, Card, EmptyState, Field, PageHeader, Pill, inputClass, type Tone } from "@/components/ui";
import { downloadText } from "@/lib/download";
import { activeDealLimit, DEAL_TYPES, type DealSummary } from "@/vault/deals";
import { MAX_BACKUP_FILE_BYTES, VaultError } from "@/vault/crypto";
import { useVault, vaultMessage } from "@/vault/provider";

const protection = "Saved deals are encrypted in this browser. The passphrase is separate from your sign-in, and Close Desk cannot recover it.";

export function DealDashboard({ accountId, dealLimit }: { accountId: string; dealLimit: number }) {
  const vault = useVault();
  return (
    <main className="mx-auto max-w-[1320px] space-y-5 px-4 py-6 sm:px-6">
      <PageHeader title="Deal dashboard" eyebrow="Professional" description="Save and resume reconciliations, track close status, and make encrypted backups." />
      {vault.accountId !== accountId || vault.phase === "inactive" ? (
        <Callout title="Professional access required">Sign in with a verified Professional entitlement to open the deal vault.</Callout>
      ) : vault.phase === "checking" ? (
        <Callout role="status">Checking this browser for an encrypted vault…</Callout>
      ) : vault.phase === "unavailable" ? (
        <Callout tone="warn" title="Encrypted storage is unavailable">
          {vault.problem} <RetryVault />
        </Callout>
      ) : vault.phase !== "unlocked" ? (
        <VaultAccess key={vault.phase} create={vault.phase === "missing"} />
      ) : (
        <UnlockedDashboard limit={Math.min(vault.limit, activeDealLimit(dealLimit))} />
      )}
    </main>
  );
}

function RetryVault() {
  const vault = useVault();
  const [error, setError] = useState("");
  return (
    <>
      <Button size="sm" disabled={vault.busy} className="ml-1" onClick={() => void vault.refresh().catch((failure) => setError(vaultMessage(failure)))}>Try again</Button>
      {error ? <span role="alert" className="ml-2">{error}</span> : null}
    </>
  );
}

function VaultAccess({ create }: { create: boolean }) {
  const vault = useVault();
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const entries = new FormData(form);
    const passphrase = String(entries.get("passphrase") ?? "");
    const confirmation = String(entries.get("confirmation") ?? "");
    form.reset();
    setError("");
    try {
      if (create && passphrase !== confirmation) throw new VaultError("The two passphrases do not match.");
      await vault.unlock(passphrase, create);
    } catch (failure) { setError(vaultMessage(failure)); }
  }
  return (
    <Card className="max-w-xl space-y-4 p-5 sm:p-6">
      <h2 className="flex items-center gap-2 text-base font-semibold text-ink">
        <LockKeyhole className="h-5 w-5" aria-hidden /> {create ? "Set up your local vault" : "Unlock your local vault"}
      </h2>
      <p className="text-sm text-ink-2">{protection}</p>
      {vault.lockReason === "idle" ? <Callout tone="info">The vault locked after 15 minutes without activity. Unsaved work was cleared.</Callout> : null}
      {create ? <p className="text-sm text-ink-2">Use at least 12 characters. Keep the passphrase somewhere safe, then export a backup after saving your first deal.</p> : null}
      <form className="space-y-3" onSubmit={(event) => void submit(event)}>
        <PassphraseField create={create} />
        {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
        <Button type="submit" variant="primary" disabled={vault.busy}>{create ? "Create vault" : "Unlock vault"}</Button>
      </form>
    </Card>
  );
}

function PassphraseField({ create, backup = false }: { create: boolean; backup?: boolean }) {
  const id = useId();
  return (
    <>
      <Field label={backup ? "Backup passphrase" : "Vault passphrase"} htmlFor={`${id}-passphrase`}>
        <input id={`${id}-passphrase`} className={inputClass} name="passphrase" type="password"
          minLength={create ? 12 : 1} maxLength={256} required autoComplete={create ? "new-password" : "current-password"} />
      </Field>
      {create ? (
        <Field label="Repeat passphrase" htmlFor={`${id}-confirmation`}>
          <input id={`${id}-confirmation`} className={inputClass} name="confirmation" type="password" minLength={12} maxLength={256} required autoComplete="new-password" />
        </Field>
      ) : null}
    </>
  );
}

type NameForm = { mode: "create" } | { mode: "rename" | "duplicate"; deal: DealSummary };
type BackupForm = { mode: "export"; deal?: DealSummary } | { mode: "restore" };
type Confirmation = {
  title: string; label: string; description: ReactNode; action: () => void; danger?: boolean;
};

const statusTone: Record<DealSummary["status"], Tone> = {
  "Not started": "neutral", "In progress": "info", "Blocked": "danger", "Needs review": "warn", "Ready to confirm": "ok", "Confirmed": "ok",
};

function UnlockedDashboard({ limit }: { limit: number }) {
  const vault = useVault();
  const router = useRouter();
  const prefix = useId();
  const [nameForm, setNameForm] = useState<NameForm | null>(null);
  const [backupForm, setBackupForm] = useState<BackupForm | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const active = vault.deals.filter((deal) => !deal.archived);
  const archived = vault.deals.filter((deal) => deal.archived);
  const canAdd = active.length < limit;
  const canSave = active.some((deal) => deal.id === vault.opened?.id && deal.revision === vault.opened.revision);

  async function perform(task: () => Promise<void>) {
    setError("");
    setNotice("");
    try { await task(); } catch (failure) { setError(vaultMessage(failure)); }
  }

  function discard(label: string, action: () => void) {
    if (!vault.hasUnsavedChanges) action();
    else setConfirm({
      title: "Discard unsaved work?", label, action, danger: true,
      description: <p>The current reconciliation has unsaved changes. Save it before continuing if you want to keep those changes.</p>,
    });
  }

  function open(deal: DealSummary, reports = false) {
    const destination = reports ? "/reconcile/#professional-reports" : "/reconcile/";
    if (vault.opened?.id === deal.id && vault.opened.revision === deal.revision) {
      router.push(destination);
      return;
    }
    discard("Open saved deal", () => void perform(async () => {
      await vault.open(deal.id);
      router.push(destination);
    }));
  }

  function archive(deal: DealSummary) {
    const archived = !deal.archived;
    const action = () => void perform(async () => {
      await vault.archive(deal, archived);
      setNotice(archived ? "Deal archived." : "Deal returned to active deals.");
    });
    if (archived && vault.opened?.id === deal.id && vault.hasUnsavedChanges) discard("Archive saved deal", action);
    else action();
  }

  function remove(deal: DealSummary) {
    setConfirm({
      title: "Delete this saved deal?", label: "Delete saved deal", danger: true,
      description: <p>“{deal.name}” will be removed from this browser, along with any open unsaved work for it. Previously downloaded backups are not affected.</p>,
      action: () => void perform(async () => { await vault.remove(deal); setNotice("Deal deleted."); }),
    });
  }

  function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!nameForm) return;
    const data = new FormData(event.currentTarget);
    const name = String(data.get("name") ?? "");
    const type = DEAL_TYPES.find((value) => value === data.get("type"));
    const task = nameForm;
    const action = () => void perform(async () => {
      if (task.mode === "create") {
        await vault.create(name, false, type);
        router.push("/reconcile/");
      } else if (task.mode === "rename") {
        await vault.rename(task.deal, name, type);
        setNotice("Deal details updated.");
      } else {
        await vault.duplicate(task.deal, name);
        setNotice("Deal duplicated from the last saved version.");
      }
      setNameForm(null);
    });
    if (task.mode === "create") discard("Create new deal", action);
    else action();
  }

  function submitBackup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!backupForm) return;
    const form = event.currentTarget;
    const entries = new FormData(form);
    const passphrase = String(entries.get("passphrase") ?? "");
    const confirmation = String(entries.get("confirmation") ?? "");
    const task = backupForm;
    const file = entries.get("file");
    const archiveAll = entries.get("archive-all") === "on";
    // Drop the secrets promptly; keep the file selection and restore choice on a failed attempt.
    for (const input of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) input.value = "";
    void perform(async () => {
      if (task.mode === "export") {
        if (passphrase !== confirmation) throw new VaultError("The two passphrases do not match.");
        const content = await vault.backup(passphrase, task.deal);
        const date = new Date().toISOString().slice(0, 10);
        downloadText(`close-desk-${task.deal ? "deal" : "vault"}-${date}.closedesk`, content, "application/json");
        setNotice("Encrypted backup downloaded. Keep the passphrase separately.");
      } else {
        if (!(file instanceof File) || file.size === 0 || file.size > MAX_BACKUP_FILE_BYTES) {
          throw new VaultError("Choose a non-empty encrypted Close Desk backup within the 128 MB file limit.");
        }
        const count = await vault.restore(file, passphrase, archiveAll);
        setNotice(`Restored ${count} ${count === 1 ? "deal" : "deals"} as new copies.`);
      }
      setBackupForm(null);
    });
  }

  function list(deals: DealSummary[]) {
    return (
      <ul className="divide-y divide-line">
        {[...deals].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((deal) => (
          <li key={deal.id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <div className="min-w-[220px] max-w-full">
              <p className="break-words text-sm font-semibold text-ink">{deal.name}</p>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-ink-3">
                <Pill tone={statusTone[deal.status]}>{deal.status}</Pill>
                <span>{deal.type ?? "Multifamily equity"}</span>
                <time dateTime={deal.updatedAt}>Saved {new Date(deal.updatedAt).toLocaleString()}</time>
              </div>
              {deal.review ? (
                <p className="mt-1 text-xs text-ink-2">
                  {deal.review.issues} open issues · Ownership: {deal.review.ownership} · Tokenization: {deal.review.readiness}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-1">
              {!deal.archived ? <Button size="sm" variant="primary" disabled={vault.busy} onClick={() => open(deal)}>{vault.opened?.id === deal.id && vault.opened.revision === deal.revision ? "Resume" : "Open"}</Button> : null}
              {!deal.archived ? <Button size="sm" disabled={vault.busy} onClick={() => open(deal, true)}>Reports</Button> : null}
              <Button size="sm" disabled={vault.busy} onClick={() => { setBackupForm(null); setNameForm({ mode: "rename", deal }); }}>Rename</Button>
              <Button size="sm" disabled={vault.busy || !canAdd} onClick={() => { setBackupForm(null); setNameForm({ mode: "duplicate", deal }); }}>Duplicate</Button>
              <Button size="sm" disabled={vault.busy || (deal.archived && !canAdd)} onClick={() => archive(deal)}>{deal.archived ? "Unarchive" : "Archive"}</Button>
              <Button size="sm" disabled={vault.busy} onClick={() => { setNameForm(null); setBackupForm({ mode: "export", deal }); }}>Back up</Button>
              <Button size="sm" variant="danger" disabled={vault.busy} onClick={() => remove(deal)}>Delete</Button>
            </div>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-ink-2"><span className="font-semibold">{active.length} / {limit}</span> active deals · {archived.length} archived</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={vault.busy || !canAdd} onClick={() => { setBackupForm(null); setNameForm({ mode: "create" }); }}>New deal</Button>
          <Button disabled={vault.busy || vault.deals.length === 0} onClick={() => { setNameForm(null); setBackupForm({ mode: "export" }); }}>Back up all</Button>
          <Button disabled={vault.busy} onClick={() => { setNameForm(null); setBackupForm({ mode: "restore" }); }}>Restore backup</Button>
          <Button onClick={() => discard("Lock vault", () => vault.lock())}><LockKeyhole className="h-4 w-4" aria-hidden /> Lock vault</Button>
        </div>
      </div>
      {!canAdd ? <Callout tone="info">Archive an active deal to make room for a new one. Archived deals remain in the vault and are included in full backups.</Callout> : null}
      {vault.hasUnsavedChanges ? (
        <Callout tone="warn" title="The current workspace has unsaved changes">
          <div className="flex flex-wrap gap-2">
            {canSave ? (
              <Button variant="primary" size="sm" disabled={vault.busy} onClick={() => void perform(async () => {
                await vault.save();
                setNotice("Current reconciliation saved.");
              })}>Save changes</Button>
            ) : null}
            <ButtonLink href="/reconcile/" size="sm">Return to reconciliation</ButtonLink>
          </div>
        </Callout>
      ) : null}
      {vault.needsRefresh ? (
        <Callout tone="warn" title="Another tab changed the vault">
          <Button size="sm" disabled={vault.busy} onClick={() => void perform(() => vault.refresh())}>Refresh saved deals</Button>
        </Callout>
      ) : null}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {notice ? <Callout tone="ok" role="status">{notice}</Callout> : null}
      {nameForm ? (
        <Card className="max-w-xl p-5">
          <form key={nameForm.mode === "create" ? nameForm.mode : `${nameForm.mode}:${nameForm.deal.id}`} className="space-y-3" onSubmit={submitName}>
            <h2 className="font-semibold text-ink">{nameForm.mode === "create" ? "New deal" : nameForm.mode === "rename" ? "Rename deal" : "Duplicate saved deal"}</h2>
            <Field label="Dashboard label" htmlFor={`${prefix}-name`} hint="This label identifies the saved deal here. It does not rename reconciliation exports.">
              <input id={`${prefix}-name`} className={inputClass} name="name" required maxLength={120} autoComplete="off"
                defaultValue={nameForm.mode === "create" ? "" : nameForm.mode === "rename" ? nameForm.deal.name : `${nameForm.deal.name.slice(0, 111)} (copy)`} />
            </Field>
            {nameForm.mode !== "duplicate" && <Field label="Deal type" htmlFor={`${prefix}-type`}>
              <select id={`${prefix}-type`} className={inputClass} name="type" defaultValue={nameForm.mode === "rename" ? nameForm.deal.type : DEAL_TYPES[0]}>
                {DEAL_TYPES.map((type) => <option key={type}>{type}</option>)}
              </select>
            </Field>}
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={vault.busy}>{nameForm.mode === "create" ? "Create and open" : nameForm.mode === "rename" ? "Save label" : "Duplicate deal"}</Button>
              <Button disabled={vault.busy} onClick={() => setNameForm(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      ) : null}
      {backupForm ? (
        <Card className="max-w-xl p-5">
          <form key={backupForm.mode === "export" ? `export:${backupForm.deal?.id ?? "all"}` : "restore"} className="space-y-3" onSubmit={submitBackup}>
            <h2 className="font-semibold text-ink">{backupForm.mode === "restore" ? "Restore encrypted backup" : backupForm.deal ? `Back up ${backupForm.deal.name}` : "Back up all saved deals"}</h2>
            <p className="text-sm text-ink-2">{backupForm.mode === "restore"
              ? "Deals are added as new copies. Existing deals will not be overwritten. Use the passphrase chosen when the backup was made."
              : "Backups contain saved versions only. Choose a passphrase you can use to restore this file, even in another browser."}</p>
            {backupForm.mode === "restore" ? (
              <>
                <Field label="Encrypted backup file" htmlFor={`${prefix}-backup`}>
                  <input id={`${prefix}-backup`} className={inputClass} type="file" name="file" accept=".closedesk,.json,application/json" required />
                </Field>
                <label className="flex items-start gap-2 text-sm text-ink-2"><input className="mt-1" type="checkbox" name="archive-all" /> Restore every deal as archived (does not use active slots)</label>
              </>
            ) : null}
            <PassphraseField backup create={backupForm.mode === "export"} />
            <div className="flex gap-2">
              <Button type="submit" variant="primary" disabled={vault.busy}>{backupForm.mode === "restore" ? "Restore deals" : "Download encrypted backup"}</Button>
              <Button disabled={vault.busy} onClick={() => setBackupForm(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      ) : null}
      <Card aria-labelledby={`${prefix}-active`}>
        <h2 id={`${prefix}-active`} className="border-b border-line px-5 py-3 text-[15px] font-semibold text-ink">Active deals</h2>
        {active.length ? list(active) : <EmptyState title="No active deals" description="Create a deal to get started, or restore a previously downloaded encrypted backup." />}
      </Card>
      {archived.length ? (
        <Card aria-labelledby={`${prefix}-archived`}>
          <h2 id={`${prefix}-archived`} className="flex items-center gap-2 border-b border-line px-5 py-3 text-[15px] font-semibold text-ink"><Archive className="h-4 w-4" aria-hidden /> Archived deals</h2>
          {list(archived)}
        </Card>
      ) : null}
      <p className="text-xs text-ink-3">{protection} Clearing browser data removes the local vault. Keep an encrypted backup outside this browser.</p>
      <ConfirmDialog open={Boolean(confirm)} title={confirm?.title ?? ""} confirmLabel={confirm?.label ?? "Continue"} danger={confirm?.danger}
        onCancel={() => setConfirm(null)} onConfirm={() => { const task = confirm; setConfirm(null); task?.action(); }}>
        {confirm?.description}
      </ConfirmDialog>
    </>
  );
}
