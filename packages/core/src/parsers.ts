import { CsvParseError, parseCsv } from "./csv.js";
import { normalizeDate } from "./dates.js";
import { absCents, parseMoneyToCents } from "./money.js";

export type Gateway = "stripe" | "paypal" | "shopify" | "paddle" | "lemon-squeezy" | "freemius";
export type CsvSource = { csv: string; filename?: string; gateway?: Gateway | "bank" };

export const activityCategories = [
  "grossSalesCents", "discountsCents", "shippingCents", "taxVatCents", "gatewayFeesCents",
  "connectAppFeesCents", "fxSpreadCents", "refundsCents", "disputePrincipalCents",
  "disputeFeesCents", "disputeReversalsCents", "rollingReserveHoldCents",
  "rollingReserveReleaseCents", "otherAdjustmentsCents",
] as const;
export type ActivityCategory = typeof activityCategories[number];

export interface GatewayTransaction {
  id: string;
  gateway: Gateway;
  date: string;
  currency: string;
  payoutId?: string;
  payoutDate?: string;
  components: Partial<Record<ActivityCategory, bigint>>;
  reportedNetCents?: bigint;
}

export interface GatewayPayout {
  id: string;
  gateway: Gateway;
  date: string;
  currency: string;
  netCents: bigint;
  reference?: string;
  dateSource?: "settlement" | "activity";
}

export interface BankDeposit {
  id: string;
  date: string;
  currency?: string;
  amountCents: bigint;
  reference?: string;
  description?: string;
}

export interface ParsedCsv {
  gateway: Gateway | "bank";
  transactions: GatewayTransaction[];
  payouts: GatewayPayout[];
  deposits: BankDeposit[];
}

export class ImportError extends Error {
  constructor(
    public readonly filename: string,
    public readonly record: number,
    message: string,
  ) {
    super(`${filename}, record ${record}: ${message}`);
    this.name = "ImportError";
  }
}

const key = (value: string) => value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const provider = (value: string): Gateway | undefined => {
  const normalized = key(value);
  if (normalized.includes("stripe")) return "stripe";
  if (normalized.includes("paypal")) return "paypal";
  if (normalized.includes("shopify")) return "shopify";
  if (normalized.includes("paddle")) return "paddle";
  if (normalized.includes("lemonsqueezy") || normalized.includes("lemon_squeezy")) return "lemon-squeezy";
  if (normalized.includes("freemius")) return "freemius";
  return undefined;
};

class Row {
  constructor(private readonly cells: ReadonlyMap<string, string>) {}

  get(...names: string[]): string {
    for (const name of names) {
      const value = this.cells.get(name)?.trim();
      if (value) return value;
    }
    return "";
  }

  money(...names: string[]): bigint | undefined {
    const value = this.get(...names);
    if (!value) return undefined;
    try {
      return parseMoneyToCents(value);
    } catch {
      throw new Error(`Invalid monetary amount in ${names[0]}`);
    }
  }

  requiredMoney(...names: string[]): bigint {
    const value = this.money(...names);
    if (value === undefined) throw new Error(`Missing monetary amount in ${names[0]}`);
    return value;
  }
}

const saleTypes = new Set([
  "charge", "payment", "sale", "sales", "order", "capture", "payment_received", "general_payment",
  "express_checkout_payment", "website_payment", "mobile_payment", "subscription_payment",
  "preapproved_payment_bill_user_payment", "shopify_installments_charge", "shop_cash_credit", "transaction",
  "checkout_payment", "shopping_cart_payment", "payment_capture", "invoice_payment", "virtual_terminal_payment",
  "paypal_checkout", "paypal_checkout_payment", "paypal_express_checkout_payment", "payment_from",
  "recurring_payment", "recurring_payment_received",
]);
const payoutTypes = new Set([
  "payout", "automatic_payout", "manual_payout", "withdrawal", "withdrawal_to_bank_account",
  "user_initiated_withdrawal", "transfer_to_bank", "transfer_to_bank_account", "bank_transfer",
  "bank_withdrawal", "disbursement", "withdraw_funds_to_a_bank_account", "automated_withdrawal",
]);
const payoutReversalTypes = new Set(["payout_failure", "payout_cancel", "payout_canceled", "payout_reversal", "withdrawal_reversal"]);
const inactive = new Set(["failed", "canceled", "cancelled", "declined", "denied", "voided", "unclaimed"]);
const inactivePayout = new Set([...inactive, "pending", "scheduled", "in_transit", "processing", "upcoming"]);

function detectGateway(
  columns: Set<string>, first: Row, source: CsvSource, companionGateways: ReadonlySet<Gateway>,
): Gateway | "bank" {
  const has = (...names: string[]) => names.some(name => columns.has(name));
  const filename = key(source.filename ?? "");
  const rowGateway = provider(first.get("gateway", "provider", "platform", "processor", "source"));
  const firstId = first.get("balance_transaction_id", "payout_id", "transaction_id", "id");
  if (source.gateway) return source.gateway;
  if (has("bank_transaction_id", "deposit_id", "deposit_date", "posting_date", "posted_date", "credit", "debit")
      || /(?:^|_)bank_statement(?:_|$)/.test(filename)) return "bank";
  if (rowGateway) return rowGateway;
  if (has("balance_movement_type", "remittance_reference") || /^(?:pay|po|txn|adj)_01[a-z\d]{20,}$/i.test(firstId)) {
    return "paddle";
  }
  if (has("presentment_currency", "card_source", "payout_status")
      || (has("transaction_date") && has("order", "checkout", "payout_id"))
      || (has("payout_date") && has("charges", "reserved_funds", "marketplace_sales_tax"))
      || /^payment_transactions(?:_|$)/.test(filename)) return "shopify";
  if ((has("time_zone", "timezone", "balance_impact", "reference_txn_id") && has("gross", "transaction_id"))
      || (has("transaction_id") && has("date") && has("name", "time") && has("gross", "net"))) return "paypal";
  if (has("reporting_category", "balance_transaction_id", "automatic_payout_id", "automatic_transfer_id")
      || /^(?:balance_transactions|unified_activity)(?:_|$)/.test(filename)
      || /^(?:txn|ch|re|dp|po|py|fee)_/.test(firstId)) return "stripe";
  const named = provider(filename);
  if (named) return named;
  if ((has("payout_date", "arrival_date", "paid_at", "payout_id") || /(?:^|_)payouts?(?:_|$)/.test(filename))
      && companionGateways.size === 1) {
    return [...companionGateways][0]!;
  }
  if (has("date", "transaction_date") && has("amount") && has("description", "reference") && !has("type", "gross", "fee", "net")) {
    return "bank";
  }
  throw new Error("Unrecognized gateway or bank CSV headers");
}

function classify(type: string): ActivityCategory {
  if (saleTypes.has(type) || /(?:^|_)(?:charge_succeeded|payment_received|sale|sales)$/.test(type)) return "grossSalesCents";
  if (/dispute|chargeback|charge_back|payment_review/.test(type)) {
    if (/fee/.test(type)) return "disputeFeesCents";
    if (/revers|won|release|reinstat|refund|rebate/.test(type)) return "disputeReversalsCents";
    return "disputePrincipalCents";
  }
  if (/reserve|reserved|hold|held|holdback/.test(type)) {
    if (/release|revers|return|restor|reinstat/.test(type)) return "rollingReserveReleaseCents";
    return "rollingReserveHoldCents";
  }
  if (/application_fee|connect_(?:app_)?fee|platform_fee/.test(type)) return "connectAppFeesCents";
  if (/refund/.test(type) && !/^bill_/.test(type)) return "refundsCents";
  if (/discount/.test(type)) return "discountsCents";
  if (/shipping/.test(type)) return "shippingCents";
  if (/tax|vat/.test(type)) return "taxVatCents";
  if (/fx|currency_conversion|currency_exchange/.test(type)) return "fxSpreadCents";
  if (/fee/.test(type)) return "gatewayFeesCents";
  return "otherAdjustmentsCents";
}

const amountKeys = ["amount", "gross", "gross_amount", "total_gross_in_balance_currency", "transaction_amount", "gross_sales", "sales"];
const netKeys = ["balance_movement_in_balance_currency", "net", "net_amount", "net_total", "net_payout", "payout_net",
  "payout_amount", "paid_amount", "amount_paid", "net_earnings", "total"];
const payoutKeys = ["automatic_payout_id", "automatic_transfer_id", "payout_id", "payout_reference", "remittance_reference", "settlement_id"];
const payoutDates = ["automatic_payout_effective_at", "automatic_payout_effective_at_utc", "payout_date", "arrival_date",
  "arrival_date_utc", "effective_date", "paid_at", "settlement_date", "deposit_date", "date_paid"];
const activityDates = ["balance_movement_date", "transaction_date", "created_utc", "created_at_utc", "created_at",
  "created_date", "created", "date", "effective_at_utc", "available_on_utc"];
const currencyKeys = ["balance_currency", "settlement_currency", "payout_currency", "currency", "currency_code", "settlement_currency_code"];

function parseCurrency(value: string): string | undefined {
  if (!value) return undefined;
  if (!/^[A-Za-z]{3}$/.test(value)) throw new Error("Expected a three-letter currency code");
  return value.toUpperCase();
}

function readComponents(row: Row, gateway: Gateway, type: string): GatewayTransaction["components"] {
  const reportedNet = row.money(...netKeys);
  const explicitGross = row.money(...amountKeys);
  const category = type === "reserved_funds" && (explicitGross ?? reportedNet ?? 0n) > 0n
    ? "rollingReserveReleaseCents" : classify(type);
  const components: GatewayTransaction["components"] = {};
  const add = (name: ActivityCategory, amount: bigint) => {
    if (amount) components[name] = (components[name] ?? 0n) + amount;
  };
  const disputeFee = row.money("dispute_fee", "chargeback_fee", "chargeback_fee_in_balance_currency") ?? 0n;
  const fee = row.money("paddle_fee_in_balance_currency", "fee", "fees", "gateway_fee", "processing_fee", "payment_processing_fee",
    "processor_fee", "platform_fees", "lemon_squeezy_fee", "freemius_fee") ?? 0n;
  const signedFee = gateway === "paypal" ? fee : -fee;
  const retainedFee = row.money("retained_fee_in_balance_currency") ?? 0n;
  const fxFee = row.money("fx_spread", "fx_fee", "fx_fee_in_balance_currency", "currency_conversion_fee") ?? 0n;
  const fxAdjustment = row.money("fx_fee_precision_adjustment_in_balance_currency") ?? 0n;
  const appFee = row.money("application_fee", "connect_fee", "connect_app_fee", "app_fee") ?? 0n;
  const tax = row.money("sales_tax", "tax_collected", "tax", "tax_amount", "vat", "total_tax", "taxes",
    "tax_in_balance_currency") ?? 0n;
  const merchantTax = gateway === "paddle" && row.get("balance_movement_type") ? 0n : tax;
  const discount = row.money("discount", "discounts", "discount_amount", "discount_in_balance_currency") ?? 0n;
  const shipping = row.money("shipping", "shipping_amount", "shipping_and_handling_amount") ?? 0n;
  const subtotal = row.money("subtotal_in_balance_currency", "subtotal", "gross_sales");
  const gross = explicitGross ?? subtotal ?? reportedNet;
  if (gross === undefined) throw new Error("Missing gross or net amount");
  const amount = category === "disputePrincipalCents"
    ? row.money("dispute_principal", "chargeback_amount") ?? gross
    : gross;

  if (category === "grossSalesCents") {
    add(category, subtotal ?? amount - tax - shipping + discount);
    add("taxVatCents", merchantTax);
    add("shippingCents", shipping);
    add("discountsCents", -discount);
    add("refundsCents", -absCents(row.money("refunds", "refund_amount") ?? 0n));
  } else if (category === "refundsCents" && /failure|reversal|cancel/.test(type)) {
    add(category, absCents(amount) - absCents(merchantTax));
    add("taxVatCents", absCents(merchantTax));
  } else if (category === "refundsCents" || category === "disputePrincipalCents") {
    const reversedTax = -absCents(merchantTax);
    add(category, -absCents(amount) - reversedTax);
    add("taxVatCents", reversedTax);
  } else if (category === "disputeFeesCents" && /revers|refund|release|return/.test(type)) {
    add(category, absCents(amount));
  } else if (category === "rollingReserveHoldCents" || category === "disputeFeesCents" || category === "discountsCents") {
    add(category, -absCents(amount));
  } else if (category === "rollingReserveReleaseCents" || category === "disputeReversalsCents") {
    add(category, absCents(amount));
  } else {
    add(category, row.money("payout_rebates_and_fees_in_balance_currency") || amount);
  }
  const disputeMovement = category === "disputePrincipalCents" || category === "disputeReversalsCents" || category === "disputeFeesCents";
  const genericFee = disputeMovement && disputeFee && absCents(fee) === absCents(disputeFee) ? 0n : signedFee;
  add(disputeMovement ? "disputeFeesCents" : "gatewayFeesCents", genericFee);
  add("gatewayFeesCents", -retainedFee);
  add("disputeFeesCents", -disputeFee);
  add("fxSpreadCents", -fxFee - fxAdjustment);
  add("connectAppFeesCents", -appFee);
  return components;
}

function readBank(row: Row, fallbackId: string): BankDeposit | undefined {
  const credit = row.money("credit", "deposit", "deposits", "credit_amount", "money_in", "paid_in");
  const debit = row.money("debit", "withdrawals", "debit_amount", "money_out", "paid_out");
  const reference = row.get("payout_id", "bank_reference", "reference", "transaction_reference", "check_number");
  const amount = credit !== undefined || debit !== undefined
    ? absCents(credit ?? 0n) - absCents(debit ?? 0n)
    : row.requiredMoney("amount", "deposit_amount", "net", "transaction_amount");
  if (!amount || (amount < 0n && !reference)) return undefined;
  return {
    id: row.get("bank_transaction_id", "deposit_id", "transaction_id", "id") || fallbackId,
    date: normalizeDate(row.get("deposit_date", "posting_date", "posted_date", "value_date", "date", "transaction_date")),
    currency: parseCurrency(row.get(...currencyKeys)),
    amountCents: amount,
    reference: reference || undefined,
    description: row.get("description", "memo", "details") || undefined,
  };
}

function readGateway(row: Row, gateway: Gateway, fallbackId: string, result: ParsedCsv, payoutFile: boolean): void {
  const declaredGateway = provider(row.get("gateway", "provider", "platform", "processor", "source"));
  if (declaredGateway && declaredGateway !== gateway) throw new Error("Gateway differs from the other rows in this CSV");
  const rowType = key(row.get("reporting_category", "balance_movement_type", "type", "transaction_type", "event_type", "activity_type"));
  const type = rowType === "adjustment" ? key(row.get("adjustment_reason", "transaction_subtype")) || rowType : rowType;
  const status = key(row.get("status", "payment_status", "transaction_status"));
  const impact = key(row.get("balance_impact"));
  if ((inactive.has(status) && !payoutReversalTypes.has(type)) || impact === "memo" || impact === "none" || impact === "no_impact") return;
  const payoutReversal = payoutReversalTypes.has(type);
  const markedPayout = payoutTypes.has(type) || payoutReversal;
  const payoutDate = row.get(...payoutDates);
  const reportedPayout = row.get("payout_amount", "net_payout", "payout_net", "paid_amount", "amount_paid");
  const summary = !type && (payoutFile || !!payoutDate || !!reportedPayout || /^po_/.test(row.get("id"))
    || (row.get(...payoutKeys) && !row.get("transaction_id")));
  const currency = parseCurrency(row.get(...currencyKeys));
  if (!currency) throw new Error("Missing settlement currency");
  const payoutId = row.get(...payoutKeys) || undefined;
  const id = row.get("balance_transaction_id", "adjustment_id", "transaction_id", "txn_id", "payment_id", "id") || fallbackId;

  if (markedPayout || summary) {
    if (!payoutReversal && inactivePayout.has(status)) return;
    const sourceNet = row.money(...netKeys);
    const payoutNet = sourceNet ?? row.requiredMoney("amount", "gross");
    const reference = row.get("bank_reference", "bank_reference_id", "trace_id", "reference", "remittance_reference");
    const date = normalizeDate(payoutDate || row.get(...activityDates));
    const sourceId = row.get("source_id", "object_id", "source");
    const settlementId = payoutReversal ? id : payoutId ?? (/^po_/.test(sourceId) ? sourceId : undefined)
      ?? (id === fallbackId && reference ? reference : id);
    const signedTransfer = markedPayout && (gateway === "stripe" || gateway === "paypal");
    const transferFee = signedTransfer && !payoutReversal ? row.money("fee", "processing_fee") : undefined;
    const transferGross = transferFee ? row.money(...amountKeys) : undefined;
    const bankNet = transferGross !== undefined ? absCents(transferGross) : absCents(payoutNet);
    result.payouts.push({
      id: settlementId, gateway, currency, date,
      netCents: payoutReversal ? -absCents(payoutNet) : signedTransfer ? bankNet : payoutNet,
      reference: reference || undefined,
      dateSource: payoutDate || summary ? "settlement" : "activity",
    });
    if (transferFee && transferGross !== undefined) {
      const modeledFee = gateway === "paypal" ? transferFee : -transferFee;
      result.transactions.push({
        id, gateway, currency, date, payoutId: settlementId,
        components: { gatewayFeesCents: modeledFee },
        reportedNetCents: sourceNet === undefined ? undefined : bankNet - absCents(sourceNet),
      });
    }
    // Some MoR summaries carry both independently reported net and itemized gross.
    if (!summary || !["paddle", "lemon-squeezy", "freemius"].includes(gateway)
        || !row.get("gross", "gross_amount", "gross_sales", "sales", "subtotal") || !row.get(...netKeys)) return;
    result.transactions.push({
      id: settlementId, gateway, currency, date, payoutId: settlementId,
      components: readComponents(row, gateway, "sale"),
    });
    return;
  }
  const matchedPayoutDate = payoutDate ? normalizeDate(payoutDate) : undefined;
  const date = normalizeDate(row.get(...activityDates) || payoutDate);
  const components = readComponents(row, gateway, type || "sale");
  const order = gateway === "shopify" && id === fallbackId ? row.get("order", "checkout") : undefined;
  result.transactions.push({
    id: order ? `${order} ${date} (${fallbackId})` : id, gateway, currency, date, payoutId, payoutDate: matchedPayoutDate, components,
    reportedNetCents: row.money(...netKeys),
  });
}

function parseSource(source: CsvSource, companionGateways: ReadonlySet<Gateway>): ParsedCsv {
  const filename = source.filename ?? "input.csv";
  let record = 1;
  try {
    const rows = parseCsv(source.csv);
    const headerOffset = rows.findIndex(row => row.some(cell => cell.trim()));
    const headers = rows[headerOffset]?.map(key);
    if (!headers?.length) throw new Error("Missing CSV header");
    const namedHeaders = headers.filter(Boolean);
    if (new Set(namedHeaders).size !== namedHeaders.length) throw new Error("Duplicate CSV header");
    const rowAt = (values: string[]) => new Row(new Map(headers.map((header, index) => [header, values[index] ?? ""])));
    const first = rows.slice(headerOffset + 1).find(row => row.some(cell => cell.trim())) ?? [];
    record = headerOffset + 1;
    const gateway = detectGateway(new Set(headers), rowAt(first), source, companionGateways);
    const result: ParsedCsv = { gateway, transactions: [], payouts: [], deposits: [] };
    const payoutFile = /(?:^|_)payouts?(?:_csv)?$/.test(key(filename));

    for (let index = headerOffset + 1; index < rows.length; index++) {
      const values = rows[index]!;
      if (!values.some(cell => cell.trim())) continue;
      record = index + 1;
      if (values.length !== headers.length) throw new Error("Column count differs from the header");
      const row = rowAt(values);
      const fallbackId = `${filename}#${record}`;
      if (gateway === "bank") {
        const deposit = readBank(row, fallbackId);
        if (deposit) result.deposits.push(deposit);
      } else {
        readGateway(row, gateway, fallbackId, result, payoutFile);
      }
    }
    return result;
  } catch (error) {
    throw new ImportError(filename, error instanceof CsvParseError ? error.record : record,
      error instanceof Error ? error.message : "Invalid CSV");
  }
}

export function parseGatewayCsv(source: CsvSource | string): ParsedCsv {
  return parseSource(typeof source === "string" ? { csv: source } : source, new Set());
}

export function parseBankStatement(csv: string, filename = "bank_statement.csv"): BankDeposit[] {
  return parseGatewayCsv({ csv, filename, gateway: "bank" }).deposits;
}

export function parseReconciliationInputs(sources: readonly CsvSource[]): ParsedCsv[] {
  // Generic payout headers may depend on the gateway detected in a companion activity file.
  const gateways = new Set<Gateway>();
  const parsed = sources.map(source => {
    try {
      const result = parseGatewayCsv(source);
      if (result.gateway !== "bank") gateways.add(result.gateway);
      return result;
    } catch (error) {
      if (!(error instanceof ImportError) || !error.message.endsWith("Unrecognized gateway or bank CSV headers")) throw error;
      return undefined;
    }
  });
  return sources.map((source, index) => parsed[index] ?? parseSource(source, gateways));
}
