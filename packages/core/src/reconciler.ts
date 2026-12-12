import { daysApart, monthEnd } from "./dates.js";
import { absCents, sumCents } from "./money.js";
import { activityCategories, parseReconciliationInputs } from "./parsers.js";
import type { ActivityCategory, BankDeposit, CsvSource, Gateway, GatewayPayout, GatewayTransaction, ParsedCsv } from "./parsers.js";

export type LedgerAccountKey = ActivityCategory | "clearing" | "bank";
export interface CoaAccount {
  accountName: string;
  accountCode?: string;
  name?: string;
  type?: "Bank" | "Other Current Asset" | "Income" | "Expense" | "Liability" | "Accounts Receivable" | "Accounts Payable";
}

export interface CoaMappingProfile {
  accounts?: Partial<Record<LedgerAccountKey, string | CoaAccount>>;
}

export const defaultCoaMapping: Readonly<Record<LedgerAccountKey, CoaAccount>> = {
  clearing: { accountName: "Stripe Clearing", accountCode: "1360", type: "Other Current Asset" },
  bank: { accountName: "Operating Bank", accountCode: "1200", type: "Bank" },
  grossSalesCents: { accountName: "Sales", accountCode: "8400", type: "Income" },
  discountsCents: { accountName: "Sales:Discounts", accountCode: "8730", type: "Income" },
  shippingCents: { accountName: "Sales:Shipping", accountCode: "8510", type: "Income" },
  taxVatCents: { accountName: "Sales Tax Payable", accountCode: "1770", type: "Liability" },
  gatewayFeesCents: { accountName: "Payment Processing Fees", accountCode: "4970", type: "Expense" },
  connectAppFeesCents: { accountName: "Application Fees", accountCode: "4900", type: "Expense" },
  fxSpreadCents: { accountName: "FX Conversion Costs", accountCode: "2150", type: "Expense" },
  refundsCents: { accountName: "Sales:Refunds", accountCode: "8600", type: "Income" },
  disputePrincipalCents: { accountName: "Disputes Receivable", accountCode: "1500", type: "Other Current Asset" },
  disputeFeesCents: { accountName: "Dispute Fees", accountCode: "4980", type: "Expense" },
  disputeReversalsCents: { accountName: "Disputes Receivable", accountCode: "1500", type: "Other Current Asset" },
  rollingReserveHoldCents: { accountName: "Processor Reserve", accountCode: "1520", type: "Other Current Asset" },
  rollingReserveReleaseCents: { accountName: "Processor Reserve", accountCode: "1520", type: "Other Current Asset" },
  otherAdjustmentsCents: { accountName: "Gateway Adjustments", accountCode: "1590", type: "Other Current Asset" },
};

export const activityLabels: Readonly<Record<ActivityCategory, string>> = {
  grossSalesCents: "Gross sales",
  discountsCents: "Discounts",
  shippingCents: "Shipping",
  taxVatCents: "Tax / VAT collected",
  gatewayFeesCents: "Gateway fees",
  connectAppFeesCents: "Connect / app fees",
  fxSpreadCents: "FX spread",
  refundsCents: "Refunds",
  disputePrincipalCents: "Dispute principal",
  disputeFeesCents: "Dispute fees",
  disputeReversalsCents: "Dispute reversals",
  rollingReserveHoldCents: "Rolling reserve holds",
  rollingReserveReleaseCents: "Rolling reserve releases",
  otherAdjustmentsCents: "Other gateway adjustments",
};

export function normalizeAccountName(value: string): string {
  const path = value.split(":").map(part => part.trim());
  if (path.some(part => !part || /[\r\n\t]/.test(part))) throw new Error("Expected a valid Parent Account:Subaccount path");
  return path.join(":");
}

export function isReceivableOrPayable(account: CoaAccount): boolean {
  const name = normalizeAccountName(account.accountName);
  return name.split(":").some(part => /^Accounts (Receivable|Payable)\b/i.test(part))
    || account.type === "Accounts Receivable" || account.type === "Accounts Payable";
}

function resolveAccount(category: LedgerAccountKey, profile?: CoaMappingProfile): CoaAccount {
  const mapped = profile?.accounts?.[category];
  const defaults = defaultCoaMapping[category];
  const account = typeof mapped === "string" ? { ...defaults, accountName: mapped } : { ...defaults, ...mapped };
  return { ...account, accountName: normalizeAccountName(account.accountName), name: account.name?.trim() };
}

export interface JournalLine {
  account: CoaAccount;
  accountKey?: LedgerAccountKey;
  /** Debit is positive and credit is negative. */
  amountCents: bigint;
  description: string;
}

export interface JournalEntry {
  journalNo: string;
  date: string;
  currency: string;
  description: string;
  lines: JournalLine[];
}

export interface VarianceCause {
  scope: "clearing" | "bank";
  transactionId: string;
  amountCents: bigint;
  reason: "reserve-hold" | "reserve-release" | "cutover-in-transit" | "unsettled-activity" | "activity-net-mismatch"
    | "payout-net-mismatch" | "bank-amount-mismatch" | "unmatched-payout" | "unmatched-bank-deposit";
  relatedTransactionIds?: string[];
}

export interface ClearingWaterfall extends Record<ActivityCategory, bigint> {
  openingClearingBalanceCents: bigint;
  cutoverInTransitCents: bigint;
  expectedPayoutNetCents: bigint;
  reportedPayoutNetCents: bigint;
  bankDepositTotalCents: bigint;
  endingClearingBalanceCents: bigint;
  bankVarianceCents: bigint;
}

export interface BankMatch {
  payoutId: string;
  depositId: string;
  differenceCents: bigint;
}

export interface ReconciliationResult extends ClearingWaterfall {
  currency: string;
  period?: string;
  transactionCount: number;
  payoutCount: number;
  bankWasProvided: boolean;
  bankMatches: BankMatch[];
  varianceCauses: VarianceCause[];
  journals: JournalEntry[];
  hasVariance: boolean;
}

export interface ReconcileOptions {
  period?: string;
  /** Restrict the run to one settlement currency. Exchange rates are never inferred. */
  currency?: string;
  coaMapping?: CoaMappingProfile;
  bankDateWindowDays?: number;
  bankToleranceCents?: bigint;
}

const transactionNet = (transaction: GatewayTransaction) => sumCents(Object.values(transaction.components));
const payoutKey = (payout: GatewayPayout) => `${payout.gateway}:${payout.currency}:${payout.id}`;
const gatewayKey = (record: { gateway: Gateway; currency: string }) => `${record.gateway}:${record.currency}`;

function uniqueRecords<T>(records: readonly T[], identity: (record: T) => string): T[] {
  const seen = new Map<string, T>();
  const fingerprint = (record: T) => JSON.stringify(record, (key, value) =>
    typeof value === "bigint" ? value.toString() : value);
  for (const record of records) {
    const id = identity(record);
    const existing = seen.get(id);
    if (existing && fingerprint(existing) !== fingerprint(record)) throw new Error(`Conflicting records for ${id}`);
    seen.set(id, record);
  }
  return [...seen.values()];
}

function mergePayouts(payouts: readonly GatewayPayout[]): GatewayPayout[] {
  const merged = new Map<string, GatewayPayout>();
  for (const payout of payouts) {
    const key = payoutKey(payout);
    const prior = merged.get(key);
    if (!prior) {
      merged.set(key, payout);
      continue;
    }
    const dateConflict = payout.date !== prior.date && (payout.dateSource ?? "settlement") === (prior.dateSource ?? "settlement");
    const referenceConflict = payout.reference && prior.reference && payout.reference !== prior.reference;
    if (payout.netCents !== prior.netCents || dateConflict || referenceConflict) {
      throw new Error(`Conflicting records for ${key}`);
    }
    const dated = prior.dateSource === "activity" ? payout : prior;
    merged.set(key, { ...dated, reference: prior.reference ?? payout.reference });
  }
  return [...merged.values()];
}

function assignActivity(transactions: GatewayTransaction[], payouts: GatewayPayout[]) {
  const linked = new Map(payouts.map(payout => [payout, [] as GatewayTransaction[]]));
  const remaining: GatewayTransaction[] = [];
  const unreferenced = new Map<string, GatewayTransaction[]>();
  const explicit = new Map<string, GatewayPayout>();
  const byDate = new Map<string, GatewayPayout[]>();
  for (const payout of payouts) {
    explicit.set(payoutKey(payout), payout);
    const dateKey = `${gatewayKey(payout)}:${payout.date}`;
    const atDate = byDate.get(dateKey) ?? [];
    atDate.push(payout);
    byDate.set(dateKey, atDate);
  }
  for (const transaction of transactions) {
    const group = gatewayKey(transaction);
    const payout = transaction.payoutId ? explicit.get(`${group}:${transaction.payoutId}`) : undefined;
    const dateMatches = transaction.payoutDate && (!transaction.payoutId || transaction.gateway === "shopify")
      ? byDate.get(`${group}:${transaction.payoutDate}`) : undefined;
    if (payout || dateMatches?.length === 1) {
      linked.get(payout ?? dateMatches![0]!)!.push(transaction);
    } else if (!transaction.payoutId && !transaction.payoutDate) {
      const groupRows = unreferenced.get(group) ?? [];
      groupRows.push(transaction);
      unreferenced.set(group, groupRows);
    } else {
      remaining.push(transaction);
    }
  }
  // Where there is no linking field, accept a chronological group only if it ties exactly.
  for (const [group, rows] of unreferenced) {
    const sortedRows = rows.sort((a, b) => a.date.localeCompare(b.date));
    const matchingPayouts = payouts.filter(payout => gatewayKey(payout) === group)
      .sort((a, b) => a.date.localeCompare(b.date));
    let start = 0;
    for (const [index, payout] of matchingPayouts.entries()) {
      if (payout.date === matchingPayouts[index + 1]?.date || payout.date === matchingPayouts[index - 1]?.date) continue;
      let end = start;
      while (end < sortedRows.length && sortedRows[end]!.date <= payout.date) end++;
      const groupRows = sortedRows.slice(start, end);
      const payoutRows = linked.get(payout)!;
      const groupNet = sumCents([...payoutRows, ...groupRows].map(transactionNet));
      if (groupRows.length && groupNet === payout.netCents) {
        payoutRows.push(...groupRows);
        start = end;
      }
    }
    remaining.push(...sortedRows.slice(start));
  }
  remaining.sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
  return { linked, remaining };
}

function buildClearingCauses(
  linked: Map<GatewayPayout, GatewayTransaction[]>, remaining: GatewayTransaction[], cutoff?: string,
): VarianceCause[] {
  const causes: VarianceCause[] = [];
  for (const [payout, transactions] of linked) {
    let reportedActivityNet = 0n;
    for (const transaction of transactions) {
      const modeled = transactionNet(transaction);
      const reported = transaction.reportedNetCents ?? modeled;
      reportedActivityNet += reported;
      if (modeled !== reported) causes.push({
        scope: "clearing", transactionId: transaction.id, amountCents: modeled - reported, reason: "activity-net-mismatch",
        relatedTransactionIds: [payout.id],
      });
    }
    if (reportedActivityNet !== payout.netCents) causes.push({
      scope: "clearing", transactionId: payout.id, amountCents: reportedActivityNet - payout.netCents,
      reason: "payout-net-mismatch", relatedTransactionIds: transactions.map(transaction => transaction.id),
    });
  }
  for (const transaction of remaining) {
    const amountCents = transactionNet(transaction);
    if (!amountCents) continue;
    let reason: VarianceCause["reason"] = "unsettled-activity";
    if (transaction.components.rollingReserveHoldCents) reason = "reserve-hold";
    else if (transaction.components.rollingReserveReleaseCents) reason = "reserve-release";
    else if (cutoff && transaction.payoutDate && transaction.payoutDate > cutoff) reason = "cutover-in-transit";
    causes.push({ scope: "clearing", transactionId: transaction.id, amountCents, reason });
  }
  return causes;
}

function matchBank(payouts: GatewayPayout[], deposits: BankDeposit[], options: ReconcileOptions) {
  const remainingPayouts = new Set(payouts);
  const remainingDeposits = new Set(deposits);
  const matches = new Map<GatewayPayout, BankDeposit>();
  const window = options.bankDateWindowDays ?? 5;
  const tolerance = options.bankToleranceCents ?? 1n;
  if (!Number.isSafeInteger(window) || window < 0 || tolerance < 0n) throw new Error("Invalid bank matching options");
  const normalize = (value: string | undefined) => value?.trim().toLowerCase();
  const matchesReference = (payout: GatewayPayout, deposit: BankDeposit) => {
    const refs = [normalize(payout.id), normalize(payout.reference)].filter(Boolean);
    if (refs.includes(normalize(deposit.reference)) && deposit.reference) return true;
    if (!deposit.description || deposit.reference) return false;
    const tokens = deposit.description.toLowerCase().split(/[^a-z0-9_-]+/);
    return refs.some(ref => ref && tokens.includes(ref));
  };

  const candidates = new Map(payouts.map(payout => [payout, deposits.filter(deposit =>
    (!deposit.currency || deposit.currency === payout.currency) && daysApart(deposit.date, payout.date) <= window)]));
  const knownRefs = new Set(payouts.flatMap(payout => [normalize(payout.id), normalize(payout.reference)].filter(Boolean)));
  const reserved = new Set(deposits.filter(deposit => knownRefs.has(normalize(deposit.reference))
    || payouts.some(payout => matchesReference(payout, deposit))));

  function matchUnique(predicate: (payout: GatewayPayout, deposit: BankDeposit) => boolean): void {
    const byPayout = new Map<GatewayPayout, BankDeposit[]>();
    const counts = new Map<BankDeposit, number>();
    for (const payout of remainingPayouts) {
      const choices = candidates.get(payout)!.filter(deposit => remainingDeposits.has(deposit) && predicate(payout, deposit));
      byPayout.set(payout, choices);
      for (const deposit of choices) counts.set(deposit, (counts.get(deposit) ?? 0) + 1);
    }
    for (const [payout, choices] of byPayout) {
      const deposit = choices[0];
      if (choices.length === 1 && deposit && counts.get(deposit) === 1) {
        matches.set(payout, deposit);
        remainingPayouts.delete(payout);
        remainingDeposits.delete(deposit);
      }
    }
  }

  matchUnique(matchesReference);
  matchUnique((payout, deposit) => !reserved.has(deposit) && deposit.amountCents === payout.netCents);
  matchUnique((payout, deposit) => !reserved.has(deposit)
    && (deposit.amountCents < 0n) === (payout.netCents < 0n)
    && absCents(deposit.amountCents - payout.netCents) <= tolerance);

  const bankMatches: BankMatch[] = [];
  const causes: VarianceCause[] = [];
  for (const [payout, deposit] of matches) {
    const differenceCents = deposit.amountCents - payout.netCents;
    bankMatches.push({ payoutId: payout.id, depositId: deposit.id, differenceCents });
    if (differenceCents) causes.push({
      scope: "bank", transactionId: deposit.id, amountCents: differenceCents,
      reason: "bank-amount-mismatch", relatedTransactionIds: [payout.id],
    });
  }
  for (const payout of remainingPayouts) {
    if (payout.netCents) causes.push({
      scope: "bank", transactionId: payout.id, amountCents: -payout.netCents, reason: "unmatched-payout",
    });
  }
  for (const deposit of remainingDeposits) causes.push({
    scope: "bank", transactionId: deposit.id, amountCents: deposit.amountCents, reason: "unmatched-bank-deposit",
  });
  return { bankMatches, causes };
}

type JournalGroup = {
  date: string;
  description: string;
  clearingCents: bigint;
  counterpart: Map<LedgerAccountKey, { amountCents: bigint; description: string }>;
};

function buildJournals(
  transactions: GatewayTransaction[], payouts: GatewayPayout[], currency: string, profile?: CoaMappingProfile,
): JournalEntry[] {
  const groups = new Map<string, JournalGroup>();
  const getGroup = (date: string, gateway: Gateway, description: string) => {
    const id = `${date}:${gateway}:${description}`;
    const group = groups.get(id) ?? { date, description: `${gateway} ${description}`, clearingCents: 0n, counterpart: new Map() };
    groups.set(id, group);
    return group;
  };
  const add = (group: JournalGroup, account: LedgerAccountKey, amountCents: bigint, description: string) => {
    if (!amountCents) return;
    const existing = group.counterpart.get(account)?.amountCents ?? 0n;
    group.counterpart.set(account, { amountCents: existing + amountCents, description });
    group.clearingCents -= amountCents;
  };
  for (const transaction of transactions) {
    const group = getGroup(transaction.date, transaction.gateway, "settlement activity");
    for (const category of activityCategories) add(group, category, -(transaction.components[category] ?? 0n), activityLabels[category]);
  }
  for (const payout of payouts) {
    add(getGroup(payout.date, payout.gateway, "payout transfers"), "bank", payout.netCents, "Gateway payout transfer");
  }
  const journals: JournalEntry[] = [];
  const dateSequences = new Map<string, number>();
  for (const [, group] of [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const lines: JournalLine[] = [];
    if (group.clearingCents) lines.push({
      account: resolveAccount("clearing", profile), accountKey: "clearing",
      amountCents: group.clearingCents, description: group.description,
    });
    for (const [account, line] of group.counterpart) if (line.amountCents) lines.push({
      account: resolveAccount(account, profile), accountKey: account, ...line,
    });
    if (lines.length) {
      const sequence = (dateSequences.get(group.date) ?? 0) + 1;
      dateSequences.set(group.date, sequence);
      journals.push({
        journalNo: `PK-${group.date.replaceAll("-", "")}-${currency}-${String(sequence).padStart(2, "0")}`,
        date: group.date, currency, description: group.description, lines,
      });
    }
  }
  return journals;
}

export function reconcileParsed(inputs: readonly ParsedCsv[], options: ReconcileOptions = {}): ReconciliationResult {
  const allTransactions = inputs.flatMap(input => input.transactions);
  const allPayouts = inputs.flatMap(input => input.payouts);
  const currencies = new Set([...allTransactions, ...allPayouts].map(record => record.currency));
  const currency = options.currency?.toUpperCase() ?? (currencies.size === 1 ? [...currencies][0] : undefined);
  if (!currency && currencies.size > 1) throw new Error("Choose one settlement currency for this reconciliation");
  if (!currency || !currencies.has(currency)) throw new Error("No gateway activity or payouts in the selected currency");

  const end = options.period ? monthEnd(options.period) : undefined;
  const inPeriod = (date: string) => !options.period || date.slice(0, 7) === options.period;
  const throughClose = (date: string) => !end || date <= end;
  const knownPayouts = mergePayouts(allPayouts.filter(payout => payout.currency === currency));
  const payoutDates = new Map(knownPayouts.map(payout => [payoutKey(payout), payout.date]));
  const activityThroughClose = uniqueRecords(
    allTransactions.filter(transaction => transaction.currency === currency && throughClose(transaction.date)),
    transaction => `${gatewayKey(transaction)}:${transaction.id}`);
  const datedActivity = activityThroughClose.map(transaction => ({
    ...transaction,
    payoutDate: (transaction.payoutId ? payoutDates.get(`${gatewayKey(transaction)}:${transaction.payoutId}`) : undefined)
      ?? transaction.payoutDate,
  }));
  const payoutsThroughClose = knownPayouts.filter(payout => throughClose(payout.date));
  const transactions = datedActivity.filter(transaction => inPeriod(transaction.date));
  const payouts = payoutsThroughClose.filter(payout => inPeriod(payout.date));
  const deposits = uniqueRecords(inputs.flatMap(input => input.deposits)
    .filter(deposit => (!deposit.currency || deposit.currency === currency) && inPeriod(deposit.date)), deposit => deposit.id);
  if (!datedActivity.length && !payoutsThroughClose.length) throw new Error("No gateway activity or payouts through the selected period");

  const latestActivityDate = transactions.reduce((latest, record) => record.date > latest ? record.date : latest, "");
  const cutoff = end ?? (latestActivityDate ? monthEnd(latestActivityDate.slice(0, 7)) : undefined);
  const { linked, remaining } = assignActivity(datedActivity, payoutsThroughClose);
  const totals = Object.fromEntries(activityCategories.map(category => [
    category, sumCents(transactions.map(transaction => transaction.components[category] ?? 0n)),
  ])) as Record<ActivityCategory, bigint>;
  const openingClearingBalanceCents = sumCents(datedActivity.filter(transaction => !inPeriod(transaction.date)).map(transactionNet))
    - sumCents(payoutsThroughClose.filter(payout => !inPeriod(payout.date)).map(payout => payout.netCents));
  const expectedPayoutNetCents = openingClearingBalanceCents + sumCents(Object.values(totals));
  const reportedPayoutNetCents = sumCents(payouts.map(payout => payout.netCents));
  const bankDepositTotalCents = sumCents(deposits.map(deposit => deposit.amountCents));
  const bankWasProvided = inputs.some(input => input.gateway === "bank") || deposits.length > 0;
  const bank = bankWasProvided ? matchBank(payouts, deposits, options) : { bankMatches: [], causes: [] };
  const varianceCauses = [...buildClearingCauses(linked, remaining, cutoff), ...bank.causes];
  const endingClearingBalanceCents = expectedPayoutNetCents - reportedPayoutNetCents;
  const bankVarianceCents = bankWasProvided ? bankDepositTotalCents - reportedPayoutNetCents : 0n;

  return {
    ...totals, openingClearingBalanceCents, currency, period: options.period, transactionCount: transactions.length, payoutCount: payouts.length,
    cutoverInTransitCents: sumCents(remaining.filter(row => cutoff && row.payoutDate && row.payoutDate > cutoff).map(transactionNet)),
    expectedPayoutNetCents, reportedPayoutNetCents, bankDepositTotalCents, endingClearingBalanceCents, bankVarianceCents,
    bankWasProvided, bankMatches: bank.bankMatches, varianceCauses,
    hasVariance: varianceCauses.length > 0,
    journals: buildJournals(transactions, payouts, currency, options.coaMapping),
  };
}

export function reconcile(sources: readonly CsvSource[], options: ReconcileOptions = {}): ReconciliationResult {
  return reconcileParsed(parseReconciliationInputs(sources), options);
}
