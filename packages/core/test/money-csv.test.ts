import { describe, expect, it } from "vitest";
import {
  absCents, CsvParseError, detectCsvDelimiter, formatCents, formatCentsDecimalComma,
  MoneyParseError, parseCsv, parseMoneyToCents, serializeCsv, sumCents,
} from "../src/index.js";

describe("integer-cent money", () => {
  it.each([
    ["0", 0n], ["-.01", -1n], ["+12.4", 1240n], ["12,43", 1243n],
    ["($1,234.56)", -123456n], ["€1.234,56", 123456n], ["$-10.00", -1000n], ["  £04.08  ", 408n],
    ["900719925474099312345.19", 90071992547409931234519n],
  ])("parses %s exactly", (input, expected) => {
    expect(parseMoneyToCents(input)).toBe(expected);
  });

  it.each(["", " ", "NaN", "Infinity", "-Infinity", "1e3", "5.0e-2", "12.345", "1,2,3", "USD 10.00",
    "1_000.00", "12.", "9..00", "($-12.00)", "--1", "£", NaN, Infinity, 12.43, 10n, null])(
    "rejects malformed input %s",
    input => expect(() => parseMoneyToCents(input)).toThrow(MoneyParseError),
  );

  it("formats and sums beyond the safe integer range", () => {
    const cents = 90071992547409931234519n;
    expect(formatCents(cents)).toBe("900719925474099312345.19");
    expect(formatCentsDecimalComma(-cents)).toBe("-900719925474099312345,19");
    expect(formatCents(-1n)).toBe("-0.01");
    expect(absCents(-cents)).toBe(cents);
    expect(sumCents(new Set([cents, 1n, -cents]))).toBe(1n);
  });
});

describe("CSV", () => {
  it("preserves escaped quotes, embedded CRLF, significant whitespace, and trailing empty fields", () => {
    expect(parseCsv('\uFEFFid,memo,amount,ref\r\n1,"Line 1, ""card""\r\nLine 2", 3.25,\r\n2,"",0.00,""')).toEqual([
      ["id", "memo", "amount", "ref"], ["1", 'Line 1, "card"\r\nLine 2', " 3.25", ""], ["2", "", "0.00", ""],
    ]);
  });

  it("detects semicolons outside quotes and round-trips decimal commas", () => {
    const input = '\uFEFF"Id, order";"Memo; note";Amount\n1;"A; B";12,43\n';
    const rows = [["Id, order", "Memo; note", "Amount"], ["1", "A; B", "12,43"]];
    expect(detectCsvDelimiter(input)).toBe(";");
    expect(parseCsv(input)).toEqual(rows);
    expect(parseCsv(serializeCsv(rows, ";"))).toEqual(rows);
  });

  it.each(['A,B\n1,"broken', 'A,B\n1,un"quoted', 'A,B\n1,"closed"x'])(
    "rejects malformed quoting in %s",
    input => expect(() => parseCsv(input)).toThrow(CsvParseError),
  );
});
