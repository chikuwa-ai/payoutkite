import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import {
  exportCpaTieOutPdf, exportDatevExtfCsv, exportQboDesktopIif, exportQboJournalCsv,
  exportWaveCsv, exportXeroManualJournalCsv, generateSampleDataset, reconcile,
} from "@cairnkit/payoutkite-core";
import type { CsvSource, QboCsvOptions, ReconciliationResult } from "@cairnkit/payoutkite-core";

const usage = [
  "Usage",
  "  payoutkite reconcile <input...> --format qbo-csv|iif|xero-csv|wave-csv|datev-csv|pdf",
  "    [--bank <bank.csv>] [--out <file>] [--delimiter comma|semicolon] [--fail-on-variance] [--json]",
  "    [--period YYYY-MM] [--currency USD]",
  "  payoutkite sample --out-dir <dir>",
  "",
].join("\n");

const formats = {
  "qbo-csv": (result: ReconciliationResult, delimiter?: QboCsvOptions["delimiter"]) =>
    exportQboJournalCsv(result, { delimiter }).csv,
  iif: exportQboDesktopIif,
  "xero-csv": exportXeroManualJournalCsv,
  "wave-csv": exportWaveCsv,
  "datev-csv": exportDatevExtfCsv,
  pdf: exportCpaTieOutPdf,
};
type Format = keyof typeof formats;

async function readCsv(filename: string, bank = false): Promise<CsvSource> {
  const bytes = await readFile(filename);
  let csv: string;
  try {
    csv = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${basename(filename)} is not valid UTF-8`);
  }
  return { csv, filename: basename(filename), gateway: bank ? "bank" : undefined };
}

async function writeExport(filename: string, inputPaths: string[], data: string | Uint8Array): Promise<void> {
  let destination;
  try {
    destination = await stat(filename, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (destination) {
    for (const inputPath of inputPaths) {
      const source = await stat(inputPath, { bigint: true });
      if (source.dev === destination.dev && source.ino === destination.ino) {
        throw new Error("The output file is also an input file");
      }
    }
  }
  await writeFile(filename, data);
}

async function reconcileCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      format: { type: "string" }, bank: { type: "string" }, out: { type: "string" },
      delimiter: { type: "string" }, "fail-on-variance": { type: "boolean" }, json: { type: "boolean" },
      period: { type: "string" }, currency: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return 0;
  }
  if (!positionals.length) throw new Error("Provide at least one gateway CSV");
  const format = values.format;
  if (!format || !Object.hasOwn(formats, format)) throw new Error("Choose a supported --format");
  const delimiter = values.delimiter;
  if (delimiter !== undefined && delimiter !== "comma" && delimiter !== "semicolon") {
    throw new Error("--delimiter must be comma or semicolon");
  }
  if (delimiter && format !== "qbo-csv") throw new Error("--delimiter applies to qbo-csv");
  if (values.out === "" || values.bank === "") throw new Error("Provide a non-empty file path");

  const paths = values.bank ? [...positionals, values.bank] : positionals;
  const sources = await Promise.all(paths.map((path, index) => readCsv(path, index >= positionals.length)));
  const result = reconcile(sources, { period: values.period, currency: values.currency });
  const exporter = formats[format as Format];
  const output = format === "qbo-csv" ? formats[format](result, delimiter) : exporter(result);

  if (values.out) await writeExport(values.out, paths, output);
  if (values.json) {
    const { journals, ...summary } = result;
    const inlineExport = values.out ? undefined : {
      format, encoding: typeof output === "string" ? "utf8" : "base64",
      data: typeof output === "string" ? output : Buffer.from(output).toString("base64"),
    };
    process.stdout.write(JSON.stringify({
      ...summary, journalCount: journals.length, outputPath: values.out, export: inlineExport,
    }, (_key, value) => typeof value === "bigint" ? String(value) : value, 2) + "\n");
  } else if (!values.out) {
    process.stdout.write(output);
  }
  return values["fail-on-variance"] && result.hasVariance ? 2 : 0;
}

async function sampleCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: {
    "out-dir": { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    process.stdout.write(usage);
    return 0;
  }
  const directory = values["out-dir"];
  if (!directory) throw new Error("Provide --out-dir for the sample CSVs");
  await mkdir(directory, { recursive: true });
  const sample = generateSampleDataset();
  const pending: { path: string; contents: string }[] = [];
  for (const [filename, contents] of [
    ["balance_transactions.csv", sample.balanceTransactionsCsv],
    ["payouts.csv", sample.payoutsCsv],
    ["bank_statement.csv", sample.bankStatementCsv],
  ] as const) {
    const path = join(directory, filename);
    try {
      if (await readFile(path, "utf8") !== contents) throw new Error(`Sample output already exists: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      pending.push({ path, contents });
    }
  }
  for (const file of pending) await writeFile(file.path, file.contents, { encoding: "utf8", flag: "wx" });
  return 0;
}

async function main([command, ...args]: string[]): Promise<number> {
  if (command === "reconcile") return reconcileCommand(args);
  if (command === "sample") return sampleCommand(args);
  if (command === "--help" || command === "-h" || !command) {
    process.stdout.write(usage);
    return 0;
  }
  throw new Error(`Unknown command: ${command}`);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`payoutkite: ${error instanceof Error ? error.message : "Unexpected error"}\n`);
  process.exitCode = 1;
}
