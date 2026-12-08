"use client";

import type { ReactNode } from "react";
import { AccountProvider, useAccount } from "@/account/provider";
import { SessionProvider, useSession } from "@/session/store";
import { VaultProvider } from "@/vault/provider";

function VaultBoundary({ children }: { children: ReactNode }) {
  const { professional, accountId, dealLimit } = useAccount();
  return <VaultProvider accountId={professional ? accountId : null} dealLimit={dealLimit}>{children}</VaultProvider>;
}

function AccountBoundary({ children }: { children: ReactNode }) {
  const { clear } = useSession();
  return <AccountProvider onSignOut={clear}><VaultBoundary>{children}</VaultBoundary></AccountProvider>;
}

export function AppProviders({ children }: { children: ReactNode }) {
  return <SessionProvider><AccountBoundary>{children}</AccountBoundary></SessionProvider>;
}
