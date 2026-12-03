import { jsPDF } from "jspdf";
import type { ReportLogo } from "./logo";
import type { ProfessionalReport } from "./report-data";

const MAX_PAGES = 400;
const MARGIN = 42;
const FOOTER_HEIGHT = 62;
const PUNCTUATION: Record<string, string> = { "’": "'", "‘": "'", "“": '"', "”": '"', "–": "-", "—": "-", "…": "..." };

/** The built-in PDF typeface is Latin. Escape other code points so IDs never silently collapse to identical text. */
function pdfText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[^\x20-\x7e\xa0-\xff\n]/gu,
    (character) => PUNCTUATION[character] ?? `\\u{${character.codePointAt(0)?.toString(16)}}`);
}

export function renderReportPdf(report: ProfessionalReport, logo?: ReportLogo): ArrayBuffer {
  const pdf = new jsPDF({ unit: "pt", format: "a4", compress: true, putOnlyUsedFonts: true });
  pdf.setProperties({ creator: "Autheo Close Desk", title: report.title, subject: report.status });
  const width = pdf.internal.pageSize.getWidth();
  const height = pdf.internal.pageSize.getHeight();
  const contentWidth = width - 2 * MARGIN;
  const bodyBottom = height - FOOTER_HEIGHT;
  let y = 0;
  let page = 0;

  function lines(text: string, size: number, style: "normal" | "bold", maxWidth = contentWidth): string[] {
    pdf.setFont("helvetica", style);
    pdf.setFontSize(size);
    return pdf.splitTextToSize(pdfText(text), maxWidth);
  }

  function newPage() {
    if (page >= MAX_PAGES) {
      throw new Error(`This report exceeds the ${MAX_PAGES}-page browser PDF limit. Use the CSV exports for larger closes.`);
    }
    if (page++) pdf.addPage();

    pdf.setFillColor("#2524a8");
    pdf.rect(0, 0, width, 6, "F");
    pdf.setTextColor("#2524a8");
    pdf.text(lines("AUTHEO CLOSE DESK  /  PROFESSIONAL", 9, "bold"), MARGIN, 32);
    const titleWidth = logo ? contentWidth - 100 : contentWidth;
    pdf.setTextColor("#15152a");
    pdf.text(lines(report.title, 20, "bold", titleWidth), MARGIN, 57);
    if (logo) {
      const scale = Math.min(82 / logo.width, 44 / logo.height);
      pdf.addImage(logo.png, "PNG", width - MARGIN - logo.width * scale, 22, logo.width * scale, logo.height * scale, "company-logo", "FAST");
    }
    y = 78;
    for (const header of [
      report.companyName ? `Prepared for ${report.companyName.replace(/\s+/g, " ")}` : null,
      `${report.dealName.replace(/\s+/g, " ") || "Untitled close"} | ${report.status}`,
    ]) {
      if (!header) continue;
      const wrapped = lines(header, 10, "normal");
      pdf.text(wrapped, MARGIN, y);
      y += wrapped.length * 12;
    }
    pdf.setDrawColor("#cfd0df");
    pdf.line(MARGIN, y, width - MARGIN, y);
    y += 18;

    pdf.line(MARGIN, height - 50, width - MARGIN, height - 50);
    pdf.setTextColor("#42445b");
    pdf.text(lines(report.disclaimer, 8, "normal"), MARGIN, height - 37);
    pdf.text(`Page ${page}`, width - MARGIN, height - 13, { align: "right" });
  }

  function write(wrapped: string[], size: number, style: "normal" | "bold") {
    for (const line of wrapped) {
      if (y > bodyBottom) newPage();
      pdf.setTextColor(style === "bold" ? "#15152a" : "#42445b");
      pdf.setFont("helvetica", style);
      pdf.setFontSize(size);
      pdf.text(line, MARGIN, y);
      y += size + 3;
    }
  }

  newPage();
  write(lines(`Snapshot fingerprint: ${report.fingerprint}`, 9, "normal"), 9, "normal");
  y += 7;
  for (const block of report.blocks) {
    const heading = lines(block.heading, 12, "bold");
    if (y + Math.min(heading.length, 4) * 15 + 12 > bodyBottom) newPage();
    write(heading, 12, "bold");
    for (const line of block.lines) write(lines(line, 10, "normal"), 10, "normal");
    y += 9;
  }
  return pdf.output("arraybuffer");
}
