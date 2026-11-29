import { evaluateLedger, openTestPage, reloadTestPage } from "./vault-test-helpers.mjs";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { runLedgerRegressions } from "./ledger-regressions.mjs";
import { runEncryptionRegressions } from "./encrypted-ledger-regressions.mjs";

const baseUrl = process.env.RENT_LEDGER_URL || "http://127.0.0.1:4173/";
const appVersion = readFileSync("app.js", "utf8").match(/const APP_VERSION = "([^"]+)"/)?.[1];

if (!appVersion) {
  throw new Error("Unable to read APP_VERSION from app.js.");
}

const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
    : {}
);
const context = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  deviceScaleFactor: 3,
});

const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function decodeBase64Url(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Buffer.from(padded, "base64");
}

function mimeHeaderValue(source, name) {
  const headerBlock = String(source || "").split(/\r?\n\r?\n/, 1)[0].replace(/\r?\n[ \t]+/g, " ");
  const match = headerBlock.match(new RegExp(`^${name}:\\s*(.+)$`, "im"));
  return match?.[1]?.trim() || "";
}

function decodeMimeHeader(value) {
  const encodedWords = [...String(value || "").matchAll(/=\?UTF-8\?B\?([^?]+)\?=/gi)];
  if (!encodedWords.length) return String(value || "");
  return encodedWords.map((match) => Buffer.from(match[1], "base64").toString("utf8")).join("");
}

function decodeQuotedPrintable(value) {
  const bytes = [];
  const source = String(value || "").replace(/=\r?\n/g, "");
  for (let index = 0; index < source.length; index += 1) {
    const pair = source.slice(index + 1, index + 3);
    if (source[index] === "=" && /^[0-9A-F]{2}$/i.test(pair)) {
      bytes.push(Number.parseInt(pair, 16));
      index += 2;
    } else {
      bytes.push(...Buffer.from(source[index], "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeMimePartBody(part) {
  const source = String(part || "");
  const body = source.replace(/^[\s\S]*?\r?\n\r?\n/, "");
  const encoding = mimeHeaderValue(source, "Content-Transfer-Encoding").toLowerCase();
  if (encoding === "base64") return Buffer.from(body.replace(/\s/g, ""), "base64").toString("utf8");
  if (encoding === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

function textBodyFromMime(source) {
  const contentType = mimeHeaderValue(source, "Content-Type");
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)?.slice(1).find(Boolean);
  if (!boundary) return decodeMimePartBody(source).trim();
  const textPart = String(source)
    .split(`--${boundary}`)
    .find((part) => /^Content-Type:\s*text\/plain\b/im.test(part));
  return decodeMimePartBody(textPart || "").trim();
}

function pdfAttachmentsFromMime(source) {
  const contentType = mimeHeaderValue(source, "Content-Type");
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)?.slice(1).find(Boolean);
  if (!boundary) return [];
  return String(source)
    .split(`--${boundary}`)
    .filter((part) => /^Content-Type:\s*application\/pdf\b/im.test(part))
    .map((part) => {
      const body = part.replace(/^[\s\S]*?\r?\n\r?\n/, "").replace(/\s/g, "");
      const disposition = mimeHeaderValue(part, "Content-Disposition");
      const encodedFilename = disposition.match(/filename\*=UTF-8''([^;\s]+)/i)?.[1] || "";
      let filename = disposition.match(/filename=(?:"([^"]+)"|([^;\s]+))/i)?.slice(1).find(Boolean) || "";
      if (encodedFilename) {
        try {
          filename = decodeURIComponent(encodedFilename);
        } catch {
          filename = encodedFilename;
        }
      }
      return {
        filename,
        bytes: Buffer.from(body, "base64"),
      };
    });
}

function monthLabel(date) {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
  }).format(date);
}

function currentRentCycleDate(referenceDate = new Date()) {
  const year = referenceDate.getFullYear();
  const month = referenceDate.getMonth();
  const cycleMonth = referenceDate.getDate() >= 11 ? month + 1 : month;
  return new Date(year, cycleMonth, 1);
}

function previousMonthDate(date) {
  return new Date(date.getFullYear(), date.getMonth() - 1, 1);
}

function invoiceNumberPattern(prefix, date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  return new RegExp(`^${prefix}-${year}-${month}-\\d{4}$`);
}

function makeSmokeState({
  landlordName = "Test Landlord",
  firstTenantMemo = "",
  invoices = [],
  closedPeriods = [],
  auditEvents = [],
} = {}) {
  return {
    landlord: {
      name: landlordName,
      address: "1 Test Way",
      email: "",
      phone: "",
      paymentInstructions: "Pay test.",
    },
    tenants: [
      {
        id: "andrew",
        name: "Andrew Buckwalter",
        unit: "Unit A",
        address: "",
        email: "",
        phone: "",
        rent: 850,
        securityDeposit: 350,
        utilityUnits: 1,
        active: true,
        excludeUtilities: false,
        memo: firstTenantMemo,
      },
      {
        id: "brenda",
        name: "Brenda Carter",
        unit: "Unit B",
        address: "",
        email: "",
        phone: "",
        rent: 900,
        securityDeposit: 900,
        utilityUnits: 2,
        active: true,
        excludeUtilities: false,
        memo: "",
      },
    ],
    invoices,
    closedPeriods,
    auditEvents,
  };
}

function makeSmokeInvoice({
  id,
  tenantId,
  invoiceType,
  invoiceNumber,
  billingPeriod,
  amount,
  status = "open",
  issueDate = "2026-07-01",
  dueDate = "2026-07-01",
  credits = 0,
  payments = [],
  updatedAt = "2026-07-01T12:00:00.000Z",
}) {
  const lineType = invoiceType === "security" ? "Security Deposit" : invoiceType === "utility" ? "Utility" : "Rent";
  return {
    id,
    tenantId,
    invoiceType,
    invoiceNumber,
    issueDate,
    dueDate,
    billingPeriod,
    lineItems: [{ type: lineType, description: `${lineType} smoke fixture`, amount }],
    previousBalance: 0,
    credits,
    payments,
    status,
    updatedAt,
  };
}

async function runEmailSmokeTests() {
  const emailContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    deviceScaleFactor: 3,
    serviceWorkers: "block",
  });
  const gmailRequests = [];
  const userinfoRequests = [];
  let gmailResponse = { status: 200, body: JSON.stringify({ id: "gmail-message-1", threadId: "gmail-thread-1" }) };
  let holdGmailResponse;

  await emailContext.addInitScript((version) => {
    window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ = true;
    window.__RENT_LEDGER_EMAIL_TEST_ORIGIN__ = window.location.origin;
    window.__rentLedgerEmailMock = {
      mode: "success",
      tokenRequests: [],
      token: "email-test-access-token",
    };
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient(configuration) {
            const client = {
              callback: configuration.callback,
              requestAccessToken(options = {}) {
                window.__rentLedgerEmailMock.tokenRequests.push({
                  scope: configuration.scope || "",
                  prompt: options.prompt || "",
                });
                const response =
                  window.__rentLedgerEmailMock.mode === "success"
                    ? { access_token: window.__rentLedgerEmailMock.token, expires_in: 3600 }
                    : { error: "access_denied" };
                setTimeout(() => client.callback(response), 0);
              },
            };
            return client;
          },
        },
      },
    };
    sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
    sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
  }, appVersion);

  await emailContext.route("**/sw.js", (route) => route.abort());
  await emailContext.route("https://www.googleapis.com/oauth2/v3/userinfo**", async (route) => {
    userinfoRequests.push({
      authorization: route.request().headers().authorization || "",
    });
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ email: "owner@example.com", verified_email: true }),
    });
  });
  await emailContext.route("https://gmail.googleapis.com/gmail/v1/users/me/messages/send**", async (route) => {
    const request = route.request();
    let payload = {};
    try {
      payload = request.postDataJSON();
    } catch {
      payload = {};
    }
    gmailRequests.push({
      authorization: request.headers().authorization || "",
      payload,
    });
    const pendingResponse = holdGmailResponse;
    await new Promise((resolve) => setTimeout(resolve, 75));
    if (pendingResponse) await pendingResponse;
    await route.fulfill({
      status: gmailResponse.status,
      contentType: "application/json",
      body: gmailResponse.body,
    });
  });

  const emailPage = await emailContext.newPage();
  const emailPageErrors = [];
  emailPage.on("pageerror", (error) => emailPageErrors.push(error?.stack || error?.message || String(error)));

  const fixtureState = makeSmokeState({
    landlordName: "Ledger Manager",
    invoices: [
      makeSmokeInvoice({
        id: "email-open",
        tenantId: "andrew",
        invoiceType: "rent",
        invoiceNumber: "RNT-2099-01-0001",
        billingPeriod: "January 2099",
        amount: 850,
        issueDate: "2099-01-01",
        dueDate: "2099-01-15",
        updatedAt: "2026-07-29T12:00:00.000Z",
      }),
      makeSmokeInvoice({
        id: "email-partial",
        tenantId: "andrew",
        invoiceType: "rent",
        invoiceNumber: "RNT-2099-01-0002",
        billingPeriod: "January 2099",
        amount: 900,
        status: "partial",
        issueDate: "2099-01-01",
        dueDate: "2099-01-15",
        payments: [
          {
            id: "email-partial-payment",
            date: "2026-07-28",
            amount: 250,
            method: "Partial payment",
          },
        ],
        updatedAt: "2026-07-29T13:00:00.000Z",
      }),
      makeSmokeInvoice({
        id: "email-paid",
        tenantId: "andrew",
        invoiceType: "utility",
        invoiceNumber: "UTL-2099-01-0003",
        billingPeriod: "January 2099",
        amount: 300,
        status: "paid",
        issueDate: "2099-01-01",
        dueDate: "2099-01-15",
        payments: [
          {
            id: "email-full-payment",
            date: "2026-07-29",
            amount: 300,
            method: "Full payment",
          },
        ],
        updatedAt: "2026-07-29T14:00:00.000Z",
      }),
      makeSmokeInvoice({
        id: "email-legacy-paid",
        tenantId: "andrew",
        invoiceType: "rent",
        invoiceNumber: "RNT-2098-12-0004",
        billingPeriod: "December 2098",
        amount: 850,
        status: "paid",
        issueDate: "2098-12-01",
        dueDate: "2098-12-15",
        payments: [],
        updatedAt: "2025-01-01T12:00:00.000Z",
      }),
    ],
  });
  fixtureState.landlord = {
    ...fixtureState.landlord,
    address: "99 Standard Signature Lane",
    email: "owner@example.com",
    phone: "555-0109",
    paymentInstructions: "Pay by ACH using account ending 1234.",
  };
  fixtureState.tenants[0] = {
    ...fixtureState.tenants[0],
    name: "José Núñez",
    email: "tenant@example.com",
  };

  const emailClientId = "123456789012-rentledgeremail.apps.googleusercontent.com";
  const waitForGmailCount = async (expected) => {
    for (let attempt = 0; attempt < 80 && gmailRequests.length < expected; attempt += 1) {
      await emailPage.waitForTimeout(25);
    }
    return gmailRequests.length;
  };
  const getEmailAuditCount = (expected) => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const standalone = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:email-audit:v1") || "{}");
    const events = [...(state.auditEvents || []), ...(standalone.entries || [])];
    const total = new Set(events.filter((event) => event.type === "email").map((event) => event.id)).size;
    return expected === undefined ? total : total === expected;
  };
  const emailAuditCount = (page = emailPage) => evaluateLedger(page, getEmailAuditCount);
  const waitForEmailAuditCount = (expected, page = emailPage) => page.waitForFunction(getEmailAuditCount, expected);
  const closeEmailDialog = async (page = emailPage) => {
    const dialogOpen = await page.locator("#emailDialog").evaluate((dialog) => !dialog.hidden).catch(() => false);
    if (dialogOpen) await page.click("#emailCancel");
  };
  const openInvoiceEmail = async (invoiceId, purpose, page = emailPage) => {
    const selector = `[data-email-invoice="${invoiceId}"][data-email-purpose="${purpose}"]`;
    await page.locator(selector).first().click();
    await page.waitForFunction(() => document.getElementById("emailDialog")?.hidden === false);
  };

  try {
    await openTestPage(emailPage, baseUrl, { waitUntil: "networkidle" });
    await evaluateLedger(emailPage,
      async ({ state, version, clientId }) => {
        await window.testLedgerStorage.clear();
        sessionStorage.clear();
        await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
        await window.testLedgerStorage.setItem(
          "rent-ledger:settings:v1",
          JSON.stringify({
            emailGoogleClientId: clientId,
            emailClientId: clientId,
          })
        );
        sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
        sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
        history.replaceState(null, "", "#settings");
      },
      { state: fixtureState, version: appVersion, clientId: emailClientId }
    );
    await reloadTestPage(emailPage, { waitUntil: "networkidle" });
    await emailPage.locator(".email-tools details.advanced-settings").evaluate((details) => {
      details.open = true;
    });
    await emailPage.fill("#emailGoogleClientId", emailClientId);
    await emailPage.click("#connectEmail");
    await emailPage.waitForFunction(() => /owner@example\.com/i.test(document.getElementById("emailStatus")?.textContent || ""));

    const authState = await evaluateLedger(emailPage, async () => ({
      scopes: window.__rentLedgerEmailMock.tokenRequests.map((request) => request.scope),
      settings: window.testLedgerStorage.getItem("rent-ledger:settings:v1") || "",
      storageDump: [localStorage, sessionStorage]
        .flatMap((storage) => Object.keys(storage).map((key) => storage.getItem(key) || ""))
        .join("\n"),
    }));
    assert(
      authState.scopes.some(
        (scope) =>
          scope
            .split(/\s+/)
            .filter(Boolean)
            .sort()
            .join(" ") ===
          [
            "https://www.googleapis.com/auth/gmail.send",
            "https://www.googleapis.com/auth/userinfo.email",
          ]
            .sort()
            .join(" ")
      ),
      `Email OAuth must request only gmail.send and userinfo.email, got ${authState.scopes.join(" | ")}.`
    );
    assert(
      userinfoRequests.some((request) => request.authorization === "Bearer email-test-access-token"),
      "Email connection must verify the authenticated Google account with its in-memory token."
    );
    const savedEmailSettings = JSON.parse(authState.settings);
    assert(
      savedEmailSettings.emailGoogleClientId === emailClientId,
      "Email connection must save the edited Gmail OAuth client ID."
    );
    assert(
      !authState.storageDump.includes("email-test-access-token"),
      "Email OAuth access tokens must remain in memory and never enter browser storage."
    );

    await emailPage.click('[data-view="invoices"]');
    await emailPage.waitForFunction(() => document.querySelectorAll("#invoiceHistory .invoice-card").length === 4);
    const invoiceActionState = await evaluateLedger(emailPage, async () => ({
      emailActions: [...document.querySelectorAll("#invoiceHistory [data-email-invoice]")].map((button) => ({
        text: button.textContent.trim(),
        invoiceId: button.dataset.emailInvoice,
        purpose: button.dataset.emailPurpose,
      })),
      legacyMessageActions: [...document.querySelectorAll("#invoiceHistory button")].filter(
        (button) => button.textContent.trim() === "Message"
      ).length,
      unavailableEmailActions: [...document.querySelectorAll("#invoiceHistory button")].filter(
        (button) => button.textContent.trim() === "Email unavailable" && button.disabled
      ).length,
    }));
    assert(
      invoiceActionState.emailActions.length === 3,
      `Invoices with usable context must expose an Email action, got ${JSON.stringify(invoiceActionState)}.`
    );
    assert(
      invoiceActionState.emailActions.every((action) =>
        action.text === (action.purpose === "payment_received" ? "Receipt" : "Email")
      ),
      `Saved invoice actions must label payment receipts and other email contexts, got ${JSON.stringify(invoiceActionState.emailActions)}.`
    );
    assert(invoiceActionState.legacyMessageActions === 0, "Saved invoices must not retain clipboard-backed Message actions.");
    assert(
      invoiceActionState.unavailableEmailActions === 1,
      `Legacy paid invoices without payment details must not invent a payment email, got ${JSON.stringify(
        invoiceActionState
      )}.`
    );

    await openInvoiceEmail("email-open", "new_invoice");
    const newDialog = await evaluateLedger(emailPage, async () => ({
      purpose: document.getElementById("emailPurpose")?.value,
      from: document.getElementById("emailFrom")?.value,
      account: document.getElementById("emailAccount")?.value,
      to: document.getElementById("emailTo")?.value,
      subject: document.getElementById("emailSubject")?.value,
      body: document.getElementById("emailBody")?.value,
      attachmentHidden: document.getElementById("emailAttachmentRow")?.hidden,
      attachmentName: document.getElementById("emailAttachmentName")?.textContent?.trim(),
      sendLabel: document.getElementById("emailSend")?.textContent?.trim(),
    }));
    assert(newDialog.purpose === "new_invoice", `Expected new invoice purpose, got ${newDialog.purpose}.`);
    assert(newDialog.from === "owner@example.com", `Expected landlord From alias, got ${newDialog.from}.`);
    assert(newDialog.account === "owner@example.com", `Expected authenticated Google account, got ${newDialog.account}.`);
    assert(newDialog.to === "tenant@example.com", `Expected tenant recipient, got ${newDialog.to}.`);
    assert(/invoice/i.test(newDialog.subject), `New invoice subject must identify the invoice, got ${newDialog.subject}.`);
    assert(newDialog.body.includes("José"), "New invoice body must preserve UTF-8 tenant names.");
    assert(newDialog.body.includes("$850.00"), `New invoice body must include the invoice amount, got ${newDialog.body}.`);
    assert(
      newDialog.body.includes("Pay by ACH using account ending 1234."),
      "New invoice body must include the saved payment instructions."
    );
    assert(
      newDialog.attachmentHidden === false && /\.pdf$/i.test(newDialog.attachmentName),
      `New invoice review must show its PDF attachment, got ${newDialog.attachmentName}.`
    );
    assert(newDialog.sendLabel === "Send", `Email review must require an explicit Send click, got ${newDialog.sendLabel}.`);
    await emailPage.focus("#emailPurpose");
    await emailPage.keyboard.press("Shift+Tab");
    const reverseTabTarget = await evaluateLedger(emailPage, async () => document.activeElement?.id || "");
    await emailPage.keyboard.press("Tab");
    const forwardTabTarget = await evaluateLedger(emailPage, async () => document.activeElement?.id || "");
    assert(
      reverseTabTarget === "emailSend" && forwardTabTarget === "emailPurpose",
      `Email review must trap keyboard focus, got ${reverseTabTarget} then ${forwardTabTarget}.`
    );
    const reviewedSubject = `${newDialog.subject} – reviewed`;
    const reviewedBody = newDialog.body.replace(
      "\n\nThank you,",
      "\n\nPlease keep this reviewed invoice for your records.\n\nThank you,"
    );
    await emailPage.fill("#emailSubject", reviewedSubject);
    await emailPage.fill("#emailBody", reviewedBody);

    await evaluateLedger(emailPage, async () => {
      const send = document.getElementById("emailSend");
      send.click();
      send.click();
    });
    await waitForGmailCount(1);
    await waitForEmailAuditCount(1);
    assert(gmailRequests.length === 1, `Duplicate Send clicks must issue one Gmail request, got ${gmailRequests.length}.`);
    assert(
      (await emailAuditCount()) === 1,
      "Successful Gmail sends must add exactly one email audit event when Send is double-clicked."
    );

    const newMime = decodeBase64Url(gmailRequests[0]?.payload?.raw).toString("utf8");
    const newBody = textBodyFromMime(newMime).replace(/\r\n/g, "\n");
    const newAttachments = pdfAttachmentsFromMime(newMime);
    assert(
      mimeHeaderValue(newMime, "From") === "<owner@example.com>",
      "Gmail MIME must use only the reviewed From alias."
    );
    assert(
      mimeHeaderValue(newMime, "To") === "<tenant@example.com>",
      "Gmail MIME must use only the reviewed tenant recipient."
    );
    assert(
      decodeMimeHeader(mimeHeaderValue(newMime, "Subject")) === reviewedSubject &&
        mimeHeaderValue(newMime, "MIME-Version") === "1.0",
      "Gmail raw delivery must preserve the reviewed Subject and emit MIME-Version 1.0."
    );
    assert(!/^Cc:/im.test(newMime) && !/^Bcc:/im.test(newMime), "Gmail MIME must not add Cc or Bcc recipients.");
    assert(
      gmailRequests[0]?.authorization === "Bearer email-test-access-token",
      "Gmail send must use the in-memory email access token."
    );
    assert(newBody.includes("José"), "Gmail MIME must round-trip UTF-8 body text.");
    assert(
      newBody.includes("Please keep this reviewed invoice for your records."),
      "Gmail MIME must preserve manual edits to the reviewed body."
    );
    assert(
      /Thank you,\s*\nLedger Manager\s*$/.test(newBody) &&
        !newBody.includes("99 Standard Signature Lane") &&
        !newBody.includes("555-0109") &&
        !newBody.includes("Sent from my") &&
        !newBody.includes("Sincerely"),
      "Invoice email bodies must use only the simple Rent Ledger sign-off."
    );
    assert(
      newAttachments.length === 1 &&
        /\.pdf$/i.test(newAttachments[0].filename) &&
        newAttachments[0].bytes.subarray(0, 4).toString("ascii") === "%PDF",
      "New invoice and reminder emails must attach invoice PDFs (new invoice attachment missing or invalid)."
    );
    await closeEmailDialog();

    await openInvoiceEmail("email-open", "new_invoice");
    await emailPage.selectOption("#emailPurpose", "payment_reminder");
    await emailPage.waitForFunction(
      () =>
        document.getElementById("emailPurpose")?.value === "payment_reminder" &&
        document.getElementById("emailAttachmentRow")?.hidden === false
    );
    const reminderReview = await evaluateLedger(emailPage, async () => ({
      body: document.getElementById("emailBody")?.value || "",
      subject: document.getElementById("emailSubject")?.value || "",
    }));
    assert(/reminder/i.test(reminderReview.subject), `Reminder subject must identify its context, got ${reminderReview.subject}.`);
    assert(
      reminderReview.body.includes("$850.00") &&
        reminderReview.body.includes("Jan 15, 2099") &&
        reminderReview.body.includes("Pay by ACH using account ending 1234."),
      `Reminder body must include balance, due date, and payment instructions, got ${reminderReview.body}.`
    );
    await emailPage.click("#emailSend");
    await waitForGmailCount(2);
    await waitForEmailAuditCount(2);
    const reminderMime = decodeBase64Url(gmailRequests[1]?.payload?.raw).toString("utf8");
    const reminderAttachments = pdfAttachmentsFromMime(reminderMime);
    assert(
      reminderAttachments.length === 1 &&
        reminderAttachments[0].bytes.subarray(0, 4).toString("ascii") === "%PDF",
      "New invoice and reminder emails must attach invoice PDFs (reminder attachment missing or invalid)."
    );
    await closeEmailDialog();

    await openInvoiceEmail("email-partial", "payment_received");
    const partialReview = await evaluateLedger(emailPage, async () => ({
      purpose: document.getElementById("emailPurpose")?.value,
      body: document.getElementById("emailBody")?.value || "",
      attachmentHidden: document.getElementById("emailAttachmentRow")?.hidden,
    }));
    assert(partialReview.purpose === "payment_received", `Expected partial payment context, got ${partialReview.purpose}.`);
    assert(
      partialReview.body.includes("$250.00") && partialReview.body.includes("$650.00"),
      `Partial payment email must include the received amount and remaining balance, got ${partialReview.body}.`
    );
    assert(partialReview.attachmentHidden === true, "Partial payment review must not show an invoice attachment.");
    await emailPage.click("#emailSend");
    await waitForGmailCount(3);
    await waitForEmailAuditCount(3);
    const partialMime = decodeBase64Url(gmailRequests[2]?.payload?.raw).toString("utf8");
    const partialMimeBody = textBodyFromMime(partialMime).replace(/\r\n/g, "\n");
    assert(
      pdfAttachmentsFromMime(partialMime).length === 0,
      "Full and partial payment emails must remain text-only (partial payment attached a PDF)."
    );
    assert(
      partialMimeBody.includes("$250.00") &&
        partialMimeBody.includes("$650.00") &&
        /Thank you,\s*\nLedger Manager\s*$/.test(partialMimeBody) &&
        !partialMimeBody.includes("99 Standard Signature Lane"),
      "Partial payment MIME must preserve the reviewed amount, balance, and simple sign-off."
    );
    await closeEmailDialog();

    await openInvoiceEmail("email-paid", "payment_received");
    const paidReview = await evaluateLedger(emailPage, async () => ({
      body: document.getElementById("emailBody")?.value || "",
      attachmentHidden: document.getElementById("emailAttachmentRow")?.hidden,
    }));
    assert(
      paidReview.body.includes("$300.00") && /paid in full/i.test(paidReview.body),
      `Full payment email must include the payment amount and paid-in-full result, got ${paidReview.body}.`
    );
    assert(paidReview.attachmentHidden === true, "Full payment review must not show an invoice attachment.");
    await emailPage.click("#emailSend");
    await waitForGmailCount(4);
    await waitForEmailAuditCount(4);
    const paidMime = decodeBase64Url(gmailRequests[3]?.payload?.raw).toString("utf8");
    const paidMimeBody = textBodyFromMime(paidMime).replace(/\r\n/g, "\n");
    assert(
      pdfAttachmentsFromMime(paidMime).length === 0,
      "Full and partial payment emails must remain text-only (full payment attached a PDF)."
    );
    assert(
      paidMimeBody.includes("$300.00") &&
        /paid in full/i.test(paidMimeBody) &&
        /Thank you,\s*\nLedger Manager\s*$/.test(paidMimeBody) &&
        !paidMimeBody.includes("99 Standard Signature Lane"),
      "Full payment MIME must preserve the reviewed amount, paid status, and simple sign-off."
    );
    assert((await emailAuditCount()) === 4, "Each confirmed Gmail send must add one local email audit event.");
    await closeEmailDialog();

    await openInvoiceEmail("email-open", "new_invoice");
    const requestsBeforeInvalid = gmailRequests.length;
    await evaluateLedger(emailPage, async () => {
      const recipient = document.getElementById("emailTo");
      recipient.removeAttribute("readonly");
      recipient.value = "";
      recipient.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await emailPage.click("#emailSend");
    await emailPage.waitForTimeout(100);
    const missingRecipientMessage = await evaluateLedger(emailPage,
      async () =>
        `${document.getElementById("emailDialogStatus")?.textContent || ""} ${
          document.getElementById("toast")?.textContent || ""
        }`.trim()
    );
    assert(
      gmailRequests.length === requestsBeforeInvalid && /required|missing|valid/i.test(missingRecipientMessage),
      `Missing tenant email must be blocked before Gmail, got ${missingRecipientMessage}.`
    );
    await evaluateLedger(emailPage, async () => {
      const recipient = document.getElementById("emailTo");
      recipient.value = "not-an-email";
      recipient.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await emailPage.click("#emailSend");
    await emailPage.waitForTimeout(100);
    const invalidRecipientMessage = await evaluateLedger(emailPage,
      async () =>
        `${document.getElementById("emailDialogStatus")?.textContent || ""} ${
          document.getElementById("toast")?.textContent || ""
        }`.trim()
    );
    assert(
      gmailRequests.length === requestsBeforeInvalid && /valid|invalid/i.test(invalidRecipientMessage),
      `Invalid tenant email must be blocked before Gmail, got ${invalidRecipientMessage}.`
    );
    await closeEmailDialog();

    gmailResponse = {
      status: 500,
      body: JSON.stringify({ error: { code: 500, message: "Simulated uncertain Gmail failure" } }),
    };
    const auditBeforeFailure = await emailAuditCount();
    await openInvoiceEmail("email-open", "new_invoice");
    await emailPage.click("#emailSend");
    await waitForGmailCount(5);
    await emailPage.waitForFunction(
      () =>
        /Delivery could not be confirmed\. Check Gmail Sent before trying again/i.test(
          document.getElementById("emailDialogStatus")?.textContent || ""
        )
    );
    const failureStatus = await emailPage.locator("#emailDialogStatus").textContent();
    const uncertainSendState = await evaluateLedger(emailPage, async () => ({
      disabled: document.getElementById("emailSend")?.disabled,
      label: document.getElementById("emailSend")?.textContent?.trim(),
    }));
    assert(
      /Delivery could not be confirmed\. Check Gmail Sent before trying again/i.test(failureStatus || ""),
      `Uncertain Gmail failures must tell the operator to check before retrying, got ${failureStatus}.`
    );
    assert(
      uncertainSendState.disabled === true && uncertainSendState.label === "Check Sent",
      `Uncertain delivery must block an immediate retry, got ${JSON.stringify(uncertainSendState)}.`
    );
    assert(
      (await emailAuditCount()) === auditBeforeFailure,
      "Failed Gmail sends must not add an email audit event."
    );
    assert(gmailRequests.length === 5, "A failed Gmail send must not retry automatically.");
    await closeEmailDialog();

    const cancelPage = await emailContext.newPage();
    const cancelPageErrors = [];
    cancelPage.on("pageerror", (error) => cancelPageErrors.push(error?.stack || error?.message || String(error)));
    await openTestPage(cancelPage, `${baseUrl.replace(/\/$/, "")}/#settings`, { waitUntil: "networkidle" });
    await evaluateLedger(cancelPage, async () => {
      window.__rentLedgerEmailMock.mode = "cancel";
    });
    const requestsBeforeCancel = gmailRequests.length;
    const auditsBeforeCancel = await emailAuditCount(cancelPage);
    await cancelPage.click("#connectEmail");
    await cancelPage.waitForFunction(
      () => /cancel|failed|needed|connect/i.test(document.getElementById("emailStatus")?.textContent || "")
    );
    assert(gmailRequests.length === requestsBeforeCancel, "Cancelled Google authorization must not call Gmail.");
    assert(
      (await emailAuditCount(cancelPage)) === auditsBeforeCancel,
      "Cancelled Google authorization must not record an email audit event."
    );
    assert(cancelPageErrors.length === 0, `Email OAuth cancellation page errors: ${cancelPageErrors.join(" | ")}.`);
    await cancelPage.close();

    gmailResponse = { status: 200, body: JSON.stringify({ id: "gmail-concurrent-payment" }) };
    const paymentPage = await emailContext.newPage();
    let finishSend;
    holdGmailResponse = new Promise((resolve) => { finishSend = resolve; });
    try {
      await openTestPage(paymentPage, `${baseUrl.replace(/\/$/, "")}/#invoices`);
      const auditCount = await emailAuditCount();
      const expectedRequests = gmailRequests.length + 1;
      await openInvoiceEmail("email-open", "new_invoice");
      await emailPage.click("#emailSend");
      assert(await waitForGmailCount(expectedRequests) === expectedRequests, "The Gmail request must be pending.");
      await paymentPage.locator('#invoiceHistory [data-toggle-paid-invoice="email-partial"]').click();
      await paymentPage.click("#paymentFull");
      finishSend();
      await waitForEmailAuditCount(auditCount + 1);
      const savedPayment = await evaluateLedger(paymentPage, async () => {
        const saved = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1"));
        return saved.invoices.find((invoice) => invoice.id === "email-partial");
      });
      assert(
        savedPayment.status === "paid" && savedPayment.payments.length === 2,
        "Logging a confirmed send must preserve a payment recorded in another tab."
      );
      await openTestPage(paymentPage, `${baseUrl.replace(/\/$/, "")}/#settings`);
      assert(
        (await paymentPage.locator("#auditTrailList").textContent()).includes("Sent new invoice"),
        "A confirmed send must appear in the local audit trail after reload."
      );
    } finally {
      finishSend();
      holdGmailResponse = null;
      await paymentPage.close();
    }
    await closeEmailDialog();

    gmailResponse = { status: 200, body: JSON.stringify({ id: "gmail-audit-storage-failure" }) };
    await openInvoiceEmail("email-open", "new_invoice");
    const expectedRequestsWithAuditFailure = gmailRequests.length + 1;
    await evaluateLedger(emailPage, async () => {
      const original = IDBObjectStore.prototype.put;
      window.restoreTestLedgerStorage = () => { IDBObjectStore.prototype.put = original; };
      IDBObjectStore.prototype.put = function (value, key) {
        if (this.transaction.db.name !== "rent-ledger-encrypted") return original.call(this, value, key);
        this.transaction.abort();
      };
    });
    try {
      await emailPage.click("#emailSend");
      await emailPage.waitForFunction(() => document.getElementById("emailDialogStatus")?.textContent.includes("audit entry could not be saved"));
      const sendButton = emailPage.locator("#emailSend");
      assert(await sendButton.isDisabled() && await sendButton.textContent() === "Sent",
        "The sent state must survive a local audit write failure.");
      await evaluateLedger(emailPage, async () => window.__rentLedgerTest.sendInvoiceEmail());
      assert(gmailRequests.length === expectedRequestsWithAuditFailure, "A failed audit write must not permit another send.");
    } finally {
      await evaluateLedger(emailPage, async () => window.restoreTestLedgerStorage());
    }
    await closeEmailDialog();

    await evaluateLedger(emailPage, async () => {
      delete window.__RENT_LEDGER_ENABLE_TEST_HOOKS__;
      delete window.__RENT_LEDGER_EMAIL_TEST_ORIGIN__;
    });
    const requestsBeforeOriginGate = gmailRequests.length;
    await openInvoiceEmail("email-open", "new_invoice");
    const originGateState = await evaluateLedger(emailPage, async () => ({
      sendDisabled: document.getElementById("emailSend")?.disabled,
      status: document.getElementById("emailDialogStatus")?.textContent || "",
    }));
    assert(
      originGateState.sendDisabled === true &&
        originGateState.status.includes("Direct send is available only at https://rent-ledger-app.pages.dev"),
      `Direct Gmail sending must fail closed away from production without the local test hook, got ${JSON.stringify(
        originGateState
      )}.`
    );
    assert(gmailRequests.length === requestsBeforeOriginGate, "The production-origin gate must block Gmail requests.");
    await closeEmailDialog();

    assert(emailPageErrors.length === 0, `Email smoke page errors: ${emailPageErrors.join(" | ")}.`);
  } finally {
    await emailContext.close();
  }
}

async function runWorkflowDraftRoutingSmokeTests() {
  const workflowContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    deviceScaleFactor: 3,
    serviceWorkers: "block",
  });
  const page = await workflowContext.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error?.stack || error?.message || String(error)));
  await page.addInitScript((version) => {
    window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ = true;
    sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
    sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
  }, appVersion);

  const loadState = async (state, hash) => {
    if (!page.url().startsWith(baseUrl)) {
      await openTestPage(page, baseUrl, { waitUntil: "networkidle" });
    }
    await evaluateLedger(page, async ({ nextState, nextHash, version }) => {
      await window.testLedgerStorage.clear();
      sessionStorage.clear();
      await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(nextState));
      sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
      sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
      history.replaceState(null, "", nextHash);
    }, { nextState: state, nextHash: hash, version: appVersion });
    await reloadTestPage(page, { waitUntil: "networkidle" });
    await page.waitForFunction((expectedHash) => window.location.hash === expectedHash, hash);
  };

  const rentCycleDate = currentRentCycleDate();
  const rentPeriod = monthLabel(rentCycleDate);
  const utilityPeriod = monthLabel(previousMonthDate(rentCycleDate));
  const expectedRentNumber = invoiceNumberPattern("RNT", rentCycleDate);
  const expectedUtilityNumber = invoiceNumberPattern("UTL", previousMonthDate(rentCycleDate));
  const expectedSecurityNumber = invoiceNumberPattern("DEP", rentCycleDate);

  try {
    const combinedId = "legacy-combined-workflow";
    const combinedInvoice = {
      ...makeSmokeInvoice({
        id: combinedId,
        tenantId: "andrew",
        invoiceType: "combined",
        invoiceNumber: "LEGACY-COMBINED-0001",
        billingPeriod: rentPeriod,
        amount: 850,
      }),
      lineItems: [
        { type: "Rent", description: "Legacy rent", amount: 850, generatedUtility: false },
        { type: "Utility", description: "Legacy utility share", amount: 125, generatedUtility: true },
      ],
      utilityCalculation: {
        method: "occupancyUnits",
        tenantUnits: 1,
        totalUnits: 4,
        electric: 300,
        waterSewer: 120,
        gas: 80,
        other: 0,
      },
    };
    await loadState(makeSmokeState({ invoices: [combinedInvoice] }), "#invoices");
    await page.click(`#invoiceHistory [data-load-invoice="${combinedId}"]`);
    await page.waitForFunction(() => document.getElementById("invoiceType")?.value === "combined");
    const combinedDraftState = await evaluateLedger(page, async () => {
      const utility = document.getElementById("utilityCalculator");
      return {
        invoiceType: document.getElementById("invoiceType")?.value,
        invoiceNumber: document.getElementById("invoiceNumber")?.value,
        lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
        utilityHidden: utility?.hidden,
        utilityDisplay: utility ? getComputedStyle(utility).display : "",
        electric: document.getElementById("utilityElectric")?.value,
        totalUnits: document.getElementById("utilityTotalUnits")?.value,
      };
    });
    assert(combinedDraftState.invoiceType === "combined", "Opening a saved combined invoice must preserve its invoice type.");
    assert(combinedDraftState.invoiceNumber === "LEGACY-COMBINED-0001", "Opening a combined invoice must preserve its number.");
    assert(
      combinedDraftState.lineTypes.join("|") === "Rent|Utility",
      `Opening a combined invoice must preserve rent and utility lines, got ${combinedDraftState.lineTypes.join("|")}.`
    );
    assert(
      !combinedDraftState.utilityHidden && combinedDraftState.utilityDisplay !== "none" &&
        combinedDraftState.electric === "300" && combinedDraftState.totalUnits === "4",
      "Opening a combined invoice must preserve and display its utility calculation."
    );
    await page.click("#saveInvoice");
    await page.waitForFunction((invoiceId) => {
      const invoice = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices?.find(
        (item) => item.id === invoiceId
      );
      return invoice?.updatedAt && invoice.updatedAt !== "2026-07-01T12:00:00.000Z";
    }, combinedId);
    const savedCombinedState = await evaluateLedger(page, async (invoiceId) => {
      const invoices = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [];
      const invoice = invoices.find((item) => item.id === invoiceId);
      return {
        invoiceCount: invoices.length,
        invoiceType: invoice?.invoiceType,
        lineTypes: (invoice?.lineItems || []).map((item) => item.type),
        electric: invoice?.utilityCalculation?.electric,
      };
    }, combinedId);
    assert(
      savedCombinedState.invoiceCount === 1 && savedCombinedState.invoiceType === "combined" &&
        savedCombinedState.lineTypes.join("|") === "Rent|Utility" && savedCombinedState.electric === 300,
      `Saving a loaded combined invoice must retain its identity and details, got ${JSON.stringify(savedCombinedState)}.`
    );

    await loadState(makeSmokeState(), "#utility");
    await page.waitForFunction(() => document.getElementById("invoiceType")?.value === "utility");
    const directUtilityState = await evaluateLedger(page, async () => {
      const utility = document.getElementById("utilityCalculator");
      return {
        invoiceType: document.getElementById("invoiceType")?.value,
        invoiceNumber: document.getElementById("invoiceNumber")?.value,
        billingPeriod: document.getElementById("billingPeriod")?.value,
        lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
        utilityPanelHidden: document.getElementById("utilityBatchPanel")?.hidden,
        utilityHidden: utility?.hidden,
        utilityDisplay: utility ? getComputedStyle(utility).display : "",
      };
    });
    assert(
      directUtilityState.invoiceType === "utility" && expectedUtilityNumber.test(directUtilityState.invoiceNumber || "") &&
        directUtilityState.billingPeriod === utilityPeriod && directUtilityState.lineTypes.length === 0 &&
        directUtilityState.utilityPanelHidden === false && !directUtilityState.utilityHidden &&
        directUtilityState.utilityDisplay !== "none",
      `Direct #utility navigation must initialize a fresh utility draft, got ${JSON.stringify(directUtilityState)}.`
    );

    await loadState(makeSmokeState(), "#security");
    await page.waitForFunction(() => document.getElementById("invoiceType")?.value === "security");
    const directSecurityState = await evaluateLedger(page, async () => {
      const utility = document.getElementById("utilityCalculator");
      return {
        invoiceType: document.getElementById("invoiceType")?.value,
        invoiceNumber: document.getElementById("invoiceNumber")?.value,
        billingPeriod: document.getElementById("billingPeriod")?.value,
        lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
        lineAmounts: [...document.querySelectorAll("[data-line-amount]")].map((input) => input.value),
        securityPanelHidden: document.getElementById("securityDepositBatchPanel")?.hidden,
        utilityHidden: utility?.hidden,
        utilityDisplay: utility ? getComputedStyle(utility).display : "",
      };
    });
    assert(
      directSecurityState.invoiceType === "security" && expectedSecurityNumber.test(directSecurityState.invoiceNumber || "") &&
        directSecurityState.billingPeriod === rentPeriod && directSecurityState.lineTypes.join("|") === "Security Deposit" &&
        directSecurityState.lineAmounts[0] === "350" && directSecurityState.securityPanelHidden === false &&
        directSecurityState.utilityHidden && directSecurityState.utilityDisplay === "none",
      `Direct #security navigation must initialize a fresh deposit draft, got ${JSON.stringify(directSecurityState)}.`
    );

    const utilityId = "selected-utility-hash-change";
    const originalUtility = makeSmokeInvoice({
      id: utilityId,
      tenantId: "andrew",
      invoiceType: "utility",
      invoiceNumber: "UTL-ORIGINAL-0001",
      billingPeriod: utilityPeriod,
      amount: 125,
    });
    await loadState(makeSmokeState({ invoices: [originalUtility] }), "#invoices");
    await page.click(`#invoiceHistory [data-load-invoice="${utilityId}"]`);
    await page.waitForFunction(() => document.getElementById("invoiceType")?.value === "utility");
    await evaluateLedger(page, async () => {
      window.location.hash = "#rent";
    });
    await page.waitForFunction(
      () => window.location.hash === "#rent" && document.getElementById("invoiceType")?.value === "rent"
    );
    const crossWorkflowDraftState = await evaluateLedger(page, async (invoiceId) => {
      const invoices = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [];
      const original = invoices.find((invoice) => invoice.id === invoiceId);
      return {
        invoiceCount: invoices.length,
        originalType: original?.invoiceType,
        originalLineTypes: (original?.lineItems || []).map((item) => item.type),
        draftType: document.getElementById("invoiceType")?.value,
        draftNumber: document.getElementById("invoiceNumber")?.value,
        draftLineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
      };
    }, utilityId);
    assert(
      crossWorkflowDraftState.invoiceCount === 1 && crossWorkflowDraftState.originalType === "utility" &&
        crossWorkflowDraftState.originalLineTypes.join("|") === "Utility" && crossWorkflowDraftState.draftType === "rent" &&
        expectedRentNumber.test(crossWorkflowDraftState.draftNumber || "") &&
        crossWorkflowDraftState.draftLineTypes.join("|") === "Rent",
      `A cross-workflow hash change must start a fresh draft without retagging the selected invoice, got ${JSON.stringify(crossWorkflowDraftState)}.`
    );
    await page.click("#saveInvoice");
    await page.waitForFunction(() => {
      const invoices = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [];
      return invoices.length === 2;
    });
    const crossWorkflowSavedState = await evaluateLedger(page, async (invoiceId) => {
      const invoices = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [];
      const original = invoices.find((invoice) => invoice.id === invoiceId);
      const created = invoices.find((invoice) => invoice.id !== invoiceId);
      return {
        originalType: original?.invoiceType,
        originalNumber: original?.invoiceNumber,
        originalLineTypes: (original?.lineItems || []).map((item) => item.type),
        createdType: created?.invoiceType,
        createdNumber: created?.invoiceNumber,
      };
    }, utilityId);
    assert(
      crossWorkflowSavedState.originalType === "utility" && crossWorkflowSavedState.originalNumber === "UTL-ORIGINAL-0001" &&
        crossWorkflowSavedState.originalLineTypes.join("|") === "Utility" &&
        crossWorkflowSavedState.createdType === "rent" && expectedRentNumber.test(crossWorkflowSavedState.createdNumber || ""),
      `Saving after a cross-workflow hash change must leave the original invoice unchanged, got ${JSON.stringify(crossWorkflowSavedState)}.`
    );
  } finally {
    if (pageErrors.length) failures.push(`Workflow routing page errors: ${pageErrors.join(" | ")}.`);
    await workflowContext.close();
  }
}

try {
  await runEncryptionRegressions({ browser, baseUrl, appVersion });
  await runEmailSmokeTests();
  await runWorkflowDraftRoutingSmokeTests();
  await runLedgerRegressions({ browser, baseUrl, appVersion, fixture: makeSmokeState() });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => {
    const detail = error?.stack || error?.message || String(error);
    pageErrors.push(detail);
    console.error(`Browser page error: ${detail}`);
  });
  const rentCycleDate = currentRentCycleDate();
  const expectedRentPeriod = monthLabel(rentCycleDate);
  const expectedUtilityPeriod = monthLabel(previousMonthDate(rentCycleDate));
  const historicalPeriod = "January 2000";
  const expectedRentInvoiceNumber = invoiceNumberPattern("RNT", rentCycleDate);
  const expectedUtilityInvoiceNumber = invoiceNumberPattern("UTL", previousMonthDate(rentCycleDate));
  const expectedDepositInvoiceNumber = invoiceNumberPattern("DEP", rentCycleDate);
  await page.addInitScript((version) => {
    window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ = true;
    sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
    sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
  }, appVersion);
  await page.route("**/sw.js", (route) => route.abort());
  await openTestPage(page, baseUrl, { waitUntil: "networkidle" });

  await evaluateLedger(page, async () => {
    if ("serviceWorker" in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(registrations.map((registration) => registration.unregister()));
    }
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  });

  const seedInitialFixture = async (version) => {
    const state = {
      landlord: {
        name: "Test Landlord",
        address: "1 Test Way",
        email: "",
        phone: "",
        paymentInstructions: "Pay test.",
      },
      tenants: [
        {
          id: "andrew",
          name: "Andrew Buckwalter",
          unit: "Unit A",
          address: "",
          email: "",
          phone: "",
          rent: 850,
          securityDeposit: 350,
          utilityUnits: 1,
          active: true,
          excludeUtilities: false,
          memo: "",
        },
        {
          id: "brenda",
          name: "Brenda Carter",
          unit: "Unit B",
          address: "",
          email: "",
          phone: "",
          rent: 900,
          securityDeposit: 900,
          utilityUnits: 2,
          active: true,
          excludeUtilities: false,
          memo: "",
        },
      ],
      invoices: [],
    };
    await window.testLedgerStorage.clear();
    sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
    sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
    await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
  };
  let fixtureSeedError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await evaluateLedger(page, seedInitialFixture, appVersion);
      fixtureSeedError = null;
      break;
    } catch (error) {
      fixtureSeedError = error;
      if (!String(error?.message || error).includes("Execution context was destroyed")) throw error;
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await page.waitForTimeout(100);
    }
  }
  if (fixtureSeedError) throw fixtureSeedError;

  await reloadTestPage(page, { waitUntil: "networkidle" });

  const driveImportGuard = await evaluateLedger(page, async () => {
    const settingsKey = "rent-ledger:settings:v1";
    const stateKey = "rent-ledger:v1";
    const currentState = JSON.parse(window.testLedgerStorage.getItem(stateKey) || "{}");
    let failedImportRejected = false;
    try {
      await window.__rentLedgerTest.importDriveStateFile(
        { id: "failed-drive-file", modifiedTime: "2026-07-19T12:00:00.000Z" },
        async () => {
          throw new Error("Simulated Drive download failure");
        }
      );
    } catch (error) {
      failedImportRejected = String(error?.message || error).includes("Simulated Drive download failure");
    }
    const settingsAfterFailure = JSON.parse(window.testLedgerStorage.getItem(settingsKey) || "{}");

    const importedState = structuredClone(currentState);
    importedState.landlord = { ...importedState.landlord, name: "Drive Import Test" };
    const successfulImport = await window.__rentLedgerTest.importDriveStateFile(
      { id: "successful-drive-file", modifiedTime: "2026-07-19T13:00:00.000Z" },
      async () => importedState
    );
    const settingsAfterSuccess = JSON.parse(window.testLedgerStorage.getItem(settingsKey) || "{}");
    const stateAfterSuccess = JSON.parse(window.testLedgerStorage.getItem(stateKey) || "{}");
    return {
      failedImportRejected,
      failedFileId: settingsAfterFailure.driveStateFileId || "",
      failedModifiedTime: settingsAfterFailure.driveStateModifiedTime || "",
      successfulImport,
      successfulFileId: settingsAfterSuccess.driveStateFileId || "",
      successfulModifiedTime: settingsAfterSuccess.driveStateModifiedTime || "",
      importedLandlordName: stateAfterSuccess.landlord?.name || "",
    };
  });
  assert(driveImportGuard.failedImportRejected, "Drive download failure should propagate to the load error path.");
  assert(
    !driveImportGuard.failedFileId && !driveImportGuard.failedModifiedTime,
    "Failed Drive download must not trust or persist remote file metadata."
  );
  assert(driveImportGuard.successfulImport, "Successful Drive download should save the imported state.");
  assert(
    driveImportGuard.successfulFileId === "successful-drive-file" &&
      driveImportGuard.successfulModifiedTime === "2026-07-19T13:00:00.000Z",
    "Successful Drive download should persist the imported file metadata."
  );
  assert(
    driveImportGuard.importedLandlordName === "Drive Import Test",
    "Successful Drive download should persist the imported ledger state before trusting metadata."
  );

  await evaluateLedger(page, seedInitialFixture, appVersion);
  await reloadTestPage(page, { waitUntil: "networkidle" });

  const driveLockOrder = await evaluateLedger(page, async () => {
    const order = [];
    let signalStarted;
    let releaseFirst;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    const gate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const first = window.__rentLedgerTest.withDriveStateLock(async () => {
      order.push("first-start");
      signalStarted();
      await gate;
      order.push("first-end");
    });
    await started;
    const second = window.__rentLedgerTest.withDriveStateLock(async () => {
      order.push("second");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push("release");
    releaseFirst();
    await Promise.all([first, second]);
    return order;
  });
  assert(
    driveLockOrder.join("|") === "first-start|release|first-end|second",
    `Drive operation lock should serialize replacement and artifact work across tabs, got ${driveLockOrder.join("|")}.`
  );
  const unsupportedDriveLock = await evaluateLedger(page, async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
    let callbackRan = false;
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    try {
      const result = await window.__rentLedgerTest.withDriveStateLock(() => {
        callbackRan = true;
      });
      return {
        callbackRan,
        result,
        toast: document.getElementById("toast")?.textContent || "",
      };
    } finally {
      if (originalDescriptor) Object.defineProperty(navigator, "locks", originalDescriptor);
      else delete navigator.locks;
    }
  });
  assert(
    !unsupportedDriveLock.callbackRan && unsupportedDriveLock.result === null,
    "Browsers without Web Locks must block guarded state operations instead of running the callback unlocked."
  );
  assert(
    unsupportedDriveLock.toast.includes("Web Locks"),
    `Unsupported browsers must receive a clear Drive safety message, got ${unsupportedDriveLock.toast}.`
  );
  const artifactFingerprintChanges = await evaluateLedger(page, async () => {
    const tenantId = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").tenants?.[0]?.id || "";
    const invoice = {
      id: "fingerprint-test",
      tenantId,
      invoiceType: "rent",
      invoiceNumber: "RNT-2000-01-0001",
      issueDate: "2000-01-01",
      dueDate: "2000-01-01",
      billingPeriod: "January 2000",
      lineItems: [{ type: "Rent", description: "Rent", amount: 100 }],
      payments: [],
      notes: "Original",
      status: "open",
    };
    const before = window.__rentLedgerTest.invoiceArtifactFingerprint(invoice);
    const after = window.__rentLedgerTest.invoiceArtifactFingerprint({ ...invoice, notes: "Changed" });
    return before !== after;
  });
  assert(artifactFingerprintChanges, "Invoice artifact fingerprint should change when PDF source data changes.");

  const overviewState = await evaluateLedger(page, async () => ({
    hash: window.location.hash,
    overviewActive: document.getElementById("view-overview")?.classList.contains("is-active"),
    workflowButtons: [...document.querySelectorAll(".workflow-button span")].map((button) => button.textContent.trim()),
    rentCount: document.getElementById("rentWorkflowCount")?.textContent?.trim(),
    utilityCount: document.getElementById("utilityWorkflowCount")?.textContent?.trim(),
    securityDepositCount: document.getElementById("securityDepositWorkflowCount")?.textContent?.trim(),
    healthScore: document.getElementById("billingHealthScore")?.textContent?.trim(),
    healthText: document.getElementById("billingHealthList")?.textContent || "",
    actionText: document.getElementById("billingActionList")?.textContent || "",
    overdueText: document.getElementById("delinquencyList")?.textContent || "",
    communicationText: document.getElementById("communicationDraftList")?.textContent || "",
    navWidth: Math.round(document.querySelector(".nav-tabs")?.getBoundingClientRect().width || 0),
    settingsWidth: Math.round(document.querySelector('[data-view="settings"]')?.getBoundingClientRect().width || 0),
  }));
  assert(overviewState.overviewActive, "App should open on the Overview workflow page.");
  assert(
    overviewState.workflowButtons.join("|") === "Create Rent Invoices|Calculate Utilities|Security Deposits|Review Saved Invoices",
    `Unexpected overview workflow buttons: ${overviewState.workflowButtons.join("|")}.`
  );
  assert(overviewState.rentCount === "2 remaining", `Expected 2 rent invoices remaining, got ${overviewState.rentCount}.`);
  assert(
    overviewState.utilityCount === "2 remaining",
    `Expected 2 utility invoices remaining, got ${overviewState.utilityCount}.`
  );
  assert(
    overviewState.securityDepositCount === "2 remaining",
    `Expected 2 security deposit invoices remaining, got ${overviewState.securityDepositCount}.`
  );
  assert(/^\d+%$/.test(overviewState.healthScore || ""), `Expected health score percentage, got ${overviewState.healthScore}.`);
  assert(overviewState.healthText.includes("Tenant email missing"), "Health checks should flag missing tenant emails.");
  assert(overviewState.actionText.includes("Create rent invoices"), "Action list should include rent billing work.");
  assert(overviewState.overdueText.includes("No overdue open balances"), "Overdue list should start clear.");
  assert(overviewState.communicationText.includes("No open invoice messages"), "Communication queue should start empty.");
  assert(
    Math.abs(overviewState.settingsWidth * 2 + 2 - overviewState.navWidth) <= 2,
    `Expected Settings to span two columns on mobile, got ${overviewState.settingsWidth} of ${overviewState.navWidth}.`
  );

  await page.click('#billingHealthList [data-open-view="tenants"]');
  const healthTenantActionState = await evaluateLedger(page, async () => ({
    hash: window.location.hash,
    tenantsActive: document.getElementById("view-tenants")?.classList.contains("is-active"),
  }));
  assert(
    healthTenantActionState.hash === "#tenants" && healthTenantActionState.tenantsActive,
    `Billing health tenant action should open Tenants, got hash ${healthTenantActionState.hash}.`
  );
  await page.click('[data-view="overview"]');
  await page.waitForFunction(() => document.getElementById("view-overview")?.classList.contains("is-active"));

  const longPdfState = await evaluateLedger(page, async ({ rentPeriod }) => {
    const lineItems = Array.from({ length: 46 }, (_, index) => ({
      type: index % 2 ? "Fee" : "Rent",
      description: `Long invoice line ${index + 1} with enough descriptive text to exercise wrapping and page breaks.`,
      amount: 25 + index,
    }));
    const blob = window.__rentLedgerTest.createInvoicePdfBlob({
      id: "long-pdf-test",
      tenantId: "andrew",
      invoiceType: "rent",
      invoiceNumber: "RNT-2099-01-9998",
      issueDate: "2026-07-01",
      dueDate: "2026-07-01",
      billingPeriod: rentPeriod,
      lineItems,
      previousBalance: 0,
      credits: 0,
      payments: [],
      paymentInstructions: "Pay test.",
      notes: "Long PDF pagination test note.",
      status: "open",
    });
    const text = await blob.text();
    const pageCount = (text.match(/\/Type \/Page\b/g) || []).length;
    return {
      blobType: blob.type,
      pageCount,
      hasMatchingCount: text.includes(`/Count ${pageCount}`),
      hasXref: text.includes("xref"),
    };
  }, { rentPeriod: expectedRentPeriod });
  assert(longPdfState.blobType === "application/pdf", `Expected PDF blob type, got ${longPdfState.blobType}.`);
  assert(longPdfState.pageCount >= 2, `Expected long invoice PDF to paginate, got ${longPdfState.pageCount} page.`);
  assert(longPdfState.hasMatchingCount, "PDF page tree count should match generated pages.");
  assert(longPdfState.hasXref, "Generated PDF must include a cross-reference table.");

  await page.click('[data-view="rent"]');

  const rentState = await evaluateLedger(page, async () => {
    const utility = document.getElementById("utilityCalculator");
    const preview = document.querySelector(".preview-panel");
    return {
      splashVersion: document.getElementById("splashVersion")?.textContent?.trim(),
      invoiceStatus: document.getElementById("invoiceStatus")?.textContent?.trim(),
      saveState: document.getElementById("saveState")?.textContent?.trim(),
      startNewExists: Boolean(document.getElementById("newInvoice")),
      markPaidExists: Boolean(document.getElementById("markPaid")),
      rentPanelHidden: document.getElementById("rentBatchPanel")?.hidden,
      rentRows: document.querySelectorAll("#rentBatchList .cycle-row").length,
      createAllRentLabel: document.getElementById("createAllRentInvoices")?.textContent?.trim(),
      advancedOpen: document.getElementById("advancedCharges")?.open,
      previewButtonDisplay: getComputedStyle(document.getElementById("togglePreview")).display,
      previewDisplay: preview ? getComputedStyle(preview).display : "",
      invoiceNumber: document.getElementById("invoiceNumber")?.value,
      billingPeriod: document.getElementById("billingPeriod")?.value,
      utilityHidden: utility?.hidden,
      utilityDisplay: utility ? getComputedStyle(utility).display : "",
      applyRentHidden: document.getElementById("applyRentCharge")?.hidden,
      invoiceButtons: [...document.querySelectorAll("#invoiceForm > .button-row button")].map((button) =>
        button.textContent.trim()
      ),
      lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
      lineAmounts: [...document.querySelectorAll("[data-line-amount]")].map((input) => input.value),
      scrollWidth: document.documentElement.scrollWidth,
      width: window.innerWidth,
    };
  });

  assert(rentState.splashVersion === appVersion, `Expected splash version ${appVersion}, got ${rentState.splashVersion}.`);
  assert(rentState.invoiceStatus === "Draft", `Expected Draft status, got ${rentState.invoiceStatus}.`);
  assert(rentState.saveState === "Draft", `Expected Draft save-state, got ${rentState.saveState}.`);
  assert(!rentState.startNewExists, "Start new should not appear in the invoice editor.");
  assert(!rentState.markPaidExists, "Mark paid should not appear in the invoice editor header.");
  assert(rentState.rentPanelHidden === false, "Rent tab must show the rent cycle panel.");
  assert(rentState.rentRows === 2, `Expected 2 rent cycle rows, got ${rentState.rentRows}.`);
  assert(
    rentState.createAllRentLabel === "Create all rent invoices",
    `Unexpected rent batch button: ${rentState.createAllRentLabel}.`
  );
  assert(rentState.advancedOpen === false, "Advanced charge editor should be closed by default.");
  assert(rentState.previewButtonDisplay !== "none", "Mobile Preview button should be visible.");
  assert(rentState.previewDisplay === "none", `Mobile preview should be hidden by default, got ${rentState.previewDisplay}.`);
  assert(
    expectedRentInvoiceNumber.test(rentState.invoiceNumber || ""),
    `Expected rent invoice number to match ${expectedRentInvoiceNumber}, got ${rentState.invoiceNumber}.`
  );
  assert(rentState.billingPeriod === expectedRentPeriod, `Expected rent period ${expectedRentPeriod}, got ${rentState.billingPeriod}.`);
  assert(rentState.utilityHidden && rentState.utilityDisplay === "none", "Rent tab must hide the utility calculator.");
  assert(!rentState.applyRentHidden, "Rent Apply charge button should be available inside Edit charges.");
  assert(
    rentState.invoiceButtons.join("|") === "Save|Print|Preview",
    `Expected Save|Print|Preview, got ${rentState.invoiceButtons.join("|")}.`
  );
  assert(rentState.lineTypes.join("|") === "Rent", `Expected one Rent line, got ${rentState.lineTypes.join("|")}.`);
  assert(rentState.lineAmounts[0] === "850", `Expected rent amount 850, got ${rentState.lineAmounts[0]}.`);
  assert(rentState.scrollWidth <= rentState.width + 1, `Mobile overflow: ${rentState.scrollWidth} > ${rentState.width}.`);

  await page.click("#togglePreview");
  const previewVisible = await evaluateLedger(page, async () => ({
    display: getComputedStyle(document.querySelector(".preview-panel")).display,
    label: document.getElementById("togglePreview")?.textContent?.trim(),
  }));
  assert(previewVisible.display !== "none", "Preview button should show the mobile preview panel.");
  assert(previewVisible.label === "Hide preview", `Expected Hide preview label, got ${previewVisible.label}.`);
  await page.click("#togglePreview");

  await page.locator("#advancedCharges").evaluate((details) => {
    details.open = true;
  });
  await page.click('[data-remove-line="0"]');
  const emptyText = await page.locator("#lineItems").textContent();
  assert(emptyText.includes("Apply the rent charge"), `Unexpected empty rent message: ${emptyText}.`);

  await page.click("#applyRentCharge");
  const appliedRent = await evaluateLedger(page, async () => ({
    lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
    lineAmounts: [...document.querySelectorAll("[data-line-amount]")].map((input) => input.value),
    total: document.getElementById("totalDue")?.textContent?.trim(),
  }));
  assert(appliedRent.lineTypes.join("|") === "Rent", "Apply charge should restore the Rent line.");
  assert(appliedRent.lineAmounts[0] === "850", `Apply charge restored wrong rent amount: ${appliedRent.lineAmounts[0]}.`);
  assert(appliedRent.total === "$850.00", `Expected $850.00 total, got ${appliedRent.total}.`);

  const dialogMessages = [];
  let nextDialogAction = "accept";
  page.on("dialog", async (dialog) => {
    dialogMessages.push(dialog.message());
    if (nextDialogAction === "dismiss") {
      nextDialogAction = "accept";
      await dialog.dismiss();
      return;
    }
    await dialog.accept();
  });
  await evaluateLedger(page, async () => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient() {
            return {
              callback: () => {},
              requestAccessToken() {
                this.callback({ error: "test_error" });
              },
            };
          },
        },
      },
    };
  });
  await page.click("#createAllRentInvoices");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices?.filter((invoice) => invoice.invoiceType === "rent").length === 2;
  });
  await page.waitForFunction(() => document.getElementById("saveState")?.textContent?.trim() === "Saved locally");
  const rentBatchState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const rentInvoices = (state.invoices || []).filter((invoice) => invoice.invoiceType === "rent");
    return {
      hash: window.location.hash,
      rows: [...document.querySelectorAll("#rentBatchList .cycle-row")].map((row) => row.textContent.trim()),
      invoiceNumbers: rentInvoices.map((invoice) => invoice.invoiceNumber),
      driveStatus: document.getElementById("driveStatus")?.textContent?.trim(),
      saveState: document.getElementById("saveState")?.textContent?.trim(),
    };
  });
  assert(rentBatchState.hash === "#rent", `Rent batch should stay on the rent workflow, got ${rentBatchState.hash}.`);
  assert(rentBatchState.rows.every((row) => row.includes("Open")), `Rent rows should show Open after batch create.`);
  assert(
    rentBatchState.invoiceNumbers.every((number) => expectedRentInvoiceNumber.test(number)),
    `Batch rent invoice numbers did not match ${expectedRentInvoiceNumber}: ${rentBatchState.invoiceNumbers.join(", ")}.`
  );
  assert(rentBatchState.saveState === "Saved locally", `Expected saved-local state after mocked Drive failure, got ${rentBatchState.saveState}.`);

  const driveSavedInvoiceId = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const invoice = (state.invoices || []).find((item) => item.invoiceType === "rent" && item.tenantId === "andrew");
    invoice.drivePdfFileId = "drive-pdf-123";
    invoice.drivePdfFileName = `${invoice.invoiceNumber}-Andrew-Buckwalter.pdf`;
    invoice.driveSavedAt = "2026-07-01T13:00:00.000Z";
    invoice.driveModifiedTime = "2026-07-01T13:00:00.000Z";
    await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
    return invoice.id;
  });
  await reloadTestPage(page, { waitUntil: "networkidle" });
  await page.click('[data-view="invoices"]');
  await page.click(`#invoiceHistory [data-load-invoice="${driveSavedInvoiceId}"]`);
  const driveSavedLabelState = await evaluateLedger(page, async () => ({
    saveState: document.getElementById("saveState")?.textContent?.trim(),
    invoiceStatus: document.getElementById("invoiceStatus")?.textContent?.trim(),
    invoiceType: document.getElementById("invoiceType")?.value,
  }));
  assert(
    driveSavedLabelState.saveState === "Saved to Drive" && driveSavedLabelState.invoiceStatus === "Saved to Drive",
    `Expected reopened Drive-saved invoice to show Saved to Drive, got ${driveSavedLabelState.invoiceStatus}/${driveSavedLabelState.saveState}.`
  );
  assert(driveSavedLabelState.invoiceType === "rent", `Expected reopened Drive-saved rent invoice, got ${driveSavedLabelState.invoiceType}.`);

  await evaluateLedger(page, async () => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient() {
            return {
              callback: () => {},
              requestAccessToken() {
                this.callback({ error: "test_error" });
              },
            };
          },
        },
      },
    };

    const notes = document.getElementById("invoiceNotes");
    notes.value = "Edited after Drive save";
    notes.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("invoiceForm").requestSubmit();
  });
  await page.waitForFunction(
    (invoiceId) => {
      const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
      const invoice = (state.invoices || []).find((item) => item.id === invoiceId);
      return invoice?.notes === "Edited after Drive save" && document.getElementById("saveState")?.textContent?.trim() === "Saved locally";
    },
    driveSavedInvoiceId
  );
  const editedDriveState = await evaluateLedger(page, async (invoiceId) => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const invoice = (state.invoices || []).find((item) => item.id === invoiceId);
    return {
      drivePdfFileId: invoice?.drivePdfFileId || "",
      driveSavedAt: invoice?.driveSavedAt || "",
      invoiceStatus: document.getElementById("invoiceStatus")?.textContent?.trim(),
      saveState: document.getElementById("saveState")?.textContent?.trim(),
    };
  }, driveSavedInvoiceId);
  assert(!editedDriveState.drivePdfFileId, "Edited invoice should clear stale Drive PDF metadata before an immediate save.");
  assert(!editedDriveState.driveSavedAt, "Edited invoice should clear stale Drive saved timestamp before an immediate save.");
  assert(
    editedDriveState.invoiceStatus === "Saved locally" && editedDriveState.saveState === "Saved locally",
    `Expected edited Drive invoice to show Saved locally after mocked Drive failure, got ${editedDriveState.invoiceStatus}/${editedDriveState.saveState}.`
  );

  await page.click('[data-view="utility"]');
  await page.waitForFunction(
    () => window.location.hash === "#utility" && document.getElementById("invoiceType")?.value === "utility"
  );
  await page.waitForTimeout(100);
  const utilityState = await evaluateLedger(page, async () => {
    const utility = document.getElementById("utilityCalculator");
    return {
      invoiceType: document.getElementById("invoiceType")?.value,
      invoiceNumber: document.getElementById("invoiceNumber")?.value,
      billingPeriod: document.getElementById("billingPeriod")?.value,
      utilityPanelHidden: document.getElementById("utilityBatchPanel")?.hidden,
      utilityRows: document.querySelectorAll("#utilityAllocationList .cycle-row").length,
      utilityHidden: utility?.hidden,
      utilityDisplay: utility ? getComputedStyle(utility).display : "",
      applyRentHidden: document.getElementById("applyRentCharge")?.hidden,
      applyRentDisplay: getComputedStyle(document.getElementById("applyRentCharge")).display,
      batchButton: document.getElementById("createAllUtilityInvoices")?.textContent?.trim(),
      oldBatchButtonExists: Boolean(document.getElementById("batchUtilityInvoices")),
      batchSummary: document.getElementById("utilityBatchSummary")?.textContent?.trim(),
    };
  });
  assert(utilityState.invoiceType === "utility", `Expected utility invoice, got ${utilityState.invoiceType}.`);
  assert(
    expectedUtilityInvoiceNumber.test(utilityState.invoiceNumber || ""),
    `Expected utility invoice number to match ${expectedUtilityInvoiceNumber}, got ${utilityState.invoiceNumber}.`
  );
  assert(
    utilityState.billingPeriod === expectedUtilityPeriod,
    `Expected utility period ${expectedUtilityPeriod}, got ${utilityState.billingPeriod}.`
  );
  assert(utilityState.utilityPanelHidden === false, "Utility tab must show the utility cycle panel.");
  assert(utilityState.utilityRows === 2, `Expected 2 utility allocation rows, got ${utilityState.utilityRows}.`);
  assert(!utilityState.utilityHidden && utilityState.utilityDisplay !== "none", "Utility tab must show the utility calculator.");
  assert(utilityState.applyRentHidden && utilityState.applyRentDisplay === "none", "Rent Apply charge should hide on Utility tab.");
  assert(!utilityState.oldBatchButtonExists, "Old editor-level utility batch button should be removed.");
  assert(utilityState.batchButton === "Create all utilities", `Expected utility batch button, got ${utilityState.batchButton}.`);
  assert(utilityState.batchSummary.includes("2 utility-billable tenants"), `Unexpected batch summary: ${utilityState.batchSummary}.`);

  await evaluateLedger(page, async () => {
    const input = document.getElementById("cycleUtilityElectric");
    input.value = "12.50";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.waitForTimeout(100);
  const cycleDecimalInput = await page.locator("#cycleUtilityElectric").inputValue();
  assert(cycleDecimalInput === "12.50", `Cycle utility input should not be normalized while typing, got ${cycleDecimalInput}.`);

  await evaluateLedger(page, async () => {
    const values = {
      cycleUtilityTotalUnits: "3",
      cycleUtilityElectric: "120",
      cycleUtilityWaterSewer: "60",
      cycleUtilityGas: "30",
    };
    for (const [id, value] of Object.entries(values)) {
      const input = document.getElementById(id);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await page.waitForFunction(
    () =>
      document.getElementById("cycleUtilityTotalUnits")?.value === "3" &&
      document.getElementById("cycleUtilityElectric")?.value === "120" &&
      document.getElementById("cycleUtilityWaterSewer")?.value === "60" &&
      document.getElementById("cycleUtilityGas")?.value === "30"
  );
  await page.selectOption("#tenantSelect", "brenda");
  const utilityTenantSwitch = await evaluateLedger(page, async () => ({
    tenantId: document.getElementById("tenantSelect")?.value,
    tenantUnits: document.getElementById("utilityTenantUnits")?.value,
    totalUnits: document.getElementById("utilityTotalUnits")?.value,
    electric: document.getElementById("utilityElectric")?.value,
    waterSewer: document.getElementById("utilityWaterSewer")?.value,
    gas: document.getElementById("utilityGas")?.value,
    cycleTotalUnits: document.getElementById("cycleUtilityTotalUnits")?.value,
    cycleElectric: document.getElementById("cycleUtilityElectric")?.value,
    cycleWaterSewer: document.getElementById("cycleUtilityWaterSewer")?.value,
    cycleGas: document.getElementById("cycleUtilityGas")?.value,
  }));
  assert(utilityTenantSwitch.tenantId === "brenda", `Expected selected utility tenant brenda, got ${utilityTenantSwitch.tenantId}.`);
  assert(utilityTenantSwitch.tenantUnits === "2", `Expected Brenda utility units 2, got ${utilityTenantSwitch.tenantUnits}.`);
  assert(utilityTenantSwitch.totalUnits === "3", `Expected total utility units to persist, got ${utilityTenantSwitch.totalUnits}.`);
  assert(utilityTenantSwitch.electric === "120", `Expected electric total to persist, got ${utilityTenantSwitch.electric}.`);
  assert(utilityTenantSwitch.waterSewer === "60", `Expected water/sewer total to persist, got ${utilityTenantSwitch.waterSewer}.`);
  assert(utilityTenantSwitch.gas === "30", `Expected gas total to persist, got ${utilityTenantSwitch.gas}.`);
  assert(utilityTenantSwitch.cycleTotalUnits === "3", `Expected cycle utility units to persist, got ${utilityTenantSwitch.cycleTotalUnits}.`);
  assert(utilityTenantSwitch.cycleElectric === "120", `Expected cycle electric to persist, got ${utilityTenantSwitch.cycleElectric}.`);
  assert(
    utilityTenantSwitch.cycleWaterSewer === "60",
    `Expected cycle water/sewer to persist, got ${utilityTenantSwitch.cycleWaterSewer}.`
  );
  assert(utilityTenantSwitch.cycleGas === "30", `Expected cycle gas to persist, got ${utilityTenantSwitch.cycleGas}.`);

  await page.click("#createAllUtilityInvoices");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices?.filter((invoice) => invoice.invoiceType === "utility").length === 2;
  });
  await page.waitForFunction(
    () => document.getElementById("driveStatus")?.textContent?.trim() === "Google Drive confirmation was cancelled or expired."
  );
  const batchState = await evaluateLedger(page, async () => ({
    hash: window.location.hash,
    rows: [...document.querySelectorAll("#utilityAllocationList .cycle-row")].map((row) => row.textContent.trim()),
    invoiceNumbers: (JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [])
      .filter((invoice) => invoice.invoiceType === "utility")
      .map((invoice) => invoice.invoiceNumber),
    driveStatus: document.getElementById("driveStatus")?.textContent?.trim(),
    buttons: [...document.querySelectorAll("#utilityAllocationList [data-toggle-paid-invoice]")].map((button) =>
      button.textContent.trim()
    ),
  }));
  assert(batchState.hash === "#utility", `Utility batch should stay on the utility workflow, got ${batchState.hash}.`);
  assert(batchState.rows.length === 2, `Expected 2 generated utility rows, got ${batchState.rows.length}.`);
  assert(batchState.rows.every((row) => row.includes("Open")), `Utility rows should show Open after batch create.`);
  assert(
    batchState.invoiceNumbers.every((number) => expectedUtilityInvoiceNumber.test(number)),
    `Batch utility invoice numbers did not match ${expectedUtilityInvoiceNumber}: ${batchState.invoiceNumbers.join(", ")}.`
  );
  assert(batchState.buttons.every((label) => label === "Mark paid"), `Expected Mark paid buttons, got ${batchState.buttons.join("|")}.`);
  assert(
    batchState.driveStatus === "Google Drive confirmation was cancelled or expired.",
    `Unexpected batch Drive status: ${batchState.driveStatus}.`
  );

  await page.click("#utilityAllocationList [data-toggle-paid-invoice]");
  await page.waitForFunction(() => document.getElementById("paymentDialog")?.hidden === false);
  const paymentDialogState = await evaluateLedger(page, async () => ({
    copy: document.getElementById("paymentDialogCopy")?.textContent?.trim(),
    buttons: [...document.querySelectorAll("#paymentDialog .button-row button")].map((button) =>
      button.textContent.trim()
    ),
    partialHidden: document.getElementById("partialPaymentFields")?.hidden,
  }));
  assert(paymentDialogState.copy.includes("Balance due"), `Unexpected payment dialog copy: ${paymentDialogState.copy}.`);
  assert(
    paymentDialogState.buttons.join("|") === "Full|Partial|Cancel",
    `Unexpected payment dialog buttons: ${paymentDialogState.buttons.join("|")}.`
  );
  assert(paymentDialogState.partialHidden === true, "Partial payment amount should be hidden before Partial is selected.");
  await page.click("#paymentFull");
  const paidState = await evaluateLedger(page, async () => ({
    firstCardText: document.querySelector("#utilityAllocationList .cycle-row")?.textContent.trim(),
    firstToggle: document.querySelector("#utilityAllocationList [data-toggle-paid-invoice]")?.textContent.trim(),
  }));
  assert(paidState.firstCardText.includes("Paid"), `Expected first invoice card to show Paid: ${paidState.firstCardText}.`);
  assert(paidState.firstToggle === "Reopen", `Expected Reopen after marking paid, got ${paidState.firstToggle}.`);

  await page.click('[data-view="security"]');
  await page.waitForFunction(
    () => window.location.hash === "#security" && document.getElementById("invoiceType")?.value === "security"
  );
  const securityState = await evaluateLedger(page, async () => {
    const utility = document.getElementById("utilityCalculator");
    return {
      invoiceType: document.getElementById("invoiceType")?.value,
      invoiceNumber: document.getElementById("invoiceNumber")?.value,
      billingPeriod: document.getElementById("billingPeriod")?.value,
      securityPanelHidden: document.getElementById("securityDepositBatchPanel")?.hidden,
      securityRows: document.querySelectorAll("#securityDepositBatchList .cycle-row").length,
      utilityHidden: utility?.hidden,
      utilityDisplay: utility ? getComputedStyle(utility).display : "",
      lineTypes: [...document.querySelectorAll("[data-line-type]")].map((input) => input.value),
      lineAmounts: [...document.querySelectorAll("[data-line-amount]")].map((input) => input.value),
      batchButton: document.getElementById("createAllSecurityDepositInvoices")?.textContent?.trim(),
    };
  });
  assert(securityState.invoiceType === "security", `Expected security invoice, got ${securityState.invoiceType}.`);
  assert(
    expectedDepositInvoiceNumber.test(securityState.invoiceNumber || ""),
    `Expected deposit invoice number to match ${expectedDepositInvoiceNumber}, got ${securityState.invoiceNumber}.`
  );
  assert(
    securityState.billingPeriod === expectedRentPeriod,
    `Expected deposit period ${expectedRentPeriod}, got ${securityState.billingPeriod}.`
  );
  assert(securityState.securityPanelHidden === false, "Security tab must show the security deposit cycle panel.");
  assert(securityState.securityRows === 2, `Expected 2 security deposit rows, got ${securityState.securityRows}.`);
  assert(securityState.utilityHidden && securityState.utilityDisplay === "none", "Security tab must hide the utility calculator.");
  assert(
    securityState.lineTypes.join("|") === "Security Deposit",
    `Expected one Security Deposit line, got ${securityState.lineTypes.join("|")}.`
  );
  assert(securityState.lineAmounts[0] === "350", `Expected deposit amount 350, got ${securityState.lineAmounts[0]}.`);
  assert(
    securityState.batchButton === "Create all security deposits",
    `Expected security deposit batch button, got ${securityState.batchButton}.`
  );

  await page.click("#createAllSecurityDepositInvoices");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices?.filter((invoice) => invoice.invoiceType === "security").length === 2;
  });
  const securityBatchState = await evaluateLedger(page, async () => ({
    hash: window.location.hash,
    rows: [...document.querySelectorAll("#securityDepositBatchList .cycle-row")].map((row) => row.textContent.trim()),
    invoiceNumbers: (JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || [])
      .filter((invoice) => invoice.invoiceType === "security")
      .map((invoice) => invoice.invoiceNumber),
    buttons: [...document.querySelectorAll("#securityDepositBatchList [data-toggle-paid-invoice]")].map((button) =>
      button.textContent.trim()
    ),
  }));
  assert(securityBatchState.hash === "#security", `Security batch should stay on the security workflow, got ${securityBatchState.hash}.`);
  assert(securityBatchState.rows.length === 2, `Expected 2 generated security rows, got ${securityBatchState.rows.length}.`);
  assert(securityBatchState.rows.every((row) => row.includes("Open")), `Security rows should show Open after batch create.`);
  assert(
    securityBatchState.invoiceNumbers.every((number) => expectedDepositInvoiceNumber.test(number)),
    `Batch deposit invoice numbers did not match ${expectedDepositInvoiceNumber}: ${securityBatchState.invoiceNumbers.join(", ")}.`
  );
  assert(
    securityBatchState.buttons.every((label) => label === "Mark paid"),
    `Expected Mark paid buttons, got ${securityBatchState.buttons.join("|")}.`
  );

  await page.fill("#credits", "200");
  await page.click("#saveInvoice");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const invoice = (state.invoices || []).find((item) => item.invoiceType === "security" && item.tenantId === "andrew");
    return invoice?.credits === 200;
  });
  const creditedSecurityState = await evaluateLedger(page, async () => ({
    firstCardText: document.querySelector("#securityDepositBatchList .cycle-row")?.textContent.trim(),
    firstCardAmount: document.querySelector("#securityDepositBatchList .cycle-row > strong")?.textContent.trim(),
  }));
  assert(
    creditedSecurityState.firstCardText.includes("credits $200.00 applied"),
    `Expected credited security row to mention applied credit: ${creditedSecurityState.firstCardText}.`
  );
  assert(
    creditedSecurityState.firstCardAmount === "$150.00",
    `Expected credited security row balance $150.00, got ${creditedSecurityState.firstCardAmount}.`
  );

  await page.click("#securityDepositBatchList [data-toggle-paid-invoice]");
  await page.waitForFunction(() => document.getElementById("paymentDialog")?.hidden === false);
  const creditedPaymentDialog = await evaluateLedger(page, async () => document.getElementById("paymentDialogCopy")?.textContent?.trim());
  assert(
    creditedPaymentDialog.includes("Charges total $350.00.") &&
      creditedPaymentDialog.includes("credits $200.00 already applied.") &&
      creditedPaymentDialog.includes("Balance due is $150.00."),
    `Expected payment dialog to explain credited balance, got: ${creditedPaymentDialog}.`
  );
  await page.click("#paymentPartial");
  await page.fill("#partialPaymentAmount", "200");
  await page.click("#paymentPartialSave");
  const overpaymentToast = await page.locator("#toast").textContent();
  assert(
    overpaymentToast.includes("Payment cannot exceed the current balance due of $150.00"),
    `Expected overpayment toast to reference the $150.00 balance, got: ${overpaymentToast}.`
  );
  await page.fill("#partialPaymentAmount", "100");
  await page.click("#paymentPartialSave");
  const partialState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const invoice = (state.invoices || []).find((item) => item.invoiceType === "security" && item.tenantId === "andrew");
    return {
      firstCardText: document.querySelector("#securityDepositBatchList .cycle-row")?.textContent.trim(),
      firstToggle: document.querySelector("#securityDepositBatchList [data-toggle-paid-invoice]")?.textContent.trim(),
      status: invoice?.status,
      paymentTotal: (invoice?.payments || []).reduce((total, payment) => total + Number(payment.amount || 0), 0),
      remainingTotal:
        (invoice?.lineItems || []).reduce((total, item) => total + Number(item.amount || 0), 0) -
        Number(invoice?.credits || 0) -
        (invoice?.payments || []).reduce((total, payment) => total + Number(payment.amount || 0), 0),
    };
  });
  assert(
    partialState.firstCardText.includes("Partially paid"),
    `Expected first security invoice to show Partially paid: ${partialState.firstCardText}.`
  );
  assert(partialState.firstToggle === "Mark paid", `Expected Mark paid after partial payment, got ${partialState.firstToggle}.`);
  assert(partialState.status === "partial", `Expected stored partial status, got ${partialState.status}.`);
  assert(partialState.paymentTotal === 100, `Expected stored payment total 100, got ${partialState.paymentTotal}.`);
  assert(partialState.remainingTotal === 50, `Expected remaining balance 50, got ${partialState.remainingTotal}.`);

  await page.click("#securityDepositBatchList [data-toggle-paid-invoice]");
  await page.waitForFunction(() => document.getElementById("paymentDialog")?.hidden === false);
  await page.click("#paymentFull");
  const fullAfterPartialState = await evaluateLedger(page, async () => ({
    firstCardText: document.querySelector("#securityDepositBatchList .cycle-row")?.textContent.trim(),
    firstToggle: document.querySelector("#securityDepositBatchList [data-toggle-paid-invoice]")?.textContent.trim(),
  }));
  assert(
    fullAfterPartialState.firstCardText.includes("Paid"),
    `Expected first security invoice to show Paid after full payment: ${fullAfterPartialState.firstCardText}.`
  );
  assert(fullAfterPartialState.firstToggle === "Reopen", `Expected Reopen after full payment, got ${fullAfterPartialState.firstToggle}.`);

  const historicalDepositFixture = makeSmokeState({
    invoices: [
      makeSmokeInvoice({
        id: "fixture-rent-andrew",
        tenantId: "andrew",
        invoiceType: "rent",
        invoiceNumber: "RNT-2099-01-0001",
        billingPeriod: expectedRentPeriod,
        amount: 850,
      }),
      makeSmokeInvoice({
        id: "fixture-rent-brenda",
        tenantId: "brenda",
        invoiceType: "rent",
        invoiceNumber: "RNT-2099-01-0002",
        billingPeriod: expectedRentPeriod,
        amount: 900,
      }),
      makeSmokeInvoice({
        id: "fixture-utility-andrew",
        tenantId: "andrew",
        invoiceType: "utility",
        invoiceNumber: "UTL-2099-01-0001",
        billingPeriod: expectedUtilityPeriod,
        amount: 70,
        status: "paid",
        payments: [
          {
            id: "fixture-utility-full-payment",
            date: "2026-07-10",
            amount: 70,
            method: "Full payment",
          },
        ],
      }),
      makeSmokeInvoice({
        id: "fixture-utility-brenda",
        tenantId: "brenda",
        invoiceType: "utility",
        invoiceNumber: "UTL-2099-01-0002",
        billingPeriod: expectedUtilityPeriod,
        amount: 140,
      }),
      makeSmokeInvoice({
        id: "fixture-deposit-andrew",
        tenantId: "andrew",
        invoiceType: "security",
        invoiceNumber: "DEP-2099-01-0001",
        billingPeriod: expectedUtilityPeriod,
        amount: 350,
        status: "paid",
        issueDate: "2026-06-15",
        credits: 200,
        payments: [
          {
            id: "fixture-deposit-full-payment",
            date: "2026-07-10",
            amount: 150,
            method: "Full payment",
          },
        ],
      }),
      makeSmokeInvoice({
        id: "fixture-deposit-brenda",
        tenantId: "brenda",
        invoiceType: "security",
        invoiceNumber: "DEP-2099-01-0002",
        billingPeriod: expectedUtilityPeriod,
        amount: 900,
        status: "partial",
        issueDate: "2026-06-15",
        payments: [
          {
            id: "prior-deposit-partial-payment",
            date: "2026-07-10",
            amount: 200,
            method: "Partial payment",
          },
        ],
      }),
      makeSmokeInvoice({
        id: "legacy-duplicate-deposit",
        tenantId: "andrew",
        invoiceType: "security",
        invoiceNumber: "DEP-2000-01-0001",
        billingPeriod: historicalPeriod,
        amount: 350,
        issueDate: "2000-01-15",
        dueDate: "2000-02-01",
        updatedAt: "2000-01-15T12:00:00.000Z",
      }),
    ],
  });
  await evaluateLedger(page, async (state) => {
    await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
    window.location.hash = "#overview";
  }, historicalDepositFixture);
  await reloadTestPage(page, { waitUntil: "networkidle" });
  try {
    await page.waitForFunction(
      ({ cycleCount, completeCopy }) =>
        document.getElementById("securityDepositWorkflowCount")?.textContent?.trim() === "0 remaining" &&
        document.getElementById("invoiceWorkflowCount")?.textContent?.trim() === cycleCount &&
        (document.getElementById("cycleMissingSecurityDeposits")?.textContent || "").includes(completeCopy),
      { cycleCount: "4 saved this cycle", completeCopy: "one-time security deposit invoice" },
      { timeout: 5000 }
    );
  } catch (error) {
    failures.push(
      `Historical deposit state did not render after reload: ${error.message}. Page errors: ${
        pageErrors.length ? pageErrors.join(" | ") : "none captured"
      }.`
    );
  }

  const historicalDepositOverview = await evaluateLedger(page, async () => ({
    depositCount: document.getElementById("securityDepositWorkflowCount")?.textContent?.trim(),
    missingText: document.getElementById("cycleMissingSecurityDeposits")?.textContent || "",
    actionText: document.getElementById("billingActionList")?.textContent || "",
    cycleInvoiceCount: document.getElementById("invoiceWorkflowCount")?.textContent?.trim(),
    cycleDepositCards: [...document.querySelectorAll("#overviewInvoiceList .invoice-card")].filter((card) =>
      card.textContent.includes("Security Deposit Invoice")
    ).length,
  }));
  assert(
    historicalDepositOverview.depositCount === "0 remaining",
    `Prior-period paid and partial deposit invoices should leave 0 remaining, got ${historicalDepositOverview.depositCount}.`
  );
  assert(
    historicalDepositOverview.missingText.includes("one-time security deposit invoice"),
    `Expected historical issuance completion copy, got: ${historicalDepositOverview.missingText}.`
  );
  assert(
    !historicalDepositOverview.actionText.includes("Create security deposit invoices"),
    "Prior-period deposit invoices should remove the create-deposit next action."
  );
  assert(
    historicalDepositOverview.cycleInvoiceCount === "4 saved this cycle" &&
      historicalDepositOverview.cycleDepositCards === 0,
    `Prior-period deposits must stay out of Cycle Invoices, got ${historicalDepositOverview.cycleInvoiceCount} and ${historicalDepositOverview.cycleDepositCards} deposit cards.`
  );

  await page.click('[data-view="security"]');
  const historicalDepositWorkflow = await evaluateLedger(page, async () => ({
    copy: document.getElementById("securityDepositBatchCopy")?.textContent?.trim(),
    rows: [...document.querySelectorAll("#securityDepositBatchList .cycle-row")].map((row) => row.textContent.trim()),
    batchDisabled: document.getElementById("createAllSecurityDepositInvoices")?.disabled,
    createButtons: document.querySelectorAll("#securityDepositBatchList [data-create-security-deposit-invoice]").length,
  }));
  assert(
    historicalDepositWorkflow.copy.includes("one-time security deposit invoice") &&
      historicalDepositWorkflow.copy.includes("Payment status does not create another invoice"),
    `Expected one-time deposit workflow copy, got: ${historicalDepositWorkflow.copy}.`
  );
  assert(
    historicalDepositWorkflow.rows[0]?.includes("Paid") &&
      historicalDepositWorkflow.rows[1]?.includes("Partially paid") &&
      historicalDepositWorkflow.rows.every((row) => row.includes(`issued for ${expectedUtilityPeriod}`)),
    `Expected paid and partial prior-period deposit rows, got: ${historicalDepositWorkflow.rows.join(" | ")}.`
  );
  assert(historicalDepositWorkflow.batchDisabled === true, "Deposit batch creation must disable after historical issuance.");
  assert(historicalDepositWorkflow.createButtons === 0, "Issued tenants must not show another deposit Create button.");

  await page.click("#saveInvoice");
  await page.waitForFunction(() => document.getElementById("toast")?.textContent?.includes("already exists for this tenant"));
  const duplicateDepositState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      count: (state.invoices || []).filter((invoice) => invoice.invoiceType === "security").length,
      selectedNumber: document.getElementById("invoiceNumber")?.value,
    };
  });
  assert(duplicateDepositState.count === 3, `Manual Save must not create a fourth deposit invoice, got ${duplicateDepositState.count}.`);
  assert(
    duplicateDepositState.selectedNumber?.startsWith("DEP-"),
    `Duplicate prevention should open the existing deposit invoice, got ${duplicateDepositState.selectedNumber}.`
  );

  await page.click('[data-view="invoices"]');
  await page.click('#invoiceHistory [data-load-invoice="legacy-duplicate-deposit"]');
  await page.fill("#invoiceNotes", "Edited legacy duplicate without creating another invoice");
  await page.click("#saveInvoice");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const legacyInvoice = (state.invoices || []).find((invoice) => invoice.id === "legacy-duplicate-deposit");
    return legacyInvoice?.notes === "Edited legacy duplicate without creating another invoice";
  });
  const legacyDuplicateEditState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      depositCount: (state.invoices || []).filter((invoice) => invoice.invoiceType === "security").length,
      selectedNumber: document.getElementById("invoiceNumber")?.value,
    };
  });
  assert(
    legacyDuplicateEditState.depositCount === 3 && legacyDuplicateEditState.selectedNumber === "DEP-2000-01-0001",
    `Editing a legacy duplicate should preserve all three records and the selected invoice, got ${legacyDuplicateEditState.depositCount}/${legacyDuplicateEditState.selectedNumber}.`
  );

  const depositRetargetBefore = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    const targetInvoice = (state.invoices || []).find(
      (invoice) => invoice.invoiceType === "security" && invoice.tenantId === "brenda"
    );
    return {
      count: (state.invoices || []).filter((invoice) => invoice.invoiceType === "security").length,
      sourceTenantId: (state.invoices || []).find((invoice) => invoice.id === "legacy-duplicate-deposit")?.tenantId,
      targetInvoiceNumber: targetInvoice?.invoiceNumber,
    };
  });
  await page.selectOption("#tenantSelect", "brenda");
  await page.click("#saveInvoice");
  await page.waitForFunction(
    (targetInvoiceNumber) =>
      document.getElementById("toast")?.textContent?.includes("already exists for this tenant") &&
      document.getElementById("invoiceNumber")?.value === targetInvoiceNumber,
    depositRetargetBefore.targetInvoiceNumber
  );
  const depositRetargetAfter = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      count: (state.invoices || []).filter((invoice) => invoice.invoiceType === "security").length,
      sourceTenantId: (state.invoices || []).find((invoice) => invoice.id === "legacy-duplicate-deposit")?.tenantId,
      openedTenantId: document.getElementById("tenantSelect")?.value,
      openedInvoiceNumber: document.getElementById("invoiceNumber")?.value,
      toast: document.getElementById("toast")?.textContent?.trim(),
    };
  });
  assert(
    depositRetargetBefore.sourceTenantId === "andrew" &&
      depositRetargetAfter.sourceTenantId === "andrew" &&
      depositRetargetAfter.count === depositRetargetBefore.count,
    `Blocked deposit retarget should preserve the source tenant and invoice count, got ${depositRetargetAfter.sourceTenantId}/${depositRetargetAfter.count}.`
  );
  assert(
    depositRetargetAfter.openedTenantId === "brenda" &&
      depositRetargetAfter.openedInvoiceNumber === depositRetargetBefore.targetInvoiceNumber &&
      depositRetargetAfter.toast.includes("already exists for this tenant"),
    `Blocked deposit retarget should open Brenda's existing invoice, got ${depositRetargetAfter.openedTenantId}/${depositRetargetAfter.openedInvoiceNumber}/${depositRetargetAfter.toast}.`
  );

  await page.click('[data-view="invoices"]');
  const paidDepositId = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return (state.invoices || []).find((invoice) => invoice.invoiceType === "security" && invoice.status === "paid")?.id;
  });
  const dialogsBeforeDepositDelete = dialogMessages.length;
  nextDialogAction = "dismiss";
  await page.click(`#invoiceHistory [data-delete-invoice="${paidDepositId}"]`);
  const depositDeleteMessages = dialogMessages.slice(dialogsBeforeDepositDelete);
  assert(
    depositDeleteMessages.some(
      (message) => message.includes("removes one issuance record") && message.includes("may make")
    ),
    `Individual deposit deletion should explain the issuance consequence, got: ${depositDeleteMessages.join(" | ")}.`
  );

  const dialogsBeforePaidCleanup = dialogMessages.length;
  nextDialogAction = "accept";
  await page.click("#clearPaid");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return !(state.invoices || []).some(
      (invoice) => invoice.status === "paid" && invoice.invoiceType !== "security"
    );
  });
  const paidCleanupState = await evaluateLedger(page, async (depositId) => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      depositRetained: (state.invoices || []).some((invoice) => invoice.id === depositId),
      depositCount: (state.invoices || []).filter((invoice) => invoice.invoiceType === "security").length,
      auditMessage: state.auditEvents?.[0]?.message || "",
      toast: document.getElementById("toast")?.textContent?.trim(),
    };
  }, paidDepositId);
  const paidCleanupMessages = dialogMessages.slice(dialogsBeforePaidCleanup);
  assert(
    paidCleanupMessages.some((message) => message.includes("will be retained as one-time issuance records")),
    `Paid cleanup should explain deposit retention, got: ${paidCleanupMessages.join(" | ")}.`
  );
  assert(paidCleanupState.depositRetained, "Bulk paid cleanup must retain the paid security deposit invoice.");
  assert(paidCleanupState.depositCount === 3, `Bulk paid cleanup must retain all deposit records, got ${paidCleanupState.depositCount}.`);
  assert(
    paidCleanupState.auditMessage === "Deleted 1 paid non-deposit invoice; retained 1 paid security deposit invoice",
    `Paid cleanup audit should report exact deleted and retained counts, got: ${paidCleanupState.auditMessage}.`
  );
  assert(
    paidCleanupState.toast.includes("paid security deposit invoice was retained"),
    `Paid cleanup toast should confirm retention, got: ${paidCleanupState.toast}.`
  );

  const invoiceCountBeforeDepositOnlyCleanup = await evaluateLedger(page, async () => {
    return (JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}").invoices || []).length;
  });
  const dialogsBeforeDepositOnlyCleanup = dialogMessages.length;
  await page.click("#clearPaid");
  const depositOnlyCleanupState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      invoiceCount: (state.invoices || []).length,
      toast: document.getElementById("toast")?.textContent?.trim(),
    };
  });
  assert(
    depositOnlyCleanupState.invoiceCount === invoiceCountBeforeDepositOnlyCleanup &&
      dialogMessages.length === dialogsBeforeDepositOnlyCleanup,
    "When all paid records are deposits, bulk cleanup should retain state without opening a confirmation."
  );
  assert(
    depositOnlyCleanupState.toast === "Paid security deposit invoices are retained as one-time issuance records.",
    `Unexpected deposit-only cleanup message: ${depositOnlyCleanupState.toast}.`
  );

  await evaluateLedger(page,
    async ({ rentPeriod, utilityPeriod }) => {
      const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
      const tenantIds = (state.tenants || []).map((tenant) => tenant.id);
      const tenantFor = (index) => tenantIds[index % tenantIds.length] || "andrew";
      const invoices = [];
      for (let index = 0; index < 12; index += 1) {
        const isUtility = index % 3 === 1;
        const isSecurity = index % 3 === 2;
        const prefix = isUtility ? "UTL" : isSecurity ? "DEP" : "RNT";
        const invoiceType = isUtility ? "utility" : isSecurity ? "security" : "rent";
        const lineType = isUtility ? "Utility" : isSecurity ? "Security Deposit" : "Rent";
        invoices.push({
          id: `overview-current-${index}`,
          tenantId: tenantFor(index),
          invoiceType,
          invoiceNumber: `${prefix}-2099-01-${String(index + 1).padStart(4, "0")}`,
          issueDate: "2026-07-01",
          dueDate: "2026-07-01",
          billingPeriod: isUtility ? utilityPeriod : rentPeriod,
          lineItems: [{ type: lineType, description: `${lineType} overview test`, amount: 100 + index }],
          previousBalance: 0,
          credits: 0,
          payments: [],
          status: "open",
          updatedAt: "2026-07-01T12:00:00.000Z",
        });
      }
      invoices.push({
        id: "overview-old-cycle",
        tenantId: tenantFor(0),
        invoiceType: "rent",
        invoiceNumber: "RNT-2099-01-9999",
        issueDate: "2026-05-01",
        dueDate: "2026-05-01",
        billingPeriod: "May 2026",
        lineItems: [{ type: "Rent", description: "Old rent", amount: 999 }],
        previousBalance: 0,
        credits: 0,
        payments: [],
        status: "open",
        updatedAt: "2026-05-01T12:00:00.000Z",
      });
      state.invoices = invoices;
      await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
    },
    { rentPeriod: expectedRentPeriod, utilityPeriod: expectedUtilityPeriod }
  );
  await evaluateLedger(page, async () => {
    window.location.hash = "#overview";
  });
  await reloadTestPage(page, { waitUntil: "networkidle" });
  await page.waitForFunction(() => document.querySelectorAll("#overviewInvoiceList .invoice-card").length === 12);
  const fullOverviewState = await evaluateLedger(page, async () => ({
    savedCount: document.getElementById("invoiceWorkflowCount")?.textContent?.trim(),
    invoiceCards: document.querySelectorAll("#overviewInvoiceList .invoice-card").length,
    overviewText: document.getElementById("overviewInvoiceList")?.textContent || "",
  }));
  assert(
    fullOverviewState.savedCount === "12 saved this cycle",
    `Expected overview to count 12 current-cycle invoices, got ${fullOverviewState.savedCount}.`
  );
  assert(
    fullOverviewState.invoiceCards === 12,
    `Expected overview to render all 12 current-cycle invoices, got ${fullOverviewState.invoiceCards}.`
  );
  assert(
    !fullOverviewState.overviewText.includes("RNT-2099-01-9999"),
    "Overview should not include old-cycle invoices."
  );

  await page.click('[data-view="settings"]');
  const settingsState = await evaluateLedger(page, async () => ({
    buttons: [...document.querySelectorAll(".drive-tools .button-row button")].map((button) => button.textContent.trim()),
    reportButtons: [...document.querySelectorAll(".report-tools .button-row button")].map((button) => button.textContent.trim()),
    lockButtons: [...document.querySelectorAll(".lock-tools .button-row button")].map((button) => button.textContent.trim()),
    driveStatus: document.getElementById("driveStatus")?.textContent?.trim(),
    help: document.querySelector(".drive-tools > .field-help")?.textContent?.trim(),
    auditText: document.getElementById("auditTrailList")?.textContent || "",
    closedPeriodText: document.getElementById("closedPeriodList")?.textContent || "",
    hasSaveConnection: document.body.textContent.includes("Save connection settings"),
  }));
  assert(
    settingsState.buttons.join("|") === "Connect Drive|Download from Drive|Upload to Drive",
    `Unexpected Drive buttons: ${settingsState.buttons.join("|")}.`
  );
  assert(
    settingsState.reportButtons.join("|") === "Invoice CSV|Tenant balances CSV|Audit CSV",
    `Unexpected report buttons: ${settingsState.reportButtons.join("|")}.`
  );
  assert(
    settingsState.lockButtons.join("|") === "Lock current cycle|Unlock current cycle",
    `Unexpected lock buttons: ${settingsState.lockButtons.join("|")}.`
  );
  assert(settingsState.auditText.includes("invoice"), `Expected audit trail to include saved activity, got: ${settingsState.auditText}.`);
  assert(settingsState.closedPeriodText.includes("No billing periods are locked"), "Closed period list should start unlocked.");
  assert(!settingsState.hasSaveConnection, "Removed Save connection settings text should not be present.");
  assert(
    [
      "Not connected. Click Connect Drive.",
      "Google Drive confirmation was cancelled or expired.",
      "Google confirmation needed for saving invoice...",
      "Google confirmation needed for saving security deposit invoices...",
    ].includes(settingsState.driveStatus),
    `Unexpected Drive status: ${settingsState.driveStatus}.`
  );
  assert(settingsState.help.includes("Download replaces this browser's data"), "Drive help must explain Upload and Download.");

  await page.click("#lockCurrentCycle");
  await page.waitForFunction(() => {
    const closedPeriods = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:closed-periods:v1") || "[]");
    return closedPeriods.length >= 2;
  });
  const lockedState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      closedPeriods: state.closedPeriods || [],
      canonicalClosedPeriods: JSON.parse(window.testLedgerStorage.getItem("rent-ledger:closed-periods:v1") || "[]"),
      auditMessages: (state.auditEvents || []).map((event) => event.message),
      lockDisabled: document.getElementById("lockCurrentCycle")?.disabled,
      unlockDisabled: document.getElementById("unlockCurrentCycle")?.disabled,
      closedPeriodText: document.getElementById("closedPeriodList")?.textContent || "",
    };
  });
  assert(lockedState.lockDisabled === true, "Lock current cycle should disable after locking.");
  assert(lockedState.unlockDisabled === false, "Unlock current cycle should enable after locking.");
  assert(
    lockedState.closedPeriods.some((period) => period.label === expectedRentPeriod) &&
      lockedState.closedPeriods.some((period) => period.label === expectedUtilityPeriod),
    `Expected locked rent and utility periods, got ${lockedState.closedPeriods.map((period) => period.label).join(", ")}.`
  );
  assert(
    lockedState.canonicalClosedPeriods.some((period) => period.label === expectedRentPeriod) &&
      lockedState.canonicalClosedPeriods.some((period) => period.label === expectedUtilityPeriod),
    "Lock current cycle should persist the exact rent and utility periods to the canonical lock record."
  );
  assert(
    lockedState.auditMessages.some(
      (message) => message.includes("Locked billing periods") &&
        message.includes(expectedRentPeriod) &&
        message.includes(expectedUtilityPeriod)
    ),
    "Lock audit copy should name the exact rent and utility periods."
  );
  assert(
    lockedState.closedPeriodText.includes(expectedRentPeriod) && lockedState.closedPeriodText.includes(expectedUtilityPeriod),
    `Closed period list should render locked periods, got: ${lockedState.closedPeriodText}.`
  );

  await reloadTestPage(page, { waitUntil: "networkidle" });
  const reloadedLockState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      closedPeriods: state.closedPeriods || [],
      lockDisabled: document.getElementById("lockCurrentCycle")?.disabled,
      unlockDisabled: document.getElementById("unlockCurrentCycle")?.disabled,
    };
  });
  assert(reloadedLockState.closedPeriods.length >= 2, "Current-cycle locks should persist after a reload.");
  assert(
    reloadedLockState.lockDisabled === true && reloadedLockState.unlockDisabled === false,
    "Reloaded current-cycle lock controls should retain their locked state."
  );

  await evaluateLedger(page, async (closedPeriods) => {
    await window.testLedgerStorage.setItem("rent-ledger:closed-periods:v1", JSON.stringify(closedPeriods));
  }, [
    { label: expectedRentPeriod, lockedAt: "2026-07-18T12:00:00.000Z" },
    { label: expectedUtilityPeriod, lockedAt: "2026-07-18T12:00:00.000Z" },
    { label: historicalPeriod, lockedAt: "2000-02-01T00:00:00.000Z" },
  ]);
  await reloadTestPage(page, { waitUntil: "networkidle" });

  const dialogsBeforeUnlockCancel = dialogMessages.length;
  nextDialogAction = "dismiss";
  await page.click("#unlockCurrentCycle");
  await page.waitForTimeout(100);
  const cancelledCurrentUnlock = await evaluateLedger(page, async () =>
    JSON.parse(window.testLedgerStorage.getItem("rent-ledger:closed-periods:v1") || "[]")
  );
  assert(cancelledCurrentUnlock.length >= 3, "Cancelling current-cycle unlock should retain every lock.");
  assert(
    dialogMessages
      .slice(dialogsBeforeUnlockCancel)
      .some((message) => message.includes("Unlock the current-cycle safeguards")),
    "Current-cycle unlock should explain which safeguards will be removed."
  );

  await page.click("#unlockCurrentCycle");
  await page.waitForFunction((period) => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return (state.closedPeriods || []).length === 1 && state.closedPeriods[0]?.label === period;
  }, historicalPeriod);
  const currentUnlockState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      lockDisabled: document.getElementById("lockCurrentCycle")?.disabled,
      unlockDisabled: document.getElementById("unlockCurrentCycle")?.disabled,
      closedPeriodText: document.getElementById("closedPeriodList")?.textContent || "",
      auditMessages: (state.auditEvents || []).map((event) => event.message),
    };
  });
  assert(
    currentUnlockState.lockDisabled === false && currentUnlockState.unlockDisabled === true,
    "Unlock current cycle should leave only historical locks and re-enable Lock current cycle."
  );
  assert(
    currentUnlockState.closedPeriodText.includes(historicalPeriod),
    "Unlock current cycle must not silently remove a historical period lock."
  );
  assert(
    currentUnlockState.auditMessages.some(
      (message) => message.includes("Unlocked billing periods") &&
        message.includes(expectedRentPeriod) &&
        message.includes(expectedUtilityPeriod)
    ),
    "Current-cycle unlock audit copy should name the exact rent and utility periods."
  );

  const historicalUnlockSelector = `[data-unlock-period="${historicalPeriod.toLowerCase()}"]`;
  nextDialogAction = "dismiss";
  await page.click(historicalUnlockSelector);
  await page.waitForTimeout(100);
  const cancelledHistoricalUnlock = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.closedPeriods || [];
  });
  assert(cancelledHistoricalUnlock.length === 1, "Cancelling a historical unlock should keep that period locked.");

  await page.click(historicalUnlockSelector);
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return (state.closedPeriods || []).length === 0;
  });
  assert(
    (await page.locator("#closedPeriodList").textContent()).includes("No billing periods are locked"),
    "Confirming a historical unlock should remove the exact listed period."
  );

  const synchronizedPage = await context.newPage();
  await synchronizedPage.addInitScript((version) => {
    window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ = true;
    sessionStorage.setItem(`rent-ledger:splash-seen:${version}`, "true");
    sessionStorage.setItem(`rent-ledger:refreshed:${version}`, "1");
  }, appVersion);
  await synchronizedPage.route("**/sw.js", (route) => route.abort());
  await openTestPage(synchronizedPage, `${baseUrl}#settings`, { waitUntil: "networkidle" });
  await synchronizedPage.fill("#landlordName", "UNSAVED CROSS-TAB LANDLORD");
  await synchronizedPage.click('[data-view="tenants"]');
  await synchronizedPage.fill("#tenantMemo", "Keep this unsaved tenant edit during lock sync.");
  await synchronizedPage.click('[data-view="rent"]');
  await synchronizedPage.fill("#invoiceNumber", "UNSAVED-CROSS-TAB-DRAFT");
  await synchronizedPage.fill("#billingPeriod", historicalPeriod);
  await synchronizedPage.fill("#invoiceNotes", "Keep this unsaved draft when another tab changes locks.");
  await page.click("#lockCurrentCycle");
  await synchronizedPage.waitForFunction(
    ({ rentPeriod, utilityPeriod }) => {
      const closedPeriods = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:closed-periods:v1") || "[]");
      const text = document.getElementById("closedPeriodList")?.textContent || "";
      return (
        closedPeriods.length >= 2 && text.includes(rentPeriod) && text.includes(utilityPeriod)
      );
    },
    { rentPeriod: expectedRentPeriod, utilityPeriod: expectedUtilityPeriod }
  );
  const synchronizedLockState = await evaluateLedger(synchronizedPage, async () => ({
    lockDisabled: document.getElementById("lockCurrentCycle")?.disabled,
    unlockDisabled: document.getElementById("unlockCurrentCycle")?.disabled,
    invoiceNumber: document.getElementById("invoiceNumber")?.value,
    billingPeriod: document.getElementById("billingPeriod")?.value,
    invoiceNotes: document.getElementById("invoiceNotes")?.value,
    saveState: document.getElementById("saveState")?.textContent?.trim(),
    landlordName: document.getElementById("landlordName")?.value,
    tenantMemo: document.getElementById("tenantMemo")?.value,
  }));
  assert(
    synchronizedLockState.lockDisabled === true && synchronizedLockState.unlockDisabled === false,
    "A second open tab should refresh its period-lock controls after another tab locks the cycle."
  );
  assert(
    synchronizedLockState.invoiceNumber === "UNSAVED-CROSS-TAB-DRAFT" &&
      synchronizedLockState.billingPeriod === historicalPeriod &&
      synchronizedLockState.invoiceNotes === "Keep this unsaved draft when another tab changes locks." &&
      synchronizedLockState.saveState === "Draft",
    "A second tab must preserve its unsaved new invoice draft while applying an external lock update."
  );
  assert(
    synchronizedLockState.landlordName === "UNSAVED CROSS-TAB LANDLORD" &&
      synchronizedLockState.tenantMemo === "Keep this unsaved tenant edit during lock sync.",
    "Scoped lock synchronization must preserve unsaved landlord and tenant forms in another tab."
  );
  await page.click("#unlockCurrentCycle");
  await synchronizedPage.waitForFunction(() => {
    const closedPeriods = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:closed-periods:v1") || "[]");
    return (
      closedPeriods.length === 0 &&
      (document.getElementById("closedPeriodList")?.textContent || "").includes("No billing periods are locked") &&
      document.getElementById("invoiceNumber")?.value === "UNSAVED-CROSS-TAB-DRAFT" &&
      document.getElementById("landlordName")?.value === "UNSAVED CROSS-TAB LANDLORD" &&
      document.getElementById("tenantMemo")?.value === "Keep this unsaved tenant edit during lock sync."
    );
  });

  const authoritativeReplacementState = makeSmokeState({
    landlordName: "AUTHORITATIVE REPLACEMENT LANDLORD",
    firstTenantMemo: "Authoritative replacement tenant memo.",
  });
  const replacementFixture = await evaluateLedger(page, async (replacement) => {
    const invoiceCount = replacement.invoices?.length || 0;
    const marker = JSON.stringify({ id: "smoke-full-replacement", replacedAt: new Date().toISOString() });
    await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(replacement));
    await window.testLedgerStorage.setItem("rent-ledger:state-replacement:v1", marker);
    return { invoiceCount, marker };
  }, authoritativeReplacementState);
  await synchronizedPage.waitForFunction(
    (marker) =>
      window.testLedgerStorage.getItem("rent-ledger:state-replacement:v1") === marker &&
      (document.getElementById("toast")?.textContent || "").includes("Open forms are preserved"),
    replacementFixture.marker
  );
  const preservedAfterReplacement = await evaluateLedger(synchronizedPage, async () => ({
    invoiceNumber: document.getElementById("invoiceNumber")?.value,
    invoiceNotes: document.getElementById("invoiceNotes")?.value,
    landlordName: document.getElementById("landlordName")?.value,
    tenantMemo: document.getElementById("tenantMemo")?.value,
  }));
  assert(
    preservedAfterReplacement.invoiceNumber === "UNSAVED-CROSS-TAB-DRAFT" &&
      preservedAfterReplacement.invoiceNotes === "Keep this unsaved draft when another tab changes locks." &&
      preservedAfterReplacement.landlordName === "UNSAVED CROSS-TAB LANDLORD" &&
      preservedAfterReplacement.tenantMemo === "Keep this unsaved tenant edit during lock sync.",
    "A full replacement marker should preserve open form text until the stale tab attempts to save."
  );

  await synchronizedPage.click("#saveInvoice");
  await synchronizedPage.waitForFunction(() =>
    (document.getElementById("toast")?.textContent || "").includes("current saved state was reloaded")
  );
  const staleSaveBarrierState = await evaluateLedger(synchronizedPage, async () => {
    const stored = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      storedLandlord: stored.landlord?.name,
      storedTenantMemo: stored.tenants?.[0]?.memo,
      storedInvoiceCount: stored.invoices?.length || 0,
      formLandlord: document.getElementById("landlordName")?.value,
      formTenantMemo: document.getElementById("tenantMemo")?.value,
      formInvoiceNumber: document.getElementById("invoiceNumber")?.value,
    };
  });
  assert(
    staleSaveBarrierState.storedLandlord === "AUTHORITATIVE REPLACEMENT LANDLORD" &&
      staleSaveBarrierState.storedTenantMemo === "Authoritative replacement tenant memo." &&
      staleSaveBarrierState.storedInvoiceCount === replacementFixture.invoiceCount &&
      staleSaveBarrierState.formLandlord === "AUTHORITATIVE REPLACEMENT LANDLORD" &&
      staleSaveBarrierState.formTenantMemo === "Authoritative replacement tenant memo." &&
      staleSaveBarrierState.formInvoiceNumber !== "UNSAVED-CROSS-TAB-DRAFT",
    "A stale tab save must reload the authoritative replacement instead of overwriting it."
  );
  await synchronizedPage.close();

  await evaluateLedger(page,
    async ({ rentPeriod, utilityPeriod }) => {
      const resetState = {
        landlord: {
          name: "Test Landlord",
          address: "1 Test Way",
          email: "",
          phone: "",
          paymentInstructions: "Pay test.",
        },
        tenants: [
          {
            id: "andrew",
            name: "Andrew Buckwalter",
            unit: "Unit A",
            address: "",
            email: "",
            phone: "",
            rent: 850,
            securityDeposit: 350,
            utilityUnits: 1,
            active: true,
            excludeUtilities: false,
            memo: "",
          },
          {
            id: "brenda",
            name: "Brenda Carter",
            unit: "Unit B",
            address: "",
            email: "",
            phone: "",
            rent: 900,
            securityDeposit: 900,
            utilityUnits: 2,
            active: true,
            excludeUtilities: false,
            memo: "",
          },
        ],
        invoices: [],
        closedPeriods: [{ label: rentPeriod }, { label: utilityPeriod }],
        auditEvents: [],
      };
      await window.testLedgerStorage.setItem("rent-ledger:closed-periods:v1", JSON.stringify(resetState.closedPeriods));
      await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(resetState));
    },
    { rentPeriod: expectedRentPeriod, utilityPeriod: expectedUtilityPeriod }
  );
  await reloadTestPage(page, { waitUntil: "networkidle" });
  await evaluateLedger(page, async () => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient() {
            return {
              callback: () => {},
              requestAccessToken() {
                this.callback({ error: "test_error" });
              },
            };
          },
        },
      },
    };
  });
  await page.click('[data-view="rent"]');
  const dialogsBeforeLockedCancel = dialogMessages.length;
  nextDialogAction = "dismiss";
  await page.click("#rentBatchList [data-create-rent-invoice]");
  await page.waitForTimeout(200);
  const lockedCancelState = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return {
      rentInvoices: (state.invoices || []).filter((invoice) => invoice.invoiceType === "rent").length,
      saveState: document.getElementById("saveState")?.textContent?.trim(),
    };
  });
  const lockedCancelMessages = dialogMessages.slice(dialogsBeforeLockedCancel);
  assert(
    lockedCancelMessages.some(
      (message) => message.includes(`${expectedRentPeriod} is locked`) && message.includes("create this rent invoice")
    ),
    `Expected locked-period create confirmation, got: ${lockedCancelMessages.join(" | ")}.`
  );
  assert(
    lockedCancelState.rentInvoices === 0,
    `Cancelling locked-period invoice creation should leave zero rent invoices, got ${lockedCancelState.rentInvoices}.`
  );

  const dialogsBeforeLockedAccept = dialogMessages.length;
  await page.click("#rentBatchList [data-create-rent-invoice]");
  await page.waitForFunction(() => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices?.filter((invoice) => invoice.invoiceType === "rent").length === 1;
  });
  const lockedAcceptMessages = dialogMessages.slice(dialogsBeforeLockedAccept);
  assert(
    lockedAcceptMessages.some(
      (message) => message.includes(`${expectedRentPeriod} is locked`) && message.includes("create this rent invoice")
    ),
    `Expected accepted locked-period create confirmation, got: ${lockedAcceptMessages.join(" | ")}.`
  );

  const lockedTargetFixture = makeSmokeState({
    closedPeriods: [{ label: expectedRentPeriod }, { label: expectedUtilityPeriod }],
    invoices: [
      makeSmokeInvoice({
        id: "locked-target-edit",
        tenantId: "brenda",
        invoiceType: "rent",
        invoiceNumber: "RNT-2000-01-0001",
        billingPeriod: historicalPeriod,
        amount: 900,
        issueDate: "2000-01-01",
        dueDate: "2000-01-05",
        updatedAt: "2000-01-01T00:00:00.000Z",
      }),
    ],
  });
  await evaluateLedger(page, async (state) => {
    await window.testLedgerStorage.setItem("rent-ledger:v1", JSON.stringify(state));
  }, lockedTargetFixture);
  await reloadTestPage(page, { waitUntil: "networkidle" });
  await page.click('[data-view="invoices"]');
  await page.locator('#invoiceHistory [data-load-invoice="locked-target-edit"]').click();
  await page.fill("#billingPeriod", expectedRentPeriod);

  const dialogsBeforeTargetCancel = dialogMessages.length;
  nextDialogAction = "dismiss";
  await page.click("#saveInvoice");
  await page.waitForTimeout(100);
  const cancelledTargetPeriod = await evaluateLedger(page, async () => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices.find((invoice) => invoice.id === "locked-target-edit")?.billingPeriod;
  });
  assert(
    cancelledTargetPeriod === historicalPeriod,
    `Cancelling a locked-target edit should retain ${historicalPeriod}, got ${cancelledTargetPeriod}.`
  );
  assert(
    dialogMessages
      .slice(dialogsBeforeTargetCancel)
      .some((message) => message.includes(`${expectedRentPeriod} is locked`) && message.includes("save changes")),
    "Moving an invoice from an unlocked source into a locked target period must require confirmation."
  );

  await page.click("#saveInvoice");
  await page.waitForFunction((targetPeriod) => {
    const state = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:v1") || "{}");
    return state.invoices.find((invoice) => invoice.id === "locked-target-edit")?.billingPeriod === targetPeriod;
  }, expectedRentPeriod);

  await page.click('[data-view="settings"]');

  const testClientId = "123456789012-testclient.apps.googleusercontent.com";
  await evaluateLedger(page, async () => {
    window.google = {
      accounts: {
        oauth2: {
          initTokenClient() {
            return {
              callback: () => {},
              requestAccessToken() {
                this.callback({ error: "test_error" });
              },
            };
          },
        },
      },
    };
  });
  await page.locator("#googleClientId").evaluate((input) => {
    input.closest("details").open = true;
  });
  await page.fill("#googleClientId", testClientId);
  await page.check("#driveAutoSync");
  await page.click("#connectDrive");
  await page.waitForFunction(
    () => document.getElementById("driveStatus")?.textContent?.trim() === "Google Drive connection was cancelled or failed."
  );
  const storedSettings = await evaluateLedger(page, async () => {
    const settings = JSON.parse(window.testLedgerStorage.getItem("rent-ledger:settings:v1"));
    return {
      googleClientId: settings.googleClientId,
      driveAutoSync: settings.driveAutoSync,
      driveStatus: document.getElementById("driveStatus")?.textContent?.trim(),
    };
  });
  assert(storedSettings.googleClientId === testClientId, "Drive action should save edited client ID first.");
  assert(storedSettings.driveAutoSync === true, "Drive action should save edited auto-sync setting first.");
  assert(
    storedSettings.driveStatus === "Google Drive connection was cancelled or failed.",
    `Unexpected mocked connection status: ${storedSettings.driveStatus}.`
  );
  assert(pageErrors.length === 0, `Browser page errors were captured: ${pageErrors.join(" | ")}.`);
} finally {
  await context.close();
  await browser.close();
}

if (failures.length) {
  console.error("Smoke test failed:");
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}

console.log(`Smoke test passed for ${appVersion}.`);
