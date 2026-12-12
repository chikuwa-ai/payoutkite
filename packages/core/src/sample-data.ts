import { serializeCsv } from "./csv.js";
import { formatCents } from "./money.js";

export interface SampleDataset {
  period: string;
  balanceTransactionsCsv: string;
  payoutsCsv: string;
  bankStatementCsv: string;
}

export function generateSampleDataset(): SampleDataset {
  const period = "2026-11";
  const day = (value: number) => `${period}-${String(value).padStart(2, "0")}`;
  const payoutDates = [7, 14, 21, 29].map(day);
  const payoutId = (batch: number) => `po_nov2026_${batch + 1}`;
  const totals = [0n, 0n, 0n, 0n];
  const activity = [[
    "balance_transaction_id", "created_utc", "reporting_category", "currency", "gross", "fee", "net",
    "automatic_payout_id", "automatic_payout_effective_at", "tax", "discount", "shipping", "dispute_fee", "fx_fee",
  ]];

  function add(
    id: string, date: string, type: string, gross: bigint, fee: bigint, batch?: number,
    details: { tax?: bigint; discount?: bigint; shipping?: bigint; disputeFee?: bigint; fxFee?: bigint; future?: string } = {},
  ): void {
    const net = gross - fee - (details.disputeFee ?? 0n) - (details.fxFee ?? 0n);
    if (batch !== undefined) totals[batch] = totals[batch]! + net;
    activity.push([
      id, date, type, "usd", formatCents(gross), formatCents(fee), formatCents(net),
      batch === undefined ? (details.future ? "po_dec2026_1" : "") : payoutId(batch),
      batch === undefined ? details.future ?? "" : payoutDates[batch]!,
      ...[details.tax, details.discount, details.shipping, details.disputeFee, details.fxFee].map(value => formatCents(value ?? 0n)),
    ]);
  }

  for (let index = 0; index < 224; index++) {
    const batch = Math.floor(index / 56);
    const sequence = BigInt(index);
    const subtotal = 1299n + (sequence * 1733n) % 22_500n;
    const shipping = index % 4 === 0 ? 599n : 0n;
    const discount = index % 9 === 0 ? subtotal / 10n : 0n;
    const tax = ((subtotal - discount + shipping) * 825n + 5000n) / 10_000n;
    const gross = subtotal - discount + shipping + tax;
    const fee = (gross * 29n + 500n) / 1000n + 30n;
    add(`txn_sale_${String(index + 1).padStart(4, "0")}`, day(batch * 7 + index % 6 + 1),
      "charge", gross, fee, batch, { tax, shipping, discount, fxFee: index % 13 === 0 ? (gross + 50n) / 100n : 0n });
  }
  for (let index = 0; index < 8; index++) {
    const batch = Math.floor(index / 2);
    add(`txn_refund_${index + 1}`, day(batch * 7 + index % 2 + 4), "refund",
      -(1499n + BigInt(index) * 830n), 0n, batch, { tax: -(114n + BigInt(index) * 63n) });
  }
  add("txn_fx_conversion_1", day(5), "fx_spread", -124n, 0n, 0);
  add("txn_fx_conversion_2", day(19), "fx_spread", -231n, 0n, 2);
  add("txn_connect_app_fee", day(12), "connect_app_fee", -499n, 0n, 1);
  add("txn_dispute_hold", day(10), "dispute", -8400n, 0n, 1, { disputeFee: 1500n });
  add("txn_dispute_reversal", day(23), "dispute_reversal", 8400n, 0n, 3);
  add("txn_previous_reserve_release", day(24), "reserve_release", 1800n, 0n, 3);
  add("txn_nov_reserve_hold", day(29), "reserve_hold", -500n, 0n);
  add("txn_nov_cutover_charge", day(30), "charge", 1799n, 56n, undefined, { tax: 137n, future: "2026-12-02" });

  const payouts = [["payout_id", "arrival_date", "currency", "amount", "status", "bank_reference"]];
  const bank = [["bank_transaction_id", "date", "currency", "amount", "reference", "description"]];
  totals.forEach((total, batch) => {
    const reference = `STRIPE-NOV-${batch + 1}`;
    payouts.push([payoutId(batch), payoutDates[batch]!, "usd", formatCents(total), "paid", reference]);
    bank.push([`dep_nov_${batch + 1}`, day([7, 15, 23, 30][batch]!), "USD", formatCents(total), reference, "Stripe payout"]);
  });
  return { period, balanceTransactionsCsv: serializeCsv(activity), payoutsCsv: serializeCsv(payouts), bankStatementCsv: serializeCsv(bank) };
}
