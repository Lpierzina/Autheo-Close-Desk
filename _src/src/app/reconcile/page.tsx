import type { Metadata } from "next";
import { DealControls } from "@/components/professional/deal-controls";
import { Workspace } from "@/components/workspace/workspace";

export const metadata: Metadata = { title: "Reconciliation" };

export default function ReconcilePage() {
  return <><DealControls /><Workspace /></>;
}
