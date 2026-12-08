"use client";

import { useId, useState, type FormEvent } from "react";
import { LockKeyhole } from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button, ButtonLink, Callout, Field, Pill, inputClass } from "@/components/ui";
import { useSession } from "@/session/store";
import { useOptionalVault, useVault, vaultMessage } from "@/vault/provider";

/** Place above the workspace only once, inside the shared VaultProvider. */
export function DealControls() {
  const vault = useOptionalVault();
  if (!vault || vault.phase === "inactive") return null;
  return (
    <aside aria-label="Saved deal controls" className="mx-auto max-w-[1320px] px-4 pt-5 sm:px-6">
      {vault.phase === "unlocked" ? <UnlockedControls key={vault.sessionGeneration} /> : (
        <Callout tone="info" title={vault.lockReason === "idle" ? "Vault locked after 15 minutes without activity" : "Professional deal vault is locked"}>
          <div className="flex flex-wrap items-center gap-2">
            <span>{vault.lockReason === "idle" ? "Unsaved work was cleared. Unlock to resume your last saved deal." : "Open your dashboard to start or resume an encrypted deal."}</span>
            <ButtonLink href="/deals/" size="sm">Go to deal dashboard</ButtonLink>
          </div>
        </Callout>
      )}
    </aside>
  );
}

function UnlockedControls() {
  const vault = useVault();
  const { state } = useSession();
  const labelId = useId();
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<"reload" | "lock" | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const hasRoom = vault.deals.filter((deal) => !deal.archived).length < vault.limit;
  const current = vault.deals.find((deal) => deal.id === vault.opened?.id);
  const stale = vault.opened && (!current || current.revision !== vault.opened.revision);

  async function perform(task: () => Promise<void>, success?: string) {
    setError("");
    setNotice("");
    try { await task(); if (success) setNotice(success); }
    catch (error) { setError(vaultMessage(error)); }
  }

  function saveNew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "");
    void perform(async () => { await vault.create(name, true); setCreating(false); }, "Saved as a new encrypted deal.");
  }

  function reload() {
    const id = vault.opened?.id;
    if (id) void perform(() => vault.open(id));
  }

  return (
    <div className="space-y-3 rounded-lg border border-line bg-surface px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-ink">
          <LockKeyhole className="h-4 w-4 shrink-0 text-accent-strong" aria-hidden />
          <span className="break-all font-semibold">{vault.opened?.name ?? "Local deal vault"}</span>
          {vault.opened ? <Pill tone={vault.hasUnsavedChanges ? "warn" : "ok"}>{vault.hasUnsavedChanges ? "Unsaved changes" : "Saved on this device"}</Pill> : <Pill>Not linked to a saved deal</Pill>}
        </div>
        <div className="flex flex-wrap gap-2">
          {vault.opened ? <Button size="sm" variant="primary" disabled={vault.busy || !vault.hasUnsavedChanges || Boolean(stale)}
            onClick={() => void perform(() => vault.save(), "Current reconciliation saved.")}>Save changes</Button> : null}
          <Button size="sm" disabled={vault.busy || !hasRoom || (!vault.opened && !vault.hasUnsavedChanges)}
            onClick={() => setCreating((value) => !value)}>Save as new deal</Button>
          <ButtonLink size="sm" href="/deals/">Deal dashboard</ButtonLink>
          <Button size="sm" onClick={() => vault.hasUnsavedChanges ? setConfirm("lock") : vault.lock()}>Lock vault</Button>
        </div>
      </div>
      {stale || vault.needsRefresh ? (
        <Callout tone="warn" title={stale ? "This saved deal changed in another tab" : "Another tab changed the vault"}>
          <div className="flex flex-wrap items-center gap-2">
            {stale ? <span>Reopen the saved version or keep your current work by saving it as a new deal.</span> : null}
            {current && !current.archived ? <Button size="sm" disabled={vault.busy} onClick={() => vault.hasUnsavedChanges ? setConfirm("reload") : reload()}>Reopen saved version</Button> : null}
            {vault.needsRefresh ? <Button size="sm" disabled={vault.busy} onClick={() => void perform(() => vault.refresh())}>Refresh saved deals</Button> : null}
          </div>
        </Callout>
      ) : null}
      {error ? <Callout tone="danger" role="alert">{error}</Callout> : null}
      {notice ? <Callout tone="ok" role="status">{notice}</Callout> : null}
      {creating ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={saveNew}>
          <Field label="Dashboard label" htmlFor={labelId}>
            <input id={labelId} className={inputClass} name="name" required maxLength={120} autoComplete="off"
              defaultValue={vault.opened ? `${vault.opened.name.slice(0, 111)} (copy)` : state.dealName} />
          </Field>
          <Button type="submit" variant="primary" disabled={vault.busy || !hasRoom}>Save encrypted deal</Button>
          <Button disabled={vault.busy} onClick={() => setCreating(false)}>Cancel</Button>
        </form>
      ) : null}
      <ConfirmDialog open={confirm !== null} title="Discard unsaved work?" confirmLabel={confirm === "lock" ? "Lock vault" : "Reopen saved version"} danger
        onCancel={() => setConfirm(null)} onConfirm={() => { const task = confirm; setConfirm(null); if (task === "lock") vault.lock(); else reload(); }}>
        <p>Changes since your last save will be cleared from this tab. The saved version will stay encrypted in the vault.</p>
      </ConfirmDialog>
    </div>
  );
}
