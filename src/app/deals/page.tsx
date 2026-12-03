import type { Metadata } from "next";
import { DealsPage } from "@/components/professional/deals-page";

export const metadata: Metadata = { title: "My Deals" };

export default function Page() {
  return <DealsPage />;
}
