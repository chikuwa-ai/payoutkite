import { describe, expect, it } from "vitest";
import {
  assertJournalBalances, exportCpaTieOutPdf, exportDatevExtfCsv, exportQboDesktopIif,
  exportQboJournalCsv, exportWaveCsv, exportXeroManualJournalCsv, generateSampleDataset,
  parseCsv, parseMoneyToCents, reconcile, sumCents,
} from "../src/index.js";
import type { CoaMappingProfile, ReconciliationResult } from "../src/index.js";

const sample = generateSampleDataset();
const sampleResult = (coaMapping?: CoaMappingProfile) => reconcile([
  { csv: sample.balanceTransactionsCsv }, { csv: sample.payoutsCsv }, { csv: sample.bankStatementCsv },
], { period: sample.period, coaMapping });
const result = sampleResult();

function totalsByKey(rows: string[][], keyIndex: number, amount: (row: string[]) => bigint): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const row of rows) {
    const key = row[keyIndex]!;
    totals.set(key, (totals.get(key) ?? 0n) + amount(row));
  }
  return totals;
}

describe("accounting exports", () => {
  it("exports the exact QBO columns and proves each journal balance in bigint cents", () => {
    const { csv, preImportChecklist } = exportQboJournalCsv(result);
    const [header, ...rows] = parseCsv(csv);
    expect(header).toEqual(["Journal No.", "Journal Date", "Account Name", "Debits", "Credits", "Description", "Name", "Currency"]);
    expect(rows.some(row => row[2] === "Stripe Clearing")).toBe(true);
    expect(rows.every(row => /^11\/\d\d\/2026$/.test(row[1]!) && row[7] === "USD")).toBe(true);
    const totals = totalsByKey(rows, 0, row => parseMoneyToCents(row[3] || "0") - parseMoneyToCents(row[4] || "0"));
    expect(totals.size).toBe(result.journals.length);
    expect([...totals.values()].every(total => total === 0n)).toBe(true);
    expect(preImportChecklist.join(" ")).toMatch(/Account Numbers.*duplicate journal number/i);
  });

  it("normalizes account paths and supports semicolon-delimited QBO", () => {
    const mapped = sampleResult({ accounts: { clearing: "Current assets : Merchant : Stripe  " } });
    const { csv } = exportQboJournalCsv(mapped, { delimiter: "semicolon" });
    expect(csv.split("\n")[0]).toBe("Journal No.;Journal Date;Account Name;Debits;Credits;Description;Name;Currency");
    expect(parseCsv(csv).some(row => row[2] === "Current assets:Merchant:Stripe")).toBe(true);
    expect(() => sampleResult({ accounts: { clearing: "Current assets :: Stripe" } })).toThrow(/Parent Account:Subaccount/);
  });

  it.each(["Accounts Receivable", "Accounts Payable : Vendor clearing"])("requires a mapped Name for %s", accountName => {
    expect(() => exportQboJournalCsv(sampleResult({ accounts: { clearing: accountName } }))).toThrow(/explicitly mapped Name/);
    const named = exportQboJournalCsv(sampleResult({
      accounts: { clearing: { accountName, name: " Bookkeeping Contact " } },
    }));
    const special = parseCsv(named.csv).filter(row => row[2]?.startsWith("Accounts "));
    expect(special.length).toBeGreaterThan(0);
    expect(special.every(row => row[6] === "Bookkeeping Contact")).toBe(true);
  });

  it("also guards AR/AP accounts identified by type", () => {
    const mapped = sampleResult({ accounts: {
      grossSalesCents: { accountName: "Sales Outstandings", type: "Accounts Receivable" },
    } });
    expect(() => exportQboJournalCsv(mapped)).toThrow(/explicitly mapped Name/);
  });

  it("rejects a one-cent imbalance, duplicate journal numbers, and number-valued amounts", () => {
    const unbalanced = structuredClone(result);
    unbalanced.journals[0]!.lines[0]!.amountCents += 1n;
    expect(() => exportQboJournalCsv(unbalanced)).toThrow(/Unbalanced journal/);
    expect(() => exportQboDesktopIif(unbalanced)).toThrow(/Unbalanced journal/);
    expect(() => exportXeroManualJournalCsv(unbalanced)).toThrow(/Unbalanced journal/);
    expect(() => exportCpaTieOutPdf(unbalanced)).toThrow(/Unbalanced journal/);
    expect(() => assertJournalBalances([result.journals[0]!, result.journals[0]!])).toThrow(/duplicate journal number/);
    const malformed = structuredClone(result);
    Reflect.set(malformed.journals[0]!.lines[0]!, "amountCents", 100);
    expect(() => exportQboJournalCsv(malformed)).toThrow(/bigint/);
  });

  it("balances every QuickBooks Desktop IIF transaction and groups signed splits", () => {
    const rows = exportQboDesktopIif(result).trimEnd().split("\n").map(row => row.split("\t"));
    expect(rows.slice(0, 3).map(row => row[0])).toEqual(["!TRNS", "!SPL", "!ENDTRNS"]);
    let entry: bigint[] = [];
    let count = 0;
    for (const row of rows.slice(3)) {
      if (row[0] === "ENDTRNS") {
        expect(entry.length).toBeGreaterThan(1);
        expect(sumCents(entry)).toBe(0n);
        entry = [];
        count++;
      } else {
        expect(row[0]).toBe(entry.length ? "SPL" : "TRNS");
        expect(row[1]).toBe("GENERAL JOURNAL");
        expect(row[2]).toMatch(/^11\/\d{2}\/2026$/);
        entry.push(parseMoneyToCents(row[5]));
      }
    }
    expect(count).toBe(result.journals.length);
    expect(entry).toEqual([]);
  });

  it("exports Xero manual journals with codes, tax rates and zero-sum signed amounts", () => {
    const [header, ...rows] = parseCsv(exportXeroManualJournalCsv(result, { dateFormat: "day-first" }));
    expect(header).toEqual(["*Narration", "*Date", "*AccountCode", "Description", "*TaxRate", "*Amount"]);
    expect(rows.every(row => row[4] === "Tax Exempt (0%)" && /^\d{2}\/11\/2026$/.test(row[1]!) && /^\d+$/.test(row[2]!))).toBe(true);
    expect([...totalsByKey(rows, 0, row => parseMoneyToCents(row[5])).values()].every(total => total === 0n)).toBe(true);
  });

  it("outputs a single-account Wave statement with the exact clearing or bank net", () => {
    const [header, ...rows] = parseCsv(exportWaveCsv(result));
    expect(header).toEqual(["Date", "Amount", "Description"]);
    expect(rows.length).toBeGreaterThan(0);
    expect(sumCents(rows.map(row => parseMoneyToCents(row[1])))).toBe(1243n);
    const bankRows = parseCsv(exportWaveCsv(result, { account: "bank" })).slice(1);
    expect(bankRows).toHaveLength(4);
    expect(sumCents(bankRows.map(row => parseMoneyToCents(row[1])))).toBe(result.reportedPayoutNetCents);
  });

  it("exports a DATEV booking batch whose debit/credit pairs reproduce every account total", () => {
    const output = exportDatevExtfCsv(result, { consultantNumber: "12345", clientNumber: "67890",
      createdAt: new Date("2026-12-01T09:34:56.123Z"), accountFramework: "03" });
    expect(output.startsWith('"EXTF";700;21;"Buchungsstapel";13;20261201093456123;')).toBe(true);
    const [header, columns, ...rows] = parseCsv(output);
    expect(header).toHaveLength(31);
    expect(header?.slice(10, 16)).toEqual(["12345", "67890", "20260101", "4", "20261101", "20261130"]);
    expect(columns?.slice(0, 3)).toEqual(["Umsatz (ohne Soll/Haben-Kz)", "Soll/Haben-Kennzeichen", "WKZ Umsatz"]);
    expect(columns).toHaveLength(125);
    const posted = new Map<string, bigint>();
    for (const row of rows) {
      expect(row).toHaveLength(125);
      expect(row[0]).toMatch(/^\d+,\d{2}$/);
      expect(row[1]).toBe("S");
      expect(row[9]).toMatch(/^\d{2}11$/);
      const debit = row[6]!;
      const credit = row[7]!;
      const amount = parseMoneyToCents(row[0]);
      posted.set(debit, (posted.get(debit) ?? 0n) + amount);
      posted.set(credit, (posted.get(credit) ?? 0n) - amount);
    }
    const expected = new Map<string, bigint>();
    for (const line of result.journals.flatMap(journal => journal.lines)) {
      const code = line.account.accountCode!;
      expected.set(code, (expected.get(code) ?? 0n) + line.amountCents);
    }
    expect(posted).toEqual(expected);
  });
});

describe("CPA workpaper PDF", () => {
  function readPdf(value: ReconciliationResult, pageSize: "A4" | "Letter" = "A4"): string {
    const bytes = exportCpaTieOutPdf(value, { pageSize, entityName: "Sample (Café)", preparedBy: "Finance Team" });
    expect(bytes).toBeInstanceOf(Uint8Array);
    const pdf = new TextDecoder().decode(bytes);
    expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdf.endsWith("%%EOF\n")).toBe(true);
    const offset = Number(/startxref\n(\d+)\n/.exec(pdf)?.[1]);
    expect(pdf.slice(offset, offset + 4)).toBe("xref");
    const xref = pdf.slice(offset).split("\n");
    const count = Number(xref[1]?.split(" ")[1]);
    for (let id = 1; id < count; id++) {
      const position = Number(xref[id + 2]?.split(" ")[0]);
      expect(pdf.slice(position)).toMatch(new RegExp(`^${id} 0 obj`));
    }
    expect(Number(/\/Type \/Pages \/Count (\d+)/.exec(pdf)?.[1])).toBeGreaterThanOrEqual(3);
    for (const stream of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)endstream/g)) {
      expect(stream[2]!.length).toBe(Number(stream[1]));
    }
    return pdf;
  }

  it("includes the waterfall, exact source IDs, proof, checklist, sign-off and selectable page size", () => {
    const pdf = readPdf(result);
    for (const text of ["Clearing Waterfall", "Missing-Cent Variance Pinpointer", "Journal Entry Balance Tie-Out",
      "QBO Pre-Import Checklist", "CPA Sign-Off", "txn_nov_reserve_hold", "txn_nov_cutover_charge", "12.43",
      "Helvetica-Bold", "/MediaBox [0 0 595 842]"]) expect(pdf).toContain(text);
    expect(readPdf(result, "Letter")).toContain("/MediaBox [0 0 612 792]");
  });

  it("renders every variance cause across subsequent pages without truncating source IDs", () => {
    const long = { ...result, varianceCauses: Array.from({ length: 85 }, (_, index) => ({
      scope: "clearing" as const, reason: "unsettled-activity" as const,
      transactionId: `last_source_${index}_${"x".repeat(90)}_end_of_id`, amountCents: 1n,
    })) };
    const pdf = readPdf(long);
    expect(pdf).toContain("last_source_84");
    expect(pdf).toContain("_end_of_id");
    expect(Number(/\/Type \/Pages \/Count (\d+)/.exec(pdf)?.[1])).toBeGreaterThan(6);
  });
});
