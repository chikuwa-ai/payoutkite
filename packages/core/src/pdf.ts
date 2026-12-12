import { assertJournalBalances, qboPreImportChecklist } from "./exporters.js";
import { formatCents, sumCents } from "./money.js";
import { activityLabels } from "./reconciler.js";
import type { ReconciliationResult, VarianceCause } from "./reconciler.js";
import { activityCategories } from "./parsers.js";

export interface PdfOptions {
  pageSize?: "A4" | "Letter";
  entityName?: string;
  preparedBy?: string;
}

const ink = "0.09 0.12 0.11";
const muted = "0.26 0.31 0.29";
const rule = "0.75 0.78 0.75";
const wash = "0.92 0.95 0.92";
const margin = 46;

const reasonLabels: Record<VarianceCause["reason"], string> = {
  "reserve-hold": "Rolling reserve hold",
  "reserve-release": "Rolling reserve release",
  "cutover-in-transit": "Cutover in transit",
  "unsettled-activity": "Activity without a matching payout",
  "activity-net-mismatch": "Activity breakdown differs from source net",
  "payout-net-mismatch": "Payout differs from linked activity",
  "bank-amount-mismatch": "Bank amount differs from reported payout",
  "unmatched-payout": "Payout without a matching bank entry",
  "unmatched-bank-deposit": "Bank entry without a matching payout",
};

function pdfString(value: string): string {
  return Array.from(value, character => {
    const code = character.codePointAt(0)!;
    if (character === "(" || character === ")" || character === "\\") return "\\" + character;
    if (code >= 32 && code <= 126) return character;
    if (code >= 160 && code <= 255) return "\\" + code.toString(8).padStart(3, "0");
    if (code < 32) return " ";
    return ({ "–": "-", "—": "-", "’": "'", "‘": "'", "“": '"', "”": '"' } as Record<string, string>)[character]
      ?.replace('"', "\\042") ?? "?";
  }).join("");
}

function wrap(value: string, columns: number): string[] {
  const wrapped: string[] = [];
  let remaining = value.replace(/\s+/g, " ").trim();
  while (remaining.length > columns) {
    const space = remaining.lastIndexOf(" ", columns);
    const end = space > 0 ? space : columns;
    wrapped.push(remaining.slice(0, end));
    remaining = remaining.slice(end).trimStart();
  }
  wrapped.push(remaining);
  return wrapped;
}

export function exportCpaTieOutPdf(result: ReconciliationResult, options: PdfOptions = {}): Uint8Array {
  const balances = assertJournalBalances(result.journals);
  const [width, height] = options.pageSize === "Letter" ? [612, 792] : [595, 842];
  const pages: string[][] = [];
  let stream: string[] = [];
  let y = 0;
  const rightColumn = width - 148;
  const leftWidth = rightColumn - margin - 14;

  const write = (label: string, x: number, baseline: number, size = 10, bold = false, color = ink) => {
    stream.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${color} rg 1 0 0 1 ${x} ${baseline} Tm (${pdfString(label)}) Tj ET`);
  };
  const line = (x: number, end: number, baseline: number) => {
    stream.push(`${rule} RG 0.5 w ${x} ${baseline} m ${end} ${baseline} l S`);
  };
  const block = (label: string, columns = 83) => {
    for (const part of wrap(label, columns)) {
      write(part, margin, y);
      y -= 15;
    }
  };
  const page = (title: string, continuation = false) => {
    stream = [];
    pages.push(stream);
    write("PAYOUTKITE  /  CPA TIE-OUT WORKPAPER", margin, height - 48, 9, true, muted);
    write(`${result.period ?? "Imported activity"}  |  ${result.currency}`, rightColumn, height - 48, 9, false, muted);
    line(margin, width - margin, height - 61);
    write(title, margin, height - 93, 22, true);
    if (continuation) write("Continued", margin, height - 112, 9, false, muted);
    line(margin, width - margin, 49);
    write("PayoutKite  /  Month-end close", margin, 33, 9, false, muted);
    write(`Page ${pages.length}`, width - margin - 37, 33, 9, false, muted);
    y = height - (continuation ? 138 : 127);
  };
  const header = (left: string, right: string) => {
    stream.push(`${wash} rg ${margin} ${y - 7} ${width - 2 * margin} 22 re f`);
    write(left, margin + 8, y, 9, true);
    write(right, rightColumn, y, 9, true);
    y -= 26;
  };
  const row = (left: string, right: string, caption?: string, bold = false) => {
    const labels = wrap(left, Math.floor(leftWidth / 6.5));
    const amounts = wrap(right, 16);
    const captions = caption ? wrap(caption, Math.floor(leftWidth / 5.7)) : [];
    for (const [index, label] of labels.entries()) {
      write(label, margin + 8, y - index * 13, 10, bold);
    }
    for (const [index, amount] of amounts.entries()) write(amount, rightColumn, y - index * 13, 10, bold);
    y -= Math.max(labels.length, amounts.length) * 13;
    for (const label of captions) {
      write(label, margin + 8, y, 8, false, muted);
      y -= 12;
    }
    line(margin, width - margin, y + 4);
    y -= 6;
  };

  page("Clearing Waterfall");
  if (options.entityName) block(`Entity: ${options.entityName.slice(0, 160)}`, 63);
  block(`${result.transactionCount} activity records  /  ${result.payoutCount} payouts`);
  y -= 8;
  header("Settlement activity", `Amount (${result.currency})`);
  row("Opening clearing balance from imported records", formatCents(result.openingClearingBalanceCents));
  for (const category of activityCategories) row(activityLabels[category], formatCents(result[category]));
  row("Cutover in transit (included above)", formatCents(result.cutoverInTransitCents));
  row("Expected payout net", formatCents(result.expectedPayoutNetCents), undefined, true);
  row("Reported payout net", formatCents(result.reportedPayoutNetCents));
  row("Ending clearing balance", formatCents(result.endingClearingBalanceCents), undefined, true);
  row("Bank deposit total", result.bankWasProvided ? formatCents(result.bankDepositTotalCents) : "No bank file");
  row("Bank variance", result.bankWasProvided ? formatCents(result.bankVarianceCents) : "Not checked", undefined, true);

  const varianceTitle = "Missing-Cent Variance Pinpointer";
  page(varianceTitle);
  header("Source record and reason", `Amount (${result.currency})`);
  if (!result.varianceCauses.length) block("No variance causes in the imported records.");
  for (const cause of result.varianceCauses) {
    const caption = `${cause.scope === "bank" ? "Bank" : "Clearing"} / ${reasonLabels[cause.reason]}`;
    const labels = wrap(cause.transactionId, Math.floor(leftWidth / 6.5));
    for (const [index, label] of labels.entries()) {
      if (y < 91) {
        page(varianceTitle, true);
        header("Source record and reason", `Amount (${result.currency})`);
      }
      row(label, index ? "" : formatCents(cause.amountCents), index === labels.length - 1 ? caption : undefined);
    }
  }
  if (y < 145) {
    page(varianceTitle, true);
    header("Variance totals", `Amount (${result.currency})`);
  }
  row("Clearing causes total", formatCents(result.endingClearingBalanceCents), undefined, true);
  if (result.bankWasProvided) row("Bank causes total", formatCents(result.bankVarianceCents), undefined, true);

  page("Journal Entry Balance Tie-Out");
  const debitTotal = sumCents(balances.map(balance => balance.debitsCents));
  const creditTotal = sumCents(balances.map(balance => balance.creditsCents));
  block(`${balances.length} journals  /  Debits ${formatCents(debitTotal)}  /  Credits ${formatCents(creditTotal)}`);
  block(`Net debit less credit: ${formatCents(debitTotal - creditTotal)} ${result.currency}`);
  y -= 8;
  const proofHeader = () => header("Journal number  /  posting date", "Debits = Credits");
  proofHeader();
  for (const balance of balances) {
    if (y < 91) {
      page("Journal Entry Balance Tie-Out", true);
      proofHeader();
    }
    row(`${balance.journalNo}  /  ${balance.date}`, formatCents(balance.debitsCents));
  }
  if (y < 320) page("Import Checklist and CPA Sign-Off");
  else y -= 21;
  write("QBO Pre-Import Checklist", margin, y, 13, true);
  y -= 20;
  for (const item of qboPreImportChecklist) block(`[ ]  ${item}`);
  y -= 15;
  write("CPA Sign-Off", margin, y, 13, true);
  y -= 23;
  if (options.preparedBy) block(`Prepared by: ${options.preparedBy.slice(0, 160)}`, 63);
  write("Reviewer signature", margin, y);
  write("Review date", width - 164, y);
  y -= 21;
  line(margin, width - 185, y);
  line(width - 164, width - margin, y);
  write("Review notes", margin, y - 24);
  line(margin, width - margin, y - 44);

  return assemblePdf(pages, width, height);
}

function assemblePdf(pages: string[][], width: number, height: number): Uint8Array {
  const pageIds = pages.map((_, index) => 5 + index * 2);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages.length} /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
  ];
  for (const [index, commands] of pages.entries()) {
    const id = pageIds[index]!;
    const content = commands.join("\n") + "\n";
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    );
  }
  const portions = ["%PDF-1.4\n"];
  const offsets = [0];
  let offset = portions[0]!.length;
  for (const [index, object] of objects.entries()) {
    const portion = `${index + 1} 0 obj\n${object}\nendobj\n`;
    offsets.push(offset);
    portions.push(portion);
    offset += portion.length;
  }
  const xref = offsets.slice(1).map(position => `${String(position).padStart(10, "0")} 00000 n \n`).join("");
  portions.push(`xref\n0 ${offsets.length}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`);
  return new TextEncoder().encode(portions.join(""));
}
