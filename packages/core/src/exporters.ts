import { serializeCsv } from "./csv.js";
import type { CsvDelimiter } from "./csv.js";
import { normalizeDate } from "./dates.js";
import { absCents, formatCents, formatCentsDecimalComma } from "./money.js";
import { isReceivableOrPayable, normalizeAccountName } from "./reconciler.js";
import type { JournalEntry, JournalLine, ReconciliationResult } from "./reconciler.js";

export const qboPreImportChecklist = [
  "Turn off Account Numbers before importing.",
  "Review existing journal numbers. Turn off the duplicate journal number warning if it blocks the import.",
  "Create mapped accounts and subaccounts in the Chart of Accounts before importing.",
  "Map Name to an existing customer or vendor for Accounts Receivable or Accounts Payable lines.",
  "Confirm the date format and currency mapping on the import preview.",
] as const;

export interface JournalTieOut {
  journalNo: string;
  date: string;
  debitsCents: bigint;
  creditsCents: bigint;
}

export function assertJournalBalances(journals: readonly JournalEntry[]): JournalTieOut[] {
  const numbers = new Set<string>();
  return journals.map(journal => {
    if (!journal.journalNo.trim() || numbers.has(journal.journalNo)) {
      throw new Error(`Missing or duplicate journal number: ${journal.journalNo}`);
    }
    numbers.add(journal.journalNo);
    let debitsCents = 0n;
    let creditsCents = 0n;
    for (const line of journal.lines) {
      if (typeof line.amountCents !== "bigint") throw new Error("Journal amounts must use bigint cents");
      if (line.amountCents > 0n) debitsCents += line.amountCents;
      else creditsCents -= line.amountCents;
    }
    if (!debitsCents || debitsCents !== creditsCents) throw new Error(`Unbalanced journal ${journal.journalNo}`);
    return { journalNo: journal.journalNo, date: journal.date, debitsCents, creditsCents };
  });
}

function usDate(date: string): string {
  const [year, month, day] = normalizeDate(date).split("-");
  return `${month}/${day}/${year}`;
}

function accountingName(line: JournalLine): string {
  const name = line.account.name?.trim() ?? "";
  if (isReceivableOrPayable(line.account) && !name) {
    throw new Error(`An explicitly mapped Name is required for ${line.account.accountName}`);
  }
  return name;
}

export interface QboCsvOptions {
  delimiter?: CsvDelimiter | "comma" | "semicolon";
}

export function exportQboJournalCsv(result: ReconciliationResult, options: QboCsvOptions = {}) {
  assertJournalBalances(result.journals);
  const rows = [["Journal No.", "Journal Date", "Account Name", "Debits", "Credits", "Description", "Name", "Currency"]];
  for (const journal of result.journals) {
    for (const line of journal.lines) {
      rows.push([
        journal.journalNo, usDate(journal.date), normalizeAccountName(line.account.accountName),
        line.amountCents > 0n ? formatCents(line.amountCents) : "",
        line.amountCents < 0n ? formatCents(-line.amountCents) : "",
        line.description, accountingName(line), journal.currency,
      ]);
    }
  }
  const delimiter = options.delimiter === ";" || options.delimiter === "semicolon" ? ";" : ",";
  return { csv: serializeCsv(rows, delimiter), preImportChecklist: qboPreImportChecklist };
}

export interface IifOptions {
  includeJournalNumber?: boolean;
}

export function exportQboDesktopIif(result: ReconciliationResult, options: IifOptions = {}): string {
  assertJournalBalances(result.journals);
  const fields = ["TRNSTYPE", "DATE", "ACCNT", "NAME", "AMOUNT", "DOCNUM", "MEMO"];
  const rows = [["!TRNS", ...fields], ["!SPL", ...fields], ["!ENDTRNS"]];
  for (const journal of result.journals) {
    for (const [index, line] of journal.lines.entries()) {
      rows.push([
        index === 0 ? "TRNS" : "SPL", "GENERAL JOURNAL", usDate(journal.date),
        normalizeAccountName(line.account.accountName), accountingName(line), formatCents(line.amountCents),
        options.includeJournalNumber === false ? "" : journal.journalNo, line.description,
      ]);
    }
    rows.push(["ENDTRNS"]);
  }
  return rows.map(row => row.map(field => field.replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n") + "\n";
}

function accountCode(line: JournalLine): string {
  const code = line.account.accountCode?.trim();
  if (!code) throw new Error(`An account code is required for ${line.account.accountName}`);
  return code;
}

export interface XeroOptions {
  taxRate?: string;
  dateFormat?: "iso" | "day-first" | "month-first";
}

export function exportXeroManualJournalCsv(result: ReconciliationResult, options: XeroOptions = {}): string {
  assertJournalBalances(result.journals);
  const rows = [["*Narration", "*Date", "*AccountCode", "Description", "*TaxRate", "*Amount"]];
  for (const journal of result.journals) {
    const isoDate = normalizeDate(journal.date);
    const date = options.dateFormat === "day-first" ? isoDate.split("-").reverse().join("/")
      : options.dateFormat === "month-first" ? usDate(isoDate) : isoDate;
    for (const line of journal.lines) rows.push([
      `${journal.journalNo} ${journal.description}`, date, accountCode(line), line.description,
      options.taxRate ?? "Tax Exempt (0%)", formatCents(line.amountCents),
    ]);
  }
  return serializeCsv(rows);
}

export interface WaveOptions {
  account?: "clearing" | "bank";
}

/** Wave's statement import expects one payment account per file. */
export function exportWaveCsv(result: ReconciliationResult, options: WaveOptions = {}): string {
  assertJournalBalances(result.journals);
  const rows = [["Date", "Amount", "Description"]];
  for (const journal of result.journals) {
    for (const line of journal.lines) {
      if (line.accountKey === (options.account ?? "clearing")) {
        rows.push([normalizeDate(journal.date), formatCents(line.amountCents), `${journal.journalNo} ${journal.description}`]);
      }
    }
  }
  return serializeCsv(rows);
}

export interface DatevOptions {
  consultantNumber?: string;
  clientNumber?: string;
  fiscalYearStart?: string;
  accountCodeLength?: 4 | 5 | 6 | 7 | 8;
  createdAt?: Date;
  accountFramework?: "03" | "04";
}

const datevColumns = [
  "Umsatz (ohne Soll/Haben-Kz)", "Soll/Haben-Kennzeichen", "WKZ Umsatz", "Kurs", "Basis-Umsatz", "WKZ Basis-Umsatz",
  "Konto", "Gegenkonto (ohne BU-Schlüssel)", "BU-Schlüssel", "Belegdatum", "Belegfeld 1", "Belegfeld 2", "Skonto", "Buchungstext",
  "Postensperre", "Diverse Adressnummer", "Geschäftspartnerbank", "Sachverhalt", "Zinssperre", "Beleglink",
  ...Array.from({ length: 8 }, (_, index) => [`Beleginfo - Art ${index + 1}`, `Beleginfo - Inhalt ${index + 1}`]).flat(),
  "KOST1 - Kostenstelle", "KOST2 - Kostenstelle", "Kost-Menge", "EU-Land u. UStID (Bestimmung)", "EU-Steuersatz (Bestimmung)",
  "Abw. Versteuerungsart", "Sachverhalt L+L", "Funktionsergänzung L+L", "BU 49 Hauptfunktionstyp", "BU 49 Hauptfunktionsnummer",
  "BU 49 Funktionsergänzung",
  ...Array.from({ length: 20 }, (_, index) => [`Zusatzinformation - Art ${index + 1}`, `Zusatzinformation- Inhalt ${index + 1}`]).flat(),
  "Stück", "Gewicht", "Zahlweise", "Forderungsart", "Veranlagungsjahr", "Zugeordnete Fälligkeit", "Skontotyp",
  "Auftragsnummer", "Buchungstyp", "USt-Schlüssel (Anzahlungen)", "EU-Land (Anzahlungen)", "Sachverhalt L+L (Anzahlungen)",
  "EU-Steuersatz (Anzahlungen)", "Erlöskonto (Anzahlungen)", "Herkunft-Kz", "Buchungs GUID", "KOST-Datum", "SEPA-Mandatsreferenz",
  "Skontosperre", "Gesellschaftername", "Beteiligtennummer", "Identifikationsnummer", "Zeichnernummer", "Postensperre bis",
  "Bezeichnung SoBil-Sachverhalt", "Kennzeichen SoBil-Buchung", "Festschreibung", "Leistungsdatum", "Datum Zuord. Steuerperiode",
  "Fälligkeit", "Generalumkehr (GU)", "Steuersatz", "Land", "Abrechnungsreferenz", "BVV-Position",
  "EU-Land u. UStID (Ursprung)", "EU-Steuersatz (Ursprung)", "Abw. Skontokonto",
];
const datevEmptyFields = ";".repeat(datevColumns.length - 14);
const datevText = (value: string) => `"${value.replace(/[\r\n]/g, " ").replaceAll('"', '""')}"`;

function datevPostings(journal: JournalEntry, codeLength: number): string[] {
  type Posting = { code: string; remaining: bigint; description: string };
  const debits: Posting[] = [];
  const credits: Posting[] = [];
  for (const line of journal.lines) {
    if (line.amountCents === 0n) continue;
    const code = accountCode(line);
    if (!/^\d+$/.test(code) || code.length > codeLength + 1 || BigInt(code) === 0n) {
      throw new Error(`Invalid DATEV account code for ${line.account.accountName}`);
    }
    const posting = { code, remaining: absCents(line.amountCents), description: line.description };
    (line.amountCents > 0n ? debits : credits).push(posting);
  }
  const [, month, day] = normalizeDate(journal.date).split("-");
  const rows: string[] = [];
  let creditIndex = 0;
  for (const debit of debits) {
    while (debit.remaining) {
      const credit = credits[creditIndex]!;
      const amount = debit.remaining < credit.remaining ? debit.remaining : credit.remaining;
      if (amount > 999999999999n) throw new Error(`DATEV posting exceeds the maximum amount in ${journal.journalNo}`);
      rows.push([
        formatCentsDecimalComma(amount), '"S"', datevText(journal.currency), "", "", "", debit.code, credit.code,
        "", `${day}${month}`, datevText(journal.journalNo.slice(0, 36)), "", "",
        datevText((credit.description || debit.description).slice(0, 60)),
      ].join(";") + datevEmptyFields);
      debit.remaining -= amount;
      credit.remaining -= amount;
      if (!credit.remaining) creditIndex++;
    }
  }
  return rows;
}

export function exportDatevExtfCsv(result: ReconciliationResult, options: DatevOptions = {}): string {
  assertJournalBalances(result.journals);
  const dates = result.journals.map(journal => normalizeDate(journal.date)).sort();
  const first = dates[0] ?? (result.period ? `${result.period}-01` : undefined);
  if (!first) throw new Error("DATEV export requires a booking period");
  const last = dates.at(-1) ?? first;
  const fiscalStart = normalizeDate(options.fiscalYearStart ?? `${first.slice(0, 4)}-01-01`);
  const fiscalEnd = new Date(fiscalStart);
  fiscalEnd.setUTCFullYear(fiscalEnd.getUTCFullYear() + 1);
  if (first < fiscalStart || last >= fiscalEnd.toISOString().slice(0, 10)) {
    throw new Error("DATEV bookings must belong to the same fiscal year");
  }
  if (result.journals.some(journal => journal.currency !== result.currency)) {
    throw new Error("DATEV export requires a single booking currency");
  }
  const created = (options.createdAt ?? new Date()).toISOString().replace(/\D/g, "").slice(0, 17);
  const compact = (date: string) => date.replaceAll("-", "");
  const codeLength = options.accountCodeLength ?? 4;
  const consultant = options.consultantNumber ?? "1001";
  const client = options.clientNumber ?? "1";
  if (!/^[1-9]\d{3,6}$/.test(consultant) || !/^[1-9]\d{0,4}$/.test(client)) {
    throw new Error("Invalid DATEV consultant or client number");
  }
  const header = [
    '"EXTF"', "700", "21", '"Buchungsstapel"', "13", created, "", '"RE"', '"PayoutKite"', '""',
    consultant, client, compact(fiscalStart), String(codeLength), compact(first), compact(last),
    '"PayoutKite"', '""', "1", "0", "0", datevText(result.currency), "", '""', "", "", datevText(options.accountFramework ?? ""),
    "", "", '""', '""',
  ].join(";");
  const rows = result.journals.flatMap(journal => datevPostings(journal, codeLength));
  if (rows.length > 99_999) throw new Error("DATEV booking batch exceeds 99,999 postings");
  return [header, datevColumns.join(";"), ...rows].join("\n") + "\n";
}
