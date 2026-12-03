import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { inspectLogo, MAX_LOGO_BYTES, MAX_LOGO_EDGE } from "@/professional/logo";
import { assessReadiness, EVIDENCE_DISCLAIMER, READINESS_CONTACT_NOTE, READINESS_CTA } from "@/professional/readiness";
import { buildProfessionalReport, type ProfessionalReport } from "@/professional/report-data";
import { renderReportPdf } from "@/professional/report-pdf";
import { stageFile, viewOf } from "@/session/engine";
import { ALLOCATIONS_HEADER, csvOf, FUNDING_HEADER, SUBSCRIPTIONS_HEADER } from "../support/build";
import { acknowledge, confirm, importDemoFiles, importFile, newDeal, resolvedDemo } from "../support/session";

function simpleClose() {
  let state = newDeal();
  state = importFile(state, "subscriptions", "subscriptions.csv", csvOf(SUBSCRIPTIONS_HEADER, ["SUB-1,Investor 1,Class A,100,USD,signed,"])).state;
  state = importFile(state, "funding", "funding.csv", csvOf(FUNDING_HEADER, ["TX-1,SUB-1,,100,USD,cleared,2026-11-02,"])).state;
  return importFile(state, "allocations", "allocations.csv", csvOf(ALLOCATIONS_HEADER, ["SUB-1,Class A,100,10,USD"])).state;
}

function reportText(report: ProfessionalReport) {
  return Array.from(report.blocks, ({ heading, lines }) => [heading, ...lines].join("\n")).join("\n");
}

function pdfStreams(bytes: Buffer): string {
  return [...bytes.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map((match) => {
      try {
        return inflateSync(Buffer.from(match[1] ?? "", "latin1")).toString("latin1");
      } catch {
        return match[1];
      }
    }).join("\n");
}

describe("tokenization readiness", () => {
  it("is deterministic, starts at zero and requires a confirmed snapshot for a full score", () => {
    expect(assessReadiness(viewOf(newDeal()))).toMatchObject({ status: "not_started", score: 0 });
    const state = simpleClose();
    const view = viewOf(state);
    expect(assessReadiness(view)).toEqual(assessReadiness(view));
    expect(assessReadiness(view)).toMatchObject({ status: "needs_attention", score: 88 });
    expect(assessReadiness(viewOf(confirm(state)))).toMatchObject({ status: "ready_for_discussion", score: 100 });
  });

  it("does not mistake acknowledgment or confirmation for a data cure", () => {
    const draft = importDemoFiles(newDeal()).state;
    const after = acknowledge(draft, "SUB-1012::CLASS A", "EXCESS_FUNDING");
    const beforeReadiness = assessReadiness(viewOf(draft));
    expect(assessReadiness(viewOf(after))).toMatchObject({
      openBlockers: beforeReadiness.openBlockers,
      openReviews: beforeReadiness.openReviews - 1,
      acknowledgedExceptions: 1,
      resolvedExceptions: 0,
    });
    const reviewed = assessReadiness(viewOf(confirm(resolvedDemo())));
    expect(reviewed).toMatchObject({ status: "needs_attention", openBlockers: 0, openReviews: 0, acknowledgedExceptions: 3 });
    expect(reviewed.resolvedExceptions).toBeGreaterThan(0);
    expect(reviewed.checks.find(({ id }) => id === "exceptions")?.met).toBe(false);
  });

  it("flags repeated investor references as potential duplicates, even across subscriptions", () => {
    const state = importFile(newDeal(), "subscriptions", "subscriptions.csv", csvOf(SUBSCRIPTIONS_HEADER, [
      "SUB-1,Investor 1,Class A,100,USD,signed,",
      "SUB-2,investor 1,Class B,50,USD,signed,",
    ])).state;
    expect(assessReadiness(viewOf(state)).checks.find(({ id }) => id === "duplicates")).toMatchObject({
      met: false, detail: expect.stringContaining("1 investor references"),
    });
  });

  it("flags skipped invalid source rows and invalidated confirmations", () => {
    const draft = importDemoFiles(newDeal()).state;
    expect(assessReadiness(viewOf(draft)).checks.find(({ id }) => id === "sources")).toMatchObject({
      met: false, detail: expect.stringContaining("Invalid rows left out"),
    });
    const state = confirm(simpleClose());
    const staged = stageFile(state, "funding", { filename: "pending.csv", bytes: new TextEncoder().encode(csvOf(FUNDING_HEADER, ["TX-1,SUB-1,,100,USD,cleared,2026-11-02,"])) });
    expect(assessReadiness(viewOf(staged)).score).toBeLessThan(100);
    expect(() => buildProfessionalReport("register", staged, viewOf(staged), "")).toThrow(/confirm/i);
  });
});

describe("professional report data", () => {
  it("uses validated totals and source evidence, with history labeled separately from decisions in effect", () => {
    const state = resolvedDemo();
    const view = viewOf(state);
    const summary = buildProfessionalReport("closing", state, view, " Sponsor LLC ");
    expect(summary).toMatchObject({ companyName: "Sponsor LLC", status: "Draft", disclaimer: EVIDENCE_DISCLAIMER });
    expect(summary.filename).toMatch(/closing-summary-DRAFT\.pdf$/);
    expect(reportText(summary)).toContain(`Net cleared funding: USD ${view.result.summary.netClearedFunding}`);
    expect(reportText(summary)).toContain("Outstanding against signed commitments");
    expect(reportText(summary)).toContain("Source file SHA-256:");
    const text = reportText(buildProfessionalReport("reconciliation", state, view, "Sponsor LLC"));
    expect(text).toContain("Acknowledged, not cured");
    expect(text).toContain("Funding: WIRE-20338");
    expect(text).toContain("Linked funding");
    expect(text).toContain("Accepted incoming record");
    expect(text).toContain("Applied to an item visible in the current reconciliation.");
    expect(text).toContain(state.decisions[0]?.note);
  });

  it("gates the reviewed register on a current confirmation and retains the CSV checksum", () => {
    const draft = simpleClose();
    expect(() => buildProfessionalReport("register", draft, viewOf(draft), "")).toThrow(/confirm/i);
    const state = confirm(draft);
    const view = viewOf(state);
    const report = buildProfessionalReport("register", state, view, "");
    expect(report).toMatchObject({ status: "Confirmed snapshot", fingerprint: state.approval?.fingerprint });
    expect(reportText(report)).toContain(state.approval?.registerSha256);
    expect(reportText(report)).toContain("Investor 1 | Class A | SUB-1");
    expect(reportText(report)).toContain("Approved amount: USD 100.00 | Approved units: 10");
    expect(reportText(report)).toContain("Class A: 10 reviewed units");
    expect(() => buildProfessionalReport("register", state, { ...view, fingerprint: "stale" }, "")).toThrow(/confirm/i);
  });
});

describe("local PDF generation", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNgYPj/HwADAgH/xCAAOgAAAABJRU5ErkJggg==", "base64");
  function toArrayBuffer(bytes: Buffer): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
  }

  it("embeds local branding and paginates actual reconciliation data without remote PDF actions", () => {
    const state = resolvedDemo();
    const report = buildProfessionalReport("reconciliation", state, viewOf(state), "Sponsor LLC");
    const bytes = Buffer.from(renderReportPdf(report, { png, width: 1, height: 1 }));
    const raw = bytes.toString("latin1");
    const text = pdfStreams(bytes);
    expect(raw).toMatch(/^%PDF-/);
    expect(raw).toMatch(/\/Subtype \/Image/);
    expect(raw.match(/\/Type \/Page\b/g)?.length).toBeGreaterThan(1);
    // jsPDF opens to the first page with a FitH destination; there are no executable or remote actions.
    expect(raw).not.toMatch(/\/(?:URI|Launch|GoToR|JavaScript|Annots)\b/);
    expect(text).toContain("Sponsor LLC");
    expect(text).toContain("Investor reconciliation");
    expect(text).toContain("Reviewer decision history");
    expect(text).toContain("For reconciliation and review evidence only.");
  });

  it("writes the readiness CTA as plain text with no attached URL", () => {
    const state = simpleClose();
    const report = buildProfessionalReport("readiness", state, viewOf(state), "");
    expect(reportText(report)).toContain(READINESS_CONTACT_NOTE);
    const bytes = Buffer.from(renderReportPdf(report));
    expect(pdfStreams(bytes)).toContain(READINESS_CTA);
    expect(bytes.toString("latin1")).not.toContain("/URI");
  });

  it("writes the closing totals and confirmed register lines to their PDFs", () => {
    const state = confirm(simpleClose());
    const view = viewOf(state);
    for (const [kind, expected] of [
      ["closing", "Net cleared funding: USD 100.00"],
      ["register", "Investor 1 | Class A | SUB-1"],
    ] as const) {
      const report = buildProfessionalReport(kind, state, view, "Sponsor LLC");
      const text = pdfStreams(Buffer.from(renderReportPdf(report)));
      expect(text).toContain(expected);
      expect(text).toContain("Confirmed snapshot");
    }
  });

  it("refuses oversized PDF output without silently omitting report lines", () => {
    const state = simpleClose();
    const report = buildProfessionalReport("reconciliation", state, viewOf(state), "");
    report.blocks = {
      *[Symbol.iterator]() {
        for (let i = 0; i < 10_000; i++) yield { heading: `Row ${i}`, lines: ["Source evidence", "Reviewer decision"] };
      },
    };
    expect(() => renderReportPdf(report)).toThrow(/browser PDF limit/);
  });

  it("bounds and validates image headers before decoding, independent of file extension or MIME", () => {
    expect(inspectLogo(toArrayBuffer(png))).toEqual({ type: "image/png", width: 1, height: 1 });
    const big = Buffer.from(png);
    big.writeUInt32BE(MAX_LOGO_EDGE + 1, 16);
    expect(() => inspectLogo(toArrayBuffer(big))).toThrow(/pixels/);
    expect(() => inspectLogo(new ArrayBuffer(MAX_LOGO_BYTES + 1))).toThrow(/2 MB/);
    expect(() => inspectLogo(toArrayBuffer(Buffer.from("<svg xmlns='fake'></svg>")))).toThrow(/PNG or JPEG/);
    const jpegHeader = Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0, 8, 8, 0, 2, 0, 3, 0, 0xff, 0xd9);
    expect(inspectLogo(jpegHeader.buffer)).toEqual({ type: "image/jpeg", width: 3, height: 2 });
  });
});
