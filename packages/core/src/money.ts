export class MoneyParseError extends Error {
  constructor() {
    super("Expected a monetary amount with at most two decimal places");
    this.name = "MoneyParseError";
  }
}

/** Parses decimal text without passing the value through a JavaScript number. */
export function parseMoneyToCents(input: unknown): bigint {
  if (typeof input !== "string") throw new MoneyParseError();
  let value = input.trim();
  const parenthesized = value.startsWith("(") && value.endsWith(")");
  if (parenthesized) value = value.slice(1, -1).trim();

  const parts = /^([+-]?)([$€£¥])?([+-]?)(\d[\d.,]*|[.,]\d+)$/.exec(value);
  if (!parts || (parts[1] && parts[3]) || (parenthesized && (parts[1] || parts[3]))) {
    throw new MoneyParseError();
  }
  const magnitude = parts[4]!;
  const dot = /^(\d+|\d{1,3}(?:,\d{3})+)?(?:\.(\d{1,2}))?$/.exec(magnitude);
  const comma = /^(\d+|\d{1,3}(?:\.\d{3})+)?(?:,(\d{1,2}))$/.exec(magnitude);
  const match = dot ?? comma;
  if (!match) throw new MoneyParseError();
  const whole = (match[1] ?? "0").replace(/[.,]/g, "");
  const fraction = (match[2] ?? "").padEnd(2, "0");
  const cents = BigInt(whole) * 100n + BigInt(fraction);
  return parenthesized || parts[1] === "-" || parts[3] === "-" ? -cents : cents;
}

export function formatCents(cents: bigint): string {
  const magnitude = absCents(cents);
  return `${cents < 0n ? "-" : ""}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, "0")}`;
}

export function formatCentsDecimalComma(cents: bigint): string {
  return formatCents(cents).replace(".", ",");
}

export function absCents(cents: bigint): bigint {
  return cents < 0n ? -cents : cents;
}

export function sumCents(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const value of values) total += value;
  return total;
}
