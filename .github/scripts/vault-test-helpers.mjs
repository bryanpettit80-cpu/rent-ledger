// These helpers drive the real passphrase screen and encrypted storage from isolated browser tests.
export const testPassphrase = "Rent Ledger fixture passphrase 2026";

export async function initializeTestPage(page) {
  await page.addInitScript(() => { window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ = true; });
}

export async function unlockTestLedger(page, passphrase = testPassphrase) {
  if (!await page.locator("#app").isVisible()) {
    await page.locator("#ledgerPassphrase").fill(passphrase);
    if (await page.locator("#ledgerConfirmPassphrase").isVisible()) {
      await page.locator("#ledgerConfirmPassphrase").fill(passphrase);
    }
    await page.locator("#ledgerUnlock").click();
    await page.locator("#app").waitFor({ state: "visible" });
  }

  await page.evaluate((secret) => {
    const encryptedKeys = new Set([
      "rent-ledger:v1",
      "rent-ledger:backups:v1",
      "rent-ledger:email-audit:v1",
      "rent-ledger:closed-periods:v1",
      "rent-ledger:state-replacement:v1",
    ]);
    let fixtureVault;
    async function write(changes, reset = false) {
      const save = async () => {
        if (!fixtureVault) {
          fixtureVault = await window.RentLedgerVault.open();
          await fixtureVault.unlock(secret);
        }
        const snapshot = await fixtureVault.read();
        const values = reset ? {} : { ...snapshot.values };
        for (const [key, value] of Object.entries(changes)) {
          if (value === null) delete values[key];
          else values[key] = value;
        }
        const committed = await fixtureVault.commit(snapshot, values);
        localStorage.setItem("rent-ledger:encrypted-revision:v1", String(committed.revision));
      };
      return navigator.locks.request("rent-ledger-vault-write", save);
    }

    window.testLedgerStorage = {
      getItem(key) {
        if (!encryptedKeys.has(key)) throw new Error("Unexpected encrypted fixture key: " + key);
        return window.__rentLedgerTest.readLedgerValue(key);
      },
      async setItem(key, value) {
        if (!encryptedKeys.has(key)) throw new Error("Unexpected encrypted fixture key: " + key);
        await write({ [key]: value });
      },
      async clear() {
        localStorage.clear();
        await write({}, true);
      },
    };
  }, passphrase);
}

export async function openTestPage(page, url, options) {
  await initializeTestPage(page);
  await page.goto(url, options);
  await unlockTestLedger(page);
}

export async function reloadTestPage(page, options) {
  await page.reload(options);
  await unlockTestLedger(page);
}

export async function evaluateLedger(page, callback, argument) {
  await page.locator("#app:not([inert])").waitFor({ state: "visible" });
  return page.evaluate(callback, argument);
}
