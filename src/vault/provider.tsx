"use client";

import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DEFAULT_CURRENCY, emptySession, isEmptySession, SessionError, setDeal, type SessionState } from "@/session/engine";
import { useSession } from "@/session/store";
import { browserCrypto, VaultError } from "./crypto";
import { activeDealLimit, DealVault, validateDealName, vaultAccountNamespace, type DealSummary, type DealType } from "./deals";
import { vaultStorage } from "./storage";

export const VAULT_IDLE_MS = 15 * 60 * 1000;
type Phase = "inactive" | "checking" | "missing" | "locked" | "unlocked" | "unavailable";
type LockReason = "manual" | "idle";

interface VaultContextValue {
  accountId: string | null;
  limit: number;
  phase: Phase;
  busy: boolean;
  needsRefresh: boolean;
  problem: string | null;
  lockReason: LockReason | null;
  deals: DealSummary[];
  opened: DealSummary | null;
  hasUnsavedChanges: boolean;
  /** Key a sensitive editor subtree by this value to discard UI-local selections when work is replaced. */
  sessionGeneration: number;
  lock: (reason?: LockReason) => void;
  /** Call after the reconciliation editor clears its own session. */
  detach: () => void;
  refresh: () => Promise<void>;
  unlock: (passphrase: string, create: boolean) => Promise<void>;
  create: (name: string, fromSession?: boolean, type?: DealType) => Promise<void>;
  open: (id: string) => Promise<void>;
  save: () => Promise<void>;
  rename: (deal: DealSummary, name: string, type?: DealType) => Promise<void>;
  duplicate: (deal: DealSummary, name: string) => Promise<void>;
  archive: (deal: DealSummary, archived: boolean) => Promise<void>;
  remove: (deal: DealSummary) => Promise<void>;
  backup: (passphrase: string, deal?: DealSummary) => Promise<string>;
  restore: (file: Blob, passphrase: string, archiveAll: boolean) => Promise<number>;
}

const VaultContext = createContext<VaultContextValue | null>(null);

export function useVault() {
  const vault = useContext(VaultContext);
  if (!vault) throw new Error("useVault must be used inside VaultProvider");
  return vault;
}

export function useOptionalVault() {
  return useContext(VaultContext);
}

export function vaultMessage(error: unknown): string {
  if (error instanceof VaultError || error instanceof SessionError) return error.message;
  return "The encrypted vault operation could not be completed. Your saved deals were not replaced.";
}

export function VaultProvider({ accountId, dealLimit, children }: { accountId: string | null; dealLimit: number; children: ReactNode }) {
  return <AccountVault key={accountId === null ? "guest" : `account:${accountId}`} accountId={accountId} limit={activeDealLimit(dealLimit)}>{children}</AccountVault>;
}

function AccountVault({ accountId, limit, children }: { accountId: string | null; limit: number; children: ReactNode }) {
  const { state, clear, run } = useSession();
  const [phase, setPhase] = useState<Phase>(accountId ? "checking" : "inactive");
  const [deals, setDeals] = useState<DealSummary[]>([]);
  const [sessionGeneration, incrementGeneration] = useState(0);
  const [opened, setOpened] = useState<{ summary: DealSummary; savedState: SessionState } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [lockReason, setLockReason] = useState<LockReason | null>(null);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const handle = useRef<DealVault | null>(null);
  const hadAccess = useRef(false);
  const lifetime = useRef<AbortController | null>(null);
  const currentOperation = useRef<symbol | null>(null);
  const detachment = useRef(0);
  const channel = useRef<BroadcastChannel | null>(null);

  const detach = useCallback(() => {
    detachment.current += 1;
    setOpened(null);
  }, []);

  const lock = useCallback((reason: LockReason = "manual") => {
    lifetime.current?.abort();
    lifetime.current = null;
    handle.current = null;
    currentOperation.current = null;
    setBusy(false);
    setDeals([]);
    detach();
    setNeedsRefresh(false);
    setLockReason(reason);
    if (accountId && (hadAccess.current || reason === "idle")) setPhase("locked");
    clear();
    incrementGeneration((value) => value + 1);
  }, [accountId, clear, detach]);

  useLayoutEffect(() => () => {
    lifetime.current?.abort();
    lifetime.current = null;
    handle.current = null;
    currentOperation.current = null;
    if (hadAccess.current) clear();
  }, [clear]);

  useEffect(() => {
    if (!accountId) return;
    const account = vaultAccountNamespace(accountId);
    let listening = true;
    async function check() {
      try {
        browserCrypto();
        const found = await vaultStorage.read(account);
        if (listening && !handle.current && !currentOperation.current) setPhase(found ? "locked" : "missing");
      } catch (error) {
        if (listening && !handle.current && !currentOperation.current) {
          setPhase("unavailable");
          setProblem(vaultMessage(error));
        }
      }
    }
    void check();
    if (typeof BroadcastChannel !== "undefined") {
      try {
        const updates = new BroadcastChannel(`autheo-close-desk-vault-v1:${account}`);
        updates.onmessage = (event: MessageEvent<unknown>) => {
          if (event.data !== "updated") return;
          if (handle.current) setNeedsRefresh(true);
          else if (!currentOperation.current) void check();
        };
        channel.current = updates;
      } catch { /* Cross-tab notifications are optional; transactional checks still apply. */ }
    }
    return () => {
      listening = false;
      channel.current?.close();
      channel.current = null;
    };
  }, [accountId]);

  useEffect(() => {
    if (phase !== "unlocked") return;
    let last = Date.now();
    let timer: number;
    function check() {
      window.clearTimeout(timer);
      const remain = VAULT_IDLE_MS - (Date.now() - last);
      if (remain <= 0) lock("idle");
      else timer = window.setTimeout(check, remain);
    }
    function activity() {
      if (Date.now() - last < VAULT_IDLE_MS) last = Date.now();
      check();
    }
    const events = ["pointerdown", "keydown", "wheel"] as const;
    for (const event of events) window.addEventListener(event, activity, { passive: true, capture: true });
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    check();
    return () => {
      window.clearTimeout(timer);
      for (const event of events) window.removeEventListener(event, activity, true);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [phase, lock]);

  async function operation<T>(work: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void, writes = false): Promise<T> {
    if (!accountId) throw new VaultError("Sign in with Professional to use the vault.", "locked");
    if (currentOperation.current) throw new VaultError("Another vault operation is in progress.", "conflict");
    lifetime.current ??= new AbortController();
    const signal = lifetime.current.signal;
    const token = Symbol();
    currentOperation.current = token;
    setBusy(true);
    try {
      const result = await work(signal);
      if (writes && channel.current) {
        try { channel.current.postMessage("updated"); } catch { /* Storage already committed. */ }
      }
      if (signal.aborted || currentOperation.current !== token) throw new VaultError("The vault was locked.", "locked");
      apply(result);
      return result;
    } catch (error) {
      if (signal.aborted) throw new VaultError("The vault was locked.", "locked");
      if (error instanceof VaultError && error.code === "conflict" && handle.current) setNeedsRefresh(true);
      if (error instanceof VaultError && error.code === "conflict" && phase === "missing") setPhase("locked");
      throw error;
    } finally {
      if (currentOperation.current === token) {
        currentOperation.current = null;
        setBusy(false);
      }
    }
  }

  function unlocked() {
    if (!handle.current) throw new VaultError("Unlock the local vault to continue.", "locked");
    return handle.current;
  }

  function replaceSession(next: SessionState) {
    clear();
    run(() => next);
    incrementGeneration((value) => value + 1);
  }

  function sessionHasChanged() {
    let changed = false;
    run((current) => { changed = current !== state; return current; });
    return changed;
  }

  const value: VaultContextValue = {
    accountId, limit, phase, busy, deals, problem, lockReason, needsRefresh, sessionGeneration, lock, detach,
    opened: opened?.summary ?? null,
    hasUnsavedChanges: opened ? opened.savedState !== state : !isEmptySession(state) || state.currency !== DEFAULT_CURRENCY,
    async refresh() {
      await operation(async () => {
        if (handle.current) return { phase: "unlocked" as const, deals: await handle.current.list() };
        if (!accountId) throw new VaultError("Sign in to continue.");
        browserCrypto();
        const found = await vaultStorage.read(vaultAccountNamespace(accountId));
        return { phase: found ? "locked" as const : "missing" as const, deals: [] };
      }, (result) => {
        setPhase(result.phase);
        setDeals(result.deals);
        setNeedsRefresh(false);
        setProblem(null);
      });
    },
    async unlock(passphrase, create) {
      if (!accountId) throw new VaultError("Sign in to continue.");
      await operation(async (signal) => {
        const crypto = browserCrypto();
        if (create) return { handle: await DealVault.create(crypto, vaultStorage, accountId, passphrase, signal), deals: [] };
        return DealVault.unlock(crypto, vaultStorage, accountId, passphrase, signal);
      }, (result) => {
        handle.current = result.handle;
        hadAccess.current = true;
        setPhase("unlocked");
        setDeals(result.deals);
        setLockReason(null);
        setProblem(null);
      }, create);
    },
    async create(name, fromSession = false, type) {
      const next = fromSession ? state : setDeal(emptySession(), { dealName: validateDealName(name) });
      const marker = detachment.current;
      await operation(() => unlocked().create(name, next, limit, type), (result) => {
        setDeals(result.deals);
        if (detachment.current !== marker || (!fromSession && sessionHasChanged())) {
          throw new VaultError("The deal was saved, but the workspace changed. Open the saved deal when you are ready.");
        }
        if (!fromSession) replaceSession(next);
        setOpened({ summary: result.deal, savedState: next });
      }, true);
    },
    async open(id) {
      await operation(() => unlocked().open(id), (result) => {
        if (sessionHasChanged()) throw new VaultError("The current workspace changed while opening the deal. Try again.");
        replaceSession(result.state);
        setDeals(result.deals);
        setOpened({ summary: result.deal, savedState: result.state });
      });
    },
    async save() {
      if (!opened) throw new VaultError("Open a saved deal or save this session as a new deal.");
      await operation(() => unlocked().save(opened.summary, state), (result) => {
        setDeals(result.deals);
        // Clear session may detach the editor while encryption is still in progress.
        setOpened((value) => value?.summary.id === result.deal.id ? { summary: result.deal, savedState: state } : value);
      }, true);
    },
    async rename(deal, name, type) {
      await operation(() => unlocked().change(deal, { name, type }, limit), (result) => {
        setDeals(result.deals);
        setOpened((value) => value?.summary.revision === deal.revision ? { ...value, summary: result.deal } : value);
      }, true);
    },
    async duplicate(deal, name) {
      await operation(() => unlocked().duplicate(deal, name, limit), setDeals, true);
    },
    async archive(deal, archived) {
      await operation(() => unlocked().change(deal, { archived }, limit), (result) => {
        setDeals(result.deals);
        if (archived && opened?.summary.id === deal.id) {
          if (!sessionHasChanged()) replaceSession(emptySession());
          detach();
        }
      }, true);
    },
    async remove(deal) {
      await operation(() => unlocked().delete(deal), (result) => {
        setDeals(result);
        if (opened?.summary.id === deal.id) {
          if (!sessionHasChanged()) replaceSession(emptySession());
          detach();
        }
      }, true);
    },
    async backup(passphrase, deal) {
      return operation(() => unlocked().backup(passphrase, deal), () => {});
    },
    async restore(file, passphrase, archiveAll) {
      const result = await operation(() => unlocked().restore(file, passphrase, limit, archiveAll), (restored) => setDeals(restored.deals), true);
      return result.count;
    },
  };
  return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>;
}
