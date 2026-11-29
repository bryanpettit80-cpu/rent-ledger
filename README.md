# Rent Ledger

Rent Ledger is a local-first invoice app for landlords who need to create rent invoices and utility reimbursement invoices for tenants. It runs in desktop and mobile browsers and can be hosted as a static site.

## What It Does

- Creates separate `Rent invoice`, `Utility invoice`, and `Security Deposit invoice` records.
- Stores tenant profiles, landlord contact details, and payment instructions.
- Calculates utility reimbursements from actual utility bills.
- Starts on a current-cycle overview that shows what still needs to be billed.
- Shows an Operations Dashboard with billing health checks, overdue balances, and next actions.
- Creates all remaining rent invoices for the current cycle from the Rent workflow.
- Creates the remaining utility invoices for a selected property from that property's utility calculation.
- Creates one security deposit invoice for each active tenant with a saved deposit amount.
- Supports lease-based occupancy-unit allocation and older equal-split utility invoices.
- Shows a live invoice preview before printing or saving.
- Prints invoices to paper or PDF through the browser.
- Generates invoice PDFs and saves them to Google Drive when Drive is connected.
- Records full and partial invoice payments from the saved-invoice lists without adding payment fields to the invoice editor.
- Reviews and sends context-aware invoice, payment-received, and payment-reminder emails through Gmail.
- Saves invoice history in the current browser.
- Exports and imports complete JSON backups for offline recovery and origin migration.
- Keeps a Local Audit Trail of local saves, payments, imports, Drive writes, and period locks.
- Exports invoice, tenant balance, and audit CSV reports.
- Locks reviewed billing periods so invoice changes require confirmation.
- Keeps local browser state and can sync that state to Google Drive.
- Separates active and inactive tenants.
- Optionally syncs the app state to Google Drive after Google Drive is connected.
- Works on mobile and desktop screen sizes.
- Installs service-worker offline support when served over HTTP or HTTPS.

## Quick Start

Run it locally on this computer:

```text
Start-Rent-Ledger.cmd
```

Use this when you are done with the local server:

```text
Stop-Rent-Ledger.cmd
```

## Protect Your Browser Ledger

Open Rent Ledger at desktop localhost or on a dedicated HTTPS deployment. Close older Rent Ledger tabs before the first
upgrade. Set a ledger passphrase the first time you open it on each browser and origin. The app encrypts and verifies
earlier browser records before removing their unencrypted copies. If an earlier tab saved a separate copy or the
previous ledger cannot be read, use **Settings > JSON Backup > Export earlier stored records** to keep the original
records. The local recovery picker remains available for earlier snapshots that can be opened.

Enter the passphrase when reopening the app. Use **Settings > Lock ledger** when you finish. Keep the passphrase and a
verified exported JSON backup somewhere safe. Rent Ledger cannot recover a forgotten passphrase.

## Use Rent Ledger On A Phone

Use a dedicated HTTPS deployment on phones. The plain HTTP phone URL from `Start-Rent-Ledger-Mobile.cmd` can export
an earlier ledger from that same browser using **Export earlier ledger JSON**. Import that file using **Settings > JSON Backup**
after setting up the ledger at the HTTPS address. **Export earlier stored records** also preserves that browser's
previous recovery snapshots and audit history in a separate download.

## Invoice Workflow

### Current Billing Cycle

The app sets the current rent cycle automatically:

- From the 1st through the 10th of a month, the current rent cycle is the current calendar month.
- Beginning on the 11th, the current rent cycle moves to the next calendar month.
- Rent invoices use the current rent cycle as the billing period.
- Utility invoices use the immediately preceding rent cycle as the billing period.
- New security deposit invoices use the current rent cycle as their billing period, but issuance is one-time per tenant across all periods.
- Rent and utility invoices are due on the 1st day of the rent cycle month.
- Generated invoice numbers include the two-digit billing month.

Example: on June 28, 2026, the rent billing period is `July 2026`, the rent invoice number starts with `RNT-2026-07-`, the utility billing period is `June 2026`, the utility invoice number starts with `UTL-2026-06-`, the security deposit invoice number starts with `DEP-2026-07-`, and all three invoice types are due `July 1, 2026`.

### Rent Invoice

Use the Rent workflow for monthly rent charges.

Rent invoices:

- Use invoice numbers like `RNT-2026-07-0001`.
- Include the tenant's monthly rent line.
- Hide the utility calculator.
- Show active tenants first so you can create one missing rent invoice or use `Create all rent invoices`.
- Keep `Apply charge` inside `Edit charges` for the rare case where you need to refresh the rent line from the selected tenant's current monthly rent.
- Are the preferred way to bill predictable monthly rent.

### Utility Invoice

Use the Utility workflow after the actual utility bills are available.

Utility invoices:

- Use invoice numbers like `UTL-2026-06-0001`.
- Do not include rent.
- Show the property selector and Utility Allocation inputs first.
- Add the calculated utility reimbursement as a generated charge line.
- Use `Create all utilities` to bill the selected property's eligible tenants who still need an invoice for the utility period.
- Show the allocation math on the invoice preview.
- Let you open an individual utility invoice afterward if you need a one-off adjustment.

In **Tenants > Manage properties**, rename **Default property** or add another property. Save each tenant's **Property**
in their profile. Existing tenants start in Default property after the update. Keep current tenants active for rent and
deposit billing.

In **Utilities**, choose a property, enter that property's bills and total allocation units, then review the tenant shares
before creating invoices. Bill inputs are saved in encrypted browser storage for each property and utility period.
An issued invoice stores the property name and calculation for its billing period. A tenant moved to a different
property during the same period still counts as already billed.

### Security Deposit Invoice

Use the Security Deposits workflow for tenant deposit charges.

Security deposit invoices:

- Use invoice numbers like `DEP-2026-07-0001`.
- Use the tenant's saved security deposit amount.
- Hide the utility calculator.
- Show active tenants with a saved deposit amount so you can create their one missing deposit invoice or use `Create all security deposits`.
- Count any prior security deposit invoice as issued, regardless of billing period or whether it is open, partially paid, or paid.
- Prevent another deposit invoice for the same tenant while the original issuance record exists.
- Keep `Apply charge` inside `Edit charges` for the rare case where you need to refresh the deposit line from the selected tenant's current profile.

### Editing Charges And Preview

Normal rent, utility, and security deposit invoices should not require manual charge editing. The raw line-item editor is behind `Edit charges` so the primary workflow stays focused on tenant, period, amount, save, and print.

On mobile, the invoice document preview is hidden until you tap `Preview`. Desktop screens continue to show the editor and preview side by side.

### Invoice States

The invoice header uses these states:

- `Draft`: the current invoice is a working draft in the browser and has not been saved as an invoice record.
- `Saved locally`: the invoice is saved in the browser.
- `Saved to Drive`: the invoice is saved in the browser and has Drive PDF metadata from a completed PDF/state upload.
- `Unsaved changes`: a saved invoice was edited after its last save.
- `Partially paid`: one or more partial payments have been recorded and a balance remains.
- `Paid`: the saved invoice has been fully paid from the Invoices page, overview invoice list, or workflow row.

Use `Mark paid` from a saved invoice card or workflow row to open the payment popup. Choose `Full` to record the remaining balance, or choose `Partial` and enter the amount received. Fully paid invoices can be reopened, which clears the recorded invoice payments and returns the invoice to `Open`. Editing, marking paid, or reopening an invoice clears its prior Drive PDF metadata until the changed invoice is saved to Drive again.

Credits or adjustments reduce the balance before payment recording. If a $200 tenant payment is entered as a credit, do not also record that same $200 through `Mark paid`; the payment popup only accepts amounts up to the remaining balance due.

`Delete paid non-deposit invoices` keeps paid security deposit invoices because they are the tenant's one-time issuance record. Deleting an individual security deposit invoice remains available for correcting a true mistake, but the app warns that doing so may make the deposit appear missing again.

## Operations Dashboard

The Overview screen includes an operations section for day-to-day review:

- Billing Health checks active tenants, missing emails, zero rent amounts, utility allocation setup, duplicate tenant/type/period invoices or repeated one-time deposits, paid invoices with remaining balances, overdue open balances, and whether reviewed periods are locked.
- Next actions routes directly to Rent, Utilities, Security Deposits, Invoices, or the current-cycle lock action.
- Open Balances lists overdue invoices with quick access to open the invoice, review a payment reminder, or record payment.
- Context-aware email review supports a new invoice, a full or partial payment receipt, and a payment reminder. Every send
  requires an explicit review and **Send** action; **Copy** remains available as a fallback.

Find invoices by tenant, unit, property, or invoice number. Combine the search with the billing period and payment status filters.

## Closed Periods

Use `Settings` > `Closed Periods` after a billing cycle has been reviewed.

- `Lock current cycle` locks the current rent/security period and the related utility period.
- A lock is a workflow safeguard, not a password, permission, or hard accounting close. Creating, editing, deleting, marking paid, or reopening invoices in a locked period remains possible after an extra confirmation.
- Editing an invoice checks both its saved billing period and the newly selected billing period, so moving an invoice into or out of a locked period cannot bypass the confirmation.
- `Unlock current cycle` removes the guard only from the current rent/security and utility periods. Every locked period also has `Unlock this period`, which safely unlocks an older period after its own confirmation.
- Locks stay in place across reloads and ordinary saves until you explicitly unlock them. There is no timeout or automatic relock. Loading a full Drive state, importing a full backup, or restoring a local backup intentionally applies the lock snapshot from that replacement data.
- Closed periods are stored in the local app state, included in JSON backups, and included when the state is uploaded to Google Drive.
- A dedicated browser lock record synchronizes period safeguards across other open Rent Ledger tabs. Lock changes refresh only the lock and Overview displays; invoice drafts, tenant forms, and landlord settings in those tabs are left untouched.
- A full Drive/import/restore replacement publishes a separate browser marker. Other open tabs keep their form text for review, but a later Save is refused and reloads the replacement state instead of rolling it back.
- Drive state replacements and invoice PDF batches share one cross-tab operation lock. A batch rechecks the replacement marker around every PDF, so an older tab cannot continue an artifact upload after replacement data takes authority.
- Finish data entry in one tab at a time. When saved records have changed in another tab, a stale tab reloads the current ledger before you retry the edit.

## CSV Exports

Use `Settings` > `Reports` to download:

- `Invoice CSV` for invoice-level accounting review.
- `Tenant balances CSV` for open balances by tenant.
- `Audit CSV` for local activity review.

These exports are generated in the browser from the current local data. They do not require a cloud database.
Formula-leading text is neutralized during CSV generation so spreadsheet apps open report exports as data instead of formulas.

## Local Audit Trail

The Settings screen shows recent local activity, including invoice saves, tenant changes, imports, Drive metadata writes, payment actions, deletes, restores, and period locks. The audit trail is stored with the local app state, capped to the most recent activity, and included in Drive state sync when Drive is connected.

## Utility Calculations

Open the Utility Allocation section on a `Utility invoice`.

### Occupancy Units

This follows the lease formula:

```text
Tenant utility share = tenant occupancy units / total property occupancy units x actual utility charges
```

Example:

```text
1.5 / 4.5 x $400.00 = $133.33
```

### Equal Split

This supports older invoices that split utility charges evenly across tenants or shares.

Example:

```text
$381.29 / 4 shares = $95.33
```

The equal-split method rounds up to the next cent to match the prior utility invoice format.

## Printing And PDFs

Use `Print` from the invoice screen.

In the browser print dialog:

- Choose a printer for paper output.
- Choose `Save as PDF` or `Microsoft Print to PDF` for a PDF file.

The preview shown in the app is the document intended for printing.
The print layout is compact and targets one letter-size page for normal rent and utility invoices.

## Tenants

The Tenants screen has separate active and inactive lists.

Active tenants:

- Appear in the invoice tenant selector.
- Have an `Invoice` action in the tenant directory.
- Can be excluded from utility billing while remaining active for rent invoices.
- Can store a security deposit amount for the Security Deposits workflow.

Inactive tenants:

- Stay in the app for history and old invoices.
- Do not appear in the active tenant list.
- Can be restored with `Make active`.

## Google Drive Sync

Google Drive sync is optional. A prefilled Google OAuth web client ID works only on an origin that its Google Cloud configuration already authorizes. If you deploy Rent Ledger at a new custom origin, create or select a Google OAuth 2.0 client of type `Web application`, add the exact origin (scheme, host, and optional port) to its **Authorized JavaScript origins**, and paste that client ID into **Settings > Advanced Drive setup** before connecting Drive.

The OAuth client must allow the dedicated JavaScript origin where you host Rent Ledger, for example:

```text
https://ledger.example.com
```

The client ID must look like:

```text
1234567890-abc123.apps.googleusercontent.com
```

Do not paste a Google account email, project ID, API key, or client secret. Those values cause Google to reject the sign-in with `Error 401: invalid_client`.

In `Settings`:

1. Confirm the OAuth client ID is authorized for this exact origin. Replace it under `Advanced Drive setup` when you deploy at a different origin.
2. Use `Connect Drive` to grant Google Drive access.
3. Use `Download from Drive` to replace this browser's data with the Drive copy.
4. Use `Upload to Drive` to upload this browser's current data to Drive.
5. Open `Advanced Drive setup` only when you need to change the OAuth client ID or auto-upload setting.

Drive actions save the current OAuth client ID and auto-sync setting before they run, so there is no separate connection-settings save step.

When connected, the app creates a visible `Rent Ledger` folder and stores `rent-ledger-state.json` in that folder. Saved invoices, tenant edits, settings changes, imports, restores, and paid/deleted invoice changes continue to save locally first, then can sync the JSON state to Drive.

The invoice screen has one `Save` button. It saves the current invoice to the browser, updates the Drive state JSON when Drive is available, generates a PDF, and uploads the PDF to:

```text
Rent Ledger/Invoices/
```

The Rent workflow's `Create all rent invoices` button, the Utility workflow's `Create all utilities` button, and the Security Deposits workflow's `Create all security deposits` button create all missing invoices locally first, then upload the updated state and each generated PDF to Drive when Drive is connected. Rent and utility completeness is scoped to the current cycle; security deposit completeness searches all saved invoice history because each tenant should receive that invoice only once.

Drive uploads verify that saved invoice, tenant, and landlord data did not change while a PDF request was in flight. If it did, the batch stops without labeling the older PDF as current, and Drive state JSON retries with the newest saved browser state.

After Drive has been connected once, the app remembers that connection after a refresh. It does not permanently store the Google access token, and it does not ask Google for a new token just because the page refreshed.

When you click a Drive action such as `Save`, `Upload to Drive`, `Download from Drive`, or `Connect Drive`, the app asks Google for a new short-lived token only if one is needed. Browser security can still require account selection or consent at that point.

Important:

- Browser storage is not a permanent accounting archive.
- Clearing browser data can remove saved tenants and invoices.
- Google Drive sync is unavailable until a valid OAuth client ID is configured and Drive is connected.
- Use **Settings > JSON Backup** for a verified offline copy before replacing data or moving to another origin.
- Choose a dated local recovery snapshot from before the change you want to undo, then select **Restore selected backup**.
- If local records change while a Drive download is pending, the app keeps them and asks you to review before retrying.

## Google Email Sending

Google Email is optional and available only from the dedicated production HTTPS origin. It uses a separate Google OAuth
Web client from Drive so email permission is not granted to the old shared GitHub Pages origin or to Cloudflare preview
deployments.

In `Settings`:

1. Open **Google Email > Advanced email setup** and paste the Web application OAuth client ID authorized for the exact
   production origin.
2. Select **Connect Google Email** and choose the Gmail account that should send invoice mail.
3. Confirm the saved landlord email is that Gmail address or an address already verified in Gmail as a
   **Send mail as** alias.
4. Open an invoice email action, choose the context, and review the sender, recipient, subject, body, and attachment.
5. Select **Send** only after the message is correct, or **Copy** to use the text elsewhere.

The three contexts are:

- **New invoice**: invoice number/type/period, amount, due date, and payment instructions, with the current invoice PDF.
- **Payment received**: the latest full or partial payment amount/date and any remaining balance, without a PDF.
- **Payment reminder**: current balance, due or overdue wording, and payment instructions, with the current invoice PDF.

Rent Ledger supplies the complete plain-text body and does not add the normal Gmail signature. The app requests only
permission to send and identify the connected account; it cannot read the inbox or create Gmail aliases. Access tokens
remain in page memory and are not included in local state, Drive sync, or backups. A local audit event is written after
Gmail confirms success. If the audit write fails, the review still shows that Gmail accepted the message.

## Data And Privacy

This app is local-first. Tenant and invoice data stays in the browser unless you connect Google Drive, send an email
through Gmail, or print/save/export data.

The saved ledger, local recovery snapshots, and audit history are encrypted in browser storage. The passphrase stays
in memory while the app derives its key, and the key stays in memory while the app is open. JSON exports, printed invoices,
and optional Google Drive uploads contain readable ledger data. Store exported files somewhere private.

The current static architecture does not include:

- User accounts
- Cloud database sync
- Backend or SMTP credentials
- Bulk or scheduled email
- Online payment collection
- Multi-user access control

The complete personal-use disclosure, Google data use, retention, and deletion controls are in
[`privacy.html`](privacy.html). Use is also subject to [`terms.html`](terms.html).

## Deployment

The production target is a dedicated Cloudflare Pages HTTPS origin. GitHub Pages remains available during the
state-migration window.

More deployment notes are in:

```text
DEPLOYMENT.md
```

The app is a static site. The core files are:

```text
index.html
styles.css
ledger-storage.js
app.js
manifest.webmanifest
sw.js
privacy.html
terms.html
_headers
assets/
```

No build step is required to run the app. Hosting uses
`.github/scripts/prepare-static-site.mjs` to stage only the approved runtime files in `_site/`.

## Release Checklist

For browser-visible changes, bump the static app version before pushing:

```text
node .github/scripts/bump-version.mjs
```

That helper updates `APP_VERSION`, the splash-screen version, service-worker cache names, and versioned asset URLs together. It can also take an explicit version:

```text
node .github/scripts/bump-version.mjs rent-ledger-v32 --date "July 2, 2026"
```

Before merging or pushing a release, run:

```text
node --check app.js
node --check sw.js
node .github/scripts/validate-static.mjs
```

GitHub CI also installs Playwright and runs `.github/scripts/smoke-test.mjs`, including the browser workflow checks and multi-page invoice PDF coverage.

## Refreshing The App

The app uses a service worker for offline support. An update waits for open Rent Ledger tabs to close. Save your work,
close the app's tabs, and reopen it to use the update.

The app asks before a workflow change or another invoice replaces an edited draft. Browsers that support leaving-page
prompts also warn before reloading or closing a tab with an edited invoice.

## Troubleshooting

### I see both rent and utility boxes on a rent invoice

Open the `Rent` tab from the top navigation.

- `Rent invoice` should show only rent.
- `Utility invoice` should show only utility charges.

If the type is correct but the layout is stale, close and reopen the app.

### My phone says encrypted storage needs HTTPS

Use the dedicated HTTPS deployment described in `DEPLOYMENT.md`. On a plain HTTP phone address with an earlier
ledger, use **Export earlier ledger JSON**, then import it on the HTTPS deployment. Use a dedicated trusted origin
for tenant data because code on that origin can access an unlocked ledger.

### My data is missing on another device

Without Google Drive sync, that is expected. Data is stored in each browser separately.

With Google Drive sync, connect Drive on the second device and use `Download from Drive`.

## Development Notes

The app is dependency-free and does not require Node, npm, or a build tool at runtime. Node is used by repository
validation and the static-hosting staging script.

For local testing, serve the folder over HTTP instead of opening `index.html` directly. The included launch scripts do this automatically.
