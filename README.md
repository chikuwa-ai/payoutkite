# PayoutKite

Stripe, PayPal, Shopify Payments, Paddle, Lemon Squeezy & Freemius Payout-to-QuickBooks / Xero Clearing Reconciler that works from your exported CSV files.

- **Web Workbench**: https://payoutkite.cairnkithq.com/
- **Chrome Side Panel Extension (Chrome Web Store)**: https://chromewebstore.google.com/detail/mnppkibkdebpdhdmgkhhagghhnoenjld
- **Sample 240-Row Month-End Close**: https://payoutkite.cairnkithq.com/sample-tie-out
- **Support**: support@cairnkithq.com

## Where your data goes

- **Reconciliation and exports**: In the web workbench, CSV reconciliation and all journal CSV, IIF, EXTF and CPA Tie-Out PDF generation run 100% locally in your browser. 0 bytes of your raw CSV rows are uploaded.
- **Optional AI variance memo**: Clicking the **AI variance memo** button sends only anonymized aggregate totals and item counts, labeled with the settlement currency and close month, through PayoutKite to the Gemini API. No raw customer names, emails or transaction CSV rows are sent.
- **License activation**: License activation communicates only with `/api/license/activate`, and PayoutKite validates the key with Freemius.

For plan and allowance checks, the web workbench also calls `/api/workspace` and, when you reconcile your own files, sends the activity row count, payout count and settlement currency to `/api/usage/reconcile-slot`. Running the built-in sample sends no request. The CLI makes no network requests.

## Free CLI, Web Solo and Web Pro

| Edition | Price | What you get |
| :--- | :--- | :--- |
| **Free Open-Source CLI** (this repository) | $0 | Runs locally in Node.js and exports both journal CSV and CPA Tie-Out PDF for free, using the default account names. |
| **Web Solo** | $39 one-time, 1 seat | Browser workbench with no CLI setup and no new OAuth connections to your bank or QuickBooks. Drop your exported CSVs to pinpoint month-end clearing variances down to the cent, then export single-entity journals and the CPA evidence PDF directly in the browser. |
| **Web Pro** | $119/year, 5 seats | Adds saved per-client chart-of-accounts mappings across multiple clients, 5 seats and 12-month batch ZIP export. Saved mappings stay in the browser where you save them. |

The free web workbench reconciles three batches per 24 hours and previews exports. Web downloads require Solo or Pro.

Unlike automatic API sync tools such as A2X, PayoutKite works from exported CSV files and requires your review before posting journals.

## Quick Start (CLI)

Requires Node.js 22.12 or later.

```bash
npm install
npm run build
node packages/cli/dist/bin.mjs sample --out-dir ./sample
node packages/cli/dist/bin.mjs reconcile ./sample/balance_transactions.csv ./sample/payouts.csv --bank ./sample/bank_statement.csv --format qbo-csv --out ./qbo-journal.csv
node packages/cli/dist/bin.mjs reconcile ./sample/balance_transactions.csv ./sample/payouts.csv --bank ./sample/bank_statement.csv --format pdf --out ./cpa-tie-out.pdf
```

## Repository Layout

- `packages/core`: Pure TypeScript `bigint` integer-cent double-entry clearing engine, auto-detecting CSV parsers, missing-cent variance pinpointer, QuickBooks Online Journal CSV, QuickBooks Desktop `.IIF`, Xero Manual Journal CSV, Wave CSV, DATEV `EXTF`, and vector CPA Tie-Out PDF generator.
- `packages/cli`: Zero-dependency offline CLI (`@cairnkithq/payoutkite-cli`).

The browser workbench and the Chrome Side Panel extension ([Install from Chrome Web Store](https://chromewebstore.google.com/detail/mnppkibkdebpdhdmgkhhagghhnoenjld)) are distributed separately and are not part of this repository's source tree.