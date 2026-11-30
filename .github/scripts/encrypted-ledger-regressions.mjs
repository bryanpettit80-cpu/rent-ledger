import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { initializeTestPage, reloadTestPage, testPassphrase, unlockTestLedger } from "./vault-test-helpers.mjs";

const ledgerKey = "rent-ledger:v1";
const backupKey = "rent-ledger:backups:v1";
const auditKey = "rent-ledger:email-audit:v1";
const periodsKey = "rent-ledger:closed-periods:v1";
const replacementKey = "rent-ledger:state-replacement:v1";
const databaseName = "rent-ledger-encrypted";

function inspectStoredRecord() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("rent-ledger-encrypted", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("records");
      const request = tx.objectStore("records").get("current");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const record = request.result;
        if (!record) {
          resolve(null);
          return;
        }
        resolve({
          names: Object.keys(record).sort(),
          revision: record.revision,
          iv: [...record.iv],
          bytes: new TextDecoder().decode(record.ciphertext),
        });
      };
      tx.oncomplete = () => db.close();
    };
  });
}

async function setUpLegacyBrowser(browser, baseUrl, appVersion, legacy, contextOptions = {}) {
  const context = await browser.newContext({ serviceWorkers: "block", ...contextOptions });
  const page = await context.newPage();
  await initializeTestPage(page);
  await page.addInitScript(({ values, version }) => {
    sessionStorage.setItem("rent-ledger:splash-seen:" + version, "true");
    if (sessionStorage.getItem("fixture-seeded")) return;
    sessionStorage.setItem("fixture-seeded", "1");
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
  }, { values: legacy, version: appVersion });
  await page.goto(baseUrl);
  return { context, page };
}

async function enterPassphrase(page, secret, confirmation = "") {
  await page.locator("#ledgerPassphrase").fill(secret);
  if (await page.locator("#ledgerConfirmPassphrase").isVisible()) {
    await page.locator("#ledgerConfirmPassphrase").fill(confirmation);
  }
  await page.locator("#ledgerUnlock").click();
}

async function testMigrationAndUnlock({ browser, baseUrl, appVersion }) {
  const tenantName = "Synthetic encrypted tenant";
  const tenantPhone = "2125550198";
  const invoiceNote = "Synthetic invoice note for encrypted storage";
  const auditMessage = "Synthetic email receipt to test-tenant@example.invalid";
  const landlord = { name: "Synthetic ledger owner", email: "owner@example.invalid" };
  const tenants = [{ id: "prior-tenant", name: tenantName, phone: tenantPhone, rent: 1200, utilityUnits: 1, active: true }];
  const invoice = {
    id: "prior-invoice", tenantId: tenants[0].id, invoiceType: "rent", invoiceNumber: "RNT-FIXTURE",
    billingPeriod: "December 2026", dueDate: "2026-12-01", notes: invoiceNote,
    lineItems: [{ type: "Rent", amount: 1200 }], payments: [{ id: "prior-payment", amount: 400 }], status: "partial",
  };
  const older = { landlord, tenants, invoices: [], closedPeriods: [], auditEvents: [] };
  const ledger = { ...older, invoices: [invoice] };
  const token = "migration-fixture";
  const archive = [{ id: "prior-backup", reason: "Earlier checkpoint", timestamp: "2026-11-29T12:00:00Z", data: older }];
  const periods = [{ label: "December 2026" }];
  const legacy = {
    [ledgerKey]: JSON.stringify(ledger),
    [backupKey]: JSON.stringify(archive),
    [periodsKey]: JSON.stringify(periods),
    [replacementKey]: token,
    [auditKey]: JSON.stringify({ token, entries: [{ id: "prior-audit", type: "email", message: auditMessage }] }),
  };

  const { context, page } = await setUpLegacyBrowser(browser, baseUrl, appVersion, legacy);
  try {
    const lockStatus = page.locator("#ledgerUnlockForm #ledgerLockStatus");
    await enterPassphrase(page, "too short");
    assert.match(await lockStatus.textContent(), /at least 12 characters/);
    assert(await page.locator("#ledgerPassphrase").evaluate((input) => input === document.activeElement));
    await enterPassphrase(page, testPassphrase);
    assert.match(await lockStatus.textContent(), /Confirm passphrase/);
    assert(await page.locator("#ledgerConfirmPassphrase").evaluate((input) => input === document.activeElement));
    assert.equal(await page.evaluate(inspectStoredRecord), null);

    await enterPassphrase(page, testPassphrase, "unmatched fixture");
    await page.waitForFunction(() => document.getElementById("ledgerLockStatus").textContent.includes("same passphrase"));
    assert.equal(await page.locator("#app").isVisible(), false);
    assert.equal(await page.evaluate(inspectStoredRecord), null);

    await page.evaluate((name) => {
      const original = IDBObjectStore.prototype.put;
      window.restoreFixtureWrites = () => { IDBObjectStore.prototype.put = original; };
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name !== name) return original.call(this, value, key);
        this.transaction.abort();
      };
    }, databaseName);
    await enterPassphrase(page, testPassphrase, testPassphrase);
    await page.waitForFunction(() => document.getElementById("ledgerLockStatus").textContent.includes("Earlier browser records were kept"));
    assert.equal(await page.evaluate(inspectStoredRecord), null);
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), ledgerKey), legacy[ledgerKey]);
    await page.evaluate(() => window.restoreFixtureWrites());

    await unlockTestLedger(page);
    assert.deepEqual(await page.evaluate((keys) => keys.map((key) => localStorage.getItem(key)), Object.keys(legacy)),
      [null, null, null, null, null], "Migration must remove the legacy plaintext records after an encrypted readback.");
    assert.equal(await page.evaluate((key) => JSON.parse(window.testLedgerStorage.getItem(key)).invoices[0].payments[0].amount, ledgerKey), 400);
    const migrated = await page.evaluate(inspectStoredRecord);
    assert.deepEqual(migrated.names, ["ciphertext", "iv", "revision", "salt", "version"]);
    for (const marker of [tenantName, tenantPhone, invoiceNote, auditMessage, testPassphrase]) {
      assert(!migrated.bytes.includes(marker));
    }

    await page.locator('[data-view="settings"]').click();
    assert.match(await page.locator("#auditTrailList").textContent(), /Synthetic email receipt/);
    assert.match(await page.locator("#closedPeriodList").textContent(), /December 2026/);
    assert.equal(await page.locator('#backupSnapshot option[value="prior-backup"]').count(), 1);
    await page.locator("#landlordName").fill("Updated synthetic ledger owner");
    await page.getByRole("button", { name: "Save settings", exact: true }).click();
    await page.waitForFunction(() => document.getElementById("toast").textContent.includes("Settings saved"));
    const afterEdit = await page.evaluate(inspectStoredRecord);
    assert(afterEdit.revision > migrated.revision);
    assert.notDeepEqual(afterEdit.iv, migrated.iv);
    assert(!afterEdit.bytes.includes("Updated synthetic ledger owner"));

    await page.locator("#lockLedger").click();
    await page.locator("#ledgerPassphrase").waitFor({ state: "visible" });
    assert.equal(await page.locator("#app").isVisible(), false);
    await enterPassphrase(page, "");
    assert.match(await lockStatus.textContent(), /Enter the passphrase you chose/);
    assert.equal((await page.evaluate(inspectStoredRecord)).revision, afterEdit.revision);
    await enterPassphrase(page, "incorrect fixture passphrase");
    await page.waitForFunction(() => document.getElementById("ledgerLockStatus").textContent.includes("Unable to unlock"));
    assert.equal(await page.locator("#app").isVisible(), false);
    assert.equal((await page.evaluate(inspectStoredRecord)).revision, afterEdit.revision);

    await unlockTestLedger(page);
    assert.equal(await page.locator("#landlordName").inputValue(), "Updated synthetic ledger owner");
    await reloadTestPage(page);
    assert.equal(await page.locator("#landlordName").inputValue(), "Updated synthetic ledger owner");

    await page.evaluate(async (name) => {
      const db = await new Promise((resolve) => {
        const open = indexedDB.open(name, 1);
        open.onsuccess = () => resolve(open.result);
      });
      await new Promise((resolve, reject) => {
        const tx = db.transaction("records", "readwrite");
        const records = tx.objectStore("records");
        const get = records.get("current");
        get.onsuccess = () => {
          const record = get.result;
          const bytes = new Uint8Array(record.ciphertext);
          bytes[0] ^= 1;
          records.put(record, "current");
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    }, databaseName);

    await page.reload();
    await enterPassphrase(page, testPassphrase);
    await page.waitForFunction(() => document.getElementById("ledgerLockStatus").textContent.includes("Unable to unlock"));
    assert.equal(await page.locator("#app").isVisible(), false);
    assert.equal((await page.evaluate(inspectStoredRecord)).revision, afterEdit.revision);
  } finally {
    await context.close();
  }
}

async function readJsonDownload(page, button) {
  const download = page.waitForEvent("download");
  await page.locator(button).click();
  return JSON.parse(await readFile(await (await download).path(), "utf8"));
}

async function testLegacyRecovery({ browser, baseUrl, appVersion }) {
  const saved = { landlord: { name: "Synthetic restored landlord" }, tenants: [], invoices: [] };
  const legacy = {
    [ledgerKey]: "null",
    [backupKey]: JSON.stringify([{ id: "saved-fixture", reason: "Before unreadable ledger", data: saved }]),
  };
  const { context, page } = await setUpLegacyBrowser(browser, baseUrl, appVersion, legacy);
  page.on("dialog", (dialog) => dialog.accept());
  try {
    assert.deepEqual(await readJsonDownload(page, "#ledgerLegacyExport"), [legacy]);
    await unlockTestLedger(page);
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), ledgerKey), null);
    await page.locator('[data-view="settings"]').click();
    assert.deepEqual(await readJsonDownload(page, "#exportEarlierRecords"), [legacy]);
    await page.locator("#backupSnapshot").selectOption("saved-fixture");
    await page.locator("#restoreLatestBackup").click();
    await page.waitForFunction(() => document.getElementById("landlordName").value === "Synthetic restored landlord");

    const stale = JSON.stringify({ ...saved, landlord: { name: "Synthetic earlier tab" } });
    await page.evaluate(({ key, stale }) => localStorage.setItem(key, stale), { key: ledgerKey, stale });
    await reloadTestPage(page);
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), ledgerKey), null);
    assert.equal(await page.locator("#landlordName").inputValue(), saved.landlord.name);
    assert.deepEqual(await readJsonDownload(page, "#exportEarlierRecords"), [legacy, { [ledgerKey]: stale }]);
  } finally {
    await context.close();
  }
}

async function holdVaultWriteLock(page) {
  await page.evaluate(() => new Promise((entered) => {
    const release = new Promise((resolve) => { window.releaseFixtureWriteLock = resolve; });
    navigator.locks.request("rent-ledger-vault-write", () => {
      entered();
      return release;
    });
  }));
}

async function testCrossTabWrites({ browser, baseUrl, appVersion }) {
  const { context, page } = await setUpLegacyBrowser(browser, baseUrl, appVersion, {});
  try {
    await unlockTestLedger(page);
    await page.locator('[data-view="utility"]').click();
    const period = (await page.locator("#billingPeriod").inputValue()).trim().toLowerCase();
    const key = "rent-ledger:utility-inputs:" + JSON.stringify(["", "default", period]);
    const other = await context.newPage();
    await initializeTestPage(other);
    await other.addInitScript(({ key, version }) => {
      sessionStorage.setItem("rent-ledger:splash-seen:" + version, "true");
      if (sessionStorage.getItem("fixture-draft-seeded")) return;
      sessionStorage.setItem("fixture-draft-seeded", "1");
      sessionStorage.setItem(key, JSON.stringify({ electric: 43 }));
    }, { key, version: appVersion });
    await other.goto(baseUrl);
    await unlockTestLedger(other);
    assert.equal(await other.evaluate((key) => sessionStorage.getItem(key), key), null);
    await other.locator('[data-view="utility"]').click();
    assert.equal(await other.locator("#cycleUtilityElectric").inputValue(), "43");

    await holdVaultWriteLock(other);
    await other.locator("#cycleUtilityElectric").fill("99");
    await other.locator('[data-view="settings"]').click();
    await other.locator("#lockLedger").click();
    assert(await other.locator("#app").isVisible());
    await other.evaluate(() => window.releaseFixtureWriteLock());
    await other.locator("#ledgerPassphrase").waitFor({ state: "visible" });
    await unlockTestLedger(other);
    await other.locator('[data-view="utility"]').click();
    assert.equal(await other.locator("#cycleUtilityElectric").inputValue(), "99");

    await other.locator('[data-view="settings"]').click();
    await holdVaultWriteLock(other);
    await other.evaluate(() => {
      const read = window.RentLedgerVault.prototype.read;
      window.RentLedgerVault.prototype.read = async function () {
        const snapshot = await read.call(this);
        window.fixtureNoticeRead = true;
        return snapshot;
      };
    });
    await other.locator("#lockCurrentCycle").click();
    await page.evaluate(() => localStorage.setItem("rent-ledger:encrypted-revision:v1", "10000"));
    await other.waitForFunction(() => window.fixtureNoticeRead);
    await other.evaluate(() => window.releaseFixtureWriteLock());
    await other.waitForFunction(() => document.getElementById("lockCurrentCycle").disabled && !document.getElementById("app").inert);
    await reloadTestPage(other);
    assert(await other.locator("#lockCurrentCycle").isDisabled());
    assert(await other.locator("#unlockCurrentCycle").isEnabled());
  } finally {
    await context.close();
  }
}

async function testOfflineUnlock({ browser, baseUrl, appVersion }) {
  const saved = { landlord: { name: "Synthetic offline landlord" }, tenants: [], invoices: [] };
  const { context, page } = await setUpLegacyBrowser(
    browser,
    baseUrl,
    appVersion,
    { [ledgerKey]: JSON.stringify(saved) },
    { serviceWorkers: "allow" }
  );
  try {
    await unlockTestLedger(page);
    await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
    await context.setOffline(true);
    await reloadTestPage(page);
    assert.equal(await page.locator("#landlordName").inputValue(), saved.landlord.name);
  } finally {
    await context.close();
  }
}

export async function runEncryptionRegressions(options) {
  await testMigrationAndUnlock(options);
  await testLegacyRecovery(options);
  await testCrossTabWrites(options);
  await testOfflineUnlock(options);
  console.log("Encrypted ledger migration, recovery, cross-tab saves, and offline unlock passed.");
}
