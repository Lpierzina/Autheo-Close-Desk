"use client";

import { Download } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent } from "react";
import { Button, ButtonLink, Callout, Card, CardHeader, Field, Pill, inputClass } from "@/components/ui";
import { prepareLogo, type ReportLogo } from "@/professional/logo";
import { assessReadiness, EVIDENCE_DISCLAIMER, READINESS_CONTACT_NOTE, READINESS_CTA } from "@/professional/readiness";
import { buildProfessionalReport, currentApproval, MAX_COMPANY_NAME, REPORT_TITLES, type ReportKind } from "@/professional/report-data";
import { renderReportPdf } from "@/professional/report-pdf";
import { useSession } from "@/session/store";

/** Mount inside SessionProvider only after the parent verifies Professional entitlement. */
export function ProfessionalReports() {
  const { state, view } = useSession();
  const [company, setCompany] = useState("");
  const [logo, setLogo] = useState<ReportLogo>();
  const [loadingLogo, setLoadingLogo] = useState(false);
  const [logoError, setLogoError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const logoRequest = useRef({ sequence: 0 });
  const downloads = useRef(new Map<string, number>());
  const companyId = useId();
  const logoId = useId();
  const confirmationId = useId();
  const readiness = useMemo(() => assessReadiness(view), [view]);
  const confirmed = currentApproval(state, view) !== null;

  useEffect(() => {
    const liveDownloads = downloads.current;
    const request = logoRequest.current;
    return () => {
      request.sequence++;
      for (const [url, timer] of liveDownloads) {
        window.clearTimeout(timer);
        URL.revokeObjectURL(url);
      }
      liveDownloads.clear();
    };
  }, []);

  async function selectLogo(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const request = ++logoRequest.current.sequence;
    setLogo(undefined);
    setLogoError("");
    setLoadingLogo(true);
    try {
      const prepared = await prepareLogo(file);
      if (request === logoRequest.current.sequence) setLogo(prepared);
    } catch (reason) {
      if (request === logoRequest.current.sequence) {
        setLogoError(reason instanceof Error ? reason.message : "The logo could not be prepared.");
      }
    } finally {
      if (request === logoRequest.current.sequence) setLoadingLogo(false);
    }
  }

  function removeLogo() {
    logoRequest.current.sequence++;
    setLogo(undefined);
    setLogoError("");
    setLoadingLogo(false);
  }

  function download(kind: ReportKind) {
    setError("");
    setNotice("");
    try {
      const report = buildProfessionalReport(kind, state, view, company);
      const bytes = renderReportPdf(report, logo);
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = report.filename;
      anchor.rel = "noopener";
      anchor.hidden = true;
      document.body.appendChild(anchor);
      downloads.current.set(url, window.setTimeout(() => {
        URL.revokeObjectURL(url);
        downloads.current.delete(url);
      }, 60_000));
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      setNotice(`${report.filename} was handed to your browser to save.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The PDF could not be prepared.");
    }
  }

  return (
    <Card id="professional-reports">
      <CardHeader
        title="Professional reports"
        description="Create branded PDFs from this workspace. The files and logo stay in this browser; nothing is sent."
        action={<Pill tone="ok">Professional</Pill>}
      />
      <div className="space-y-4 px-5 py-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field htmlFor={companyId} label="Company name" optional>
            <input id={companyId} className={inputClass} value={company} maxLength={MAX_COMPANY_NAME} autoComplete="off"
              onChange={(event) => setCompany(event.target.value)} />
          </Field>
          <Field htmlFor={logoId} label="Company logo" optional error={logoError}
            hint="PNG or JPEG, up to 2 MB and 2,048 pixels per side.">
            <input id={logoId} className={inputClass} type="file" accept="image/png,image/jpeg"
              aria-describedby={logoError ? `${logoId}-error` : `${logoId}-hint`}
              aria-invalid={Boolean(logoError)} onChange={selectLogo} />
            {loadingLogo || logo ? (
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="text-xs text-ink-3" role="status">{loadingLogo ? "Preparing logo…" : "Logo ready for PDFs."}</span>
                <Button size="sm" variant="ghost" onClick={removeLogo}>{loadingLogo ? "Cancel logo" : "Remove logo"}</Button>
              </div>
            ) : null}
          </Field>
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {(Object.keys(REPORT_TITLES) as ReportKind[]).map((kind) => (
            <Button key={kind} onClick={() => download(kind)} data-testid={`professional-report-${kind}`}
              disabled={loadingLogo || (kind === "register" && !confirmed)}
              aria-describedby={kind === "register" ? confirmationId : undefined}>
              <Download aria-hidden className="h-4 w-4 shrink-0" />
              {REPORT_TITLES[kind]} PDF
            </Button>
          ))}
        </div>
        <p id={confirmationId} className="text-xs text-ink-3">
          {confirmed ? "PDFs reflect the current confirmed snapshot." : "PDFs are marked Draft until confirmation. The reviewed register needs a confirmed snapshot."}
        </p>
        <Callout title={`Tokenization readiness: ${readiness.score}/100 · ${readiness.label}`}>
          <p>Based on {readiness.checks.length} workspace evidence checks. Acknowledging an exception does not cure it.</p>
          <ul className="mt-2 space-y-2">
            {readiness.checks.map((check) => <li key={check.id}>
              <span className="font-semibold">{check.met ? "Passed" : "Needs attention"} · {check.label}.</span> {check.detail}
            </li>)}
          </ul>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ButtonLink href="/tokenization" size="sm">{READINESS_CTA}</ButtonLink>
            <span>{READINESS_CONTACT_NOTE}</span>
          </div>
        </Callout>
        <p className="text-xs text-ink-3">{EVIDENCE_DISCLAIMER}</p>
        {error ? <Callout tone="danger" role="alert" title="PDF download unavailable">{error}</Callout> : null}
        {notice ? <p className="text-xs text-ink-2" role="status">{notice}</p> : null}
      </div>
    </Card>
  );
}
