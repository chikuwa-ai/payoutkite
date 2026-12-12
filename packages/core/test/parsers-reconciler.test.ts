import { describe, expect, it } from "vitest";
import {
  generateSampleDataset, ImportError, parseBankStatement, parseCsv, parseGatewayCsv,
  parseReconciliationInputs, reconcile, reconcileParsed, serializeCsv, sumCents,
} from "../src/index.js";
import type { CsvSource } from "../src/index.js";

const stripe = (net = "9.00"): CsvSource => ({
  filename: "balance_transactions.csv",
  csv: `balance_transaction_id,created_utc,reporting_category,automatic_payout_id,gross,fee,net,currency\n
txn_stripe_one,2026-11-01 11:12:00,charge,po_stripe_one,10.00,1.00,${net},USD\n`,
});
const payout = (net = "9.00"): CsvSource => ({
  filename: "payouts.csv", csv: `id,arrival_date,amount,currency,status,trace_id\npo_stripe_one,2026-11-03,${net},USD,paid,STRIPE-REF\n`,
});
const bank = (net = "9.00", reference = "STRIPE-REF"): CsvSource => ({
  filename: "bank_statement.csv", csv: `id,Date,Currency,Amount,Reference,Description\n
dep_stripe_one,2026-11-04,USD,${net},${reference},Stripe deposit\n`,
});

describe("gateway and bank import", () => {
  it("detects independent Stripe balance and payout reports", () => {
    const [balance, transfer] = parseReconciliationInputs([stripe(), payout()]);
    expect(balance?.gateway).toBe("stripe");
    expect(balance?.transactions[0]).toMatchObject({
      id: "txn_stripe_one", date: "2026-11-01", payoutId: "po_stripe_one",
      components: { grossSalesCents: 1000n, gatewayFeesCents: -100n }, reportedNetCents: 900n,
    });
    expect(transfer?.payouts[0]).toMatchObject({ id: "po_stripe_one", netCents: 900n, reference: "STRIPE-REF" });
  });

  it("reconciles a Stripe Unified Activity export without a separate payout file", () => {
    const csv = [
      "ID,Type,Created,Amount,Fee,Net,Currency",
      "txn_unified_one,charge,2026-11-01,10.00,1.00,9.00,USD",
      "po_unified_one,payout,2026-11-03,-9.00,0,-9.00,USD",
    ].join("\n");
    const result = reconcile([{ csv, filename: "unified_activity.csv" }]);
    expect(result).toMatchObject({ endingClearingBalanceCents: 0n, hasVariance: false, payoutCount: 1 });
  });

  it("merges an embedded Stripe payout with its settlement report using the original payout ID", () => {
    const csv = [
      "Balance Transaction ID,Type,Created,Amount,Fee,Net,Currency,Source",
      "txn_stripe_one,charge,2026-11-01,10.00,1.00,9.00,USD,ch_sale",
      "txn_payout_entry,payout,2026-11-02,-9.00,0,-9.00,USD,po_stripe_one",
    ].join("\n");
    expect(reconcile([{ csv }, payout(), bank()])).toMatchObject({ payoutCount: 1, hasVariance: false });
  });

  it("reconciles PayPal activity, signed fees, and a completed withdrawal", () => {
    const csv = [
      "\uFEFFDate,Time,TimeZone,Name,Type,Status,Currency,Gross,Fee,Net,Transaction ID,Balance Impact",
      '11/05/2026,10:10:00,PST,"Private, Customer",Express Checkout Payment,Completed,USD,24.50,-1.50,23.00,PP-C1,Credit',
      "11/06/2026,12:30:00,PST,,Withdraw Funds to a Bank Account,Completed,USD,-23.00,0,-23.00,PP-W1,Debit",
      "11/06/2026,12:34:00,PST,,General Authorization,Pending,USD,50.00,0,50.00,PP-A1,Memo",
    ].join("\r\n");
    const parsed = parseGatewayCsv(csv);
    expect(parsed.gateway).toBe("paypal");
    expect(parsed.transactions.map(row => row.id)).toEqual(["PP-C1"]);
    expect(JSON.stringify(parsed, (_key, value) => typeof value === "bigint" ? String(value) : value)).not.toContain("Private");
    expect(reconcileParsed([parsed])).toMatchObject({ gatewayFeesCents: -150n, hasVariance: false });
  });

  it("keeps a PayPal withdrawal fee out of the bank transfer amount", () => {
    const csv = [
      "Date,TimeZone,Type,Status,Currency,Gross,Fee,Net,Transaction ID",
      "11/05/2026,PST,Express Checkout Payment,Completed,USD,100.00,0,100.00,PP-C1",
      "11/06/2026,PST,User Initiated Withdrawal,Completed,USD,-99.00,-1.00,-100.00,PP-W1",
    ].join("\n");
    expect(reconcile([{ csv }])).toMatchObject({
      gatewayFeesCents: -100n, expectedPayoutNetCents: 9900n, reportedPayoutNetCents: 9900n, hasVariance: false,
    });
  });

  it("matches Shopify's payout summary without a payout ID by date", () => {
    const csv = [
      "Transaction Date;Type;Order;Card Source;Payout Status;Payout Date;Payout ID;Available On;Amount;Fee;Net;Presentment Amount;Presentment Currency;Currency",
      "2026-11-05 11:26:40 -0400;charge;#1030;swiped;paid;2026-11-07;234;2026-11-06;40,00;1,80;38,20;35,00;GBP;EUR",
    ].join("\n");
    const payouts = "Payout Date,Status,Charges,Refunds,Reserved Funds,Fees,Total,Currency,Bank Reference\n2026-11-07,paid,40,0,0,1.80,38.20,EUR,SHOP-REF\n";
    const result = reconcile([{ csv }, { csv: payouts }]);
    expect(result).toMatchObject({ currency: "EUR", grossSalesCents: 4000n, gatewayFeesCents: -180n, hasVariance: false });
  });

  it("preserves the direction of Shopify reserve movements and failed refunds", () => {
    const csv = [
      "Transaction Date,Type,Order,Card Source,Payout ID,Amount,Fee,Net,Currency",
      "2026-11-05,reserved_funds,,swiped,234,-5.00,0,-5.00,EUR",
      "2026-11-06,reserved_funds,,swiped,234,5.00,0,5.00,EUR",
      "2026-11-06,refund,#123,swiped,234,-10.00,0,-10.00,EUR",
      "2026-11-07,refund_failure,#123,swiped,234,10.00,0,10.00,EUR",
    ].join("\n");
    expect(reconcile([{ csv }])).toMatchObject({
      rollingReserveHoldCents: -500n, rollingReserveReleaseCents: 500n, refundsCents: 0n,
      endingClearingBalanceCents: 0n,
    });
  });

  it("uses Paddle balance currency and keeps MoR-collected tax out of merchant sales tax", () => {
    const csv = [
      "remittance_reference,transaction_id,balance_movement_date,balance_movement_type,balance_currency,subtotal_in_balance_currency,total_gross_in_balance_currency,tax_in_balance_currency,discount_in_balance_currency,paddle_fee_in_balance_currency,fx_fee_in_balance_currency,balance_movement_in_balance_currency",
      "PAD-1,txn_pd_charge,2026-11-10,sale,EUR,100.00,107.10,17.10,10.00,4.20,1.00,84.80",
    ].join("\n");
    const payouts = "Payout ID,Payout Date,Currency,Net\nPAD-1,2026-11-11,EUR,84.80\n";
    expect(parseGatewayCsv(csv).gateway).toBe("paddle");
    expect(reconcile([{ csv }, { csv: payouts, filename: "payouts.csv" }])).toMatchObject({
      grossSalesCents: 10000n, discountsCents: -1000n, taxVatCents: 0n, gatewayFeesCents: -420n,
      fxSpreadCents: -100n, reportedPayoutNetCents: 8480n, hasVariance: false,
    });
  });

  it.each([["Lemon Squeezy", "lemon-squeezy"], ["Freemius", "freemius"], ["Paddle", "paddle"]] as const)(
    "recognizes a %s payout summary containing a gross-to-net breakdown",
    (provider, gateway) => {
      const csv = `Platform,Payout ID,Payout Date,Currency,Gross,Fee,Refunds,Net,Status\n${provider},P-1,2026-11-16,USD,50,3.50,2.00,44.50,paid\n`;
      expect(parseGatewayCsv(csv).gateway).toBe(gateway);
      expect(reconcile([{ csv }])).toMatchObject({
        grossSalesCents: 5000n, gatewayFeesCents: -350n, refundsCents: -200n, hasVariance: false,
      });
    },
  );

  it("reports missing detail in a net-only MoR payout using the payout reference", () => {
    const csv = "Platform,Payout ID,Payout Date,Currency,Net\nFreemius,F-440,2026-11-16,USD,44.50\n";
    const result = reconcile([{ csv }]);
    expect(result.varianceCauses).toEqual([{
      scope: "clearing", transactionId: "F-440", amountCents: -4450n,
      reason: "payout-net-mismatch", relatedTransactionIds: [],
    }]);
  });

  it("reconciles bank statements with independent debit and credit columns", () => {
    const csv = "Posting Date;Description;Credit;Debit\n4.11.2026;Stripe deposit;9,00;\n5.11.2026;Unrelated bill;;3,00\n";
    expect(parseBankStatement(csv)).toEqual([{
      id: "bank_statement.csv#2", date: "2026-11-04", amountCents: 900n, currency: undefined,
      description: "Stripe deposit", reference: undefined,
    }]);
    expect(reconcile([stripe(), payout(), { csv }]).bankMatches).toHaveLength(1);
  });

  it("gives structured errors for unknown headers, invalid fields, and ragged input", () => {
    expect(() => parseGatewayCsv({ csv: "Name,Email\nAlice,a@example.com" })).toThrow(ImportError);
    expect(() => parseGatewayCsv(stripe("12e9"))).toThrow(/balance_transactions.csv, record 3: Invalid monetary amount/);
    expect(() => parseBankStatement("Date,Amount\n2026-02-30,2.00")).toThrow(/valid transaction date/);
    expect(() => parseBankStatement("Date,Amount\n2026-02-28,2.00,extra")).toThrow(/Column count/);
  });
});

describe("clearing waterfall and variance", () => {
  it("ties out the 240-row November sample and attributes the two open transactions exactly", () => {
    const sample = generateSampleDataset();
    expect(generateSampleDataset()).toEqual(sample);
    expect(parseCsv(sample.balanceTransactionsCsv)).toHaveLength(241);
    const result = reconcile([
      { csv: sample.balanceTransactionsCsv }, { csv: sample.payoutsCsv }, { csv: sample.bankStatementCsv },
    ], { period: sample.period });
    expect(result).toMatchObject({
      period: "2026-11", transactionCount: 240, payoutCount: 4, cutoverInTransitCents: 1743n,
      rollingReserveHoldCents: -500n, endingClearingBalanceCents: 1243n, bankVarianceCents: 0n,
      disputePrincipalCents: -8400n, disputeFeesCents: -1500n, disputeReversalsCents: 8400n,
      connectAppFeesCents: -499n, rollingReserveReleaseCents: 1800n,
    });
    expect(result.disputePrincipalCents + result.disputeFeesCents + result.disputeReversalsCents).toBe(-1500n);
    expect(result.varianceCauses).toEqual([
      { scope: "clearing", transactionId: "txn_nov_reserve_hold", amountCents: -500n, reason: "reserve-hold" },
      { scope: "clearing", transactionId: "txn_nov_cutover_charge", amountCents: 1743n, reason: "cutover-in-transit" },
    ]);
    expect(sumCents(result.varianceCauses.map(cause => cause.amountCents))).toBe(1243n);
    expect(result.bankMatches).toHaveLength(4);
    expect(result.gatewayFeesCents).toBeLessThan(0n);
    expect(result.fxSpreadCents).toBeLessThan(0n);
    expect(result.refundsCents).toBeLessThan(0n);
    expect(result.taxVatCents).toBeGreaterThan(0n);
    expect(result.bankDepositTotalCents).toBe(result.reportedPayoutNetCents);
    expect(sumCents(result.journals.flatMap(journal => journal.lines)
      .filter(line => line.accountKey === "clearing").map(line => line.amountCents))).toBe(result.endingClearingBalanceCents);
  });

  it("pins independent arithmetic, payout, and bank differences to their source records", () => {
    const result = reconcile([stripe("8.95"), payout("8.90"), bank("8.70")]);
    expect(result).toMatchObject({ endingClearingBalanceCents: 10n, bankVarianceCents: -20n, hasVariance: true });
    expect(result.varianceCauses).toEqual([
      { scope: "clearing", transactionId: "txn_stripe_one", amountCents: 5n, reason: "activity-net-mismatch", relatedTransactionIds: ["po_stripe_one"] },
      { scope: "clearing", transactionId: "po_stripe_one", amountCents: 5n, reason: "payout-net-mismatch", relatedTransactionIds: ["txn_stripe_one"] },
      { scope: "bank", transactionId: "dep_stripe_one", amountCents: -20n, reason: "bank-amount-mismatch", relatedTransactionIds: ["po_stripe_one"] },
    ]);
  });

  it("carries an imported charge across month end and clears it when the next period pays out", () => {
    const activity = { ...stripe(), csv: stripe().csv.replace("2026-11-01", "2026-11-30") };
    const transfer = { ...payout(), csv: payout().csv.replace("2026-11-03", "2026-12-02") };
    const november = reconcile([activity, transfer], { period: "2026-11" });
    expect(november).toMatchObject({
      cutoverInTransitCents: 900n, openingClearingBalanceCents: 0n, endingClearingBalanceCents: 900n,
      varianceCauses: [{ transactionId: "txn_stripe_one", reason: "cutover-in-transit", amountCents: 900n }],
    });
    const december = reconcile([activity, transfer], { period: "2026-12" });
    expect(december).toMatchObject({
      grossSalesCents: 0n, openingClearingBalanceCents: 900n, endingClearingBalanceCents: 0n,
      expectedPayoutNetCents: 900n, varianceCauses: [], transactionCount: 0, payoutCount: 1,
    });
    expect(december.journals).toHaveLength(1);
  });

  it("uses date and cent tolerance without hiding the bank cent difference", () => {
    const result = reconcile([stripe(), payout(), bank("9.01", "")]);
    expect(result).toMatchObject({
      endingClearingBalanceCents: 0n, bankVarianceCents: 1n, hasVariance: true,
      bankMatches: [{ depositId: "dep_stripe_one", payoutId: "po_stripe_one", differenceCents: 1n }],
    });
    expect(reconcile([stripe(), payout(), bank("9.01", "")], { bankToleranceCents: 0n }).bankMatches).toEqual([]);
  });

  it("keeps ambiguous bank deposits unmatched even when their net offsets", () => {
    const additional = serializeCsv([
      ["id", "arrival_date", "amount", "currency"], ["po_stripe_one", "2026-11-03", "9.00", "USD"],
      ["po_stripe_two", "2026-11-03", "9.00", "USD"],
    ]);
    const statement = "date,amount,id\n2026-11-04,9.00,B-1\n2026-11-04,9.00,B-2";
    const result = reconcile([stripe(), { csv: additional }, { csv: statement, gateway: "bank" }]);
    expect(result.bankMatches).toEqual([]);
    expect(result.bankVarianceCents).toBe(0n);
    expect(result.varianceCauses.filter(cause => cause.scope === "bank")).toHaveLength(4);
    expect(result.hasVariance).toBe(true);
  });

  it("distinguishes a missing bank file from a bank file with no deposits", () => {
    expect(reconcile([stripe(), payout()])).toMatchObject({ bankWasProvided: false, bankVarianceCents: 0n, hasVariance: false });
    expect(reconcile([stripe(), payout(), { csv: "id,date,amount\n", gateway: "bank" }]))
      .toMatchObject({ bankWasProvided: true, bankVarianceCents: -900n, hasVariance: true });
  });

  it("deduplicates overlapping exports and rejects conflicting records", () => {
    expect(reconcile([stripe(), payout(), payout(), stripe()])).toMatchObject({ transactionCount: 1, payoutCount: 1 });
    expect(() => reconcile([stripe(), stripe("8.95"), payout()])).toThrow(/Conflicting records/);
  });

  it("keeps different settlement currencies independent", () => {
    const euros = { csv: stripe().csv.replaceAll("USD", "EUR") };
    expect(() => reconcile([stripe(), euros, payout()])).toThrow(/one settlement currency/);
    expect(reconcile([stripe(), euros, payout()], { currency: "usd" })).toMatchObject({ hasVariance: false, currency: "USD" });
  });
});
