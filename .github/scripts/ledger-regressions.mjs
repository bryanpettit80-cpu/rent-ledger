import { evaluateLedger, openTestPage, reloadTestPage } from "./vault-test-helpers.mjs";
import assert from "node:assert/strict";

const ledgerKey = "rent-ledger:v1";
const selectView = (page, view) => page.locator('nav [data-view="' + view + '"]').click();
const readLedger = (page) => evaluateLedger(page, async (key) => JSON.parse(window.testLedgerStorage.getItem(key)), ledgerKey);
const paymentButton = (page, id) => page.locator('#invoiceHistory [data-toggle-paid-invoice="' + id + '"]');

async function openLedger(browser, baseUrl, appVersion, fixture, settings, viewport) {
  const context = await browser.newContext({
    viewport,
    isMobile: viewport.width < 600,
    hasTouch: viewport.width < 600,
    serviceWorkers: "block",
  });
  await context.route("https://www.googleapis.com/**", (route) => route.abort());
  await context.addInitScript(({ version, driveEnabled }) => {
    sessionStorage.setItem("rent-ledger:splash-seen:" + version, "true");
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient(configuration) {
            return {
              callback: configuration.callback,
              requestAccessToken() {
                const response = driveEnabled ? { access_token: "mock-drive-token" } : { error: "test_access_denied" };
                queueMicrotask(() => this.callback(response));
              },
            };
          },
        },
      },
    };
  }, { version: appVersion, driveEnabled: Boolean(settings) });
  const page = await context.newPage();
  await openTestPage(page, baseUrl);
  await evaluateLedger(page, async ({ key, fixture, settings }) => {
    await window.testLedgerStorage.setItem(key, JSON.stringify(fixture));
    if (settings) await window.testLedgerStorage.setItem("rent-ledger:settings:v1", JSON.stringify(settings));
  }, { key: ledgerKey, fixture, settings });
  await reloadTestPage(page);
  return { context, page };
}

async function assertPrintScope(page, tenant) {
  await page.emulateMedia({ media: "print" });
  try {
    assert.equal(await page.locator("#invoicePreview").isVisible(), true);
    assert.equal(await page.locator("#invoiceForm").isVisible(), false);
    assert.equal(await page.locator(".cycle-workflow-panel:visible").count(), 0);
    const output = await page.locator("body").innerText();
    assert(output.includes(tenant.name));
    assert(!output.includes("Create all"));
  } finally {
    await page.emulateMedia({ media: "screen" });
  }
}

async function testBillingAndInterface({ browser, baseUrl, appVersion, fixture }) {
  const { context, page } = await openLedger(browser, baseUrl, appVersion, fixture, null,
    { width: 320, height: 640 });
  let dismiss = "";
  const dialogs = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    return dialog.type() === "beforeunload" || (dismiss && dialog.message().includes(dismiss))
      ? dialog.dismiss()
      : dialog.accept();
  });
  try {
    const nextAction = await page.locator("#overviewNextAction").boundingBox();
    assert(nextAction && nextAction.y + nextAction.height <= 640, "Billing action must be visible on a narrow phone.");
    assert.match(await page.locator("#overviewCycleStatus").textContent(), /to bill/);

    await selectView(page, "tenants");
    await page.locator(".property-tools summary").click();
    await page.locator("#propertyEditor").selectOption("default");
    await page.locator("#propertyName").fill("Harbor House");
    await page.getByRole("button", { name: "Save property" }).click();
    await page.locator("#propertyEditor").selectOption("");
    await page.locator("#propertyName").fill("Maple House");
    await page.getByRole("button", { name: "Save property" }).click();
    const maple = (await readLedger(page)).properties.find((property) => property.name === "Maple House");
    assert(maple);

    const [harborTenant, mapleTenant] = fixture.tenants;
    await page.locator('[data-edit-tenant="' + mapleTenant.id + '"]').click();
    assert.equal(await evaluateLedger(page, async () => document.activeElement?.id), "tenantName");
    await page.locator("#tenantProperty").selectOption(maple.id);
    await page.getByRole("button", { name: "Save tenant", exact: true }).click();

    await page.locator("#addTenant").click();
    await page.locator("#tenantName").fill("Zero units test tenant");
    await page.locator("#tenantProperty").selectOption("default");
    await page.locator("#tenantUtilityUnits").fill("0");
    await page.getByRole("button", { name: "Save tenant", exact: true }).click();
    assert.equal((await readLedger(page)).tenants.find((tenant) => tenant.name === "Zero units test tenant").utilityUnits, 0);

    await selectView(page, "utility");
    await page.locator("#cycleUtilityTotalUnits").fill("2");
    await page.locator("#cycleUtilityElectric").fill("100");
    await page.locator("#utilityProperty").selectOption(maple.id);
    assert.equal(await page.locator("#cycleUtilityElectric").inputValue(), "");
    await page.locator("#cycleUtilityTotalUnits").fill("4");
    await page.locator("#cycleUtilityElectric").fill("240");
    await page.locator("#utilityProperty").selectOption("default");
    assert.equal(await page.locator("#cycleUtilityElectric").inputValue(), "100");
    const harborPreview = await page.locator("#utilityAllocationList").textContent();
    assert(harborPreview.includes(harborTenant.name) && !harborPreview.includes(mapleTenant.name));
    assert(harborPreview.includes("No charge"));
    await page.locator("#createAllUtilityInvoices").click();
    await page.waitForFunction(() => document.getElementById("createAllUtilityInvoices")?.disabled);
    await assertPrintScope(page, harborTenant);

    await page.locator("#utilityProperty").selectOption(maple.id);
    assert.equal(await page.locator("#cycleUtilityElectric").inputValue(), "240");
    assert(!(await page.locator("#utilityAllocationList").textContent()).includes(harborTenant.name));
    await page.locator("#createAllUtilityInvoices").click();
    await page.waitForFunction(() => document.getElementById("createAllUtilityInvoices")?.disabled);
    let ledger = await readLedger(page);
    assert(ledger.tenants.every((tenant) => tenant.active));
    assert.deepEqual(ledger.invoices.map((invoice) => [invoice.tenantId, invoice.propertyName, invoice.lineItems[0].amount]), [
      [harborTenant.id, "Harbor House", 50],
      [mapleTenant.id, "Maple House", 120],
    ]);

    await reloadTestPage(page);
    await page.locator("#utilityProperty").selectOption(maple.id);
    assert.equal(await page.locator("#cycleUtilityElectric").inputValue(), "240");
    await selectView(page, "tenants");
    await page.locator('[data-edit-tenant="' + harborTenant.id + '"]').click();
    await page.locator("#tenantProperty").selectOption(maple.id);
    await page.getByRole("button", { name: "Save tenant", exact: true }).click();
    await selectView(page, "utility");
    await page.waitForFunction(() => document.getElementById("createAllUtilityInvoices")?.disabled);
    assert.equal((await readLedger(page)).invoices[0].propertyName, "Harbor House");

    await selectView(page, "security");
    await page.locator("#createAllSecurityDepositInvoices").click();
    await assertPrintScope(page, harborTenant);
    await selectView(page, "rent");
    await page.locator("#createAllRentInvoices").click();
    await assertPrintScope(page, harborTenant);
    const rent = (await readLedger(page)).invoices.find((invoice) => invoice.invoiceType === "rent" && invoice.tenantId === harborTenant.id);

    await selectView(page, "tenants");
    await page.locator('[data-create-tenant-invoice="' + harborTenant.id + '"]').click();
    dismiss = "Save an additional rent charge";
    await page.locator("#saveInvoice").click();
    assert(dialogs.some((message) => message.includes(dismiss)));
    dismiss = "";
    assert.equal((await readLedger(page)).invoices.filter((invoice) =>
      invoice.invoiceType === "rent" && invoice.tenantId === harborTenant.id).length, 1);

    await selectView(page, "invoices");
    await paymentButton(page, rent.id).click();
    await page.keyboard.press("Shift+Tab");
    assert.equal(await evaluateLedger(page, async () => document.activeElement?.id), "paymentCancel");
    await page.keyboard.press("Tab");
    assert.equal(await evaluateLedger(page, async () => document.activeElement?.id), "paymentFull");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#paymentDialog").isVisible(), false);
    assert.equal(await paymentButton(page, rent.id).evaluate((button) => button === document.activeElement), true);

    await paymentButton(page, rent.id).click();
    await page.locator("#paymentFull").click();
    const card = page.locator(".invoice-card").filter({ hasText: rent.invoiceNumber });
    await card.getByRole("button", { name: "Receipt", exact: true }).waitFor({ state: "visible" });
    await card.getByRole("button", { name: "Open", exact: true }).click();
    await page.locator("#advancedCharges summary").click();
    await page.locator('[data-line-amount="0"]').fill(String(harborTenant.rent + 40));
    await page.locator("#saveInvoice").click();
    ledger = await readLedger(page);
    const updatedRent = ledger.invoices.find((invoice) => invoice.id === rent.id);
    assert.equal(updatedRent.payments[0].amount, harborTenant.rent);
    assert.equal(updatedRent.status, "partial");

    const note = "Keep this draft when navigation is canceled";
    await page.locator("#invoiceNotes").fill(note);
    const unloadPrompt = page.waitForEvent("dialog", (dialog) => dialog.type() === "beforeunload");
    await evaluateLedger(page, async () => { window.location.reload(); });
    await unloadPrompt;
    assert.equal(await page.locator("#invoiceNotes").inputValue(), note);
    dismiss = "Discard them and continue";
    await selectView(page, "utility");
    assert.equal(await page.locator("#invoiceNotes").inputValue(), note);
    dismiss = "";

    await selectView(page, "invoices");
    await page.locator("#invoiceSearch").fill(harborTenant.name);
    await page.locator("#invoiceStatusFilter").selectOption("partial");
    await page.locator("#invoicePeriodFilter").selectOption({ label: rent.billingPeriod });
    assert.equal(await page.locator("#invoiceHistory .invoice-card").count(), 1);
    assert.match(await page.locator("#invoiceHistory").textContent(), /\$40\.00/);
    assert.equal(await evaluateLedger(page, async () => document.documentElement.scrollWidth), 320);
  } finally {
    await context.close();
  }
}

async function testBackupAndDrive({ browser, baseUrl, appVersion, fixture }) {
  const initial = {
    ...fixture,
    invoices: [{
      id: "drive-rent",
      tenantId: fixture.tenants[0].id,
      invoiceType: "rent",
      invoiceNumber: "RNT-TEST",
      billingPeriod: "January 2026",
      lineItems: [{ type: "Rent", amount: 100 }],
      status: "open",
      payments: [],
    }],
  };
  const { context, page } = await openLedger(browser, baseUrl, appVersion, initial, {
    driveRemembered: true,
    driveFolderId: "mock-drive-folder",
  }, { width: 1024, height: 768 });
  const dialogs = [];
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); return dialog.accept(); });
  let finishDownload;
  let sawDownload;
  const firstResponse = new Promise((resolve) => { finishDownload = resolve; });
  const started = new Promise((resolve) => { sawDownload = resolve; });
  let remoteState = initial;

  await context.route("https://www.googleapis.com/drive/v3/files?**", (route) => route.fulfill({
    json: { files: [{ id: "mock-backup", name: "rent-ledger-state.json", modifiedTime: "2026-01-01T12:00:00Z" }] },
  }));
  await context.route("https://www.googleapis.com/drive/v3/files/mock-backup?alt=media", async (route) => {
    sawDownload();
    await firstResponse;
    await route.fulfill({ json: remoteState });
  });

  try {
    await selectView(page, "settings");
    await page.locator("#loadDriveState").click();
    await Promise.race([
      started,
      page.waitForTimeout(5000).then(() => { throw new Error("Drive download did not reach the mock."); }),
    ]);
    await selectView(page, "invoices");
    await paymentButton(page, "drive-rent").click();
    await page.locator("#paymentFull").click();
    finishDownload();
    await page.waitForFunction(() => document.getElementById("driveStatus")?.textContent.includes("newer local data was kept"));
    assert.equal((await readLedger(page)).invoices[0].payments[0].amount, 100);

    remoteState = {};
    await selectView(page, "settings");
    await page.locator("#loadDriveState").click();
    await page.waitForFunction(() => document.getElementById("driveStatus")?.textContent.includes("complete Rent Ledger JSON backup"));
    assert.equal((await readLedger(page)).invoices[0].status, "paid");

    const file = (name, data) => ({ name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) });
    const confirmationsBeforeImport = dialogs.length;
    await page.locator("#importBackup").setInputFiles(file("unrelated.json", { preference: "light" }));
    await page.waitForFunction(() => document.getElementById("toast")?.textContent.includes("complete Rent Ledger JSON backup"));
    assert.equal(dialogs.length, confirmationsBeforeImport);
    assert.equal((await readLedger(page)).invoices[0].status, "paid");

    await page.locator("#importBackup").setInputFiles(file("older-backup.json", initial));
    await page.waitForFunction(() => document.getElementById("toast")?.textContent === "Backup imported.");
    assert.equal((await readLedger(page)).invoices[0].status, "open");
    const beforeImport = await evaluateLedger(page, async () => JSON.parse(window.testLedgerStorage.getItem("rent-ledger:backups:v1"))
      .find((backup) => backup.reason === "Before import"));
    assert.equal(beforeImport.data.invoices[0].status, "paid");
    await page.locator("#backupSnapshot").selectOption(beforeImport.id);
    await page.locator("#restoreLatestBackup").click();
    await page.waitForFunction(() => document.getElementById("toast")?.textContent === "Selected local backup restored.");
    assert.equal((await readLedger(page)).invoices[0].payments[0].amount, 100);
    await reloadTestPage(page);
    assert.equal((await readLedger(page)).invoices[0].status, "paid");
  } finally {
    finishDownload();
    await context.close();
  }
}

export async function runLedgerRegressions(options) {
  await testBillingAndInterface(options);
  await testBackupAndDrive(options);
}
