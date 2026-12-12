import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCsv } from "../../core/src/csv.js";

const bin = fileURLToPath(new URL("../dist/bin.mjs", import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8" });
let directory: string;
let activity: string;
let clean: string;
let payouts: string;
let bank: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "payoutkite-cli-"));
  const sample = run("sample", "--out-dir", directory);
  expect(sample.error).toBeUndefined();
  expect(sample.status, sample.stderr).toBe(0);
  activity = join(directory, "balance_transactions.csv");
  clean = join(directory, "clean_balance_transactions.csv");
  payouts = join(directory, "payouts.csv");
  bank = join(directory, "bank_statement.csv");
  const contents = readFileSync(activity, "utf8");
  writeFileSync(clean, contents.split("\n").filter(line =>
    !line.startsWith("txn_nov_reserve_hold,") && !line.startsWith("txn_nov_cutover_charge,")).join("\n"));
});

afterAll(() => {
  if (!directory) return;
  for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
  rmdirSync(directory);
});

describe("bundled payoutkite CLI", () => {
  it("installs a shebang and writes 240 deterministic sample records plus payout and bank files", () => {
    expect(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(parseCsv(readFileSync(activity, "utf8"))).toHaveLength(241);
    expect(parseCsv(readFileSync(payouts, "utf8"))).toHaveLength(5);
    expect(parseCsv(readFileSync(bank, "utf8"))).toHaveLength(5);
    expect(run("sample", "--out-dir", directory).status).toBe(0);
  });

  it("exits 2 with exact variance causes and valid JSON when requested", () => {
    const output = join(directory, "journals.csv");
    const result = run("reconcile", activity, payouts, "--bank", bank, "--out", output, "--format", "qbo-csv",
      "--delimiter", "semicolon", "--period", "2026-11", "--json", "--fail-on-variance");
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toMatchObject({
      endingClearingBalanceCents: "1243", bankVarianceCents: "0", outputPath: output,
      varianceCauses: [
        { transactionId: "txn_nov_reserve_hold", amountCents: "-500" },
        { transactionId: "txn_nov_cutover_charge", amountCents: "1743" },
      ],
    });
    expect(readFileSync(output, "utf8")).toMatch(/^Journal No.;Journal Date;Account Name;Debits;Credits;Description;Name;Currency\n/);
  });

  it("exits 0 on exact tie-out with variance failure enabled", () => {
    const result = run("reconcile", clean, payouts, "--bank", bank, "--format", "xero-csv", "--fail-on-variance", "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      endingClearingBalanceCents: "0", bankVarianceCents: "0", hasVariance: false,
      export: { format: "xero-csv", encoding: "utf8", data: expect.stringMatching(/^\*Narration,\*Date,\*AccountCode/) },
    });
  });

  it("exits 0 without the variance flag and keeps raw export stdout pipeable", () => {
    const result = run("reconcile", activity, payouts, "--format", "iif");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^!TRNS\tTRNSTYPE\tDATE\tACCNT/);
  });

  it("writes the PDF as binary and supports base64 in inline JSON", () => {
    const output = join(directory, "workpaper.pdf");
    const file = run("reconcile", activity, payouts, "--format", "pdf", "--out", output);
    expect(file.status, file.stderr).toBe(0);
    const expected = readFileSync(output);
    expect(expected.subarray(0, 8).toString("ascii")).toBe("%PDF-1.4");
    const inline = run("reconcile", activity, payouts, "--format", "pdf", "--json");
    expect(inline.status, inline.stderr).toBe(0);
    const envelope = JSON.parse(inline.stdout);
    expect(envelope.export.encoding).toBe("base64");
    expect(Buffer.from(envelope.export.data, "base64")).toEqual(expected);
  });

  it("reports invalid usage and protects original input files", () => {
    const original = readFileSync(activity);
    const result = run("reconcile", activity, payouts, "--format", "wave-csv", "--out", activity);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("output file is also an input file");
    expect(readFileSync(activity)).toEqual(original);
    expect(run("reconcile", activity, "--format", "bad").status).toBe(1);
    expect(run("sample").status).toBe(1);
    expect(run("--help").stdout).toContain("payoutkite reconcile");
  });

  it("preserves existing files if sample generation would overwrite them", () => {
    const original = readFileSync(bank);
    try {
      writeFileSync(bank, "own statement");
      const result = run("sample", "--out-dir", directory);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Sample output already exists");
      expect(readFileSync(bank, "utf8")).toBe("own statement");
    } finally {
      writeFileSync(bank, original);
    }
  });
});
