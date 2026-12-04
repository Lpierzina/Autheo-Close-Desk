"use client";

import { useState } from "react";
import { useAccount } from "@/account/provider";
import { Button } from "@/components/ui";

export function TokenizationInquiry({ requested }: { requested: boolean | null }) {
  const { savePreferences } = useAccount();
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const selected = saved ?? requested;

  async function change() {
    if (selected === null || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await savePreferences({ tokenizationInquiry: !selected });
      setSaved(!selected);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="tokenization-inquiry" className="space-y-3 rounded-lg border border-line bg-surface p-5 md:col-span-2" aria-labelledby="tokenization-inquiry-heading">
      <h2 id="tokenization-inquiry-heading" className="font-semibold text-heading">Custom tokenization interest (optional)</h2>
      <p className="text-sm text-ink-2">Let Autheo know you’re interested. This only records interest on your account so we can count demand; it does not subscribe you to emails or share any deal information.</p>
      <Button disabled={busy || selected === null} onClick={() => void change()}>
        {selected ? "Withdraw interest" : "Register interest"}
      </Button>
      {selected && <p role="status" className="text-sm text-ink-2">Interest registered.</p>}
      {failed && <p role="alert" className="text-sm text-ink-2">Your preference could not be saved. Please try again.</p>}
    </section>
  );
}
