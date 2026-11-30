(function () {
  const STORAGE_KEY = "rent-ledger:v1";
  const CLOSED_PERIODS_KEY = "rent-ledger:closed-periods:v1";
  const STATE_REPLACEMENT_KEY = "rent-ledger:state-replacement:v1";
  const BACKUP_KEY = "rent-ledger:backups:v1";
  const EMAIL_AUDIT_KEY = "rent-ledger:email-audit:v1";
  const VAULT_NOTICE_KEY = "rent-ledger:encrypted-revision:v1";
  const LEGACY_LEDGER_KEYS = [STORAGE_KEY, BACKUP_KEY, EMAIL_AUDIT_KEY, CLOSED_PERIODS_KEY, STATE_REPLACEMENT_KEY];
  const DEFAULT_PROPERTY = { id: "default", name: "Default property" };
  const UTILITY_INPUTS_PREFIX = "rent-ledger:utility-inputs:";
  const UTILITY_DRAFTS_KEY = "utilityDrafts";
  const EARLIER_RECORDS_KEY = "earlierBrowserRecords";
  const INVALID_BACKUP_MESSAGE = "Choose a complete Rent Ledger JSON backup. Your ledger was kept.";
  const MAX_LOCAL_BACKUPS = 25;
  const MAX_AUDIT_EVENTS = 250;
  const APP_VERSION = "rent-ledger-v45";
  const APP_COMMIT_DATE = "November 30, 2026";
  const APP_SETTINGS_KEY = "rent-ledger:settings:v1";
  const SPLASH_SEEN_KEY = `rent-ledger:splash-seen:${APP_VERSION}`;
  const DEFAULT_GOOGLE_CLIENT_ID =
    "1053768686767-tjgtqui15pmh3q9blogtruftmo6lktfg.apps.googleusercontent.com";
  const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
  const EMAIL_PRODUCTION_ORIGIN = "https://rent-ledger-app.pages.dev";
  const EMAIL_SCOPES =
    "https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/userinfo.email";
  const EMAIL_PURPOSES = new Set(["new_invoice", "payment_received", "payment_reminder"]);
  const EMAIL_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
  const EMAIL_SEND_URL = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
  const EMAIL_ACCOUNT_TIMEOUT_MS = 15000;
  const EMAIL_SEND_TIMEOUT_MS = 30000;
  const DRIVE_FOLDER_NAME = "Rent Ledger";
  const DRIVE_INVOICE_FOLDER_NAME = "Invoices";
  const DRIVE_STATE_FILE_NAME = "rent-ledger-state.json";
  const DRIVE_SYNC_DEBOUNCE_MS = 1200;

  const moneyFormatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
  });

  const defaultState = {
    landlord: {
      name: "Your Rental Company",
      address: "123 Main Street\nVirginia Beach, VA 23451",
      email: "billing@example.com",
      phone: "(555) 010-2211",
      paymentInstructions:
        "Please pay by check, bank transfer, or your approved online payment method. Include the invoice number with your payment.",
    },
    properties: [DEFAULT_PROPERTY],
    tenants: [
      {
        id: cryptoId(),
        name: "Sample Tenant",
        propertyId: DEFAULT_PROPERTY.id,
        unit: "Unit A",
        address: "456 Tenant Avenue\nVirginia Beach, VA 23451",
        email: "tenant@example.com",
        phone: "(555) 010-3344",
        rent: 1450,
        securityDeposit: 1450,
        utilityUnits: 1.5,
        memo: "Replace this sample with your tenant details.",
      },
    ],
    invoices: [],
    closedPeriods: [],
    auditEvents: [],
  };

  let state;
  let vault;
  let vaultSnapshot = { revision: 0, values: {} };
  let localWrite = Promise.resolve();
  let observedLedgerValue = null;
  let observedStateReplacementToken = "";
  let externalReplacementPending = false;
  let stateWriteRevision = 0;
  let draftEditRevision = 0;
  let draftIsDirty = false;
  let activeViewName = "overview";
  let appSettings;
  let selectedTenantId;
  let selectedInvoiceId = "";
  let tenantEditorId;
  let draft;
  let utilityPropertyId;
  let utilityInputKey = "";
  const utilityInputs = new Map();
  const pendingUtilityInputs = new Map();
  let utilitySaveTimer = 0;
  let utilityWrite = Promise.resolve(true);
  let cycleUtilityCalculation;
  let currentWorkflow;
  let paymentDialogInvoiceId = "";
  let paymentDialogReturnFocus = null;
  let toastTimer = 0;
  let driveAccessToken = "";
  let driveTokenClient = null;
  let emailAccessToken = "";
  let emailTokenClient = null;
  let emailAccountEmail = "";
  let emailSendInFlight = false;
  let emailDialogState = null;
  let driveSyncTimer = 0;
  let googleIdentityLoadPromise = null;
  let draftRenderFrame = 0;

  const els = {};

  document.addEventListener("DOMContentLoaded", openLedgerScreen);

  function readLegacyLedger() {
    return Object.fromEntries(LEGACY_LEDGER_KEYS.flatMap((key) => {
      const value = localStorage.getItem(key);
      return value === null ? [] : [[key, value]];
    }));
  }

  async function openLedgerScreen() {
    const form = document.getElementById("ledgerUnlockForm");
    const help = document.getElementById("ledgerLockHelp");
    const status = document.getElementById("ledgerLockStatus");
    const password = document.getElementById("ledgerPassphrase");
    const confirmPassword = document.getElementById("ledgerConfirmPassphrase");
    const confirmField = document.getElementById("ledgerConfirmField");
    const unlock = document.getElementById("ledgerUnlock");
    const legacyExport = document.getElementById("ledgerLegacyExport");
    const legacyArchiveExport = document.getElementById("ledgerLegacyArchiveExport");
    try {
      const legacy = readLegacyLedger();
      legacyExport.hidden = legacy[STORAGE_KEY] === undefined;
      legacyArchiveExport.hidden = Object.keys(legacy).length === 0;
      legacyExport.addEventListener("click", exportLegacyLedger);
      legacyArchiveExport.addEventListener("click", () => downloadEarlierRecords([readLegacyLedger()]));
      if (!isSecureContext || !crypto.subtle || !window.indexedDB) {
        status.textContent = "Open Rent Ledger over HTTPS or on desktop localhost to use encrypted browser storage.";
        return;
      }

      vault = await RentLedgerVault.open();
      let creating = !(await vault.exists());
      unlock.before(status);
      function showForm() {
        form.hidden = false;
        confirmField.hidden = !creating;
        confirmPassword.required = creating;
        password.autocomplete = creating ? "new-password" : "current-password";
        password.enterKeyHint = creating ? "next" : "go";
        unlock.textContent = creating ? "Protect and open ledger" : "Unlock ledger";
        help.textContent = creating
          ? "Choose a passphrase of at least 12 characters. Enter it in both fields and keep it somewhere safe."
          : "Enter the passphrase for the ledger saved in this browser.";
      }
      showForm();
      status.textContent = creating && !legacyArchiveExport.hidden
        ? "Close any older Rent Ledger tabs. Existing records will migrate when you set the passphrase."
        : "";
      const submitPassphrase = async (event) => {
        event.preventDefault();
        if (unlock.disabled) return;
        const passphrase = password.value;
        if (!passphrase || (creating && passphrase.trim().length < 12)) {
          status.textContent = creating
            ? "Enter at least 12 characters in Ledger passphrase."
            : "Enter the passphrase you chose for this ledger.";
          password.focus();
          return;
        }

        if (creating && passphrase !== confirmPassword.value) {
          status.textContent = confirmPassword.value
            ? "Enter the same passphrase in both fields."
            : "Enter your passphrase again in Confirm passphrase.";
          confirmPassword.focus();
          return;
        }

        const actionLabel = unlock.textContent;
        unlock.disabled = true;
        unlock.textContent = creating ? "Protecting…" : "Unlocking…";
        status.textContent = creating ? "Protecting browser records…" : "Unlocking ledger…";
        try {
          const legacy = readLegacyLedger();
          const utilityDrafts = readLegacyUtilityInputs();
          const snapshot = await withVaultWrite(async () => {
            if (creating) {
              const initialValues = addLegacyUtilityInputs(initialLedgerValues(legacy), utilityDrafts);
              return vault.create(passphrase, initialValues);
            }
            const base = await vault.unlock(passphrase);
            const values = addLegacyUtilityInputs(archiveEarlierRecords(base.values, legacy), utilityDrafts);
            if (values === base.values) return base;
            await commitVault(base, values);
            const verified = await vault.read();
            if (JSON.stringify(verified.values) !== JSON.stringify(values)) {
              throw new Error("Earlier browser records could not be verified.");
            }
            return verified;
          });
          const preliminaryState = readSavedLedger(snapshot);
          const currentLegacy = readLegacyLedger();
          const verifiedLegacy = containsEarlierRecords(snapshot.values, currentLegacy);
          if (verifiedLegacy) {
            Object.keys(currentLegacy).forEach((key) => localStorage.removeItem(key));
          }
          for (const [key, raw] of Object.entries(utilityDrafts)) {
            if (sessionStorage.getItem(key) === raw) sessionStorage.removeItem(key);
          }
          sessionStorage.removeItem("rent-ledger:invoice-draft:v1");
          vaultSnapshot = snapshot;
          password.value = "";
          confirmPassword.value = "";
          init(preliminaryState);
          if (!verifiedLegacy) {
            showToast("An older tab saved another copy. Close older tabs, then lock and unlock to protect it.");
          } else if (earlierBrowserRecords(snapshot.values).length) {
            showToast("Earlier browser records are available in Settings under JSON Backup.");
          }
        } catch (error) {
          if (error.name === "LedgerConflictError") {
            creating = false;
            showForm();
            status.textContent = "A ledger was protected in another tab. Unlock it here.";
          } else {
            unlock.textContent = actionLabel;
            status.textContent = creating
              ? "The ledger could not be protected. Earlier browser records were kept."
              : "Unable to unlock the ledger. Check the passphrase and try again.";
          }
          unlock.disabled = false;
        }
      };
      unlock.addEventListener("click", submitPassphrase);
      form.addEventListener("submit", submitPassphrase);
      password.focus();
    } catch (error) {
      status.textContent = "Rent Ledger could not open browser storage. Earlier records are still available for export if present.";
    }
  }

  function initialLedgerValues(legacy) {
    try {
      readSavedLedger({ values: legacy });
      return legacy;
    } catch (error) {
      const values = { ...legacy };
      delete values[STORAGE_KEY];
      return archiveEarlierRecords(values, legacy);
    }
  }

  function earlierBrowserRecords(values = vaultSnapshot.values) {
    return JSON.parse(ledgerValue(EARLIER_RECORDS_KEY, values) || "[]");
  }

  function containsEarlierRecords(values, legacy) {
    const entries = Object.entries(legacy);
    const matches = (copy) => entries.every(([key, raw]) => copy[key] === raw);
    return matches(values) || earlierBrowserRecords(values).some(matches);
  }

  function archiveEarlierRecords(values, legacy) {
    if (containsEarlierRecords(values, legacy)) return values;
    return { ...values, [EARLIER_RECORDS_KEY]: JSON.stringify([...earlierBrowserRecords(values), legacy]) };
  }

  function readLegacyUtilityInputs() {
    return Object.fromEntries(Object.keys(sessionStorage)
      .filter((key) => key.startsWith(UTILITY_INPUTS_PREFIX))
      .map((key) => [key, sessionStorage.getItem(key)]));
  }

  function addLegacyUtilityInputs(values, copies) {
    if (!Object.keys(copies).length) return values;
    const drafts = savedUtilityInputs(values);
    const unreadable = {};
    for (const [key, raw] of Object.entries(copies)) {
      try {
        drafts[key] = normalizeUtilityCalculation(JSON.parse(raw));
      } catch (error) {
        unreadable[key] = raw;
      }
    }
    return archiveEarlierRecords({ ...values, [UTILITY_DRAFTS_KEY]: JSON.stringify(drafts) }, unreadable);
  }

  function downloadEarlierRecords(records) {
    downloadTextFile(`rent-ledger-earlier-records-${timestampForFile(new Date())}.json`, JSON.stringify(records, null, 2), "application/json");
  }

  function exportLegacyLedger() {
    const values = readLegacyLedger();
    try {
      const ledger = readSavedLedger({ values }).state;
      downloadTextFile(`rent-ledger-earlier-${timestampForFile(new Date())}.json`, JSON.stringify(ledger, null, 2), "application/json");
    } catch (error) {
      downloadEarlierRecords([values]);
      document.getElementById("ledgerLockStatus").textContent = "The earlier ledger is unreadable. Its original records were exported.";
    }
  }

  function init(initial) {
    state = initial.state;
    observedLedgerValue = initial.value;
    observedStateReplacementToken = initial.token;
    appSettings = loadAppSettings();
    selectedTenantId = firstActiveTenantId() || state.tenants[0]?.id || "";
    tenantEditorId = selectedTenantId;
    draft = createBlankInvoice(selectedTenantId);
    utilityPropertyId = state.properties[0].id;
    cycleUtilityCalculation = normalizeUtilityCalculation(draft.utilityCalculation);
    currentWorkflow = workflowFromInvoiceType(draft.invoiceType);
    window.addEventListener("storage", handleStorageChange);
    bindElements();
    bindEvents();
    fillLandlordForm();
    fillDriveSettingsForm();
    fillEmailSettingsForm();
    fillTenantForm(selectedTenantId);
    renderAll();
    registerServiceWorker();
    setInitialView();
    renderSplash();
    document.getElementById("ledgerLock").hidden = true;
    document.getElementById("app").hidden = false;
  }

  function bindElements() {
    [
      "tenantSelect",
      "invoiceType",
      "invoiceNumber",
      "issueDate",
      "dueDate",
      "billingPeriod",
      "utilityCalculator",
      "utilityMethod",
      "utilityTenantUnits",
      "utilityTotalUnits",
      "utilityElectric",
      "utilityWaterSewer",
      "utilityGas",
      "utilityOther",
      "utilityCalcResult",
      "utilityBatchSummary",
      "applyUtilityCharge",
      "batchUtilityInvoices",
      "rentBatchPanel",
      "rentBatchHeading",
      "rentBatchCopy",
      "rentBatchList",
      "createAllRentInvoices",
      "securityDepositBatchPanel",
      "securityDepositBatchHeading",
      "securityDepositBatchCopy",
      "securityDepositBatchList",
      "createAllSecurityDepositInvoices",
      "utilityBatchPanel",
      "utilityProperty",
      "utilityBatchHeading",
      "utilityBatchCopy",
      "cycleUtilityMethod",
      "cycleUtilityTotalUnits",
      "cycleUtilityElectric",
      "cycleUtilityWaterSewer",
      "cycleUtilityGas",
      "cycleUtilityOther",
      "utilityAllocationList",
      "createAllUtilityInvoices",
      "advancedCharges",
      "lineItems",
      "previousBalance",
      "credits",
      "invoiceNotes",
      "totalDue",
      "invoicePreview",
      "invoiceHistory",
      "invoiceSearch",
      "invoicePeriodFilter",
      "invoiceStatusFilter",
      "invoiceFilterCount",
      "invoiceStatus",
      "invoiceHeading",
      "overviewCycleLabel",
      "overviewCycleStatus",
      "overviewNextAction",
      "cycleExpectedRent",
      "cycleRentInvoiced",
      "cycleUtilityInvoiced",
      "cycleOpenBalance",
      "rentWorkflowCount",
      "utilityWorkflowCount",
      "securityDepositWorkflowCount",
      "cycleMissingRent",
      "cycleMissingUtilities",
      "cycleMissingSecurityDeposits",
      "overviewInvoiceList",
      "billingHealthScore",
      "billingHealthList",
      "billingActionList",
      "delinquencyList",
      "communicationDraftList",
      "startRentWorkflow",
      "startUtilityWorkflow",
      "startSecurityDepositWorkflow",
      "reviewInvoicesWorkflow",
      "invoiceWorkflowCount",
      "workflowEyebrow",
      "workflowCopy",
      "saveState",
      "applyRentCharge",
      "addLineItem",
      "saveInvoice",
      "printInvoice",
      "togglePreview",
      "clearPaid",
      "tenantList",
      "addTenant",
      "deleteTenant",
      "tenantForm",
      "tenantFormHeading",
      "tenantProfilePanel",
      "tenantId",
      "tenantName",
      "tenantProperty",
      "propertyForm",
      "propertyEditor",
      "propertyName",
      "tenantUnit",
      "tenantAddress",
      "tenantEmail",
      "tenantPhone",
      "tenantRent",
      "tenantSecurityDeposit",
      "tenantUtilityUnits",
      "tenantMemo",
      "tenantActive",
      "tenantExcludeUtilities",
      "inactiveTenantList",
      "activeTenantCount",
      "inactiveTenantCount",
      "resetTenantForm",
      "landlordForm",
      "landlordName",
      "landlordAddress",
      "landlordEmail",
      "landlordPhone",
      "paymentInstructions",
      "metricTenants",
      "metricOpen",
      "metricBalance",
      "metricPaid",
      "toast",
      "exportBackupSettings",
      "importBackupButton",
      "importBackup",
      "backupCount",
      "backupLatest",
      "backupSnapshot",
      "exportEarlierRecords",
      "restoreLatestBackup",
      "exportInvoiceCsv",
      "exportTenantStatementCsv",
      "exportAuditCsv",
      "lockCurrentCycle",
      "unlockCurrentCycle",
      "closedPeriodList",
      "auditTrailList",
      "googleClientId",
      "emailGoogleClientId",
      "driveAutoSync",
      "driveStatus",
      "connectDrive",
      "loadDriveState",
      "saveDriveState",
      "connectEmail",
      "emailStatus",
      "splashScreen",
      "splashVersion",
      "splashCommitDate",
      "enterApp",
      "paymentDialog",
      "paymentDialogCopy",
      "paymentFull",
      "paymentPartial",
      "paymentCancel",
      "partialPaymentFields",
      "partialPaymentAmount",
      "paymentPartialSave",
      "emailDialog",
      "emailDialogTitle",
      "emailPurpose",
      "emailFrom",
      "emailAccount",
      "emailTo",
      "emailSubject",
      "emailBody",
      "emailAttachmentRow",
      "emailAttachmentName",
      "emailDialogStatus",
      "emailCopy",
      "emailCancel",
      "emailSend",
    ].forEach((id) => {
      els[id] = document.getElementById(id);
    });
  }

  function bindEvents() {
    document.getElementById("lockLedger").addEventListener("click", async () => {
      if (!confirmDiscardInvoiceDraft()) return;
      if (!await flushUtilityInputs()) return;
      clearInvoiceDraft();
      window.location.reload();
    });
    document.querySelectorAll(".nav-tab").forEach((button) => {
      button.addEventListener("click", () => setView(button.dataset.view));
    });
    window.addEventListener("hashchange", () => {
      setView(window.location.hash.replace("#", ""), { replaceHash: false, preserveDraft: true });
    });
    els.startRentWorkflow.addEventListener("click", () => setView("rent"));
    els.startUtilityWorkflow.addEventListener("click", () => setView("utility"));
    els.startSecurityDepositWorkflow.addEventListener("click", () => setView("security"));
    els.reviewInvoicesWorkflow.addEventListener("click", () => setView("invoices"));
    els.overviewNextAction.addEventListener("click", () => setView(els.overviewNextAction.dataset.view));
    if (els.billingHealthList) els.billingHealthList.addEventListener("click", handleOperationsActionClick);
    if (els.billingActionList) els.billingActionList.addEventListener("click", handleOperationsActionClick);
    if (els.delinquencyList) els.delinquencyList.addEventListener("click", handleOperationsActionClick);
    if (els.communicationDraftList) els.communicationDraftList.addEventListener("click", handleOperationsActionClick);
    els.enterApp.addEventListener("click", dismissSplash);
    els.paymentFull.addEventListener("click", () => recordInvoicePayment(paymentDialogInvoiceId, "full"));
    els.paymentPartial.addEventListener("click", showPartialPaymentEntry);
    els.paymentPartialSave.addEventListener("click", () => recordInvoicePayment(paymentDialogInvoiceId, "partial"));
    els.paymentCancel.addEventListener("click", closePaymentDialog);
    els.paymentDialog.addEventListener("click", (event) => {
      if (event.target === els.paymentDialog) closePaymentDialog();
    });
    document.addEventListener("keydown", (event) => {
      if (!paymentDialogInvoiceId || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        closePaymentDialog();
      } else {
        trapDialogTab(event, els.paymentDialog);
      }
    });

    els.tenantSelect.addEventListener("change", () => {
      const currentUtilityCalculation = readUtilityCalculationFromForm(draft.utilityCalculation);
      syncDraftFromForm();
      draft.utilityCalculation = currentUtilityCalculation;
      applyTenantDefaultsToDraft(els.tenantSelect.value, {
        force: true,
        keepCurrentItems: true,
        currentUtilityCalculation,
      });
      const summary = currentCycleSummary();
      renderInvoiceEditor(summary);
      renderInvoicePreview();
      renderOverview(summary);
      markDirty();
    });

    [
      els.invoiceNumber,
      els.issueDate,
      els.dueDate,
      els.billingPeriod,
      els.utilityMethod,
      els.utilityTenantUnits,
      els.utilityTotalUnits,
      els.utilityElectric,
      els.utilityWaterSewer,
      els.utilityGas,
      els.utilityOther,
      els.previousBalance,
      els.credits,
      els.invoiceNotes,
    ].forEach((input) => {
      input.addEventListener("input", () => {
        syncDraftFromForm();
        markDirty();
        scheduleDraftRender({ includeUtility: true, includeOverview: true, markDirty: false });
      });
    });

    els.applyUtilityCharge.addEventListener("click", () => {
      syncDraftFromForm();
      applyUtilityCharge();
      const summary = currentCycleSummary();
      renderLineItems();
      renderUtilityCalculation(summary);
      renderInvoicePreview();
      renderTotals();
      renderOverview(summary);
      markDirty();
    });
    if (els.batchUtilityInvoices) els.batchUtilityInvoices.addEventListener("click", batchCreateUtilityInvoices);
    els.createAllUtilityInvoices.addEventListener("click", batchCreateUtilityInvoices);
    els.utilityProperty.addEventListener("change", changeUtilityProperty);
    [
      els.cycleUtilityMethod,
      els.cycleUtilityTotalUnits,
      els.cycleUtilityElectric,
      els.cycleUtilityWaterSewer,
      els.cycleUtilityGas,
      els.cycleUtilityOther,
    ].forEach((input) => {
      input.addEventListener("input", () => {
        captureUtilityInputs();
        applyUtilityInputsToNewDraft();
        scheduleDraftRender({
          includeUtility: true,
          includeWorkflowPanels: true,
          markDirty: false,
          refillCycleUtilityForm: false,
        });
      });
    });
    els.rentBatchList.addEventListener("click", handleCycleActionClick);
    els.securityDepositBatchList.addEventListener("click", handleCycleActionClick);
    els.utilityAllocationList.addEventListener("click", handleCycleActionClick);
    els.createAllRentInvoices.addEventListener("click", createAllRentInvoices);
    els.createAllSecurityDepositInvoices.addEventListener("click", createAllSecurityDepositInvoices);

    els.applyRentCharge.addEventListener("click", () => {
      syncDraftFromForm();
      applyRentCharge();
      const summary = currentCycleSummary();
      renderLineItems();
      renderInvoicePreview();
      renderTotals();
      renderOverview(summary);
      markDirty();
    });

    els.addLineItem.addEventListener("click", () => {
      syncDraftFromForm();
      draft.lineItems.push(defaultManualLineItem(draft.invoiceType));
      const summary = currentCycleSummary();
      renderLineItems();
      renderInvoicePreview();
      renderTotals();
      renderOverview(summary);
      markDirty();
    });

    els.lineItems.addEventListener("input", (event) => {
      if (!event.target.closest(".line-item")) return;
      syncDraftFromForm();
      markDirty();
      scheduleDraftRender({ includeOverview: true, markDirty: false });
    });

    els.lineItems.addEventListener("click", (event) => {
      const removeButton = event.target.closest("[data-remove-line]");
      if (!removeButton) return;
      syncDraftFromForm();
      const index = Number(removeButton.dataset.removeLine);
      draft.lineItems.splice(index, 1);
      renderLineItems();
      renderDraftNow();
    });

    els.propertyForm.addEventListener("submit", saveProperty);
    els.propertyEditor.addEventListener("change", () => {
      els.propertyName.value = state.properties.find((property) => property.id === els.propertyEditor.value)?.name || "";
      els.propertyName.focus();
    });
    els.tenantForm.addEventListener("submit", saveTenant);
    els.tenantPhone.addEventListener("blur", () => {
      els.tenantPhone.value = formatPhoneNumber(els.tenantPhone.value);
    });
    els.addTenant.addEventListener("click", () => openTenantEditor(""));
    els.deleteTenant.addEventListener("click", deleteTenant);
    els.resetTenantForm.addEventListener("click", () => fillTenantForm(tenantEditorId));
    els.tenantList.addEventListener("click", handleTenantListClick);
    els.inactiveTenantList.addEventListener("click", handleTenantListClick);

    els.landlordForm.addEventListener("submit", saveLandlord);
    els.landlordPhone.addEventListener("blur", () => {
      els.landlordPhone.value = formatPhoneNumber(els.landlordPhone.value);
    });
    els.driveAutoSync.addEventListener("change", () => saveDriveSettings(false));
    els.connectDrive.addEventListener("click", connectDrive);
    els.loadDriveState.addEventListener("click", loadStateFromDrive);
    els.saveDriveState.addEventListener("click", () => saveStateToDrive("Manual upload", { allowConflictConfirmation: true }));
    if (els.emailGoogleClientId) {
      els.emailGoogleClientId.addEventListener("input", () => renderEmailStatus());
      els.emailGoogleClientId.addEventListener("change", () => saveEmailSettings(false));
    }
    if (els.connectEmail) els.connectEmail.addEventListener("click", connectEmail);
    if (els.emailPurpose) els.emailPurpose.addEventListener("change", refreshEmailDraftForPurpose);
    if (els.emailCopy) els.emailCopy.addEventListener("click", copyReviewedEmail);
    if (els.emailCancel) els.emailCancel.addEventListener("click", closeEmailDialog);
    if (els.emailSend) els.emailSend.addEventListener("click", sendInvoiceEmail);
    if (els.emailDialog) {
      els.emailDialog.addEventListener("click", (event) => {
        if (event.target === els.emailDialog && !emailSendInFlight) closeEmailDialog();
      });
    }
    document.addEventListener("keydown", handleEmailDialogKeydown);

    document.getElementById("invoiceForm").addEventListener("submit", saveInvoice);
    els.printInvoice.addEventListener("click", () => window.print());
    els.togglePreview.addEventListener("click", togglePreview);
    els.clearPaid.addEventListener("click", clearPaidInvoices);
    els.invoiceSearch.addEventListener("input", renderInvoiceHistory);
    els.invoicePeriodFilter.addEventListener("change", renderInvoiceHistory);
    els.invoiceStatusFilter.addEventListener("change", renderInvoiceHistory);
    els.invoiceHistory.addEventListener("click", handleInvoiceHistoryClick);
    els.overviewInvoiceList.addEventListener("click", handleInvoiceHistoryClick);
    if (els.exportBackupSettings) els.exportBackupSettings.addEventListener("click", exportBackup);
    if (els.importBackupButton && els.importBackup) {
      els.importBackupButton.addEventListener("click", () => els.importBackup.click());
    }
    if (els.importBackup) els.importBackup.addEventListener("change", importBackup);
    els.exportEarlierRecords.addEventListener("click", () => downloadEarlierRecords(earlierBrowserRecords()));
    els.backupSnapshot.addEventListener("change", () => {
      els.restoreLatestBackup.disabled = !els.backupSnapshot.value;
    });
    els.restoreLatestBackup.addEventListener("click", restoreSelectedBackup);
    if (els.exportInvoiceCsv) els.exportInvoiceCsv.addEventListener("click", exportInvoiceCsv);
    if (els.exportTenantStatementCsv) els.exportTenantStatementCsv.addEventListener("click", exportTenantStatementCsv);
    if (els.exportAuditCsv) els.exportAuditCsv.addEventListener("click", exportAuditCsv);
    if (els.lockCurrentCycle) els.lockCurrentCycle.addEventListener("click", lockCurrentCycle);
    if (els.unlockCurrentCycle) els.unlockCurrentCycle.addEventListener("click", unlockCurrentCycle);
    if (els.closedPeriodList) els.closedPeriodList.addEventListener("click", handlePeriodLockClick);
  }

  function renderAll() {
    cancelScheduledDraftRender();
    const { summary } = createRenderContext();
    renderInvoiceEditor(summary);
    renderInvoicePreview();
    renderInvoiceHistory();
    renderWorkflowPanels(summary);
    renderOverview(summary);
    renderTenants();
    renderMetrics();
    renderBackupStatus();
    renderPeriodLocks(summary);
    renderAuditTrail();
  }

  function createRenderContext(summary = currentCycleSummary()) {
    return { summary };
  }

  function scheduleDraftRender(options = {}) {
    cancelScheduledDraftRender();
    draftRenderFrame = window.requestAnimationFrame(() => {
      draftRenderFrame = 0;
      renderDraftNow(options);
    });
  }

  function cancelScheduledDraftRender() {
    if (!draftRenderFrame) return;
    window.cancelAnimationFrame(draftRenderFrame);
    draftRenderFrame = 0;
  }

  function renderDraftNow(options = {}) {
    cancelScheduledDraftRender();
    const {
      includeUtility = false,
      includeOverview = false,
      includeWorkflowPanels = false,
      markDirty: shouldMarkDirty = true,
      refillCycleUtilityForm = true,
    } = options;
    const summary = includeOverview || includeWorkflowPanels ? currentCycleSummary() : null;
    if (includeUtility) renderUtilityCalculation(summary);
    renderInvoicePreview();
    renderTotals();
    if (includeWorkflowPanels) renderWorkflowPanels(summary, { refillCycleUtilityForm });
    if (includeOverview) renderOverview(summary);
    if (shouldMarkDirty) markDirty();
  }

  function setInitialView() {
    const requestedView = normalizeViewName(window.location.hash.replace("#", ""));
    setView(requestedView, { replaceHash: false, preserveDraft: true });
  }

  function setView(viewName, options = {}) {
    const nextView = normalizeViewName(viewName);
    const workflowType = invoiceWorkflowFromView(nextView);
    if (workflowType && !setInvoiceWorkflow(workflowType, options)) {
      if (window.location.hash !== `#${activeViewName}`) {
        window.history.replaceState(null, "", `#${activeViewName}`);
      }
      return false;
    }
    activeViewName = nextView;
    const activeViewId = workflowType ? "view-invoice" : `view-${nextView}`;
    document.querySelectorAll(".nav-tab").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.view === nextView);
    });
    document.querySelectorAll(".view").forEach((view) => {
      view.classList.toggle("is-active", view.id === activeViewId);
    });
    if (options.replaceHash !== false) window.location.hash = nextView;
    const summary = workflowType || nextView === "overview" ? currentCycleSummary() : null;
    if (workflowType) {
      renderWorkflowPanels(summary);
      setPreviewVisible(false);
    }
    if (nextView === "overview") renderOverview(summary);
    window.scrollTo({ top: 0, behavior: options.instant ? "auto" : "smooth" });
    return true;
  }

  function normalizeViewName(viewName) {
    if (["overview", "rent", "utility", "security", "invoices", "tenants", "settings"].includes(viewName)) return viewName;
    if (viewName === "invoice") return currentWorkflow;
    return "overview";
  }

  function invoiceWorkflowFromView(viewName) {
    if (viewName === "rent") return "rent";
    if (viewName === "utility") return "utility";
    if (viewName === "security") return "security";
    return "";
  }

  function setInvoiceWorkflow(invoiceType, options = {}) {
    const nextType = workflowFromInvoiceType(invoiceType);
    const draftType = normalizeInvoiceType(draft.invoiceType);
    const preserveLoadedDraft =
      options.preserveDraft === true &&
      Boolean(selectedInvoiceId) &&
      workflowFromInvoiceType(draftType) === nextType;

    if (!preserveLoadedDraft && draftType !== nextType) {
      return startNewInvoice(nextType, { silent: true });
    }
    currentWorkflow = nextType;
    if (!preserveLoadedDraft) draft.invoiceType = nextType;
    if (!selectedInvoiceId) {
      applyTenantDefaultsToDraft(draft.tenantId || selectedTenantId, { force: false });
    }
    renderInvoiceEditor();
    renderInvoicePreview();
    renderWorkflowPanels();
    return true;
  }

  function renderSplash() {
    if (!els.splashScreen) return;
    els.splashVersion.textContent = APP_VERSION;
    els.splashCommitDate.textContent = APP_COMMIT_DATE;
    const seen = sessionStorage.getItem(SPLASH_SEEN_KEY) === "true";
    els.splashScreen.hidden = seen;
  }

  function dismissSplash() {
    sessionStorage.setItem(SPLASH_SEEN_KEY, "true");
    els.splashScreen.hidden = true;
  }

  function togglePreview() {
    const previewPanel = document.querySelector(".preview-panel");
    setPreviewVisible(!previewPanel?.classList.contains("is-preview-visible"));
    if (previewPanel?.classList.contains("is-preview-visible")) {
      previewPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function setPreviewVisible(visible) {
    const previewPanel = document.querySelector(".preview-panel");
    if (!previewPanel) return;
    previewPanel.classList.toggle("is-preview-visible", Boolean(visible));
    if (els.togglePreview) {
      els.togglePreview.textContent = visible ? "Hide preview" : "Preview";
    }
  }

  function renderTenantOptions() {
    let activeTenants = selectableTenantsForCurrentWorkflow();
    const savedInvoiceTenant = selectedInvoiceId ? getTenant(draft.tenantId || selectedTenantId) : null;
    if (!activeTenants.length && savedInvoiceTenant) {
      activeTenants = [savedInvoiceTenant];
    }
    if (!activeTenants.length) {
      els.tenantSelect.innerHTML =
        currentWorkflow === "utility"
          ? `<option value="">No utility-billable active tenants</option>`
          : currentWorkflow === "security"
            ? `<option value="">No active tenants with security deposits</option>`
          : `<option value="">Add an active tenant first</option>`;
      selectedTenantId = "";
      return;
    }

    const preferredTenantId = selectedTenantId || draft.tenantId;
    const selectedTenant = getTenant(preferredTenantId);
    const includeSelectedTenant =
      selectedTenant && selectedInvoiceId && !activeTenants.some((tenant) => tenant.id === selectedTenant.id);
    els.tenantSelect.innerHTML = activeTenants
      .map((tenant) => {
        const label = [tenant.name, tenant.unit].filter(Boolean).join(" - ");
        return `<option value="${escapeAttr(tenant.id)}">${escapeHtml(label)}</option>`;
      })
      .concat(
        includeSelectedTenant
          ? [
              `<option value="${escapeAttr(selectedTenant.id)}">${escapeHtml(
                [selectedTenant.name, selectedTenant.unit].filter(Boolean).join(" - ")
              )}${selectedTenant.active === false ? " (inactive)" : ""}</option>`,
            ]
          : []
      )
      .join("");
    const previousTenantId = draft.tenantId;
    if (activeTenants.some((tenant) => tenant.id === preferredTenantId) || includeSelectedTenant) {
      selectedTenantId = preferredTenantId;
      if (!selectedInvoiceId) draft.tenantId = preferredTenantId;
    } else {
      selectedTenantId = activeTenants[0].id;
      if (!selectedInvoiceId) draft.tenantId = selectedTenantId;
    }
    els.tenantSelect.value = selectedTenantId || draft.tenantId || activeTenants[0].id;
    if (!selectedInvoiceId && draft.tenantId && draft.tenantId !== previousTenantId) {
      applyTenantDefaultsToDraft(draft.tenantId, { force: true });
    }
  }

  function renderInvoiceEditor(summary = currentCycleSummary()) {
    renderTenantOptions();
    draft.invoiceType = normalizeInvoiceType(draft.invoiceType);
    currentWorkflow = workflowFromInvoiceType(draft.invoiceType);
    renderWorkflowHeader(draft.invoiceType);
    els.invoiceType.value = draft.invoiceType;
    els.utilityCalculator.hidden = !invoiceAllowsUtility(draft.invoiceType);
    els.invoiceNumber.value = draft.invoiceNumber;
    els.issueDate.value = draft.issueDate;
    els.dueDate.value = draft.dueDate;
    els.billingPeriod.value = draft.billingPeriod;
    fillUtilityCalculationForm(draft.utilityCalculation || defaultUtilityCalculation(getTenant(draft.tenantId)));
    els.previousBalance.value = normalizeNumberInput(draft.previousBalance);
    els.credits.value = normalizeNumberInput(draft.credits);
    els.invoiceNotes.value = draft.notes;
    els.applyRentCharge.hidden = normalizeInvoiceType(draft.invoiceType) === "utility";
    els.invoiceStatus.textContent = invoiceStatusLabel();
    els.saveState.textContent = invoiceStatusLabel();
    renderLineItems();
    renderUtilityCalculation(summary);
    renderTotals();
  }

  function invoiceStatusLabel() {
    if (draftIsDirty) return selectedInvoiceId ? "Unsaved changes" : "Draft";
    if (draft.status === "partial") return "Partially paid";
    if (draft.status === "paid") return "Paid";
    if (selectedInvoiceId && invoiceSavedToDrive(draft)) return "Saved to Drive";
    return selectedInvoiceId ? "Saved locally" : "Draft";
  }

  function renderWorkflowHeader(invoiceType) {
    const type = normalizeInvoiceType(invoiceType);
    if (type === "utility") {
      els.workflowEyebrow.textContent = "Utility workflow";
      els.invoiceHeading.textContent = "Utility Invoice";
      els.workflowCopy.textContent = "Calculate shared utility bills and save a separate utility invoice.";
      return;
    }
    if (type === "security") {
      els.workflowEyebrow.textContent = "Security deposit workflow";
      els.invoiceHeading.textContent = "Security Deposit Invoice";
      els.workflowCopy.textContent = "Create one security deposit invoice per tenant, then track payments on that invoice.";
      return;
    }
    els.workflowEyebrow.textContent = "Rent workflow";
    els.invoiceHeading.textContent = "Rent Invoice";
    els.workflowCopy.textContent = "Create monthly rent invoices for active tenants.";
  }

  function renderLineItems() {
    if (!draft.lineItems.length) {
      const message =
        normalizeInvoiceType(draft.invoiceType) === "rent"
          ? "No charges yet. Apply the rent charge or add an item."
          : normalizeInvoiceType(draft.invoiceType) === "security"
            ? "No charges yet. Apply the security deposit charge or add an item."
          : "No charges yet. Apply a utility charge or add an item.";
      els.lineItems.innerHTML = `<div class="empty-state">${message}</div>`;
      return;
    }

    els.lineItems.innerHTML = draft.lineItems
      .map(
        (item, index) => `
        <div class="line-item" data-generated-utility="${item.generatedUtility ? "true" : "false"}">
          <label>
            Type
            <select data-line-type="${index}">
              ${["Rent", "Security Deposit", "Electric", "Water", "Gas", "Trash", "Internet", "Utility", "Fee", "Other"]
                .map(
                  (type) =>
                    `<option value="${type}" ${item.type === type ? "selected" : ""}>${type}</option>`
                )
                .join("")}
            </select>
          </label>
          <label>
            Description
            <input data-line-description="${index}" type="text" value="${escapeAttr(item.description)}" />
          </label>
          <label>
            Amount
            <input data-line-amount="${index}" type="number" min="0" step="0.01" value="${normalizeNumberInput(
              item.amount
            )}" />
          </label>
          <button class="remove-line" data-remove-line="${index}" type="button" aria-label="Remove line item">&times;</button>
        </div>`
      )
      .join("");
  }

  function renderInvoicePreview() {
    const invoice = getDraftSnapshot();
    const tenant = getTenant(invoice.tenantId);
    const landlord = state.landlord;
    const subtotal = sumLineItems(invoice.lineItems);
    const paymentTotal = invoicePaymentTotal(invoice);
    const totalDue = calculateTotal(invoice);

    const tenantAddress = tenant?.address || "";
    const landlordAddress = landlord.address || "";
    const landlordPhone = formatPhoneNumber(landlord.phone);
    const paymentInstructions = invoice.paymentInstructions || landlord.paymentInstructions || "";
    const utilityDetails = utilityCalculationDetails(invoice.utilityCalculation);
    const invoiceType = normalizeInvoiceType(invoice.invoiceType);

    els.invoicePreview.innerHTML = `
      <header class="invoice-doc-header">
        <div class="invoice-logo-row">
          <img class="invoice-logo" src="assets/rent-ledger-icon.svg" alt="" />
          <div>
            <h2>${escapeHtml(landlord.name || "Landlord")}</h2>
            <p class="doc-muted">${formatMultiline(landlordAddress)}</p>
            <p class="doc-muted">${escapeHtml([landlord.email, landlordPhone].filter(Boolean).join(" | "))}</p>
          </div>
        </div>
        <div class="invoice-title">
          <h2>${escapeHtml(invoiceTypeLabel(invoiceType))}</h2>
          <p class="doc-muted">${escapeHtml(invoice.invoiceNumber || "")}</p>
        </div>
      </header>

      <section class="doc-grid">
        <div class="doc-block">
          <h3>Bill to</h3>
          <p><strong>${escapeHtml(tenant?.name || "Tenant")}</strong></p>
          <p>${escapeHtml(tenant?.unit || "")}</p>
          <p>${formatMultiline(tenantAddress)}</p>
          <p class="doc-muted">${escapeHtml(tenant?.email || "")}</p>
        </div>
        <div class="doc-facts">
          ${docFact("Issue date", formatDate(invoice.issueDate))}
          ${docFact("Due date", formatDate(invoice.dueDate))}
          ${docFact("Billing period", invoice.billingPeriod)}
          ${invoice.propertyName ? docFact("Property", invoice.propertyName) : ""}
          ${docFact("Invoice type", invoiceTypeLabel(invoiceType))}
          ${docFact("Status", invoiceStatusText(invoice))}
        </div>
      </section>

      <table class="doc-table">
        <thead>
          <tr>
            <th>Type</th>
            <th>Description</th>
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          ${invoice.lineItems
            .map(
              (item) => `
              <tr>
                <td>${escapeHtml(item.type || "")}</td>
                <td>${escapeHtml(item.description || "")}</td>
                <td>${formatMoney(item.amount)}</td>
              </tr>`
            )
            .join("")}
        </tbody>
      </table>

      <section class="doc-summary" aria-label="Invoice totals">
        ${summaryRow("Subtotal", subtotal)}
        ${summaryRow("Previous balance", invoice.previousBalance)}
        ${summaryRow("Credits / adjustments", -Number(invoice.credits || 0))}
        ${paymentTotal ? summaryRow("Payments received", -paymentTotal) : ""}
        <div class="doc-summary-row total">
          <span>Balance due</span>
          <strong>${formatMoney(totalDue)}</strong>
        </div>
      </section>

      <section class="doc-notes">
        <div class="doc-grid">
          ${invoiceAllowsUtility(invoiceType) && utilityDetails.hasTotal ? `
          <div class="doc-block">
            <h3>Utility calculation</h3>
            <p>${escapeHtml(utilityDetails.explanation)}</p>
            <p class="doc-muted">${escapeHtml(utilityDetails.billSummary)}</p>
          </div>` : ""}
          <div class="doc-block">
            <h3>Payment</h3>
            <p>${formatMultiline(paymentInstructions)}</p>
          </div>
          <div class="doc-block">
            <h3>Notes</h3>
            <p>${formatMultiline(invoice.notes || "")}</p>
          </div>
        </div>
      </section>
    `;
  }

  function renderTotals() {
    const invoice = getDraftSnapshot();
    els.totalDue.textContent = formatMoney(calculateTotal(invoice));
  }

  function fillUtilityCalculationForm(calculation) {
    const current = normalizeUtilityCalculation(calculation);
    els.utilityMethod.value = current.method;
    els.utilityTenantUnits.value = normalizeNumberInput(current.tenantUnits);
    els.utilityTotalUnits.value = normalizeNumberInput(current.totalUnits);
    els.utilityElectric.value = normalizeNumberInput(current.electric);
    els.utilityWaterSewer.value = normalizeNumberInput(current.waterSewer);
    els.utilityGas.value = normalizeNumberInput(current.gas);
    els.utilityOther.value = normalizeNumberInput(current.other);
  }

  function renderUtilityCalculation(summary = currentCycleSummary()) {
    if (!invoiceAllowsUtility(draft.invoiceType)) {
      els.utilityCalcResult.textContent = "Utility allocation is available for utility invoices.";
      renderUtilityBatchSummary(summary);
      return;
    }
    const details = utilityCalculationDetails(draft.utilityCalculation || {});
    if (!details.hasTotal) {
      els.utilityCalcResult.textContent = "Enter bills and units to calculate a utility share.";
      renderUtilityBatchSummary(summary);
      return;
    }
    els.utilityCalcResult.textContent = `${details.explanation} ${details.billSummary}`;
    renderUtilityBatchSummary(summary);
  }

  function renderUtilityBatchSummary(summary = currentCycleSummary()) {
    if (!els.utilityBatchSummary) return;
    if (!invoiceAllowsUtility(draft.invoiceType)) {
      els.utilityBatchSummary.textContent = "";
      return;
    }
    const missing = utilityTenantsForProperty(summary.missingUtilities).length;
    const hasAllocation = cycleUtilityCalculation.totalUnits > 0 && utilityCalculationDetails(cycleUtilityCalculation).hasTotal;
    const remaining = hasAllocation ? utilityTenantsReadyToBill(summary).length : missing;
    els.utilityBatchSummary.textContent = remaining
      ? `${remaining} utility-billable tenant${remaining === 1 ? "" : "s"} still need ${summary.utilityPeriod} invoices.`
      : `No remaining utility charges for ${selectedUtilityProperty().name} in ${summary.utilityPeriod}.`;
  }

  function applyUtilityCharge() {
    if (!invoiceAllowsUtility(draft.invoiceType)) {
      showToast("Switch to a utility invoice first.");
      return;
    }
    const details = utilityCalculationDetails(draft.utilityCalculation || {});
    if (!details.hasTotal || details.share <= 0) {
      showToast("Enter utility bills and allocation units first.");
      return;
    }

    const line = {
      type: "Utility",
      description: utilityLineDescription(draft.utilityCalculation),
      amount: details.share,
      generatedUtility: true,
    };
    const existingIndex = draft.lineItems.findIndex((item) => item.generatedUtility);
    if (existingIndex >= 0) {
      draft.lineItems[existingIndex] = line;
    } else {
      draft.lineItems.push(line);
    }
    showToast("Utility charge applied.");
  }

  async function batchCreateUtilityInvoices() {
    captureUtilityInputs();
    if (!invoiceAllowsUtility(draft.invoiceType)) {
      showToast("Open the utility workflow first.");
      return;
    }

    const baseCalculation = normalizeUtilityCalculation(cycleUtilityCalculation);
    const baseDetails = utilityCalculationDetails(baseCalculation);
    if (!baseDetails.hasTotal || baseCalculation.totalUnits <= 0) {
      showToast("Enter utility bills and total units first.");
      return;
    }

    const summary = currentCycleSummary();
    const property = selectedUtilityProperty();
    const tenants = utilityTenantsReadyToBill(summary);
    if (!tenants.length) {
      showToast(`No remaining positive utility charges for ${property.name} in ${summary.utilityPeriod}.`);
      return;
    }

    const amountToBill = tenants.reduce((total, tenant) =>
      total + utilityCalculationDetails(utilityCalculationForTenant(tenant, baseCalculation)).share, 0
    );
    const confirmed = window.confirm(
      `Create ${tenants.length} utility invoice${tenants.length === 1 ? "" : "s"} for ${property.name} in ${summary.utilityPeriod}, totaling ${formatMoney(amountToBill)}?`
    );
    if (!confirmed || !confirmDiscardInvoiceDraft()) return;

    const createdInvoices = tenants
      .map((tenant) => createUtilityInvoiceForTenant(tenant.id, baseCalculation, summary))
      .filter(Boolean);

    if (!createdInvoices.length) {
      showToast("No utility invoices were created. Check each tenant's utility units.");
      return;
    }

    await finalizeCreatedInvoices(createdInvoices, {
      workflow: "utility",
      saveReason: `Created ${createdInvoices.length} utility invoices`,
      driveActionLabel: "saving utility invoices",
      driveSuccessMessage: `Created ${createdInvoices.length} utility invoices and uploaded PDFs.`,
      localMessage: `Created ${createdInvoices.length} utility invoices locally. Drive save skipped.`,
    });
  }

  function applyRentCharge() {
    const invoiceType = normalizeInvoiceType(draft.invoiceType);
    if (invoiceType === "utility") {
      showToast("Use the utility Apply charge button for utility invoices.");
      return;
    }

    const tenant = getTenant(draft.tenantId || selectedTenantId);
    if (!tenant) {
      showToast("Select a tenant before applying the charge.");
      return;
    }

    const systemLine = invoiceType === "security" ? securityDepositLineItems(tenant)[0] : rentLineItems(tenant)[0];
    const systemType = invoiceType === "security" ? "Security Deposit" : "Rent";
    const existingIndex = draft.lineItems.findIndex((item) => item.type === systemType);
    if (existingIndex >= 0) {
      draft.lineItems[existingIndex] = systemLine;
    } else {
      draft.lineItems.unshift(systemLine);
    }
    showToast(invoiceType === "security" ? "Security deposit charge applied." : "Rent charge applied.");
  }

  function renderInvoiceHistory() {
    const invoices = sortInvoicesByNewest(state.invoices);
    const periods = new Map();
    for (const invoice of invoices) {
      const key = normalizeCycleLabel(invoice.billingPeriod);
      if (key && !periods.has(key)) periods.set(key, invoice.billingPeriod);
    }

    const selectedPeriod = els.invoicePeriodFilter.value;
    els.invoicePeriodFilter.replaceChildren(
      new Option("All periods", ""),
      ...[...periods].map(([key, label]) => new Option(label, key))
    );
    if (periods.has(selectedPeriod)) els.invoicePeriodFilter.value = selectedPeriod;

    const periodFilter = els.invoicePeriodFilter.value;
    const statusFilter = els.invoiceStatusFilter.value;
    const searchTerms = els.invoiceSearch.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const matching = invoices.filter((invoice) => {
      if (periodFilter && !sameCycle(invoice.billingPeriod, periodFilter)) return false;
      if (statusFilter && normalizeInvoiceStatus(invoice.status) !== statusFilter) return false;
      if (!searchTerms.length) return true;
      const tenant = getTenant(invoice.tenantId);
      const searchText = [tenant?.name, tenant?.unit, invoice.propertyName, invoice.invoiceNumber]
        .filter(Boolean).join(" ").toLowerCase();
      return searchTerms.every((term) => searchText.includes(term));
    });

    els.invoiceFilterCount.textContent = `${matching.length} of ${invoices.length} invoices`;
    if (!matching.length) {
      const message = invoices.length ? "No invoices match these filters." : "No saved invoices yet.";
      els.invoiceHistory.innerHTML = `<div class="empty-state">${message}</div>`;
      return;
    }
    els.invoiceHistory.innerHTML = matching
      .map((invoice) => renderInvoiceCard(invoice, { showBillingPeriod: true, allowDelete: true }))
      .join("");
  }

  function renderTenants() {
    renderPropertySelect(els.propertyEditor, els.propertyEditor.value, { addOption: true });
    renderPropertySelect(els.tenantProperty, els.tenantProperty.value);
    const activeTenants = getActiveTenants();
    const inactiveTenants = getInactiveTenants();
    els.activeTenantCount.textContent = String(activeTenants.length);
    els.inactiveTenantCount.textContent = String(inactiveTenants.length);
    els.tenantList.innerHTML = activeTenants.length
      ? activeTenants.map(renderTenantCard).join("")
      : `<div class="empty-state">No active tenants saved.</div>`;
    els.inactiveTenantList.innerHTML = inactiveTenants.length
      ? inactiveTenants.map(renderTenantCard).join("")
      : `<div class="empty-state">No inactive tenants.</div>`;
  }

  function renderTenantCard(tenant) {
    const inactive = tenant.active === false;
    return `
        <article class="tenant-card${inactive ? " is-inactive" : ""}">
          <div>
            <h3>${escapeHtml(tenant.name)}</h3>
            <p>${escapeHtml(propertyForTenant(tenant).name)} &middot; ${escapeHtml(tenant.unit || "No unit")} &middot; ${formatMoney(tenant.rent || 0)} rent &middot; ${formatMoney(
      tenant.securityDeposit || 0
    )} deposit${
      inactive ? " &middot; Inactive" : ""
    }</p>
          </div>
          <div class="card-actions">
            <button class="small-button" data-edit-tenant="${escapeAttr(tenant.id)}" type="button">Edit</button>
            ${
              inactive
                ? `<button class="small-button" data-activate-tenant="${escapeAttr(tenant.id)}" type="button">Make active</button>`
                : `<button class="small-button" data-create-tenant-invoice="${escapeAttr(
                    tenant.id
                  )}" type="button">Invoice</button>
                   <button class="small-button" data-deactivate-tenant="${escapeAttr(
                     tenant.id
                   )}" type="button">Make inactive</button>`
            }
          </div>
        </article>`;
  }

  function handleTenantListClick(event) {
    const editButton = event.target.closest("[data-edit-tenant]");
    const invoiceButton = event.target.closest("[data-create-tenant-invoice]");
    const activateButton = event.target.closest("[data-activate-tenant]");
    const deactivateButton = event.target.closest("[data-deactivate-tenant]");

    if (editButton) {
      openTenantEditor(editButton.dataset.editTenant);
      return;
    }

    if (invoiceButton) {
      if (!confirmDiscardInvoiceDraft()) return;
      selectedTenantId = invoiceButton.dataset.createTenantInvoice;
      startNewInvoice("rent", { discardConfirmed: true });
      setView("rent", { preserveDraft: true });
      return;
    }

    if (activateButton) {
      setTenantActive(activateButton.dataset.activateTenant, true);
      return;
    }

    if (deactivateButton) {
      setTenantActive(deactivateButton.dataset.deactivateTenant, false);
    }
  }

  async function setTenantActive(id, active) {
    const tenant = state.tenants.find((item) => item.id === id);
    if (!tenant) return;
    tenant.active = active;
    if (!active && selectedTenantId === id && !selectedInvoiceId) {
      selectedTenantId = firstActiveTenantId() || "";
      draft = createBlankInvoice(selectedTenantId);
    }
    if (tenantEditorId === id) fillTenantForm(id);
    if (!await saveState(active ? "Activated tenant" : "Deactivated tenant")) return;
    renderAll();
    showToast(`${tenant.name} marked ${active ? "active" : "inactive"}.`);
  }

  function getActiveTenants() {
    return state.tenants.filter((tenant) => tenant.active !== false);
  }

  function getUtilityBillableTenants() {
    return getActiveTenants().filter(isUtilityBillableTenant);
  }

  function propertyForTenant(tenant) {
    return state.properties.find((property) => property.id === tenant?.propertyId) || state.properties[0];
  }

  function selectedUtilityProperty() {
    return state.properties.find((property) => property.id === utilityPropertyId) || state.properties[0];
  }

  function utilityTenantsForProperty(tenants = getUtilityBillableTenants()) {
    const property = selectedUtilityProperty();
    return tenants.filter((tenant) => propertyForTenant(tenant).id === property.id);
  }

  function utilityTenantsReadyToBill(summary) {
    return utilityTenantsForProperty(summary.missingUtilities).filter((tenant) =>
      utilityCalculationDetails(utilityCalculationForTenant(tenant, cycleUtilityCalculation)).share > 0
    );
  }

  function renderPropertySelect(select, selected, { addOption = false } = {}) {
    const options = state.properties.map((property) => new Option(property.name, property.id));
    if (addOption) options.unshift(new Option("Add a property", ""));
    select.replaceChildren(...options);
    if (options.some((option) => option.value === selected)) select.value = selected;
  }

  async function saveProperty(event) {
    event.preventDefault();
    const name = els.propertyName.value.trim();
    if (!name) return;
    const id = els.propertyEditor.value;
    if (state.properties.some((property) => property.id !== id && property.name.toLowerCase() === name.toLowerCase())) {
      els.propertyName.setCustomValidity("A property already uses this name.");
      els.propertyName.reportValidity();
      els.propertyName.setCustomValidity("");
      return;
    }
    const existing = state.properties.find((property) => property.id === id);
    const property = existing || { id: cryptoId(), name };
    if (existing) existing.name = name;
    else state.properties.push(property);
    if (!await saveState(existing ? "Renamed property" : "Added property")) return;
    renderAll();
    els.propertyEditor.value = property.id;
    els.propertyName.value = property.name;
    if (!els.tenantId.value) els.tenantProperty.value = property.id;
    showToast("Property saved.");
  }

  function getSecurityDepositTenants() {
    return getActiveTenants().filter((tenant) => toNumber(tenant.securityDeposit) > 0);
  }

  function isUtilityBillableTenant(tenant) {
    return Boolean(tenant && tenant.active !== false && !tenant.excludeUtilities);
  }

  function selectableTenantsForCurrentWorkflow() {
    if (currentWorkflow === "utility") return utilityTenantsForProperty();
    if (currentWorkflow === "security") return getSecurityDepositTenants();
    return getActiveTenants();
  }

  function getInactiveTenants() {
    return state.tenants.filter((tenant) => tenant.active === false);
  }

  function firstActiveTenantId() {
    return getActiveTenants()[0]?.id || "";
  }

  function firstUtilityBillableTenantId() {
    return utilityTenantsForProperty()[0]?.id || "";
  }

  function firstSecurityDepositTenantId() {
    return getSecurityDepositTenants()[0]?.id || "";
  }

  function applyTenantDefaultsToDraft(tenantId, options = {}) {
    selectedTenantId = tenantId || "";
    draft.tenantId = selectedTenantId;

    const tenant = getTenant(selectedTenantId);
    if (!tenant || selectedInvoiceId) return;

    const currentItems = options.keepCurrentItems ? draft.lineItems : [];
    if (options.force || !draft.lineItems.length) {
      draft.lineItems = lineItemsForInvoiceType(tenant, draft.invoiceType, currentItems);
      draft.utilityCalculation = options.keepCurrentItems
        ? utilityCalculationForTenant(tenant, options.currentUtilityCalculation || draft.utilityCalculation)
        : defaultUtilityCalculation(tenant);
    }
  }

  function utilityCalculationForTenant(tenant, currentCalculation) {
    const current = normalizeUtilityCalculation(currentCalculation);
    return {
      ...current,
      tenantUnits: defaultUtilityCalculation(tenant).tenantUnits,
    };
  }

  function renderWorkflowPanels(summary = currentCycleSummary(), options = {}) {
    const { refillCycleUtilityForm = true } = options;
    if (!els.rentBatchPanel || !els.utilityBatchPanel || !els.securityDepositBatchPanel) return;
    els.rentBatchPanel.hidden = currentWorkflow !== "rent";
    els.utilityBatchPanel.hidden = currentWorkflow !== "utility";
    els.securityDepositBatchPanel.hidden = currentWorkflow !== "security";

    if (currentWorkflow === "rent") {
      renderRentBatchPanel(summary);
    } else if (currentWorkflow === "utility") {
      loadUtilityInputs(summary.utilityPeriod);
      renderPropertySelect(els.utilityProperty, utilityPropertyId);
      if (refillCycleUtilityForm) fillCycleUtilityCalculationForm(cycleUtilityCalculation);
      renderUtilityBatchPanel(summary);
    } else {
      renderSecurityDepositBatchPanel(summary);
    }
  }

  function renderRentBatchPanel(summary = currentCycleSummary()) {
    els.rentBatchHeading.textContent = `${summary.period} Rent`;
    els.rentBatchCopy.textContent = `${summary.missingRent.length} active tenant${
      summary.missingRent.length === 1 ? "" : "s"
    } still need rent invoices due ${formatDate(summary.dueDate)}.`;
    els.createAllRentInvoices.disabled = summary.missingRent.length === 0;
    const tenants = summary.activeTenants;
    els.rentBatchList.innerHTML = tenants.length
      ? tenants.map((tenant) => renderRentCycleRow(tenant, summary)).join("")
      : `<div class="empty-state">No active tenants are available for rent billing.</div>`;
  }

  function renderRentCycleRow(tenant, summary) {
    const invoice = currentRentInvoiceForTenant(tenant.id, summary);
    const status = invoice ? invoiceStatusText(invoice) : "Not created";
    const detail = `${formatMoney(tenant.rent || 0)} monthly rent`;
    return renderCycleRow({
      tenant,
      title: [tenant.name, tenant.unit].filter(Boolean).join(" - "),
      detail: invoice ? invoiceCycleDetail(invoice, detail) : detail,
      status,
      amount: invoiceCycleAmount(invoice, tenant.rent || 0),
      invoice,
      createAction: `data-create-rent-invoice="${escapeAttr(tenant.id)}"`,
      createLabel: "Create",
    });
  }

  function renderSecurityDepositBatchPanel(summary = currentCycleSummary()) {
    const missingCount = summary.missingSecurityDeposits.length;
    els.securityDepositBatchHeading.textContent = "Security Deposit Invoices";
    els.securityDepositBatchCopy.textContent = missingCount
      ? `${missingCount} active tenant${
          missingCount === 1 ? "" : "s"
        } still need a one-time security deposit invoice. Prior-period invoices count whether open, partially paid, or paid.`
      : "Every active tenant with a saved deposit already has a one-time security deposit invoice. Payment status does not create another invoice.";
    els.createAllSecurityDepositInvoices.disabled = summary.missingSecurityDeposits.length === 0;
    const tenants = summary.securityDepositTenants;
    els.securityDepositBatchList.innerHTML = tenants.length
      ? tenants.map((tenant) => renderSecurityDepositCycleRow(tenant, summary)).join("")
      : `<div class="empty-state">No active tenants have a security deposit amount.</div>`;
  }

  function renderSecurityDepositCycleRow(tenant, summary) {
    const invoice = securityDepositInvoiceForTenant(tenant.id, summary);
    const status = invoice ? invoiceStatusText(invoice) : "Not created";
    const baseDetail = `${formatMoney(tenant.securityDeposit || 0)} security deposit`;
    const detail = invoice
      ? `${baseDetail}; issued for ${invoice.billingPeriod || formatDate(invoice.issueDate)}`
      : baseDetail;
    return renderCycleRow({
      tenant,
      title: [tenant.name, tenant.unit].filter(Boolean).join(" - "),
      detail: invoice ? invoiceCycleDetail(invoice, detail) : detail,
      status,
      amount: invoiceCycleAmount(invoice, tenant.securityDeposit || 0),
      invoice,
      createAction: `data-create-security-deposit-invoice="${escapeAttr(tenant.id)}"`,
      createLabel: "Create",
      createDisabled: toNumber(tenant.securityDeposit) <= 0,
    });
  }

  function renderUtilityBatchPanel(summary = currentCycleSummary()) {
    const details = utilityCalculationDetails(cycleUtilityCalculation);
    els.utilityBatchHeading.textContent = `${selectedUtilityProperty().name} · ${summary.utilityPeriod} utilities`;
    els.utilityBatchCopy.textContent = `Rent cycle due ${formatDate(summary.dueDate)}. ${
      details.hasTotal ? `Total utility bills: ${formatMoney(details.totalCharges)}.` : "Enter utility bills to calculate tenant shares."
    }`;
    els.createAllUtilityInvoices.disabled =
      !details.hasTotal || utilityTenantsReadyToBill(summary).length === 0;
    renderUtilityAllocationList(summary);
  }

  function renderUtilityAllocationList(summary = currentCycleSummary()) {
    const tenants = utilityTenantsForProperty(summary.utilityBillableTenants);
    if (!tenants.length) {
      els.utilityAllocationList.innerHTML = `<div class="empty-state">No active tenants are billable for utilities at this property.</div>`;
      return;
    }
    els.utilityAllocationList.innerHTML = tenants.map((tenant) => renderUtilityAllocationRow(tenant, summary)).join("");
  }

  function renderUtilityAllocationRow(tenant, summary) {
    const invoice = currentUtilityInvoiceForTenant(tenant.id, summary);
    const calculation = invoice
      ? normalizeUtilityCalculation(invoice.utilityCalculation)
      : utilityCalculationForTenant(tenant, cycleUtilityCalculation);
    const details = utilityCalculationDetails(calculation);
    const status = invoice ? invoiceStatusText(invoice) : details.hasTotal && details.share <= 0 ? "No charge" : "Not created";
    const amount = invoice
      ? invoiceCycleAmount(invoice, details.share)
      : details.hasTotal && details.share > 0
        ? formatMoney(details.share)
        : "$0.00";
    const allocation = calculation.method === "equalSplit"
      ? `${formatNumber(calculation.totalUnits)} shares`
      : `${formatNumber(calculation.tenantUnits)} of ${formatNumber(calculation.totalUnits)} occupancy units`;
    const detail = invoice?.propertyName ? `${invoice.propertyName} · ${allocation}` : allocation;
    return renderCycleRow({
      tenant,
      title: [tenant.name, tenant.unit].filter(Boolean).join(" - "),
      detail: invoice ? invoiceCycleDetail(invoice, detail) : detail,
      status,
      amount,
      invoice,
      createAction: `data-create-utility-invoice="${escapeAttr(tenant.id)}"`,
      createLabel: "Create",
      createDisabled: !details.hasTotal || details.share <= 0,
    });
  }

  function renderCycleRow({ tenant, title, detail, status, amount, invoice, createAction, createLabel, createDisabled = false }) {
    const actions = invoice
      ? `
          <button class="small-button" data-load-invoice="${escapeAttr(invoice.id)}" type="button">Open</button>
          ${renderInvoiceEmailAction(invoice, "workflow")}
          <button class="small-button" data-toggle-paid-invoice="${escapeAttr(invoice.id)}" data-paid="${
          isInvoicePaid(invoice) ? "false" : "true"
        }" type="button">${isInvoicePaid(invoice) ? "Reopen" : "Mark paid"}</button>`
      : `<button class="small-button" ${createAction} ${createDisabled ? "disabled" : ""} type="button">${createLabel}</button>`;
    return `
      <article class="cycle-row">
        <div>
          <h3>${escapeHtml(title || tenant.name || "Tenant")}</h3>
          <p>${escapeHtml(detail)} &middot; ${escapeHtml(status)}</p>
        </div>
        <strong>${escapeHtml(amount)}</strong>
        <div class="card-actions">${actions}</div>
      </article>`;
  }

  function invoiceCycleAmount(invoice, fallbackAmount) {
    return invoice ? formatMoney(calculateTotal(invoice)) : formatMoney(fallbackAmount);
  }

  function invoiceCycleDetail(invoice, baseDetail) {
    const adjustments = [];
    const credits = toNumber(invoice?.credits);
    const payments = invoicePaymentTotal(invoice);
    const previousBalance = toNumber(invoice?.previousBalance);
    if (previousBalance > 0) adjustments.push(`previous balance ${formatMoney(previousBalance)}`);
    if (credits > 0) adjustments.push(`credits ${formatMoney(credits)}`);
    if (payments > 0) adjustments.push(`payments ${formatMoney(payments)}`);
    return adjustments.length ? `${baseDetail}; ${adjustments.join(", ")} applied` : baseDetail;
  }

  function currentRentInvoiceForTenant(tenantId, summary = currentCycleSummary()) {
    return (
      summary.rentInvoiceByTenantId?.get(tenantId) ||
      summary.cycleInvoices.find((invoice) => invoice.tenantId === tenantId && invoiceIncludesRent(invoice))
    );
  }

  function currentUtilityInvoiceForTenant(tenantId, summary = currentCycleSummary()) {
    return (
      summary.utilityInvoiceByTenantId?.get(tenantId) ||
      summary.cycleInvoices.find((invoice) => invoice.tenantId === tenantId && invoiceIncludesUtility(invoice))
    );
  }

  function securityDepositInvoiceForTenant(tenantId, summary = currentCycleSummary(), excludeInvoiceId = "") {
    const indexedInvoice = summary.securityDepositInvoiceByTenantId?.get(tenantId);
    if (indexedInvoice && indexedInvoice.id !== excludeInvoiceId) return indexedInvoice;
    return sortInvoicesByNewest(state.invoices).find(
      (invoice) =>
        invoice.id !== excludeInvoiceId &&
        invoice.tenantId === tenantId &&
        invoiceIncludesSecurityDeposit(invoice)
    );
  }

  function invoiceStatusText(invoice) {
    if (invoice.status === "paid") return "Paid";
    if (invoice.status === "partial") return "Partially paid";
    return "Open";
  }

  function isInvoicePaid(invoice) {
    return invoice?.status === "paid";
  }

  function loadUtilityInputs(period) {
    const property = selectedUtilityProperty();
    utilityPropertyId = property.id;
    const key = UTILITY_INPUTS_PREFIX + JSON.stringify([observedStateReplacementToken, property.id, normalizeCycleLabel(period)]);
    if (key === utilityInputKey) return;
    utilityInputKey = key;
    cycleUtilityCalculation = normalizeUtilityCalculation(null);
    const saved = utilityInputs.get(key) || savedUtilityInputs()[key];
    if (saved) {
      cycleUtilityCalculation = normalizeUtilityCalculation(saved);
      return;
    }
    const prior = state.invoices.find((invoice) =>
      invoice.propertyId === property.id &&
      sameCycle(invoice.billingPeriod, period) &&
      invoiceIncludesUtility(invoice)
    );
    if (prior) cycleUtilityCalculation = normalizeUtilityCalculation(prior.utilityCalculation);
  }

  function captureUtilityInputs() {
    cycleUtilityCalculation = normalizeUtilityCalculation(readCycleUtilityCalculation());
    if (!utilityInputKey) return;
    utilityInputs.set(utilityInputKey, cycleUtilityCalculation);
    pendingUtilityInputs.set(utilityInputKey, cycleUtilityCalculation);
    updateUnloadWarning();
    clearTimeout(utilitySaveTimer);
    utilitySaveTimer = window.setTimeout(flushUtilityInputs, 200);
  }

  function savedUtilityInputs(values = vaultSnapshot.values) {
    try {
      return JSON.parse(ledgerValue(UTILITY_DRAFTS_KEY, values) || "{}") || {};
    } catch (error) {
      console.warn("Unable to read saved utility inputs.", error);
      return {};
    }
  }

  function flushUtilityInputs() {
    clearTimeout(utilitySaveTimer);
    utilityWrite = utilityWrite.then(async () => {
      if (!pendingUtilityInputs.size) return true;
      const updates = new Map(pendingUtilityInputs);
      const token = observedStateReplacementToken;
      try {
        const saved = await withVaultWrite(async () => {
          const base = await refreshVault();
          if (token !== readStateReplacementToken()) return false;
          await commitVault(base, withUtilityInputs(base.values, updates));
          return true;
        });
        if (!saved) {
          showToast("The ledger was replaced before these utility inputs could be saved. Review the new ledger before billing.");
          return false;
        }
        clearCommittedUtilityInputs(updates);
        return true;
      } catch (error) {
        console.warn("Unable to save encrypted utility inputs.", error);
        showToast("Utility inputs could not be saved. Check browser storage and retry.");
        return false;
      }
    });
    return utilityWrite;
  }

  function withUtilityInputs(values, updates) {
    if (!updates.size) return values;
    const drafts = { ...savedUtilityInputs(values), ...Object.fromEntries(updates) };
    return { ...values, [UTILITY_DRAFTS_KEY]: JSON.stringify(drafts) };
  }

  function clearCommittedUtilityInputs(updates) {
    for (const [key, input] of updates) {
      if (pendingUtilityInputs.get(key) === input) pendingUtilityInputs.delete(key);
    }
    updateUnloadWarning();
  }

  function clearUtilityInputs() {
    clearTimeout(utilitySaveTimer);
    utilityInputKey = "";
    utilityInputs.clear();
    pendingUtilityInputs.clear();
    updateUnloadWarning();
  }

  function applyUtilityInputsToNewDraft() {
    if (selectedInvoiceId || !invoiceAllowsUtility(draft.invoiceType)) return;
    draft.utilityCalculation = utilityCalculationForTenant(getTenant(draft.tenantId), cycleUtilityCalculation);
    fillUtilityCalculationForm(draft.utilityCalculation);
  }

  function changeUtilityProperty() {
    if (!confirmDiscardInvoiceDraft()) {
      els.utilityProperty.value = utilityPropertyId;
      return;
    }
    utilityPropertyId = els.utilityProperty.value;
    cancelScheduledDraftRender();
    startNewInvoice("utility", { silent: true, discardConfirmed: true });
    renderWorkflowPanels();
  }

  function fillCycleUtilityCalculationForm(calculation) {
    const current = normalizeUtilityCalculation(calculation);
    els.cycleUtilityMethod.value = current.method;
    els.cycleUtilityTotalUnits.value = normalizeNumberInput(current.totalUnits);
    els.cycleUtilityElectric.value = normalizeNumberInput(current.electric);
    els.cycleUtilityWaterSewer.value = normalizeNumberInput(current.waterSewer);
    els.cycleUtilityGas.value = normalizeNumberInput(current.gas);
    els.cycleUtilityOther.value = normalizeNumberInput(current.other);
  }

  function readCycleUtilityCalculation() {
    return {
      method: els.cycleUtilityMethod.value || "occupancyUnits",
      tenantUnits: toNumber(draft.utilityCalculation?.tenantUnits),
      totalUnits: toNumber(els.cycleUtilityTotalUnits.value),
      electric: toNumber(els.cycleUtilityElectric.value),
      waterSewer: toNumber(els.cycleUtilityWaterSewer.value),
      gas: toNumber(els.cycleUtilityGas.value),
      other: toNumber(els.cycleUtilityOther.value),
    };
  }

  async function handleCycleActionClick(event) {
    const paidButton = event.target.closest("[data-toggle-paid-invoice]");
    const loadButton = event.target.closest("[data-load-invoice]");
    const emailButton = event.target.closest("[data-email-invoice]");
    const rentButton = event.target.closest("[data-create-rent-invoice]");
    const utilityButton = event.target.closest("[data-create-utility-invoice]");
    const securityButton = event.target.closest("[data-create-security-deposit-invoice]");

    if (paidButton || loadButton || emailButton) {
      handleInvoiceHistoryClick(event);
      return;
    }

    if (rentButton) {
      if (!confirmDiscardInvoiceDraft()) return;
      const invoice = createRentInvoiceForTenant(rentButton.dataset.createRentInvoice);
      if (!invoice) return;
      await finalizeCreatedInvoices([invoice], {
        workflow: "rent",
        saveReason: "Created rent invoice",
        driveActionLabel: "saving rent invoice",
        driveSuccessMessage: "Rent invoice saved to browser and Drive.",
        localMessage: "Rent invoice saved locally. Drive save skipped.",
      });
      return;
    }

    if (utilityButton) {
      if (!confirmDiscardInvoiceDraft()) return;
      captureUtilityInputs();
      const invoice = createUtilityInvoiceForTenant(utilityButton.dataset.createUtilityInvoice, cycleUtilityCalculation);
      if (!invoice) return;
      await finalizeCreatedInvoices([invoice], {
        workflow: "utility",
        saveReason: "Created utility invoice",
        driveActionLabel: "saving utility invoice",
        driveSuccessMessage: "Utility invoice saved to browser and Drive.",
        localMessage: "Utility invoice saved locally. Drive save skipped.",
      });
      return;
    }

    if (securityButton) {
      if (!confirmDiscardInvoiceDraft()) return;
      const invoice = createSecurityDepositInvoiceForTenant(securityButton.dataset.createSecurityDepositInvoice);
      if (!invoice) return;
      await finalizeCreatedInvoices([invoice], {
        workflow: "security",
        saveReason: "Created security deposit invoice",
        driveActionLabel: "saving security deposit invoice",
        driveSuccessMessage: "Security deposit invoice saved to browser and Drive.",
        localMessage: "Security deposit invoice saved locally. Drive save skipped.",
      });
    }
  }

  async function createAllRentInvoices() {
    const summary = currentCycleSummary();
    const tenants = summary.missingRent;
    if (!tenants.length) {
      showToast(`${summary.period} rent invoices are already complete.`);
      return;
    }

    const confirmed = window.confirm(
      `Create ${tenants.length} rent invoice${tenants.length === 1 ? "" : "s"} for ${summary.period}?`
    );
    if (!confirmed || !confirmDiscardInvoiceDraft()) return;

    const createdInvoices = tenants.map((tenant) => createRentInvoiceForTenant(tenant.id, summary)).filter(Boolean);
    if (!createdInvoices.length) {
      showToast("No rent invoices were created.");
      return;
    }

    await finalizeCreatedInvoices(createdInvoices, {
      workflow: "rent",
      saveReason: `Created ${createdInvoices.length} rent invoices`,
      driveActionLabel: "saving rent invoices",
      driveSuccessMessage: `Created ${createdInvoices.length} rent invoices and uploaded PDFs.`,
      localMessage: `Created ${createdInvoices.length} rent invoices locally. Drive save skipped.`,
    });
  }

  async function finalizeCreatedInvoices(invoices, options) {
    if (!invoices.length) return false;
    const { workflow, saveReason, driveActionLabel, driveSuccessMessage, localMessage } = options;
    if (!await saveState(saveReason)) return false;
    selectInvoiceForWorkflow(invoices[0], workflow);
    renderAll();
    setView(workflow, { preserveDraft: true });
    const uploadDraftRevision = draftEditRevision;
    const uploadInvoiceId = selectedInvoiceId;
    const driveSaved = await saveInvoiceArtifactsToDrive(invoices, driveActionLabel);
    if (driveSaved === null) return false;
    if (draftEditRevision !== uploadDraftRevision || selectedInvoiceId !== uploadInvoiceId) {
      showToast(
        driveSaved
          ? "Created invoices were uploaded; the open form has newer unsaved changes."
          : "Created invoices were saved locally; the open form has newer unsaved changes."
      );
      return driveSaved;
    }
    const savedInvoice = state.invoices.find((invoice) => invoice.id === uploadInvoiceId);
    if (savedInvoice) draft = clone(savedInvoice);
    setSavedStateLabel(driveSaved);
    showToast(driveSaved ? driveSuccessMessage : localMessage);
    return driveSaved;
  }

  function selectInvoiceForWorkflow(invoice, workflow) {
    clearInvoiceDraft();
    selectedInvoiceId = invoice.id;
    selectedTenantId = invoice.tenantId;
    draft = clone(invoice);
    currentWorkflow = workflow;
  }

  function createRentInvoiceForTenant(tenantId, summary = currentCycleSummary()) {
    return createCycleInvoiceForTenant(
      tenantId,
      {
        invoiceType: "rent",
        isEligible: (tenant) => tenant?.active !== false,
        invalidMessage: "Choose an active tenant before creating a rent invoice.",
        findExisting: currentRentInvoiceForTenant,
        duplicateMessage: "Rent invoice already exists.",
        billingPeriod: (cycleSummary) => cycleSummary.period,
        lineItems: rentLineItems,
        notes: () => (normalizeInvoiceType(draft.invoiceType) === "rent" ? draft.notes || "" : ""),
      },
      summary
    );
  }

  async function createAllSecurityDepositInvoices() {
    const summary = currentCycleSummary();
    const tenants = summary.missingSecurityDeposits;
    if (!tenants.length) {
      showToast("Security deposit invoices are already issued for all eligible tenants.");
      return;
    }

    const confirmed = window.confirm(
      `Create ${tenants.length} one-time security deposit invoice${
        tenants.length === 1 ? "" : "s"
      } using the ${summary.period} billing period?`
    );
    if (!confirmed || !confirmDiscardInvoiceDraft()) return;

    const createdInvoices = tenants
      .map((tenant) => createSecurityDepositInvoiceForTenant(tenant.id, summary))
      .filter(Boolean);
    if (!createdInvoices.length) {
      showToast("No security deposit invoices were created.");
      return;
    }

    await finalizeCreatedInvoices(createdInvoices, {
      workflow: "security",
      saveReason: `Created ${createdInvoices.length} security deposit invoices`,
      driveActionLabel: "saving security deposit invoices",
      driveSuccessMessage: `Created ${createdInvoices.length} security deposit invoices and uploaded PDFs.`,
      localMessage: `Created ${createdInvoices.length} security deposit invoices locally. Drive save skipped.`,
    });
  }

  function createSecurityDepositInvoiceForTenant(tenantId, summary = currentCycleSummary()) {
    return createCycleInvoiceForTenant(
      tenantId,
      {
        invoiceType: "security",
        isEligible: (tenant) => tenant?.active !== false && toNumber(tenant.securityDeposit) > 0,
        invalidMessage: "Choose an active tenant with a security deposit before creating this invoice.",
        findExisting: securityDepositInvoiceForTenant,
        duplicateMessage: "A security deposit invoice already exists for this tenant.",
        billingPeriod: (cycleSummary) => cycleSummary.period,
        lineItems: securityDepositLineItems,
        notes: () => (normalizeInvoiceType(draft.invoiceType) === "security" ? draft.notes || "" : ""),
      },
      summary
    );
  }

  function createUtilityInvoiceForTenant(
    tenantId,
    baseCalculation = cycleUtilityCalculation,
    summary = currentCycleSummary()
  ) {
    return createCycleInvoiceForTenant(
      tenantId,
      {
        invoiceType: "utility",
        isEligible: (tenant) => isUtilityBillableTenant(tenant) && propertyForTenant(tenant).id === selectedUtilityProperty().id,
        invalidMessage: "Choose a utility-billable tenant at the selected property.",
        findExisting: currentUtilityInvoiceForTenant,
        duplicateMessage: "Utility invoice already exists.",
        billingPeriod: (cycleSummary) => cycleSummary.utilityPeriod,
        notes: () => (normalizeInvoiceType(draft.invoiceType) === "utility" ? draft.notes || "" : ""),
        prepare(invoice, tenant) {
          const tenantCalculation = utilityCalculationForTenant(tenant, baseCalculation);
          const tenantDetails = utilityCalculationDetails(tenantCalculation);
          if (!tenantDetails.hasTotal || tenantDetails.share <= 0) {
            showToast("Enter utility bills and allocation units first.");
            return false;
          }
          invoice.utilityCalculation = tenantCalculation;
          invoice.lineItems = [
            {
              type: "Utility",
              description: utilityLineDescription(tenantCalculation),
              amount: tenantDetails.share,
              generatedUtility: true,
            },
          ];
          return true;
        },
      },
      summary
    );
  }

  function createCycleInvoiceForTenant(tenantId, options, summary = currentCycleSummary()) {
    const tenant = getTenant(tenantId);
    if (!tenant || !options.isEligible(tenant)) {
      showToast(options.invalidMessage);
      return null;
    }
    const duplicateCheckSummary = currentCycleSummary();
    const existing = options.findExisting(tenant.id, duplicateCheckSummary);
    if (existing) {
      openInvoiceById(existing.id, { message: options.duplicateMessage });
      return null;
    }

    const invoice = createBlankInvoice(tenant.id, options.invoiceType);
    invoice.id = cryptoId();
    invoice.dueDate = summary.dueDate;
    invoice.billingPeriod = options.billingPeriod(summary);
    invoice.notes = options.notes?.(tenant, summary) || "";
    invoice.paymentInstructions = state.landlord.paymentInstructions;
    invoice.lineItems = options.lineItems?.(tenant, summary) || invoice.lineItems;
    invoice.status = "open";
    invoice.updatedAt = new Date().toISOString();

    if (options.prepare && !options.prepare(invoice, tenant, summary)) return null;
    if (!confirmLockedInvoiceChange(invoice, `create this ${invoiceTypeLabel(invoice.invoiceType).toLowerCase()} invoice`)) {
      return null;
    }

    state.invoices.push(invoice);
    return invoice;
  }

  function openInvoiceById(invoiceId, options = {}) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice || !confirmDiscardInvoiceDraft()) return false;
    clearInvoiceDraft();
    selectedInvoiceId = invoice.id;
    selectedTenantId = invoice.tenantId;
    draft = clone(invoice);
    currentWorkflow = workflowFromInvoiceType(invoice.invoiceType);
    if (currentWorkflow === "utility") {
      utilityPropertyId = invoice.propertyId || propertyForTenant(getTenant(invoice.tenantId)).id;
      loadUtilityInputs(currentCycleSummary().utilityPeriod);
    }
    renderAll();
    setView(currentWorkflow, { preserveDraft: true });
    if (options.scrollToEditor) {
      document.querySelector(".editor-panel")?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    showToast(options.message || "Invoice opened.");
    return true;
  }

  function renderMetrics() {
    const openInvoices = state.invoices.filter((invoice) => invoice.status !== "paid");
    const paidInvoices = state.invoices.filter((invoice) => invoice.status === "paid");
    const openBalance = openInvoices.reduce((total, invoice) => total + calculateTotal(invoice), 0);
    els.metricTenants.textContent = String(getActiveTenants().length);
    els.metricOpen.textContent = String(openInvoices.length);
    els.metricBalance.textContent = formatMoney(openBalance);
    els.metricPaid.textContent = String(paidInvoices.length);
  }

  function renderOverview(summary = currentCycleSummary()) {
    if (!els.overviewCycleLabel) return;
    els.overviewCycleLabel.textContent = `Rent: ${summary.period} | Utilities: ${summary.utilityPeriod} | Due ${formatDate(summary.dueDate)}`;
    const pending = [
      { view: "rent", label: "Create rent invoices", count: summary.missingRent.length },
      { view: "utility", label: "Calculate utilities", count: summary.missingUtilities.length },
      { view: "security", label: "Create deposit invoices", count: summary.missingSecurityDeposits.length },
    ];
    const remaining = pending.reduce((sum, step) => sum + step.count, 0);
    els.overviewCycleStatus.textContent = remaining ? `${remaining} to bill`
      : summary.openInvoices ? `${summary.openInvoices} open` : "Clear";
    const nextAction = pending.find((step) => step.count > 0);
    els.overviewNextAction.hidden = !nextAction;
    if (nextAction) {
      els.overviewNextAction.dataset.view = nextAction.view;
      els.overviewNextAction.textContent = `${nextAction.label} (${nextAction.count})`;
    }
    els.cycleExpectedRent.textContent = formatMoney(summary.expectedRent);
    els.cycleRentInvoiced.textContent = formatMoney(summary.rentInvoiced);
    els.cycleUtilityInvoiced.textContent = formatMoney(summary.utilityInvoiced);
    els.cycleOpenBalance.textContent = formatMoney(summary.openBalance);
    els.rentWorkflowCount.textContent = `${summary.missingRent.length} remaining`;
    els.utilityWorkflowCount.textContent = `${summary.missingUtilities.length} remaining`;
    els.securityDepositWorkflowCount.textContent = `${summary.missingSecurityDeposits.length} remaining`;
    els.invoiceWorkflowCount.textContent = `${summary.cycleInvoices.length} saved this cycle`;
    els.cycleMissingRent.innerHTML = overviewTenantList(summary.missingRent, "Rent is complete for active tenants.");
    els.cycleMissingUtilities.innerHTML = overviewTenantList(
      summary.missingUtilities,
      "Utility invoices are complete for active tenants."
    );
    els.cycleMissingSecurityDeposits.innerHTML = overviewTenantList(
      summary.missingSecurityDeposits,
      "Every active tenant with a saved deposit already has a one-time security deposit invoice."
    );
    els.overviewInvoiceList.innerHTML = overviewInvoiceList(summary.cycleInvoices);
    renderOperationsDashboard(summary);
  }

  function currentCycleSummary() {
    const rentCycleDate = currentRentCycleDate();
    const period = monthLabel(rentCycleDate);
    const utilityPeriod = monthLabel(previousMonthDate(rentCycleDate));
    const dueDate = toDateInput(firstDayOfMonth(rentCycleDate));
    const activeTenants = getActiveTenants();
    const utilityBillableTenants = getUtilityBillableTenants();
    const securityDepositTenants = getSecurityDepositTenants();
    const cycleInvoices = state.invoices.filter((invoice) => isCurrentCycleInvoice(invoice, period, utilityPeriod));
    const rentInvoiceByTenantId = new Map();
    const utilityInvoiceByTenantId = new Map();
    const securityDepositInvoiceByTenantId = new Map();
    const openCycleInvoices = [];
    let rentInvoiced = 0;
    let utilityInvoiced = 0;
    let openBalance = 0;

    cycleInvoices.forEach((invoice) => {
      if (invoiceIncludesRent(invoice) && !rentInvoiceByTenantId.has(invoice.tenantId)) {
        rentInvoiceByTenantId.set(invoice.tenantId, invoice);
      }
      if (invoiceIncludesUtility(invoice) && !utilityInvoiceByTenantId.has(invoice.tenantId)) {
        utilityInvoiceByTenantId.set(invoice.tenantId, invoice);
      }
      rentInvoiced += invoiceCategoryTotal(invoice, "rent");
      utilityInvoiced += invoiceCategoryTotal(invoice, "utility");
      if (invoice.status !== "paid") {
        openCycleInvoices.push(invoice);
        openBalance += calculateTotal(invoice);
      }
    });

    sortInvoicesByNewest(state.invoices).forEach((invoice) => {
      if (invoiceIncludesSecurityDeposit(invoice) && !securityDepositInvoiceByTenantId.has(invoice.tenantId)) {
        securityDepositInvoiceByTenantId.set(invoice.tenantId, invoice);
      }
    });

    const missingRent = activeTenants.filter((tenant) => !rentInvoiceByTenantId.has(tenant.id));
    const missingUtilities = utilityBillableTenants.filter((tenant) => !utilityInvoiceByTenantId.has(tenant.id));
    const missingSecurityDeposits = securityDepositTenants.filter(
      (tenant) => !securityDepositInvoiceByTenantId.has(tenant.id)
    );

    return {
      period,
      utilityPeriod,
      dueDate,
      activeTenants,
      utilityBillableTenants,
      securityDepositTenants,
      cycleInvoices,
      rentInvoiceByTenantId,
      utilityInvoiceByTenantId,
      securityDepositInvoiceByTenantId,
      expectedRent: activeTenants.reduce((total, tenant) => total + toNumber(tenant.rent), 0),
      rentInvoiced,
      utilityInvoiced,
      openBalance,
      openInvoices: openCycleInvoices.length,
      missingRent,
      missingUtilities,
      missingSecurityDeposits,
    };
  }

  function sameCycle(invoicePeriod, currentPeriod) {
    return normalizeCycleLabel(invoicePeriod) === normalizeCycleLabel(currentPeriod);
  }

  function isCurrentCycleInvoice(invoice, rentPeriod, utilityPeriod) {
    if (invoiceIncludesUtility(invoice) && sameCycle(invoice.billingPeriod, utilityPeriod)) return true;
    if (invoiceIncludesRent(invoice) && sameCycle(invoice.billingPeriod, rentPeriod)) return true;
    if (invoiceIncludesSecurityDeposit(invoice) && sameCycle(invoice.billingPeriod, rentPeriod)) return true;
    return false;
  }

  function normalizeCycleLabel(value) {
    return String(value || monthLabel(new Date()))
      .trim()
      .toLowerCase()
      .replace(/^\d{1,2}\s*[-/]\s*/, "");
  }

  function invoiceIncludesRent(invoice) {
    const type = normalizeInvoiceType(invoice.invoiceType);
    if (type === "rent" || type === "combined") return true;
    if (type === "utility" || type === "security") return false;
    return (invoice.lineItems || []).some((item) => item.type === "Rent");
  }

  function invoiceIncludesUtility(invoice) {
    const type = normalizeInvoiceType(invoice.invoiceType);
    if (type === "utility" || type === "combined") return true;
    if (type === "rent" || type === "security") return false;
    return (invoice.lineItems || []).some((item) => item.type !== "Rent" && item.type !== "Security Deposit");
  }

  function invoiceIncludesSecurityDeposit(invoice) {
    const type = normalizeInvoiceType(invoice.invoiceType);
    if (type === "security") return true;
    return (invoice.lineItems || []).some((item) => item.type === "Security Deposit");
  }

  function invoiceCategoryTotal(invoice, category) {
    const lineTotal = (invoice.lineItems || []).reduce((total, item) => {
      const isRent = item.type === "Rent";
      const isSecurityDeposit = item.type === "Security Deposit";
      const isUtility = !isRent && !isSecurityDeposit;
      if (category === "rent" && isRent) return total + toNumber(item.amount);
      if (category === "utility" && isUtility) return total + toNumber(item.amount);
      if (category === "security" && isSecurityDeposit) return total + toNumber(item.amount);
      return total;
    }, 0);
    if (lineTotal) return lineTotal;
    const type = normalizeInvoiceType(invoice.invoiceType);
    if (
      (category === "rent" && type === "rent") ||
      (category === "utility" && type === "utility") ||
      (category === "security" && type === "security")
    ) {
      return calculateTotal(invoice);
    }
    return 0;
  }

  function overviewTenantList(tenants, completeMessage) {
    if (!tenants.length) return `<div class="empty-state">${escapeHtml(completeMessage)}</div>`;
    return tenants
      .map((tenant) => {
        const label = [tenant.name, tenant.unit].filter(Boolean).join(" - ");
        return `<div class="overview-list-item">${escapeHtml(label || "Tenant")}</div>`;
      })
      .join("");
  }

  function overviewInvoiceList(invoices) {
    if (!invoices.length) return `<div class="empty-state">No invoices saved for this billing period yet.</div>`;
    return sortInvoicesByNewest(invoices).map((invoice) => renderInvoiceCard(invoice)).join("");
  }

  function renderOperationsDashboard(summary = currentCycleSummary()) {
    if (!els.billingHealthList || !els.billingActionList) return;
    const report = buildBillingHealthReport(summary);
    els.billingHealthScore.textContent = `${report.score}%`;
    els.billingHealthList.innerHTML = renderOperationsItems(report.checks, "No urgent billing health issues.");
    els.billingActionList.innerHTML = renderOperationsItems(report.actions, "No cycle actions are pending.");
    if (els.delinquencyList) {
      els.delinquencyList.innerHTML = renderInvoiceActionItems(
        report.overdueInvoices,
        "No overdue open balances.",
        (invoice) => {
          const days = daysPastDue(invoice);
          return `${formatMoney(calculateTotal(invoice))} due ${formatDate(invoice.dueDate)}${
            days ? `, ${days} day${days === 1 ? "" : "s"} late` : ""
          }.`;
        }
      );
    }
    if (els.communicationDraftList) {
      els.communicationDraftList.innerHTML = renderCommunicationDrafts(report.communicationInvoices);
    }
  }

  function buildBillingHealthReport(summary = currentCycleSummary()) {
    const checks = [];
    const actions = [];
    const overdueInvoices = getOverdueInvoices();
    const communicationInvoices = getCommunicationDraftInvoices();
    const duplicateInvoices = findDuplicateInvoices();
    const missingEmailTenants = summary.activeTenants.filter((tenant) => !String(tenant.email || "").trim());
    const missingRentTenants = summary.activeTenants.filter((tenant) => toNumber(tenant.rent) <= 0);
    const utilityUnitIssues = summary.utilityBillableTenants.filter((tenant) => toNumber(tenant.utilityUnits) <= 0);
    const paidBalanceInvoices = state.invoices.filter(
      (invoice) => invoice.status === "paid" && calculateTotal(invoice) > 0
    );
    const cyclePeriods = cycleLockPeriods(summary);
    const lockedCyclePeriods = cyclePeriods.filter((period) => periodIsLocked(period.label));
    const missingWorkCount =
      summary.missingRent.length + summary.missingUtilities.length + summary.missingSecurityDeposits.length;

    if (!summary.activeTenants.length) {
      checks.push({
        tone: "critical",
        title: "No active tenants",
        detail: "Add or reactivate tenants before billing this cycle.",
        actionLabel: "Open tenants",
        actionView: "tenants",
      });
    } else {
      checks.push({
        tone: "good",
        title: "Active tenant list ready",
        detail: `${summary.activeTenants.length} active tenant${summary.activeTenants.length === 1 ? "" : "s"} available for billing.`,
      });
    }

    if (missingRentTenants.length) {
      checks.push({
        tone: "critical",
        title: "Tenant rent missing",
        detail: `${missingRentTenants.length} active tenant${missingRentTenants.length === 1 ? "" : "s"} have no monthly rent amount.`,
        actionLabel: "Fix tenants",
        actionView: "tenants",
      });
    }

    if (missingEmailTenants.length) {
      checks.push({
        tone: "warning",
        title: "Tenant email missing",
        detail: `${missingEmailTenants.length} active tenant${missingEmailTenants.length === 1 ? "" : "s"} need an email before communication drafts are complete.`,
        actionLabel: "Open tenants",
        actionView: "tenants",
      });
    }

    if (utilityUnitIssues.length) {
      checks.push({
        tone: "warning",
        title: "Utility allocation needs review",
        detail: `${utilityUnitIssues.length} utility-billable tenant${utilityUnitIssues.length === 1 ? "" : "s"} have zero occupancy units.`,
        actionLabel: "Fix tenants",
        actionView: "tenants",
      });
    }

    if (duplicateInvoices.length) {
      checks.push({
        tone: "warning",
        title: "Possible duplicate invoices",
        detail: `${duplicateInvoices.length} repeated invoice${
          duplicateInvoices.length === 1 ? "" : "s"
        } found by tenant/type/period or one-time deposit issuance.`,
        actionLabel: "Review invoices",
        actionView: "invoices",
      });
    } else {
      checks.push({
        tone: "good",
        title: "Duplicate check clear",
        detail: "Saved invoices do not repeat tenant/type/period combinations or one-time deposit charges.",
      });
    }

    if (paidBalanceInvoices.length) {
      checks.push({
        tone: "critical",
        title: "Paid invoice balance mismatch",
        detail: `${paidBalanceInvoices.length} paid invoice${paidBalanceInvoices.length === 1 ? "" : "s"} still show a balance.`,
        actionLabel: "Review invoices",
        actionView: "invoices",
      });
    }

    if (overdueInvoices.length) {
      checks.push({
        tone: "warning",
        title: "Open balances past due",
        detail: `${overdueInvoices.length} invoice${overdueInvoices.length === 1 ? " is" : "s are"} overdue.`,
      });
    } else {
      checks.push({
        tone: "good",
        title: "No overdue open balances",
        detail: "Open invoices are not past their due date.",
      });
    }

    if (lockedCyclePeriods.length === cyclePeriods.length && cyclePeriods.length) {
      checks.push({
        tone: "good",
        title: "Current cycle locked",
        detail: `${cyclePeriods.map((period) => period.label).join(" and ")} require confirmation before changes.`,
      });
    } else if (!missingWorkCount && !overdueInvoices.length) {
      checks.push({
        tone: "info",
        title: "Cycle ready to close",
        detail: "All current-cycle billing is complete. Lock the reviewed periods after final review.",
      });
    }

    if (summary.missingRent.length) {
      actions.push({
        tone: "warning",
        title: "Create rent invoices",
        detail: `${summary.missingRent.length} active tenant${summary.missingRent.length === 1 ? "" : "s"} still need ${summary.period} rent.`,
        actionLabel: "Open rent",
        actionView: "rent",
      });
    }
    if (summary.missingUtilities.length) {
      actions.push({
        tone: "warning",
        title: "Calculate utilities",
        detail: `${summary.missingUtilities.length} utility-billable tenant${summary.missingUtilities.length === 1 ? "" : "s"} still need ${summary.utilityPeriod} utilities.`,
        actionLabel: "Open utilities",
        actionView: "utility",
      });
    }
    if (summary.missingSecurityDeposits.length) {
      actions.push({
        tone: "warning",
        title: "Create security deposit invoices",
        detail: `${summary.missingSecurityDeposits.length} tenant${
          summary.missingSecurityDeposits.length === 1 ? "" : "s"
        } still need a one-time deposit invoice.`,
        actionLabel: "Open deposits",
        actionView: "security",
      });
    }
    if (overdueInvoices.length) {
      actions.push({
        tone: "warning",
        title: "Follow up on overdue balances",
        detail: `${formatMoney(overdueInvoices.reduce((total, invoice) => total + calculateTotal(invoice), 0))} is past due.`,
        actionLabel: "Review invoices",
        actionView: "invoices",
      });
    }
    if (!missingWorkCount && !overdueInvoices.length && lockedCyclePeriods.length < cyclePeriods.length) {
      actions.push({
        tone: "info",
        title: "Lock reviewed periods",
        detail: "Locking adds a confirmation step before invoices in the current rent and utility periods can change.",
        actionLabel: "Lock cycle",
        lockCurrentCycle: true,
      });
    }

    const penalty = checks.reduce((total, item) => {
      if (item.tone === "critical") return total + 25;
      if (item.tone === "warning") return total + 12;
      return total;
    }, 0);

    return {
      checks,
      actions,
      overdueInvoices,
      communicationInvoices,
      score: Math.max(0, Math.min(100, 100 - penalty)),
    };
  }

  function renderOperationsItems(items, emptyMessage) {
    if (!items.length) return `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`;
    return items
      .map((item) => {
        const action = operationActionButton(item);
        return `
          <article class="operations-item is-${escapeAttr(item.tone || "info")}">
            <div>
              <strong>${escapeHtml(item.title)}</strong>
              <p>${escapeHtml(item.detail)}</p>
            </div>
            ${action ? `<div class="card-actions">${action}</div>` : ""}
          </article>`;
      })
      .join("");
  }

  function operationActionButton(item) {
    if (!item.actionLabel) return "";
    if (item.actionView) {
      return `<button class="small-button" data-open-view="${escapeAttr(item.actionView)}" type="button">${escapeHtml(
        item.actionLabel
      )}</button>`;
    }
    if (item.lockCurrentCycle) {
      return `<button class="small-button" data-lock-current-cycle type="button">${escapeHtml(item.actionLabel)}</button>`;
    }
    return "";
  }

  function renderInvoiceActionItems(invoices, emptyMessage, detailForInvoice) {
    if (!invoices.length) return `<div class="empty-state">${escapeHtml(emptyMessage)}</div>`;
    return invoices
      .map((invoice) =>
        renderInvoiceMiniItem(invoice, detailForInvoice(invoice), {
          includePayment: true,
          emailPurpose: "payment_reminder",
        })
      )
      .join("");
  }

  function renderCommunicationDrafts(invoices) {
    if (!invoices.length) return `<div class="empty-state">No open invoice messages to prepare.</div>`;
    return invoices
      .map((invoice) => {
        const tenant = getTenant(invoice.tenantId);
        const email = buildInvoiceEmail("payment_reminder", invoice);
        return renderInvoiceMiniItem(invoice, email.subject, {
          tone: tenant?.email ? "info" : "warning",
          includePayment: false,
          emailPurpose: "payment_reminder",
        });
      })
      .join("");
  }

  function renderInvoiceMiniItem(invoice, detail, options = {}) {
    const tenant = getTenant(invoice.tenantId);
    const tone = options.tone || (daysPastDue(invoice) ? "warning" : "info");
    const paid = isInvoicePaid(invoice);
    const paymentAction = options.includePayment
      ? `<button class="small-button" data-toggle-paid-invoice="${escapeAttr(invoice.id)}" data-paid="${
          paid ? "false" : "true"
        }" type="button">${paid ? "Reopen" : "Mark paid"}</button>`
      : "";
    return `
      <article class="operations-item is-${escapeAttr(tone)}">
        <div>
          <strong>${escapeHtml(invoice.invoiceNumber || "Invoice")} - ${escapeHtml(tenantDisplayLabel(tenant))}</strong>
          <p>${escapeHtml(detail)}</p>
        </div>
        <div class="card-actions">
          <button class="small-button" data-load-invoice="${escapeAttr(invoice.id)}" type="button">Open</button>
          ${renderInvoiceEmailAction(invoice, options.emailPurpose || "workflow")}
          ${paymentAction}
          ${options.extraActions || ""}
        </div>
      </article>`;
  }

  function handleOperationsActionClick(event) {
    const viewButton = event.target.closest("[data-open-view]");
    const lockButton = event.target.closest("[data-lock-current-cycle]");
    const invoiceAction = event.target.closest(
      "[data-load-invoice], [data-toggle-paid-invoice], [data-delete-invoice], [data-email-invoice]"
    );

    if (viewButton) {
      setView(viewButton.dataset.openView);
      return;
    }
    if (lockButton) {
      lockCurrentCycle();
      return;
    }
    if (invoiceAction) {
      handleInvoiceHistoryClick(event);
    }
  }

  function getOverdueInvoices() {
    return state.invoices
      .filter((invoice) => invoice.status !== "paid" && calculateTotal(invoice) > 0 && daysPastDue(invoice) > 0)
      .sort(compareInvoicesByDueDate);
  }

  function getCommunicationDraftInvoices() {
    return state.invoices
      .filter((invoice) => invoice.status !== "paid" && calculateTotal(invoice) > 0)
      .sort(compareInvoicesByDueDate)
      .slice(0, 5);
  }

  function compareInvoicesByDueDate(a, b) {
    const dueA = parseDateInput(a.dueDate)?.getTime() || Number.MAX_SAFE_INTEGER;
    const dueB = parseDateInput(b.dueDate)?.getTime() || Number.MAX_SAFE_INTEGER;
    if (dueA !== dueB) return dueA - dueB;
    return `${a.invoiceNumber || ""}`.localeCompare(`${b.invoiceNumber || ""}`);
  }

  function daysPastDue(invoice) {
    const dueDate = parseDateInput(invoice?.dueDate);
    if (!dueDate) return 0;
    const today = parseDateInput(toDateInput(new Date()));
    return Math.max(0, Math.floor((today.getTime() - dueDate.getTime()) / 86400000));
  }

  function findDuplicateInvoices() {
    const seen = new Map();
    const duplicates = [];
    state.invoices.forEach((invoice) => {
      if (!invoice.tenantId) return;
      const isSecurityDeposit = invoiceIncludesSecurityDeposit(invoice);
      if (!isSecurityDeposit && !invoice.billingPeriod) return;
      const key = isSecurityDeposit
        ? [invoice.tenantId, "security-deposit-once"].join("|")
        : [
            invoice.tenantId,
            normalizeInvoiceType(invoice.invoiceType),
            normalizeCycleLabel(invoice.billingPeriod),
          ].join("|");
      if (seen.has(key)) {
        duplicates.push(invoice);
      } else {
        seen.set(key, invoice);
      }
    });
    return duplicates;
  }

  function emailPurposeForInvoice(invoice, requestedPurpose = "") {
    const available = availableEmailPurposes(invoice);
    if (EMAIL_PURPOSES.has(requestedPurpose) && available.includes(requestedPurpose)) return requestedPurpose;
    if (requestedPurpose === "overdue" || requestedPurpose === "communication") {
      if (available.includes("payment_reminder")) return "payment_reminder";
    }
    if (
      available.includes("payment_received") &&
      (invoice?.status === "paid" || invoice?.status === "partial")
    ) {
      return "payment_received";
    }
    if (available.includes("new_invoice")) return "new_invoice";
    return available[0] || "";
  }

  function availableEmailPurposes(invoice) {
    const status = normalizeInvoiceStatus(invoice?.status);
    const hasPayment = normalizeInvoicePayments(invoice?.payments).length > 0;
    const balance = calculateTotal(invoice || {});
    if (status === "paid") return hasPayment ? ["payment_received"] : [];
    if (status === "partial") {
      return [
        ...(hasPayment ? ["payment_received"] : []),
        ...(balance > 0 ? ["payment_reminder"] : []),
      ];
    }
    return ["new_invoice", ...(balance > 0 ? ["payment_reminder"] : [])];
  }

  function renderInvoiceEmailAction(invoice, requestedPurpose = "workflow") {
    const purpose = emailPurposeForInvoice(invoice, requestedPurpose);
    if (!purpose) {
      return '<button class="small-button" type="button" disabled title="No recorded payment details are available for this paid invoice.">Email unavailable</button>';
    }
    const label = purpose === "payment_received" ? "Receipt" : "Email";
    return `<button class="small-button" data-email-invoice="${escapeAttr(
      invoice.id
    )}" data-email-purpose="${escapeAttr(purpose)}" type="button">${label}</button>`;
  }

  function buildInvoiceEmail(purpose, invoice, payment) {
    if (!EMAIL_PURPOSES.has(purpose)) throw new Error("Choose a valid email context.");
    if (!invoice) throw new Error("The invoice is no longer available.");
    if (!availableEmailPurposes(invoice).includes(purpose)) {
      if (purpose === "payment_received") throw new Error("Record a payment before preparing a payment email.");
      if (purpose === "payment_reminder") throw new Error("A paid or zero-balance invoice cannot receive a reminder.");
      throw new Error("New-invoice email is available only for an open invoice.");
    }

    const tenant = getTenant(invoice.tenantId);
    const landlord = state.landlord || {};
    const firstName = emailTextPart(tenant?.name).split(/\s+/)[0] || "there";
    const invoiceNumber = emailTextPart(invoice.invoiceNumber) || "your invoice";
    const invoiceType = emailTextPart(invoiceTypeLabel(invoice.invoiceType)).toLowerCase().replace(/ invoice$/, "") || "rental";
    const billingPeriod = emailTextPart(invoice.billingPeriod) || "the current billing period";
    const balance = calculateTotal(invoice);
    const signOff = ["", "Thank you,", emailTextPart(landlord.name) || "Rent Ledger"];
    const paymentInstructions = String(invoice.paymentInstructions || landlord.paymentInstructions || "").trim();
    let subject = "";
    let lines = [];

    if (purpose === "new_invoice") {
      subject = `New ${invoiceType} invoice ${invoiceNumber} - ${billingPeriod}`;
      lines = [
        `Hello ${firstName},`,
        "",
        `Your new ${invoiceType} invoice ${invoiceNumber} for ${billingPeriod} is ready.`,
        `Amount due: ${formatMoney(balance)}`,
        invoice.dueDate ? `Due date: ${formatDate(invoice.dueDate)}` : null,
        paymentInstructions ? `Payment instructions: ${paymentInstructions}` : null,
        "The invoice PDF is attached.",
        ...signOff,
      ];
    } else if (purpose === "payment_received") {
      const latestPayment = payment || latestInvoicePayment(invoice);
      if (!latestPayment || toNumber(latestPayment.amount) <= 0) {
        throw new Error("Record a payment before preparing a payment email.");
      }
      const paidInFull = invoice.status === "paid" || balance <= 0;
      subject = paidInFull
        ? `Payment received - ${invoiceNumber} paid in full`
        : `Partial payment received - ${invoiceNumber}`;
      lines = [
        `Hello ${firstName},`,
        "",
        `We received your ${paidInFull ? "payment" : "partial payment"} of ${formatMoney(
          latestPayment.amount
        )} on ${formatDate(latestPayment.date) || "the recorded payment date"} for invoice ${invoiceNumber}.`,
        paidInFull
          ? "This invoice is now paid in full."
          : `Remaining balance: ${formatMoney(balance)}`,
        ...signOff,
      ];
    } else {
      const overdueDays = daysPastDue(invoice);
      const today = toDateInput(new Date());
      const dueLine = overdueDays
        ? `The ${invoice.status === "partial" ? "remaining " : ""}balance was due ${formatDate(
            invoice.dueDate
          )} and is ${overdueDays} day${overdueDays === 1 ? "" : "s"} overdue.`
        : invoice.dueDate === today
          ? "The balance is due today."
          : invoice.dueDate
            ? `The balance is due ${formatDate(invoice.dueDate)}.`
            : null;
      subject = `Payment reminder - ${invoiceNumber} - ${formatMoney(balance)} due`;
      lines = [
        `Hello ${firstName},`,
        "",
        `This is a payment reminder for invoice ${invoiceNumber} (${invoiceType}) for ${billingPeriod}.`,
        `${invoice.status === "partial" ? "Remaining balance" : "Balance due"}: ${formatMoney(balance)}`,
        dueLine,
        paymentInstructions ? `Payment instructions: ${paymentInstructions}` : null,
        "The current invoice PDF is attached.",
        ...signOff,
      ];
    }

    return {
      purpose,
      subject: emailTextPart(subject),
      body: lines.filter((line) => line !== null).join("\n"),
      attachPdf: purpose === "new_invoice" || purpose === "payment_reminder",
      attachmentName: invoicePdfFileName(invoice, tenant),
    };
  }

  function latestInvoicePayment(invoice) {
    const payments = normalizeInvoicePayments(invoice?.payments);
    return payments[payments.length - 1] || null;
  }

  function emailTextPart(value) {
    return String(value || "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function openEmailDialog(invoiceId, purpose) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice || !els.emailDialog) return;
    const selectedPurpose = emailPurposeForInvoice(invoice, purpose);
    if (!selectedPurpose) {
      showToast("No recorded payment details are available for this paid invoice.");
      return;
    }
    const tenant = getTenant(invoice.tenantId);
    emailDialogState = {
      invoiceId: invoice.id,
      fingerprint: invoiceReviewFingerprint(invoice, tenant, state.landlord),
      purpose: selectedPurpose,
      returnFocus: document.activeElement,
    };

    configureEmailPurposeOptions(invoice, selectedPurpose);
    els.emailDialogTitle.textContent = `Email ${invoice.invoiceNumber || "invoice"}`;
    els.emailFrom.value = String(state.landlord.email || "").trim();
    els.emailAccount.value = emailAccountEmail;
    els.emailTo.value = String(tenant?.email || "").trim();
    els.emailFrom.readOnly = true;
    els.emailAccount.readOnly = true;
    els.emailTo.readOnly = true;
    try {
      applyEmailDraft(buildInvoiceEmail(selectedPurpose, invoice));
      setEmailDialogStatus(emailDialogReadyMessage());
    } catch (error) {
      els.emailSubject.value = "";
      els.emailBody.value = "";
      els.emailAttachmentRow.hidden = true;
      els.emailAttachmentName.textContent = "No attachment";
      setEmailDialogStatus(error.message || "This email context is not available.", "error");
    }
    els.emailDialog.hidden = false;
    updateEmailDialogControls();
    els.emailSubject.focus();
  }

  function configureEmailPurposeOptions(invoice, selectedPurpose) {
    if (!els.emailPurpose) return;
    const available = new Set(availableEmailPurposes(invoice));
    [...els.emailPurpose.options].forEach((option) => {
      option.disabled = !available.has(option.value);
    });
    els.emailPurpose.value = selectedPurpose;
  }

  function refreshEmailDraftForPurpose() {
    if (!emailDialogState) return;
    const invoice = state.invoices.find((item) => item.id === emailDialogState.invoiceId);
    if (!invoice) {
      setEmailDialogStatus("This invoice is no longer available.", "error");
      updateEmailDialogControls();
      return;
    }
    const purpose = els.emailPurpose.value;
    try {
      const message = buildInvoiceEmail(purpose, invoice);
      emailDialogState.purpose = purpose;
      applyEmailDraft(message);
      setEmailDialogStatus(emailDialogReadyMessage());
    } catch (error) {
      setEmailDialogStatus(error.message || "Choose another email context.", "error");
    }
    updateEmailDialogControls();
  }

  function applyEmailDraft(message) {
    els.emailSubject.value = message.subject;
    els.emailBody.value = message.body;
    els.emailAttachmentRow.hidden = !message.attachPdf;
    els.emailAttachmentName.textContent = message.attachPdf ? message.attachmentName : "No attachment";
  }

  function emailDialogReadyMessage() {
    if (!emailOriginAllowed()) {
      return `Direct send is available only at ${EMAIL_PRODUCTION_ORIGIN}. You can still copy this reviewed email.`;
    }
    if (!emailAccessToken || !emailAccountEmail) {
      return "Send will ask Google to authorize Gmail. You can also connect first in Settings.";
    }
    const from = String(state.landlord.email || "").trim();
    if (from && from.toLowerCase() !== emailAccountEmail.toLowerCase()) {
      return `${from} must be a verified Send mail as alias of ${emailAccountEmail}.`;
    }
    return `Ready to send from ${from || "the saved landlord email"}.`;
  }

  function updateEmailDialogControls() {
    if (!els.emailSend) return;
    const invoice = emailDialogState
      ? state.invoices.find((item) => item.id === emailDialogState.invoiceId)
      : null;
    const purpose = els.emailPurpose?.value || "";
    const purposeAllowed = invoice && availableEmailPurposes(invoice).includes(purpose);
    els.emailSend.disabled =
      emailSendInFlight ||
      !emailOriginAllowed() ||
      !isValidGoogleClientId(appSettings.emailGoogleClientId) ||
      Boolean(emailDialogState?.sentMessageId) ||
      Boolean(emailDialogState?.deliveryUncertain) ||
      !purposeAllowed;
    if (els.emailCopy) els.emailCopy.disabled = emailSendInFlight || !emailDialogState;
    if (els.emailCancel) els.emailCancel.disabled = emailSendInFlight;
    if (els.emailPurpose) els.emailPurpose.disabled = emailSendInFlight;
    if (els.emailSubject) els.emailSubject.disabled = emailSendInFlight;
    if (els.emailBody) els.emailBody.disabled = emailSendInFlight;
    els.emailSend.textContent = emailDialogState?.sentMessageId
      ? "Sent"
      : emailSendInFlight
        ? "Sending..."
        : emailDialogState?.deliveryUncertain
          ? "Check Sent"
          : "Send";
  }

  function handleEmailDialogKeydown(event) {
    if (!emailDialogState || !els.emailDialog || els.emailDialog.hidden) return;
    if (event.key === "Escape" && !emailSendInFlight) {
      event.preventDefault();
      closeEmailDialog();
      return;
    }
    trapDialogTab(event, els.emailDialog);
  }

  function trapDialogTab(event, dialog) {
    if (event.key !== "Tab") return;
    const focusable = [...dialog.querySelectorAll(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
    )].filter((element) => !element.hidden && element.getClientRects().length > 0);
    if (!focusable.length) {
      event.preventDefault();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }

  function closeEmailDialog() {
    if (emailSendInFlight || !els.emailDialog) return;
    const returnFocus = emailDialogState?.returnFocus;
    emailDialogState = null;
    els.emailDialog.hidden = true;
    setEmailDialogStatus("");
    if (returnFocus && document.contains(returnFocus) && typeof returnFocus.focus === "function") returnFocus.focus();
  }

  async function copyReviewedEmail() {
    if (!emailDialogState) return;
    const subject = String(els.emailSubject.value || "").trim();
    const body = String(els.emailBody.value || "").trim();
    try {
      await navigator.clipboard.writeText([`Subject: ${subject}`, "", body].join("\n"));
      setEmailDialogStatus("Reviewed subject and message copied.");
      showToast("Email copied.");
    } catch (error) {
      console.warn("Unable to copy the reviewed email.", error);
      setEmailDialogStatus("Copy is unavailable in this browser.", "error");
      showToast("Copy unavailable in this browser.");
    }
  }

  function setEmailDialogStatus(message, tone = "") {
    if (!els.emailDialogStatus) return;
    els.emailDialogStatus.textContent = message || "";
    els.emailDialogStatus.dataset.tone = tone;
    els.emailDialogStatus.classList.toggle("is-error", tone === "error");
    els.emailDialogStatus.classList.toggle("is-success", tone === "success");
  }

  async function sendInvoiceEmail() {
    if (emailSendInFlight || !emailDialogState || emailDialogState.sentMessageId || emailDialogState.deliveryUncertain) return;
    saveEmailSettings(false);
    if (!emailOriginAllowed()) {
      setEmailDialogStatus(`Direct email is available only at ${EMAIL_PRODUCTION_ORIGIN}.`, "error");
      return;
    }
    if (!isValidGoogleClientId(appSettings.emailGoogleClientId)) {
      setEmailDialogStatus("Add a valid dedicated Gmail OAuth client ID in Settings.", "error");
      return;
    }

    emailSendInFlight = true;
    updateEmailDialogControls();
    try {
      let invoice = await assertEmailDialogCurrent();
      const tenant = getTenant(invoice.tenantId);
      const purpose = els.emailPurpose.value;
      const from = validateEmailAddress(els.emailFrom.value, "Landlord From address");
      const to = validateEmailAddress(els.emailTo.value, "Tenant recipient");
      const expectedFrom = validateEmailAddress(state.landlord.email, "Saved landlord email");
      const expectedTo = validateEmailAddress(tenant?.email, "Saved tenant email");
      if (from.toLowerCase() !== expectedFrom.toLowerCase() || to.toLowerCase() !== expectedTo.toLowerCase()) {
        throw new Error("The sender or recipient changed. Close this dialog and review the saved contact details.");
      }
      const subject = assertSafeHeaderValue(els.emailSubject.value, "Subject", 180);
      const body = String(els.emailBody.value || "").trim();
      if (!body) throw new Error("Enter an email message before sending.");
      if (body.length > 200000) throw new Error("The email message is too long to send safely.");

      if (!emailAccessToken) {
        setEmailDialogStatus("Google confirmation is required before this email can send.");
        await requestEmailAccess(appSettings.emailRemembered ? "" : "consent");
      }
      if (!emailAccountEmail) {
        const account = await fetchEmailAccount();
        emailAccountEmail = validateEmailAddress(account.email, "Google account");
        appSettings.emailRemembered = true;
        localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
        renderEmailStatus();
        updateEmailDialogAccount();
      }

      invoice = await assertEmailDialogCurrent();
      const reviewedMessage = buildInvoiceEmail(purpose, invoice);
      const attachment = reviewedMessage.attachPdf
        ? {
            blob: createInvoicePdfBlob(invoice),
            fileName: reviewedMessage.attachmentName,
          }
        : null;
      const raw = await buildGmailRawMessage({ from, to, subject, body, attachment });
      await assertEmailDialogCurrent();
      setEmailDialogStatus(`Sending through Gmail as ${emailAccountEmail}...`);
      let response;
      let responseBody;
      try {
        response = await fetchEmailRequest(
          EMAIL_SEND_URL,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${emailAccessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ raw }),
          },
          EMAIL_SEND_TIMEOUT_MS,
          true
        );
        responseBody = await readEmailApiResponse(response);
      } catch (error) {
        error.deliveryUncertain = true;
        throw error;
      }
      if (!response.ok) {
        const error = new Error(`GMAIL_SEND_${response.status}`);
        error.status = response.status;
        error.responseBody = responseBody;
        throw error;
      }
      if (!responseBody?.id) {
        const error = new Error("GMAIL_SEND_UNCONFIRMED");
        error.deliveryUncertain = true;
        throw error;
      }

      emailDialogState.sentMessageId = responseBody.id;
      setEmailDialogStatus(`Sent to ${to} through Gmail.`, "success");
      updateEmailDialogControls();
      const auditSaved = await persistEmailAudit({
        purpose,
        invoiceNumber: invoice.invoiceNumber || "Invoice",
        sender: from,
        recipient: to,
      });
      if (!auditSaved) {
        setEmailDialogStatus(`Sent to ${to} through Gmail. The local audit entry could not be saved.`, "error");
      }
      showToast("Email sent.");
    } catch (error) {
      console.error(error);
      handleEmailSendError(error);
    } finally {
      emailSendInFlight = false;
      renderEmailStatus();
      updateEmailDialogControls();
    }
  }

  async function assertEmailDialogCurrent() {
    await localWrite;
    await refreshVault();
    if (!emailDialogState) throw new Error("Close and reopen the email review.");
    if (stateReplacementIsPending()) {
      throw new Error("Data was replaced in another tab. Close this email and review the current invoice before sending.");
    }
    const invoice = state.invoices.find((item) => item.id === emailDialogState.invoiceId);
    const tenant = invoice ? getTenant(invoice.tenantId) : null;
    if (!invoice || invoiceReviewFingerprint(invoice, tenant, state.landlord) !== emailDialogState.fingerprint) {
      throw new Error("Invoice or contact details changed. Close this email and review the current data before sending.");
    }
    const storedFingerprint = storedEmailInvoiceFingerprint(emailDialogState.invoiceId);
    if (!storedFingerprint || storedFingerprint !== emailDialogState.fingerprint) {
      throw new Error("Invoice data changed in another tab. Close this email and review it again before sending.");
    }
    if (!availableEmailPurposes(invoice).includes(els.emailPurpose.value)) {
      throw new Error("This email context is no longer valid for the invoice.");
    }
    return invoice;
  }

  function invoiceReviewFingerprint(invoice, tenant, landlord) {
    if (!invoice) return "";
    return JSON.stringify({
      invoice: {
        id: String(invoice.id || ""),
        tenantId: String(invoice.tenantId || ""),
        invoiceType: normalizeInvoiceType(invoice.invoiceType),
        invoiceNumber: String(invoice.invoiceNumber || ""),
        issueDate: String(invoice.issueDate || ""),
        dueDate: String(invoice.dueDate || ""),
        billingPeriod: String(invoice.billingPeriod || ""),
        propertyId: String(invoice.propertyId || ""),
        propertyName: String(invoice.propertyName || ""),
        lineItems: (Array.isArray(invoice.lineItems) ? invoice.lineItems : []).map((item) => ({
          type: String(item?.type || ""),
          description: String(item?.description || ""),
          amount: toNumber(item?.amount),
          generatedUtility: Boolean(item?.generatedUtility),
        })),
        utilityCalculation: normalizeUtilityCalculation(invoice.utilityCalculation),
        previousBalance: toNumber(invoice.previousBalance),
        credits: toNumber(invoice.credits),
        payments: (Array.isArray(invoice.payments) ? invoice.payments : []).map((payment) => ({
          date: String(payment?.date || ""),
          amount: toNumber(payment?.amount),
          method: String(payment?.method || "Payment"),
        })),
        status: normalizeInvoiceStatus(invoice.status),
        notes: String(invoice.notes || ""),
        paymentInstructions: String(invoice.paymentInstructions || ""),
      },
      tenant: tenant
        ? {
            name: String(tenant.name || ""),
            unit: String(tenant.unit || ""),
            address: String(tenant.address || ""),
            email: String(tenant.email || ""),
            phone: String(tenant.phone || ""),
          }
        : null,
      landlord: {
        name: String(landlord?.name || ""),
        address: String(landlord?.address || ""),
        email: String(landlord?.email || ""),
        phone: String(landlord?.phone || ""),
        paymentInstructions: String(landlord?.paymentInstructions || ""),
      },
    });
  }

  function storedEmailInvoiceFingerprint(invoiceId) {
    try {
      const stored = JSON.parse(ledgerValue(STORAGE_KEY) || "{}");
      const invoices = Array.isArray(stored.invoices) ? stored.invoices : [];
      const tenants = Array.isArray(stored.tenants) ? stored.tenants : [];
      const invoice = invoices.find((item) => item?.id === invoiceId);
      const tenant = invoice ? tenants.find((item) => item?.id === invoice.tenantId) : null;
      return invoiceReviewFingerprint(invoice, tenant, stored.landlord || {});
    } catch (error) {
      console.warn("Unable to verify the saved invoice before email.", error);
      return "";
    }
  }

  function validateEmailAddress(value, label) {
    const email = String(value || "").trim();
    assertSafeHeaderValue(email, label);
    if (
      email.length > 254 ||
      !/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+$/i.test(email)
    ) {
      throw new Error(`${label} is missing or invalid.`);
    }
    return email;
  }

  function assertSafeHeaderValue(value, label, maxLength = 998) {
    const text = String(value || "").trim();
    if (!text) throw new Error(`${label} is required.`);
    if (/[\r\n\u0000]/.test(text)) throw new Error(`${label} contains an unsafe line break.`);
    if (text.length > maxLength) throw new Error(`${label} is too long.`);
    return text;
  }

  async function buildGmailRawMessage(message) {
    const from = validateEmailAddress(message?.from, "From address");
    const to = validateEmailAddress(message?.to, "Recipient");
    const subject = assertSafeHeaderValue(message?.subject, "Subject", 180);
    const body = String(message?.body || "").replace(/\r?\n/g, "\r\n");
    const headers = [
      "MIME-Version: 1.0",
      `From: <${from}>`,
      `To: <${to}>`,
      `Subject: ${encodeMimeHeader(subject)}`,
    ];
    let mime = "";

    if (!message?.attachment) {
      mime = [
        ...headers,
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        wrapMimeBase64(textToBase64(body)),
      ].join("\r\n");
    } else {
      const boundary = `rent-ledger-${cryptoId().replace(/[^A-Za-z0-9-]/g, "")}`;
      const fileName = sanitizeEmailAttachmentName(message.attachment.fileName);
      const fallbackName = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "invoice.pdf";
      const encodedName = encodeURIComponent(fileName).replace(/[!'()*]/g, (character) =>
        `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      );
      const attachmentBytes = new Uint8Array(await message.attachment.blob.arrayBuffer());
      mime = [
        ...headers,
        `Content-Type: multipart/mixed; boundary="${boundary}"`,
        "",
        `--${boundary}`,
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        wrapMimeBase64(textToBase64(body)),
        `--${boundary}`,
        `Content-Type: application/pdf; name="${fallbackName}"`,
        `Content-Disposition: attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
        "Content-Transfer-Encoding: base64",
        "",
        wrapMimeBase64(bytesToBase64(attachmentBytes)),
        `--${boundary}--`,
        "",
      ].join("\r\n");
    }
    return base64UrlFromBase64(bytesToBase64(new TextEncoder().encode(mime)));
  }

  function sanitizeEmailAttachmentName(value) {
    const name = String(value || "invoice.pdf")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .replace(/[<>:"/\\|?*]/g, "-")
      .trim();
    const withExtension = name.toLowerCase().endsWith(".pdf") ? name : `${name || "invoice"}.pdf`;
    return withExtension.slice(0, 180);
  }

  function textToBase64(value) {
    return bytesToBase64(new TextEncoder().encode(String(value || "")));
  }

  function encodeMimeHeader(value) {
    const chunks = [];
    let chunk = "";
    for (const character of String(value || "")) {
      const candidate = `${chunk}${character}`;
      if (chunk && new TextEncoder().encode(candidate).length > 45) {
        chunks.push(chunk);
        chunk = character;
      } else {
        chunk = candidate;
      }
    }
    if (chunk) chunks.push(chunk);
    return chunks.map((part) => `=?UTF-8?B?${textToBase64(part)}?=`).join("\r\n ");
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return window.btoa(binary);
  }

  function wrapMimeBase64(value) {
    return String(value || "").match(/.{1,76}/g)?.join("\r\n") || "";
  }

  function base64UrlFromBase64(value) {
    return String(value || "").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  async function readEmailApiResponse(response) {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch (error) {
      return { text };
    }
  }

  async function fetchEmailRequest(url, options, timeoutMs, deliveryUncertain = false) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        const timeoutError = new Error("EMAIL_REQUEST_TIMEOUT");
        timeoutError.deliveryUncertain = deliveryUncertain;
        throw timeoutError;
      }
      throw error;
    } finally {
      window.clearTimeout(timeoutId);
    }
  }

  function handleEmailSendError(error) {
    const status = Number(error?.status || 0);
    const message = String(error?.message || "");
    if (message.startsWith("EMAIL_USERINFO_") || message === "EMAIL_ACCOUNT_UNVERIFIED") {
      emailAccessToken = "";
      emailAccountEmail = "";
      setEmailDialogStatus("The authorized Google account could not be verified. Reconnect Gmail; no email was sent.", "error");
      return;
    }
    if (message === "EMAIL_REQUEST_TIMEOUT" && !error?.deliveryUncertain) {
      setEmailDialogStatus("Google account verification timed out before sending. Check your connection and try again.", "error");
      return;
    }
    if (status === 401) {
      emailAccessToken = "";
      emailAccountEmail = "";
      setEmailDialogStatus("Gmail authorization expired. Connect again; no email was confirmed sent.", "error");
      return;
    }
    if (status === 403) {
      setEmailDialogStatus(
        "Gmail rejected the sender or permission. Confirm the landlord email is a verified Send mail as alias, then reconnect.",
        "error"
      );
      return;
    }
    if (status === 429) {
      setEmailDialogStatus("Gmail is rate limiting sends. Wait before trying again; no email was confirmed sent.", "error");
      return;
    }
    if (status >= 500 || error?.deliveryUncertain) {
      if (emailDialogState) emailDialogState.deliveryUncertain = true;
      setEmailDialogStatus(
        "Delivery could not be confirmed. Check Gmail Sent before trying again so the tenant does not receive a duplicate.",
        "error"
      );
      return;
    }
    if (status === 400) {
      setEmailDialogStatus(
        "Gmail rejected the email. Confirm the landlord email is a verified Send mail as alias and review the addresses.",
        "error"
      );
      return;
    }
    if (error instanceof TypeError) {
      setEmailDialogStatus("Google could not be reached before sending. Check your connection; no email was sent.", "error");
      return;
    }
    if (
      message.includes("popup") ||
      message.includes("access_denied") ||
      message.includes("EMAIL_OAUTH") ||
      message.includes("EMAIL_TOKEN")
    ) {
      setEmailDialogStatus("Google authorization was cancelled or failed. No email was sent.", "error");
      return;
    }
    setEmailDialogStatus(message || "Email could not be sent. No email was confirmed sent.", "error");
  }

  async function persistEmailAudit(details) {
    try {
      return (await withDriveStateLock(() => withVaultWrite(async () => {
        const base = await refreshVault();
        const value = ledgerValue(STORAGE_KEY);
        const latest = readFullBackup(value);
        const token = readStateReplacementToken();
        latest.closedPeriods = readCanonicalClosedPeriods(latest.closedPeriods);
        const sameLedger = !stateReplacementIsPending() && !ledgerDataChanged(value);
        const event = {
          id: cryptoId(),
          createdAt: new Date().toISOString(),
          type: "email",
          message: `Sent ${emailPurposeLabel(details.purpose)} for ${details.invoiceNumber} to ${details.recipient}.`,
          tenantCount: latest.tenants.length,
          invoiceCount: latest.invoices.length,
          emailPurpose: details.purpose,
          invoiceNumber: String(details.invoiceNumber || ""),
          sender: String(details.sender || ""),
          recipient: String(details.recipient || ""),
        };
        const entries = [event, ...readLocalEmailAudit(token)].slice(0, MAX_AUDIT_EVENTS);
        await commitVault(base, { ...base.values, [EMAIL_AUDIT_KEY]: JSON.stringify({ token, entries }) });
        latest.auditEvents = mergeAuditEvents(latest.auditEvents, entries);
        state.auditEvents = mergeAuditEvents(state.auditEvents, latest.auditEvents);
        stateWriteRevision += 1;
        renderAuditTrail();
        if (sameLedger) queueDriveSync(event.message);
        return true;
      }))) === true;
    } catch (error) {
      console.warn("Email was sent, but its local audit event could not be saved.", error);
      return false;
    }
  }

  function emailPurposeLabel(purpose) {
    if (purpose === "new_invoice") return "new invoice email";
    if (purpose === "payment_received") return "payment received email";
    return "payment reminder email";
  }

  function tenantDisplayLabel(tenant) {
    return [tenant?.name, tenant?.unit].filter(Boolean).join(" - ") || "Tenant";
  }

  function sortInvoicesByNewest(invoices) {
    return [...invoices].sort((a, b) => {
      return `${b.issueDate || ""}${b.invoiceNumber}`.localeCompare(`${a.issueDate || ""}${a.invoiceNumber}`);
    });
  }

  function renderInvoiceCard(invoice, options = {}) {
    const { showBillingPeriod = false, allowDelete = false } = options;
    const tenant = getTenant(invoice.tenantId);
    const paid = isInvoicePaid(invoice);
    const detailParts = [invoiceTypeLabel(invoice.invoiceType)];
    if (showBillingPeriod) detailParts.push(invoice.billingPeriod || "");
    if (invoice.propertyName) detailParts.push(invoice.propertyName);
    detailParts.push(formatMoney(calculateTotal(invoice)), invoiceStatusText(invoice));

    return `
      <article class="invoice-card">
        <div>
          <h3>${escapeHtml(invoice.invoiceNumber)} &middot; ${escapeHtml(tenant?.name || "Tenant")}</h3>
          <p>${detailParts.map(escapeHtml).join(" &middot; ")}</p>
        </div>
        <div class="card-actions">
          <button class="small-button" data-load-invoice="${escapeAttr(invoice.id)}" type="button">Open</button>
          ${renderInvoiceEmailAction(invoice, "workflow")}
          <button class="small-button" data-toggle-paid-invoice="${escapeAttr(invoice.id)}" data-paid="${
            paid ? "false" : "true"
          }" type="button">${paid ? "Reopen" : "Mark paid"}</button>
          ${allowDelete ? `<button class="small-button danger" data-delete-invoice="${escapeAttr(invoice.id)}" type="button">Delete</button>` : ""}
        </div>
      </article>`;
  }

  async function saveInvoice(event) {
    event.preventDefault();
    const invoice = await persistCurrentInvoice("Saved invoice");
    if (!invoice) return;
    renderAll();
    const uploadDraftRevision = draftEditRevision;
    const uploadInvoiceId = invoice.id;
    const driveSaved = await saveInvoiceArtifactsToDrive(invoice);
    if (driveSaved === null) return;
    if (draftEditRevision !== uploadDraftRevision || selectedInvoiceId !== uploadInvoiceId) {
      showToast(
        driveSaved
          ? "The saved invoice was uploaded; the open form has newer unsaved changes."
          : "The invoice was saved locally; the open form has newer unsaved changes."
      );
      return;
    }
    const savedInvoice = state.invoices.find((item) => item.id === uploadInvoiceId);
    if (savedInvoice) draft = clone(savedInvoice);
    setSavedStateLabel(driveSaved);
    showToast(driveSaved ? "Invoice saved to browser and Drive." : "Invoice saved locally. Drive save skipped.");
  }

  async function persistCurrentInvoice(reason) {
    syncDraftFromForm();

    if (!draft.tenantId) {
      showToast("Add a tenant before saving an invoice.");
      setView("tenants");
      return null;
    }

    const invoice = getDraftSnapshot();
    invoice.id = selectedInvoiceId || cryptoId();
    invoice.updatedAt = new Date().toISOString();

    const existingIndex = state.invoices.findIndex((item) => item.id === invoice.id);
    const existingInvoice = existingIndex >= 0 ? state.invoices[existingIndex] : null;
    const keepsExistingDepositIdentity =
      existingInvoice &&
      existingInvoice.tenantId === invoice.tenantId &&
      invoiceIncludesSecurityDeposit(existingInvoice) &&
      invoiceIncludesSecurityDeposit(invoice);
    const existingDepositInvoice = invoiceIncludesSecurityDeposit(invoice) && !keepsExistingDepositIdentity
      ? securityDepositInvoiceForTenant(invoice.tenantId, currentCycleSummary(), invoice.id)
      : null;
    if (existingDepositInvoice) {
      openInvoiceById(existingDepositInvoice.id, {
        message: "A security deposit invoice already exists for this tenant.",
      });
      return null;
    }

    if (!confirmAdditionalCycleInvoice(invoice, existingInvoice)) return null;
    if (
      !confirmLockedInvoiceChange(
        [existingInvoice, invoice],
        existingIndex >= 0 ? "save changes to this invoice" : "save this invoice"
      )
    ) {
      return null;
    }
    if (existingInvoice) {
      invoice.payments = normalizeInvoicePayments(existingInvoice.payments);
      if (invoice.payments.length) {
        invoice.status = calculateTotal(invoice) <= 0 ? "paid" : "partial";
      } else if (existingInvoice.status === "paid" && calculateTotal(existingInvoice) <= 0 && calculateTotal(invoice) > 0) {
        invoice.status = "open";
      }
    }
    if (existingIndex >= 0) {
      state.invoices[existingIndex] = invoice;
    } else {
      state.invoices.push(invoice);
    }

    selectedInvoiceId = invoice.id;
    draft = clone(invoice);
    if (!await saveState(reason)) return null;
    clearInvoiceDraft();
    return invoice;
  }

  function confirmAdditionalCycleInvoice(invoice, existingInvoice) {
    if (!normalizeCycleLabel(invoice.billingPeriod)) return true;
    const sameSavedCycle = existingInvoice?.tenantId === invoice.tenantId &&
      sameCycle(existingInvoice.billingPeriod, invoice.billingPeriod);
    for (const [label, includesCharge] of [["rent", invoiceIncludesRent], ["utility", invoiceIncludesUtility]]) {
      if (!includesCharge(invoice) || (sameSavedCycle && includesCharge(existingInvoice))) continue;
      const alreadyBilled = state.invoices.find((saved) =>
        saved.id !== invoice.id &&
        saved.tenantId === invoice.tenantId &&
        sameCycle(saved.billingPeriod, invoice.billingPeriod) &&
        includesCharge(saved)
      );
      if (alreadyBilled && !window.confirm(
        `${alreadyBilled.invoiceNumber || "An invoice"} already bills ${label} for this tenant in ${invoice.billingPeriod}. Save an additional ${label} charge?`
      )) return false;
    }
    return true;
  }

  function startNewInvoice(invoiceType = currentWorkflow || draft?.invoiceType || "rent", options = {}) {
    if (!options.discardConfirmed && !confirmDiscardInvoiceDraft()) return false;
    clearInvoiceDraft();
    selectedInvoiceId = "";
    const nextType = workflowFromInvoiceType(invoiceType);
    currentWorkflow = nextType;
    const currentTenant = getTenant(selectedTenantId);
    const fallbackTenantId =
      nextType === "utility"
        ? firstUtilityBillableTenantId()
        : nextType === "security"
          ? firstSecurityDepositTenantId()
          : firstActiveTenantId();
    const canKeepTenant =
      currentTenant &&
      currentTenant.active !== false &&
      (nextType !== "utility" || (isUtilityBillableTenant(currentTenant) &&
        propertyForTenant(currentTenant).id === selectedUtilityProperty().id)) &&
      (nextType !== "security" || toNumber(currentTenant.securityDeposit) > 0);
    const tenantId = canKeepTenant ? selectedTenantId : fallbackTenantId;
    selectedTenantId = tenantId || "";
    draft = createBlankInvoice(selectedTenantId, nextType);
    if (nextType === "utility") {
      loadUtilityInputs(currentCycleSummary().utilityPeriod);
      draft.utilityCalculation = utilityCalculationForTenant(getTenant(selectedTenantId), cycleUtilityCalculation);
    }
    renderInvoiceEditor();
    renderInvoicePreview();
    renderOverview();
    if (!options.silent) showToast("Fresh invoice form ready.");
    return true;
  }

  function setInvoicePaid(invoiceId, paid) {
    if (paid) {
      openPaymentDialog(invoiceId);
      return;
    }
    reopenInvoice(invoiceId);
  }

  async function openPaymentDialog(invoiceId) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice) return;
    const balance = calculateTotal(invoice);
    if (balance <= 0) {
      if (!confirmLockedInvoiceChange(invoice, "record a payment")) return;
      invoice.status = "paid";
      clearInvoiceDriveMetadata(invoice);
      invoice.updatedAt = new Date().toISOString();
      if (!await saveState("Marked invoice paid")) return;
      updateDraftPayment(invoice);
      renderAll();
      showToast("Invoice marked paid.");
      return;
    }
    paymentDialogInvoiceId = invoice.id;
    paymentDialogReturnFocus = document.activeElement;
    els.partialPaymentFields.hidden = true;
    els.partialPaymentAmount.value = "";
    els.partialPaymentAmount.max = String(balance);
    els.paymentDialogCopy.textContent = paymentDialogCopy(invoice);
    els.paymentDialog.hidden = false;
    els.paymentFull.focus();
  }

  function showPartialPaymentEntry() {
    const invoice = state.invoices.find((item) => item.id === paymentDialogInvoiceId);
    if (!invoice) return;
    const balance = calculateTotal(invoice);
    els.partialPaymentFields.hidden = false;
    els.partialPaymentAmount.value = "";
    els.partialPaymentAmount.max = String(balance);
    els.partialPaymentAmount.focus();
  }

  function closePaymentDialog() {
    const opener = paymentDialogReturnFocus?.isConnected
      ? paymentDialogReturnFocus
      : document.querySelector(`.view.is-active [data-toggle-paid-invoice="${CSS.escape(paymentDialogInvoiceId)}"]`);
    paymentDialogInvoiceId = "";
    paymentDialogReturnFocus = null;
    els.paymentDialog.hidden = true;
    els.partialPaymentFields.hidden = true;
    els.partialPaymentAmount.value = "";
    opener?.focus({ preventScroll: true });
  }

  async function recordInvoicePayment(invoiceId, mode) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice) return;
    const balance = calculateTotal(invoice);
    if (balance <= 0) {
      if (!confirmLockedInvoiceChange(invoice, "record a payment")) return;
      invoice.status = "paid";
      clearInvoiceDriveMetadata(invoice);
      invoice.updatedAt = new Date().toISOString();
      if (!await saveState("Marked invoice paid")) return;
      updateDraftPayment(invoice);
      renderAll();
      closePaymentDialog();
      showToast("Invoice marked paid.");
      return;
    }
    const amount = mode === "full" ? balance : toNumber(els.partialPaymentAmount.value);
    if (amount <= 0) {
      showToast("Enter a payment amount greater than zero.");
      return;
    }
    if (amount > balance) {
      showToast(
        `Payment cannot exceed the current balance due of ${formatMoney(
          balance
        )}. Credits and prior payments already reduce the balance.`
      );
      return;
    }
    if (!confirmLockedInvoiceChange(invoice, "record a payment")) return;

    invoice.payments = normalizeInvoicePayments(invoice.payments).concat({
      id: cryptoId(),
      date: toDateInput(new Date()),
      amount,
      method: mode === "full" ? "Full payment" : "Partial payment",
    });
    invoice.status = calculateTotal(invoice) <= 0 ? "paid" : "partial";
    clearInvoiceDriveMetadata(invoice);
    invoice.updatedAt = new Date().toISOString();
    if (!await saveState(invoice.status === "paid" ? "Marked invoice paid" : "Recorded partial payment")) return;
    updateDraftPayment(invoice);
    renderAll();
    closePaymentDialog();
    showToast(invoice.status === "paid" ? "Invoice marked paid." : "Partial payment recorded.");
  }

  function updateDraftPayment(invoice) {
    if (selectedInvoiceId !== invoice.id) return;
    if (!draftIsDirty) {
      draft = clone(invoice);
      return;
    }
    draft.payments = normalizeInvoicePayments(invoice.payments);
    draft.status = invoice.status;
    clearInvoiceDriveMetadata(draft);
  }

  function paymentDialogCopy(invoice) {
    const charges = sumLineItems(invoice.lineItems) + toNumber(invoice.previousBalance);
    const credits = toNumber(invoice.credits);
    const payments = invoicePaymentTotal(invoice);
    const balance = calculateTotal(invoice);
    const applied = [];
    if (credits > 0) applied.push(`credits ${formatMoney(credits)}`);
    if (payments > 0) applied.push(`prior payments ${formatMoney(payments)}`);
    const appliedText = applied.length ? ` ${applied.join(" and ")} already applied.` : "";
    return `Charges total ${formatMoney(charges)}.${appliedText} Balance due is ${formatMoney(
      balance
    )}. Choose Full to pay the remaining balance or enter a partial amount.`;
  }

  async function reopenInvoice(invoiceId) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice) return;
    if (!confirmLockedInvoiceChange(invoice, "reopen this invoice")) return;
    invoice.status = "open";
    invoice.payments = [];
    clearInvoiceDriveMetadata(invoice);
    invoice.updatedAt = new Date().toISOString();
    if (!await saveState("Reopened invoice")) return;
    updateDraftPayment(invoice);
    renderAll();
    showToast("Invoice reopened.");
  }

  async function handleInvoiceHistoryClick(event) {
    const paidButton = event.target.closest("[data-toggle-paid-invoice]");
    const loadButton = event.target.closest("[data-load-invoice]");
    const deleteButton = event.target.closest("[data-delete-invoice]");
    const emailButton = event.target.closest("[data-email-invoice]");

    if (paidButton) {
      setInvoicePaid(paidButton.dataset.togglePaidInvoice, paidButton.dataset.paid === "true");
      return;
    }

    if (emailButton) {
      openEmailDialog(emailButton.dataset.emailInvoice, emailButton.dataset.emailPurpose);
      return;
    }

    if (loadButton) {
      openInvoiceById(loadButton.dataset.loadInvoice);
      return;
    }

    if (deleteButton) {
      const id = deleteButton.dataset.deleteInvoice;
      const invoice = state.invoices.find((item) => item.id === id);
      if (!invoice) return;
      const deleteMessage = invoiceIncludesSecurityDeposit(invoice)
        ? "Delete this security deposit invoice? This removes one issuance record and may make the tenant's deposit appear missing again."
        : "Delete this saved invoice?";
      if (!window.confirm(deleteMessage)) return;
      if (!confirmLockedInvoiceChange(invoice, "delete this invoice")) return;
      state.invoices = state.invoices.filter((invoice) => invoice.id !== id);
      if (selectedInvoiceId === id) startNewInvoice(currentWorkflow, { discardConfirmed: true });
      if (!await saveState("Deleted invoice")) return;
      renderAll();
      showToast("Invoice deleted.");
    }
  }

  async function clearPaidInvoices() {
    const paidInvoices = state.invoices.filter((invoice) => invoice.status === "paid");
    const retainedDepositInvoices = paidInvoices.filter(invoiceIncludesSecurityDeposit);
    const deletablePaidInvoices = paidInvoices.filter((invoice) => !invoiceIncludesSecurityDeposit(invoice));
    const paidCount = deletablePaidInvoices.length;
    if (!paidInvoices.length) {
      showToast("No paid invoices to delete.");
      return;
    }
    if (!paidCount) {
      showToast("Paid security deposit invoices are retained as one-time issuance records.");
      return;
    }
    const retainedMessage = retainedDepositInvoices.length
      ? ` ${retainedDepositInvoices.length} paid security deposit invoice${
          retainedDepositInvoices.length === 1 ? "" : "s"
        } will be retained as one-time issuance records.`
      : "";
    if (
      !window.confirm(
        `Delete ${paidCount} paid non-deposit invoice${paidCount === 1 ? "" : "s"}? This cannot be undone.${retainedMessage}`
      )
    ) {
      return;
    }
    if (!confirmLockedInvoiceChange(deletablePaidInvoices, "delete these paid invoices")) return;

    const deletedIds = new Set(deletablePaidInvoices.map((invoice) => invoice.id));
    state.invoices = state.invoices.filter((invoice) => !deletedIds.has(invoice.id));
    if (selectedInvoiceId && !state.invoices.some((invoice) => invoice.id === selectedInvoiceId)) {
      startNewInvoice(currentWorkflow, { discardConfirmed: true });
    }
    if (
      !await saveState(
        `Deleted ${paidCount} paid non-deposit invoice${paidCount === 1 ? "" : "s"}; retained ${
          retainedDepositInvoices.length
        } paid security deposit invoice${retainedDepositInvoices.length === 1 ? "" : "s"}`
      )
    ) {
      return;
    }
    renderAll();
    showToast(
      `${paidCount} paid non-deposit invoice${paidCount === 1 ? "" : "s"} deleted.${
        retainedDepositInvoices.length
          ? ` ${retainedDepositInvoices.length} paid security deposit invoice${
              retainedDepositInvoices.length === 1 ? " was" : "s were"
            } retained.`
          : ""
      }`
    );
  }

  async function saveTenant(event) {
    event.preventDefault();
    const id = els.tenantId.value || cryptoId();
    const existingTenant = state.tenants.find((item) => item.id === id);
    const tenant = {
      id,
      name: els.tenantName.value.trim(),
      unit: els.tenantUnit.value.trim(),
      propertyId: els.tenantProperty.value || state.properties[0].id,
      address: els.tenantAddress.value.trim(),
      email: els.tenantEmail.value.trim(),
      phone: formatPhoneNumber(els.tenantPhone.value),
      rent: toNumber(els.tenantRent.value),
      securityDeposit: toNumber(els.tenantSecurityDeposit.value),
      utilityUnits: toNumber(els.tenantUtilityUnits.value),
      active: els.tenantActive.checked,
      excludeUtilities: els.tenantExcludeUtilities.checked,
      payments: existingTenant?.payments || [],
      memo: els.tenantMemo.value.trim(),
    };

    if (!tenant.name) {
      showToast("Tenant name is required.");
      return;
    }

    const existingIndex = state.tenants.findIndex((item) => item.id === id);
    if (existingIndex >= 0) {
      state.tenants[existingIndex] = tenant;
    } else {
      state.tenants.push(tenant);
    }

    tenantEditorId = id;
    if (tenant.active) {
      if (!selectedInvoiceId) {
        applyTenantDefaultsToDraft(id, { force: true });
      } else {
        selectedTenantId = id;
      }
    } else {
      selectedTenantId = firstActiveTenantId() || "";
      if (!selectedInvoiceId && draft.tenantId === id) {
        draft = createBlankInvoice(selectedTenantId);
      }
    }
    if (!await saveState("Saved tenant")) return;
    fillTenantForm(id);
    renderAll();
    showToast("Tenant saved.");
  }

  function openTenantEditor(id) {
    fillTenantForm(id);
    els.tenantProfilePanel.scrollIntoView({ block: "start" });
    els.tenantName.focus({ preventScroll: true });
  }

  function fillTenantForm(id) {
    const tenant = getTenant(id) || {
      id: "",
      name: "",
      unit: "",
      address: "",
      email: "",
      phone: "",
      rent: "",
      securityDeposit: "",
      utilityUnits: 1,
      active: true,
      excludeUtilities: false,
      memo: "",
    };
    tenantEditorId = tenant.id;
    els.tenantId.value = tenant.id;
    els.tenantName.value = tenant.name || "";
    els.tenantUnit.value = tenant.unit || "";
    renderPropertySelect(els.tenantProperty, propertyForTenant(tenant).id);
    els.tenantAddress.value = tenant.address || "";
    els.tenantEmail.value = tenant.email || "";
    els.tenantPhone.value = formatPhoneNumber(tenant.phone);
    els.tenantRent.value = normalizeNumberInput(tenant.rent);
    els.tenantSecurityDeposit.value = normalizeNumberInput(tenant.securityDeposit);
    els.tenantUtilityUnits.value = String(tenant.utilityUnits ?? 1);
    els.tenantMemo.value = tenant.memo || "";
    els.tenantActive.checked = tenant.active !== false;
    els.tenantExcludeUtilities.checked = Boolean(tenant.excludeUtilities);
    els.tenantFormHeading.textContent = tenant.id ? "Tenant Profile" : "New Tenant";
    els.deleteTenant.disabled = !tenant.id;
  }

  async function deleteTenant() {
    const id = els.tenantId.value;
    if (!id) return;
    const invoiceCount = state.invoices.filter((invoice) => invoice.tenantId === id).length;
    if (invoiceCount) {
      showToast("Delete related invoices before deleting this tenant.");
      return;
    }
    if (!window.confirm("Delete this tenant?")) return;
    state.tenants = state.tenants.filter((tenant) => tenant.id !== id);
    if (selectedTenantId === id) selectedTenantId = firstActiveTenantId() || "";
    tenantEditorId = selectedTenantId;
    if (draft.tenantId === id) draft = createBlankInvoice(selectedTenantId);
    if (!await saveState("Deleted tenant")) return;
    fillTenantForm(selectedTenantId);
    renderAll();
    showToast("Tenant deleted.");
  }

  function fillLandlordForm() {
    els.landlordName.value = state.landlord.name || "";
    els.landlordAddress.value = state.landlord.address || "";
    els.landlordEmail.value = state.landlord.email || "";
    els.landlordPhone.value = formatPhoneNumber(state.landlord.phone);
    els.paymentInstructions.value = state.landlord.paymentInstructions || "";
  }

  async function saveLandlord(event) {
    event.preventDefault();
    state.landlord = {
      name: els.landlordName.value.trim(),
      address: els.landlordAddress.value.trim(),
      email: els.landlordEmail.value.trim(),
      phone: formatPhoneNumber(els.landlordPhone.value),
      paymentInstructions: els.paymentInstructions.value.trim(),
    };
    if (!await saveState("Saved settings")) return;
    renderInvoicePreview();
    showToast("Settings saved.");
  }

  function fillDriveSettingsForm() {
    els.googleClientId.value = appSettings.googleClientId || "";
    els.driveAutoSync.checked = Boolean(appSettings.driveAutoSync);
    renderDriveStatus();
  }

  function fillEmailSettingsForm() {
    if (!els.emailGoogleClientId) return;
    els.emailGoogleClientId.value = appSettings.emailGoogleClientId || "";
    renderEmailStatus();
  }

  function saveDriveSettings(showMessage) {
    const previousClientId = appSettings.googleClientId;
    const previousAutoSync = Boolean(appSettings.driveAutoSync);
    const nextClientId = cleanGoogleClientId(els.googleClientId.value) || DEFAULT_GOOGLE_CLIENT_ID;
    els.googleClientId.value = nextClientId;
    appSettings = {
      ...appSettings,
      googleClientId: nextClientId,
      driveAutoSync: els.driveAutoSync.checked,
    };
    if (previousClientId !== nextClientId) {
      driveAccessToken = "";
      driveTokenClient = null;
      appSettings.driveFolderId = "";
      appSettings.driveInvoiceFolderId = "";
      appSettings.driveStateFileId = "";
      appSettings.driveStateModifiedTime = "";
      appSettings.driveRemembered = false;
    }
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    renderDriveStatus();
    if (!appSettings.driveAutoSync) {
      clearTimeout(driveSyncTimer);
      driveSyncTimer = 0;
    }
    if (!previousAutoSync && appSettings.driveAutoSync && driveAccessToken) {
      queueDriveSync("Enabled Drive auto-sync");
    }
    if (showMessage) showToast("Drive settings saved.");
  }

  function renderDriveStatus(message) {
    if (!els.driveStatus) return;
    const hasClientId = Boolean(appSettings.googleClientId);
    const hasValidClientId = isValidGoogleClientId(appSettings.googleClientId);
    const connected = Boolean(driveAccessToken);
    const driveActionReady = connected || (hasValidClientId && appSettings.driveRemembered);
    els.connectDrive.disabled = !hasValidClientId;
    els.loadDriveState.disabled = !driveActionReady;
    els.saveDriveState.disabled = !driveActionReady;
    if (message) {
      els.driveStatus.textContent = message;
    } else if (!hasClientId) {
      els.driveStatus.textContent = "Setup needed: add the Drive client ID in Advanced Drive setup.";
    } else if (!hasValidClientId) {
      els.driveStatus.textContent = "Setup needed: Drive client ID is invalid.";
    } else if (connected) {
      els.driveStatus.textContent = appSettings.driveAutoSync
        ? "Connected. Saves upload to Drive automatically."
        : "Connected. Save and Upload to Drive are available.";
    } else if (appSettings.driveRemembered) {
      els.driveStatus.textContent = "Previously connected. Upload or Download may ask Google to confirm.";
    } else {
      els.driveStatus.textContent = "Not connected. Click Connect Drive.";
    }
  }

  function saveEmailSettings(showMessage) {
    if (!els.emailGoogleClientId) return;
    const previousClientId = appSettings.emailGoogleClientId;
    const nextClientId = cleanGoogleClientId(els.emailGoogleClientId.value);
    els.emailGoogleClientId.value = nextClientId;
    appSettings = {
      ...appSettings,
      emailGoogleClientId: nextClientId,
    };
    if (previousClientId !== nextClientId) {
      emailAccessToken = "";
      emailTokenClient = null;
      emailAccountEmail = "";
      appSettings.emailRemembered = false;
    }
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    renderEmailStatus();
    updateEmailDialogAccount();
    if (showMessage) showToast("Email settings saved.");
  }

  function renderEmailStatus(message) {
    if (!els.emailStatus || !els.connectEmail) return;
    const candidateClientId = cleanGoogleClientId(els.emailGoogleClientId?.value || appSettings.emailGoogleClientId);
    const allowed = emailOriginAllowed();
    const validClientId = isValidGoogleClientId(candidateClientId);
    els.connectEmail.disabled = !allowed || !validClientId;
    if (message) {
      els.emailStatus.textContent = message;
    } else if (!allowed) {
      els.emailStatus.textContent = `Direct email is disabled on this address. Use ${EMAIL_PRODUCTION_ORIGIN}.`;
    } else if (!candidateClientId) {
      els.emailStatus.textContent = "Setup needed: add the dedicated Gmail OAuth client ID.";
    } else if (!validClientId) {
      els.emailStatus.textContent = "Setup needed: Gmail OAuth client ID is invalid.";
    } else if (emailAccessToken && emailAccountEmail) {
      els.emailStatus.textContent = `Connected as ${emailAccountEmail}. Ready to send reviewed emails.`;
    } else if (appSettings.emailRemembered) {
      els.emailStatus.textContent = "Previously connected. Click Connect Gmail to authorize this browser session.";
    } else {
      els.emailStatus.textContent = "Not connected. Click Connect Gmail.";
    }
    updateEmailDialogControls();
  }

  function emailOriginAllowed() {
    if (window.location.origin === EMAIL_PRODUCTION_ORIGIN) return true;
    const testOrigin = window.__RENT_LEDGER_EMAIL_TEST_ORIGIN__;
    const localTestHost = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(window.location.hostname);
    return (
      window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ === true &&
      localTestHost &&
      typeof testOrigin === "string" &&
      testOrigin === window.location.origin
    );
  }

  async function connectEmail() {
    saveEmailSettings(false);
    if (!emailOriginAllowed()) {
      renderEmailStatus(`Direct email is available only at ${EMAIL_PRODUCTION_ORIGIN}.`);
      showToast("Direct email is unavailable on this address.");
      return;
    }
    if (!isValidGoogleClientId(appSettings.emailGoogleClientId)) {
      renderEmailStatus("Setup needed: add a valid dedicated Gmail OAuth client ID.");
      showToast("Add the Gmail OAuth client ID first.");
      return;
    }

    try {
      renderEmailStatus("Opening Gmail connection...");
      await requestEmailAccess(appSettings.emailRemembered ? "" : "consent");
      const account = await fetchEmailAccount();
      emailAccountEmail = validateEmailAddress(account.email, "Google account");
      appSettings.emailRemembered = true;
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
      renderEmailStatus();
      updateEmailDialogAccount();
      showToast(`Gmail connected as ${emailAccountEmail}.`);
    } catch (error) {
      console.error(error);
      emailAccessToken = "";
      emailAccountEmail = "";
      renderEmailStatus(emailConnectionErrorMessage(error));
      updateEmailDialogAccount();
      showToast("Gmail connection failed.");
    }
  }

  async function requestEmailAccess(prompt = "") {
    if (!emailOriginAllowed()) throw new Error("EMAIL_ORIGIN_BLOCKED");
    if (!isValidGoogleClientId(appSettings.emailGoogleClientId)) throw new Error("EMAIL_CLIENT_ID_INVALID");
    await loadGoogleIdentityServices();
    return new Promise((resolve, reject) => {
      emailTokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: appSettings.emailGoogleClientId,
        scope: EMAIL_SCOPES,
        callback: () => {},
        error_callback: (error) => reject(new Error(error?.type || error?.message || "EMAIL_OAUTH_FAILED")),
      });
      emailTokenClient.callback = (response) => {
        if (response.error) {
          reject(new Error(response.error));
          return;
        }
        emailAccessToken = String(response.access_token || "");
        if (!emailAccessToken) {
          reject(new Error("EMAIL_TOKEN_MISSING"));
          return;
        }
        resolve(emailAccessToken);
      };
      emailTokenClient.requestAccessToken({ prompt });
    });
  }

  async function fetchEmailAccount() {
    const response = await fetchEmailRequest(
      EMAIL_USERINFO_URL,
      { headers: { Authorization: `Bearer ${emailAccessToken}` } },
      EMAIL_ACCOUNT_TIMEOUT_MS
    );
    if (!response.ok) {
      const error = new Error(`EMAIL_USERINFO_${response.status}`);
      error.status = response.status;
      throw error;
    }
    const profile = await response.json();
    if (!profile?.email || profile.verified_email === false) throw new Error("EMAIL_ACCOUNT_UNVERIFIED");
    return profile;
  }

  function emailConnectionErrorMessage(error) {
    const status = Number(error?.status || 0);
    if (status === 401 || status === 403) return "Gmail authorization was denied or expired. Click Connect Gmail.";
    if (String(error?.message || "").includes("popup_closed")) return "Gmail connection was cancelled.";
    return "Gmail connection was cancelled or failed. Try Connect Gmail again.";
  }

  function updateEmailDialogAccount() {
    if (!els.emailAccount) return;
    els.emailAccount.value = emailAccountEmail;
    if (emailDialogState) setEmailDialogStatus(emailDialogReadyMessage());
    updateEmailDialogControls();
  }

  function syncDraftFromForm() {
    draft.tenantId = els.tenantSelect.value;
    draft.invoiceType = normalizeInvoiceType(els.invoiceType.value);
    draft.invoiceNumber = els.invoiceNumber.value.trim();
    draft.issueDate = els.issueDate.value;
    draft.dueDate = els.dueDate.value;
    draft.billingPeriod = els.billingPeriod.value.trim();
    draft.utilityCalculation = readUtilityCalculationFromForm();
    draft.previousBalance = toNumber(els.previousBalance.value);
    draft.credits = toNumber(els.credits.value);
    draft.notes = els.invoiceNotes.value.trim();
    draft.paymentInstructions = state.landlord.paymentInstructions;
    draft.lineItems = [...els.lineItems.querySelectorAll(".line-item")].map((row, index) => ({
      type: row.querySelector(`[data-line-type="${index}"]`)?.value || "Other",
      description: row.querySelector(`[data-line-description="${index}"]`)?.value.trim() || "",
      amount: toNumber(row.querySelector(`[data-line-amount="${index}"]`)?.value),
      generatedUtility: row.dataset.generatedUtility === "true",
    }));
  }

  function readUtilityCalculationFromForm(fallbackCalculation = null) {
    const fallback = fallbackCalculation ? normalizeUtilityCalculation(fallbackCalculation) : null;
    const readUtilityNumber = (input, fallbackValue) => {
      if (input.value === "" && fallback) return toNumber(fallbackValue);
      return toNumber(input.value);
    };
    return {
      method: els.utilityMethod.value || "occupancyUnits",
      tenantUnits: readUtilityNumber(els.utilityTenantUnits, fallback?.tenantUnits),
      totalUnits: readUtilityNumber(els.utilityTotalUnits, fallback?.totalUnits),
      electric: readUtilityNumber(els.utilityElectric, fallback?.electric),
      waterSewer: readUtilityNumber(els.utilityWaterSewer, fallback?.waterSewer),
      gas: readUtilityNumber(els.utilityGas, fallback?.gas),
      other: readUtilityNumber(els.utilityOther, fallback?.other),
    };
  }

  function getDraftSnapshot() {
    const property = !selectedInvoiceId && invoiceAllowsUtility(draft.invoiceType)
      ? propertyForTenant(getTenant(draft.tenantId || selectedTenantId))
      : null;
    return {
      ...clone(draft),
      ...(property ? { propertyId: property.id, propertyName: property.name } : {}),
      tenantId: draft.tenantId || selectedTenantId,
      invoiceType: normalizeInvoiceType(draft.invoiceType),
      status: draft.status || "open",
      lineItems: draft.lineItems.map((item) => ({
        type: item.type || "Other",
        description: item.description || "",
        amount: toNumber(item.amount),
        generatedUtility: Boolean(item.generatedUtility),
      })),
      utilityCalculation: normalizeUtilityCalculation(draft.utilityCalculation),
      previousBalance: toNumber(draft.previousBalance),
      credits: toNumber(draft.credits),
      payments: normalizeInvoicePayments(draft.payments),
    };
  }

  function createBlankInvoice(tenantId, invoiceType = "rent") {
    const tenant = getTenant(tenantId);
    const normalizedType = normalizeInvoiceType(invoiceType);
    const property = tenant && invoiceAllowsUtility(normalizedType) ? propertyForTenant(tenant) : null;
    const issueDate = toDateInput(new Date());
    const rentCycleDate = currentRentCycleDate();
    const dueDate = toDateInput(firstDayOfMonth(rentCycleDate));
    const invoiceNumber = nextInvoiceNumber(normalizedType, rentCycleDate);
    return {
      id: "",
      tenantId,
      invoiceType: normalizedType,
      ...(property ? { propertyId: property.id, propertyName: property.name } : {}),
      invoiceNumber,
      issueDate,
      dueDate,
      billingPeriod: billingPeriodForInvoiceType(normalizedType, rentCycleDate),
      lineItems: tenant ? defaultLineItems(tenant, normalizedType) : defaultLineItems(null, normalizedType),
      utilityCalculation: defaultUtilityCalculation(tenant),
      previousBalance: 0,
      credits: 0,
      payments: [],
      notes: "",
      paymentInstructions: state.landlord.paymentInstructions,
      status: "open",
      updatedAt: new Date().toISOString(),
    };
  }

  function defaultLineItems(tenant, invoiceType = "rent") {
    const normalizedType = normalizeInvoiceType(invoiceType);
    if (normalizedType === "utility") return [];
    if (normalizedType === "security") return securityDepositLineItems(tenant);
    return rentLineItems(tenant);
  }

  function rentLineItems(tenant) {
    const items = [];
    if (toNumber(tenant?.rent) > 0) {
      items.push({ type: "Rent", description: `${tenant.unit ? tenant.unit + " " : ""}Monthly rent`, amount: tenant.rent });
    }
    return items.length ? items : [{ type: "Rent", description: "Rent", amount: 0 }];
  }

  function securityDepositLineItems(tenant) {
    const items = [];
    if (toNumber(tenant?.securityDeposit) > 0) {
      items.push({
        type: "Security Deposit",
        description: `${tenant.unit ? tenant.unit + " " : ""}Security deposit`,
        amount: tenant.securityDeposit,
      });
    }
    return items.length ? items : [{ type: "Security Deposit", description: "Security deposit", amount: 0 }];
  }

  function lineItemsForInvoiceType(tenant, invoiceType, currentItems = []) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    const nonSystemItems = (currentItems || []).filter(
      (item) => item.type !== "Rent" && item.type !== "Security Deposit"
    );
    if (normalizedType === "rent") return rentLineItems(tenant);
    if (normalizedType === "security") return securityDepositLineItems(tenant);
    if (normalizedType === "utility") return nonSystemItems;
    return [...rentLineItems(tenant), ...nonSystemItems];
  }

  function defaultManualLineItem(invoiceType) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    if (normalizedType === "rent") return { type: "Fee", description: "", amount: 0 };
    if (normalizedType === "security") return { type: "Security Deposit", description: "", amount: 0 };
    return { type: "Utility", description: "", amount: 0 };
  }

  function normalizeInvoiceType(value) {
    return ["rent", "utility", "security", "combined"].includes(value) ? value : "rent";
  }

  function invoiceAllowsUtility(invoiceType) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    return normalizedType === "utility" || normalizedType === "combined";
  }

  function invoiceTypeLabel(invoiceType) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    if (normalizedType === "utility") return "Utility Invoice";
    if (normalizedType === "security") return "Security Deposit Invoice";
    if (normalizedType === "combined") return "Combined Invoice";
    return "Rent Invoice";
  }

  function inferInvoiceType(invoice) {
    if (["rent", "utility", "security", "combined"].includes(invoice?.invoiceType)) return invoice.invoiceType;
    const lineItems = Array.isArray(invoice?.lineItems) ? invoice.lineItems : [];
    const hasRent = lineItems.some((item) => item?.type === "Rent");
    const hasSecurityDeposit = lineItems.some((item) => item?.type === "Security Deposit");
    const hasUtility = lineItems.some((item) =>
      item?.generatedUtility || utilityLineTypes().includes(item?.type)
    );
    if (hasRent && hasUtility) return "combined";
    if (hasUtility) return "utility";
    if (hasSecurityDeposit) return "security";
    return "rent";
  }

  function workflowFromInvoiceType(invoiceType) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    if (normalizedType === "utility") return "utility";
    if (normalizedType === "security") return "security";
    return "rent";
  }

  function utilityLineTypes() {
    return ["Electric", "Water", "Gas", "Trash", "Internet", "Utility"];
  }

  function defaultUtilityCalculation(tenant) {
    return {
      method: "occupancyUnits",
      tenantUnits: toNumber(tenant?.utilityUnits ?? 1),
      totalUnits: 0,
      electric: 0,
      waterSewer: 0,
      gas: 0,
      other: 0,
    };
  }

  function normalizeUtilityCalculation(calculation) {
    return {
      method: calculation?.method === "equalSplit" ? "equalSplit" : "occupancyUnits",
      tenantUnits: toNumber(calculation?.tenantUnits),
      totalUnits: toNumber(calculation?.totalUnits),
      electric: toNumber(calculation?.electric),
      waterSewer: toNumber(calculation?.waterSewer),
      gas: toNumber(calculation?.gas),
      other: toNumber(calculation?.other),
    };
  }

  function utilityCalculationDetails(calculation) {
    const current = normalizeUtilityCalculation(calculation);
    const totalCharges = roundMoney(current.electric + current.waterSewer + current.gas + current.other);
    const hasTotal = totalCharges > 0;
    let share = 0;
    let explanation = "";

    if (current.method === "equalSplit") {
      share = current.totalUnits > 0 ? roundMoneyUp(totalCharges / current.totalUnits) : 0;
      explanation = `Utility share = ${formatMoney(totalCharges)} / ${formatNumber(current.totalUnits)} shares = ${formatMoney(share)}.`;
    } else {
      share = current.totalUnits > 0
        ? roundMoney((current.tenantUnits / current.totalUnits) * totalCharges)
        : 0;
      explanation = `Utility share = ${formatNumber(current.tenantUnits)} / ${formatNumber(current.totalUnits)} x ${formatMoney(totalCharges)} = ${formatMoney(share)}.`;
    }

    return {
      ...current,
      totalCharges,
      hasTotal,
      share,
      explanation,
      billSummary: `Bills: Dominion/electric ${formatMoney(current.electric)}, HRSD/water ${formatMoney(current.waterSewer)}, gas ${formatMoney(current.gas)}, other ${formatMoney(current.other)}.`,
    };
  }

  function utilityLineDescription(calculation) {
    const details = utilityCalculationDetails(calculation);
    if (details.method === "equalSplit") {
      return `Utilities - equal split of ${formatMoney(details.totalCharges)} across ${formatNumber(details.totalUnits)} shares`;
    }
    return `Utilities - ${formatNumber(details.tenantUnits)} of ${formatNumber(details.totalUnits)} occupancy units`;
  }

  function getTenant(id) {
    return state.tenants.find((tenant) => tenant.id === id);
  }

  function calculateTotal(invoice) {
    const total =
      sumLineItems(invoice.lineItems) +
      toNumber(invoice.previousBalance) -
      toNumber(invoice.credits) -
      invoicePaymentTotal(invoice);
    return Math.max(0, roundMoney(total));
  }

  function invoicePaymentTotal(invoice) {
    return roundMoney(normalizeInvoicePayments(invoice?.payments).reduce((total, payment) => total + payment.amount, 0));
  }

  function sumLineItems(lineItems) {
    return roundMoney((lineItems || []).reduce((total, item) => total + toNumber(item.amount), 0));
  }

  function markDirty() {
    draftEditRevision += 1;
    draftIsDirty = true;
    updateUnloadWarning();
    if (selectedInvoiceId) clearInvoiceDriveMetadata(draft);
    els.saveState.textContent = invoiceStatusLabel();
    els.invoiceStatus.textContent = invoiceStatusLabel();
  }

  function confirmDiscardInvoiceDraft() {
    return !draftIsDirty || window.confirm("This invoice has unsaved changes. Discard them and continue?");
  }

  function warnBeforeClosingDraft(event) {
    event.preventDefault();
    event.returnValue = true;
  }

  function updateUnloadWarning() {
    if (draftIsDirty || pendingUtilityInputs.size || document.getElementById("app").inert) {
      window.addEventListener("beforeunload", warnBeforeClosingDraft);
    } else {
      window.removeEventListener("beforeunload", warnBeforeClosingDraft);
    }
  }

  function clearInvoiceDraft() {
    draftIsDirty = false;
    updateUnloadWarning();
  }

  function setSavedStateLabel(driveSaved) {
    if (!els.invoiceStatus || !els.saveState) return;
    const label =
      draft.status === "paid"
        ? "Paid"
        : draft.status === "partial"
          ? "Partially paid"
          : driveSaved || invoiceSavedToDrive(draft)
            ? "Saved to Drive"
            : "Saved locally";
    els.invoiceStatus.textContent = label;
    els.saveState.textContent = label;
  }

  function invoiceSavedToDrive(invoice) {
    return Boolean(invoice?.drivePdfFileId && invoice?.driveSavedAt);
  }

  function clearInvoiceDriveMetadata(invoice) {
    if (!invoice) return;
    invoice.drivePdfFileId = "";
    invoice.drivePdfFileName = "";
    invoice.driveSavedAt = "";
    invoice.driveModifiedTime = "";
  }

  function markInvoiceDriveSaved(invoiceId, file, options = {}) {
    const invoice = state.invoices.find((item) => item.id === invoiceId);
    if (!invoice) return null;
    invoice.drivePdfFileId = String(file?.id || "");
    invoice.drivePdfFileName = String(file?.name || invoicePdfFileName(invoice, getTenant(invoice.tenantId)));
    invoice.driveModifiedTime = String(file?.modifiedTime || "");
    invoice.driveSavedAt = new Date().toISOString();
    invoice.updatedAt = new Date().toISOString();
    if (selectedInvoiceId === invoice.id && options.updateDraft !== false) {
      draft = clone(invoice);
    }
    return invoice;
  }

  function invoiceArtifactFingerprint(invoice) {
    if (!invoice) return "";
    const pdfInvoice = clone(invoice);
    delete pdfInvoice.drivePdfFileId;
    delete pdfInvoice.drivePdfFileName;
    delete pdfInvoice.driveSavedAt;
    delete pdfInvoice.driveModifiedTime;
    delete pdfInvoice.updatedAt;
    return JSON.stringify({
      invoice: pdfInvoice,
      tenant: getTenant(invoice.tenantId) || null,
      landlord: state.landlord,
    });
  }

  function ledgerValue(key, values = vaultSnapshot.values) {
    return values[key] ?? null;
  }

  function readSavedLedger(snapshot = vaultSnapshot) {
    const value = ledgerValue(STORAGE_KEY, snapshot.values);
    const token = ledgerValue(STATE_REPLACEMENT_KEY, snapshot.values) || "";
    const loadedState = stateFromStorageValue(value);
    loadedState.closedPeriods = readCanonicalClosedPeriods(loadedState.closedPeriods, snapshot.values);
    loadedState.auditEvents = mergeAuditEvents(loadedState.auditEvents, readLocalEmailAudit(token, snapshot.values));
    return { state: loadedState, value, token };
  }

  async function refreshVault() {
    const latest = await vault.read();
    if (latest.revision > vaultSnapshot.revision) vaultSnapshot = latest;
    return vaultSnapshot;
  }

  function withVaultWrite(callback) {
    return navigator.locks?.request
      ? navigator.locks.request("rent-ledger-vault-write", callback)
      : callback();
  }

  async function commitVault(base, values) {
    const committed = await vault.commit(base, values);
    if (committed.revision >= vaultSnapshot.revision) vaultSnapshot = committed;
    try {
      localStorage.setItem(VAULT_NOTICE_KEY, String(committed.revision));
    } catch (error) {
      console.warn("Other tabs could not be notified of the ledger save.", error);
    }
    return committed;
  }

  function stateFromStorageValue(stored) {
    if (!stored) return clone(defaultState);
    const parsed = JSON.parse(stored);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("The saved ledger is unreadable.");
    }
    return normalizeState({
      landlord: { ...defaultState.landlord, ...(parsed.landlord || {}) },
      properties: parsed.properties,
      tenants: Array.isArray(parsed.tenants) ? parsed.tenants : clone(defaultState.tenants),
      invoices: Array.isArray(parsed.invoices) ? parsed.invoices : [],
      closedPeriods: Array.isArray(parsed.closedPeriods) ? parsed.closedPeriods : [],
      auditEvents: Array.isArray(parsed.auditEvents) ? parsed.auditEvents : [],
    });
  }

  function readCanonicalClosedPeriods(fallback = [], values = vaultSnapshot.values) {
    try {
      const stored = ledgerValue(CLOSED_PERIODS_KEY, values);
      return normalizeClosedPeriods(stored === null ? fallback : JSON.parse(stored));
    } catch (error) {
      console.warn("Unable to load canonical closed periods.", error);
      return normalizeClosedPeriods(fallback);
    }
  }

  function refreshCanonicalClosedPeriods() {
    state.closedPeriods = readCanonicalClosedPeriods(state.closedPeriods);
    return state.closedPeriods;
  }

  function readStateReplacementToken() {
    return ledgerValue(STATE_REPLACEMENT_KEY) || "";
  }

  function stateReplacementIsPending() {
    return externalReplacementPending || readStateReplacementToken() !== observedStateReplacementToken;
  }

  function ledgerDataChanged(value = ledgerValue(STORAGE_KEY)) {
    if (value === observedLedgerValue) return false;
    try {
      const content = (raw) => {
        if (!raw) return null;
        const data = JSON.parse(raw);
        delete data.auditEvents;
        delete data.closedPeriods;
        return JSON.stringify(data);
      };
      return content(value) !== content(observedLedgerValue);
    } catch (error) {
      console.warn("Unable to compare saved ledger data.", error);
      return true;
    }
  }

  function reloadAfterExternalStateReplacement(message = "Data was replaced in another tab. The current saved state was reloaded instead of overwriting it.") {
    const replacement = readSavedLedger();
    state = replacement.state;
    observedLedgerValue = replacement.value;
    if (observedStateReplacementToken !== replacement.token) clearUtilityInputs();
    observedStateReplacementToken = replacement.token;
    externalReplacementPending = false;
    resetLedgerForms();
    showToast(message);
    return true;
  }

  function resetLedgerForms() {
    clearInvoiceDraft();
    selectedTenantId = firstActiveTenantId() || state.tenants[0]?.id || "";
    selectedInvoiceId = "";
    draft = createBlankInvoice(selectedTenantId, currentWorkflow);
    cycleUtilityCalculation = normalizeUtilityCalculation(draft.utilityCalculation);
    if (paymentDialogInvoiceId) closePaymentDialog();
    fillLandlordForm();
    fillTenantForm(selectedTenantId);
    renderAll();
  }

  async function handleStorageChange(event) {
    if (event.storageArea && event.storageArea !== localStorage) return;
    if (event.oldValue === event.newValue) return;
    if (event.key === STORAGE_KEY && event.newValue) {
      showToast("An older tab saved another copy. Close older tabs, then lock and unlock to protect it.");
      return;
    }
    if (event.key !== VAULT_NOTICE_KEY) return;

    try {
      await refreshVault();
      await localWrite;
      const periods = JSON.stringify(state.closedPeriods);
      if (stateReplacementIsPending()) {
        if (!externalReplacementPending) {
          externalReplacementPending = true;
          showToast("Data was replaced in another Rent Ledger tab. Open forms are preserved, but reload before saving.");
        }
        return;
      }
      mergeLatestAuditEvents();
      renderAuditTrail();
      refreshCanonicalClosedPeriods();
      if (periods !== JSON.stringify(state.closedPeriods)) {
        stateWriteRevision += 1;
        const summary = currentCycleSummary();
        renderPeriodLocks(summary);
        renderOverview(summary);
        showToast("Period safeguards updated from another Rent Ledger tab. Open forms were left unchanged.");
      }
      renderBackupStatus();
    } catch (error) {
      console.warn("Unable to refresh encrypted records from another tab.", error);
    }
  }

  function loadAppSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(APP_SETTINGS_KEY) || "{}");
      const storedClientId = cleanGoogleClientId(parsed.googleClientId);
      const driveRemembered =
        "driveRemembered" in parsed
          ? Boolean(parsed.driveRemembered)
          : Boolean(parsed.driveFolderId || parsed.driveInvoiceFolderId || parsed.driveStateFileId);
      return {
        googleClientId: isValidGoogleClientId(storedClientId)
          ? storedClientId
          : DEFAULT_GOOGLE_CLIENT_ID,
        emailGoogleClientId: isValidGoogleClientId(parsed.emailGoogleClientId)
          ? cleanGoogleClientId(parsed.emailGoogleClientId)
          : "",
        emailRemembered: Boolean(parsed.emailRemembered),
        driveAutoSync: Boolean(parsed.driveAutoSync),
        driveRemembered,
        driveFolderId: String(parsed.driveFolderId || "").trim(),
        driveInvoiceFolderId: String(parsed.driveInvoiceFolderId || "").trim(),
        driveStateFileId: String(parsed.driveStateFileId || "").trim(),
        driveStateModifiedTime: String(parsed.driveStateModifiedTime || "").trim(),
      };
    } catch (error) {
      console.warn("Unable to load Rent Ledger settings.", error);
      return {
        googleClientId: DEFAULT_GOOGLE_CLIENT_ID,
        emailGoogleClientId: "",
        emailRemembered: false,
        driveAutoSync: false,
        driveRemembered: false,
        driveFolderId: "",
        driveInvoiceFolderId: "",
        driveStateFileId: "",
        driveStateModifiedTime: "",
      };
    }
  }

  async function saveState(reason = "Saved data", options = {}) {
    if (!await writeLocalState(reason, options)) return false;
    queueDriveSync(reason);
    return true;
  }

  function writeLocalState(reason, options = {}) {
    const app = document.getElementById("app");
    app.inert = true;
    updateUnloadWarning();
    const basePeriods = ledgerValue(CLOSED_PERIODS_KEY);
    const pendingPeriods = options.persistClosedPeriods ? normalizeClosedPeriods((options.replacement || state).closedPeriods) : null;
    const pending = localWrite.then(() => persistLocalState(reason, options, basePeriods, pendingPeriods)).finally(() => {
      if (localWrite === pending) {
        app.inert = false;
        updateUnloadWarning();
      }
    });
    localWrite = pending;
    return pending;
  }

  async function persistLocalState(reason, options, basePeriods, pendingPeriods) {
    try {
      return await withVaultWrite(async () => {
        const base = await refreshVault();
        if (options.checkpoint && !ledgerMatchesCheckpoint(options.checkpoint)) return stopStaleReplacement();
        if (!options.replacement && stateReplacementIsPending()) {
          reloadAfterExternalStateReplacement();
          return false;
        }
        if (!options.replacement &&
          (ledgerDataChanged() || basePeriods !== ledgerValue(CLOSED_PERIODS_KEY))) {
          reloadAfterExternalStateReplacement("Saved records changed in another tab. Reloaded the current ledger. Review it before trying again.");
          return false;
        }

        const nextState = options.replacement || state;
        const values = { ...base.values };
        const backups = loadLocalBackups();
        if (options.beforeReason) recordLocalBackup(backups, options.beforeReason, readSavedLedger(base).state);

        nextState.closedPeriods = pendingPeriods ?? readCanonicalClosedPeriods(nextState.closedPeriods);
        if (!options.replacement) mergeLatestAuditEvents();
        recordAuditEvent(reason, nextState);
        recordLocalBackup(backups, reason, nextState);
        values[STORAGE_KEY] = JSON.stringify(nextState);
        values[CLOSED_PERIODS_KEY] = JSON.stringify(nextState.closedPeriods);
        values[BACKUP_KEY] = JSON.stringify(backups.slice(0, MAX_LOCAL_BACKUPS));
        if (options.replacement) {
          values[STATE_REPLACEMENT_KEY] = cryptoId();
          delete values[EMAIL_AUDIT_KEY];
          delete values[UTILITY_DRAFTS_KEY];
        }

        const utilityUpdates = new Map(pendingUtilityInputs);
        const committed = await commitVault(base, options.replacement ? values : withUtilityInputs(values, utilityUpdates));
        state = nextState;
        observedLedgerValue = committed.values[STORAGE_KEY];
        if (options.replacement) clearUtilityInputs();
        else clearCommittedUtilityInputs(utilityUpdates);
        observedStateReplacementToken = committed.values[STATE_REPLACEMENT_KEY] || "";
        externalReplacementPending = false;
        stateWriteRevision += 1;
        renderBackupStatus();
        renderAuditTrail();
        renderPeriodLocks();
        return true;
      });
    } catch (error) {
      if (error.name === "LedgerConflictError") {
        try {
          await refreshVault();
          reloadAfterExternalStateReplacement("Saved records changed in another tab. Reloaded the current ledger.");
          return false;
        } catch (refreshError) {
          console.warn("Unable to reload the encrypted ledger.", refreshError);
        }
      }
      if (!options.replacement) {
        try {
          state = readSavedLedger().state;
        } catch (readError) {
          console.warn("Unable to restore the last saved ledger in memory.", readError);
        }
      }
      console.error("Unable to save Rent Ledger data.", error);
      showToast("Encrypted save failed. Check browser storage and retry.");
      return false;
    }
  }

  function readLocalEmailAudit(token = readStateReplacementToken(), values = vaultSnapshot.values) {
    try {
      const saved = JSON.parse(ledgerValue(EMAIL_AUDIT_KEY, values) || "null");
      return saved?.token === token && Array.isArray(saved.entries) ? saved.entries : [];
    } catch (error) {
      console.warn("Unable to load email audit history.", error);
      return [];
    }
  }

  function mergeLatestAuditEvents() {
    try {
      const stored = JSON.parse(ledgerValue(STORAGE_KEY) || "{}");
      state.auditEvents = mergeAuditEvents(stored.auditEvents, readLocalEmailAudit(), state.auditEvents);
    } catch (error) {
      console.warn("Unable to merge the latest audit trail before saving.", error);
    }
  }

  function mergeAuditEvents(...sources) {
    const seenIds = new Set();
    const seenDetails = new Set();
    const merged = [];

    for (const events of sources) {
      if (!Array.isArray(events)) continue;
      for (const event of events) {
        const id = String(event?.id || "").trim();
        const detailKey = [event?.createdAt || event?.timestamp || "", event?.type || "state", event?.message || event?.reason || ""]
          .map((value) => String(value))
          .join("|");
        if (id ? seenIds.has(id) : seenDetails.has(detailKey)) continue;
        if (id) seenIds.add(id);
        else seenDetails.add(detailKey);
        merged.push(event);
      }
    }

    merged.sort((a, b) =>
      String(b?.createdAt || b?.timestamp || "").localeCompare(String(a?.createdAt || a?.timestamp || ""))
    );
    return normalizeAuditEvents(merged);
  }

  async function exportBackup() {
    try {
      await localWrite;
      const saved = readSavedLedger(await refreshVault()).state;
      downloadTextFile(`rent-ledger-backup-${timestampForFile(new Date())}.json`, JSON.stringify(saved, null, 2), "application/json");
      showToast("Backup exported.");
    } catch (error) {
      console.warn("Unable to read the ledger for export.", error);
      showToast("The browser backup could not be exported. Check browser storage and retry.");
    }
  }

  function exportInvoiceCsv() {
    const rows = [
      [
        "Invoice Number",
        "Type",
        "Tenant",
        "Unit",
        "Billing Period",
        "Issue Date",
        "Due Date",
        "Status",
        "Charges",
        "Credits",
        "Payments",
        "Balance",
        "Drive PDF",
        "Updated At",
        "Property",
      ],
    ];
    sortInvoicesByNewest(state.invoices).forEach((invoice) => {
      const tenant = getTenant(invoice.tenantId);
      rows.push([
        invoice.invoiceNumber,
        invoiceTypeLabel(invoice.invoiceType),
        tenant?.name || "",
        tenant?.unit || "",
        invoice.billingPeriod || "",
        invoice.issueDate || "",
        invoice.dueDate || "",
        invoiceStatusText(invoice),
        moneyCsvCell(sumLineItems(invoice.lineItems) + toNumber(invoice.previousBalance)),
        moneyCsvCell(invoice.credits),
        moneyCsvCell(invoicePaymentTotal(invoice)),
        moneyCsvCell(calculateTotal(invoice)),
        invoice.drivePdfFileName || "",
        invoice.updatedAt || "",
        invoice.propertyName || "",
      ]);
    });
    downloadTextFile(`rent-ledger-invoices-${timestampForFile(new Date())}.csv`, toCsv(rows), "text/csv");
    showToast("Invoice CSV exported.");
  }

  function exportTenantStatementCsv() {
    const rows = [
      [
        "Tenant",
        "Unit",
        "Active",
        "Email",
        "Monthly Rent",
        "Security Deposit",
        "Open Invoices",
        "Overdue Invoices",
        "Open Balance",
        "Last Invoice Date",
      ],
    ];
    state.tenants.forEach((tenant) => {
      const tenantInvoices = state.invoices.filter((invoice) => invoice.tenantId === tenant.id);
      const openInvoices = tenantInvoices.filter((invoice) => invoice.status !== "paid" && calculateTotal(invoice) > 0);
      rows.push([
        tenant.name || "",
        tenant.unit || "",
        tenant.active === false ? "Inactive" : "Active",
        tenant.email || "",
        moneyCsvCell(tenant.rent),
        moneyCsvCell(tenant.securityDeposit),
        String(openInvoices.length),
        String(openInvoices.filter((invoice) => daysPastDue(invoice) > 0).length),
        moneyCsvCell(openInvoices.reduce((total, invoice) => total + calculateTotal(invoice), 0)),
        sortInvoicesByNewest(tenantInvoices)[0]?.issueDate || "",
      ]);
    });
    downloadTextFile(`rent-ledger-tenant-balances-${timestampForFile(new Date())}.csv`, toCsv(rows), "text/csv");
    showToast("Tenant balances CSV exported.");
  }

  function exportAuditCsv() {
    mergeLatestAuditEvents();
    const rows = [["Created At", "Type", "Message", "Tenant Count", "Invoice Count"]];
    normalizeAuditEvents(state.auditEvents).forEach((event) => {
      rows.push([
        event.createdAt,
        event.type,
        event.message,
        String(event.tenantCount),
        String(event.invoiceCount),
      ]);
    });
    downloadTextFile(`rent-ledger-audit-${timestampForFile(new Date())}.csv`, toCsv(rows), "text/csv");
    showToast("Audit CSV exported.");
  }

  function toCsv(rows) {
    return rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
  }

  function csvCell(value) {
    const text = String(value ?? "");
    const safeText = neutralizeCsvFormulaCell(text);
    return /[",\r\n]/.test(safeText) ? `"${safeText.replace(/"/g, '""')}"` : safeText;
  }

  function neutralizeCsvFormulaCell(text) {
    return /^[=+\-@\t\r\n]/.test(text) || /^[ \f\v]+[=+\-@]/.test(text) ? `'${text}` : text;
  }

  function moneyCsvCell(value) {
    return roundMoney(toNumber(value)).toFixed(2);
  }

  function downloadTextFile(filename, content, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function recordAuditEvent(reason, ledger) {
    const message = String(reason || "Saved data").trim();
    if (!message) return;
    const event = {
      id: cryptoId(),
      createdAt: new Date().toISOString(),
      type: auditTypeForReason(message),
      message,
      tenantCount: ledger.tenants.length,
      invoiceCount: ledger.invoices.length,
    };
    ledger.auditEvents = [event, ...normalizeAuditEvents(ledger.auditEvents)].slice(0, MAX_AUDIT_EVENTS);
  }

  function auditTypeForReason(reason) {
    const lower = String(reason || "").toLowerCase();
    if (lower.includes("delete")) return "delete";
    if (lower.includes("email")) return "email";
    if (lower.includes("payment") || lower.includes("paid") || lower.includes("reopened")) return "payment";
    if (lower.includes("import") || lower.includes("loaded") || lower.includes("restored")) return "import";
    if (lower.includes("drive")) return "drive";
    if (lower.includes("lock")) return "period";
    if (lower.includes("tenant")) return "tenant";
    if (lower.includes("invoice")) return "invoice";
    return "state";
  }

  function renderAuditTrail() {
    if (!els.auditTrailList) return;
    const events = normalizeAuditEvents(state.auditEvents).slice(0, 10);
    if (!events.length) {
      els.auditTrailList.innerHTML = `<div class="empty-state">No local activity recorded yet.</div>`;
      return;
    }
    els.auditTrailList.innerHTML = events
      .map(
        (event) => `
          <article class="audit-item">
            <div>
              <strong>${escapeHtml(event.message)}</strong>
              <p>${escapeHtml(formatDateTime(event.createdAt))} &middot; ${escapeHtml(event.type)} &middot; ${
                event.invoiceCount
              } invoice${event.invoiceCount === 1 ? "" : "s"}</p>
            </div>
          </article>`
      )
      .join("");
  }

  function renderPeriodLocks(summary = currentCycleSummary()) {
    if (!els.closedPeriodList) return;
    const cyclePeriods = cycleLockPeriods(summary);
    const lockedCyclePeriods = cyclePeriods.filter((period) => periodIsLocked(period.label));
    if (els.lockCurrentCycle) els.lockCurrentCycle.disabled = lockedCyclePeriods.length === cyclePeriods.length;
    if (els.unlockCurrentCycle) els.unlockCurrentCycle.disabled = lockedCyclePeriods.length === 0;

    const closedPeriods = normalizeClosedPeriods(state.closedPeriods);
    state.closedPeriods = closedPeriods;
    if (!closedPeriods.length) {
      els.closedPeriodList.innerHTML = `<div class="empty-state">No billing periods are locked.</div>`;
      return;
    }

    els.closedPeriodList.innerHTML = closedPeriods
      .map(
        (period) => `
          <article class="operations-item is-info">
            <div>
              <strong>${escapeHtml(period.label)}</strong>
              <p>Locked ${escapeHtml(formatDateTime(period.lockedAt) || "locally")}. Invoice changes require an extra confirmation.</p>
            </div>
            <div class="card-actions">
              <button class="small-button" data-unlock-period="${escapeAttr(period.normalized)}" type="button">Unlock this period</button>
            </div>
          </article>`
      )
      .join("");
  }

  async function lockCurrentCycle() {
    refreshCanonicalClosedPeriods();
    const summary = currentCycleSummary();
    const periods = cycleLockPeriods(summary);
    const now = new Date().toISOString();
    const added = [];

    periods.forEach((period) => {
      if (periodIsLocked(period.label)) return;
      state.closedPeriods.push({
        id: cryptoId(),
        label: period.label,
        normalized: periodLockKey(period.label),
        lockedAt: now,
      });
      added.push(period.label);
    });

    if (!added.length) {
      showToast("Current cycle is already locked.");
      return;
    }

    if (
      !await saveState(`Locked billing period${added.length === 1 ? "" : "s"} ${added.join(" and ")}`, {
        persistClosedPeriods: true,
      })
    ) {
      return;
    }
    renderAll();
    showToast(`Locked ${added.join(" and ")}.`);
  }

  async function unlockCurrentCycle() {
    refreshCanonicalClosedPeriods();
    const summary = currentCycleSummary();
    const lockedKeys = new Set(
      cycleLockPeriods(summary)
        .map((period) => periodLockKey(period.label))
        .filter(Boolean)
    );
    const lockedPeriods = normalizeClosedPeriods(state.closedPeriods).filter((period) => lockedKeys.has(period.normalized));
    if (!lockedPeriods.length) {
      showToast("Current cycle is not locked.");
      return;
    }
    const labels = lockedPeriods.map((period) => period.label).join(" and ");
    if (
      !window.confirm(
        `Unlock the current-cycle safeguards for ${labels}? Invoice changes in these periods will no longer require the extra confirmation.`
      )
    ) {
      return;
    }
    refreshCanonicalClosedPeriods();
    const removedPeriods = normalizeClosedPeriods(state.closedPeriods).filter((period) =>
      lockedKeys.has(period.normalized)
    );
    if (!removedPeriods.length) {
      renderAll();
      showToast("Current cycle is already unlocked.");
      return;
    }
    state.closedPeriods = normalizeClosedPeriods(state.closedPeriods).filter((period) => !lockedKeys.has(period.normalized));
    if (
      !await saveState(
        `Unlocked billing period${removedPeriods.length === 1 ? "" : "s"} ${removedPeriods
          .map((period) => period.label)
          .join(" and ")}`,
        { persistClosedPeriods: true }
      )
    ) {
      return;
    }
    renderAll();
    showToast("Current cycle unlocked.");
  }

  function handlePeriodLockClick(event) {
    const unlockButton = event.target.closest("[data-unlock-period]");
    if (!unlockButton) return;
    unlockPeriod(unlockButton.dataset.unlockPeriod);
  }

  async function unlockPeriod(normalizedPeriod) {
    refreshCanonicalClosedPeriods();
    const lockKey = periodLockKey(normalizedPeriod);
    const lockedPeriod = normalizeClosedPeriods(state.closedPeriods).find((period) => period.normalized === lockKey);
    if (!lockedPeriod) {
      showToast("That billing period is already unlocked.");
      return;
    }
    if (
      !window.confirm(
        `Unlock ${lockedPeriod.label}? Invoice changes in this period will no longer require the extra confirmation.`
      )
    ) {
      return;
    }
    refreshCanonicalClosedPeriods();
    if (!periodIsLocked(lockedPeriod.label)) {
      renderAll();
      showToast(`${lockedPeriod.label} is already unlocked.`);
      return;
    }
    state.closedPeriods = normalizeClosedPeriods(state.closedPeriods).filter(
      (period) => period.normalized !== lockedPeriod.normalized
    );
    if (!await saveState(`Unlocked billing period ${lockedPeriod.label}`, { persistClosedPeriods: true })) return;
    renderAll();
    showToast(`${lockedPeriod.label} unlocked.`);
  }

  function cycleLockPeriods(summary = currentCycleSummary()) {
    const periods = new Map();
    [summary.period, summary.utilityPeriod].forEach((label) => {
      const normalized = periodLockKey(label);
      if (normalized) periods.set(normalized, { label });
    });
    return [...periods.values()];
  }

  function periodIsLocked(label) {
    const normalized = periodLockKey(label);
    if (!normalized) return false;
    return normalizeClosedPeriods(state.closedPeriods).some((period) => period.normalized === normalized);
  }

  function periodLockKey(label) {
    const clean = String(label || "").trim();
    return clean ? normalizeCycleLabel(clean) : "";
  }

  function invoicePeriodLocked(invoice) {
    return periodIsLocked(invoice?.billingPeriod);
  }

  function lockedInvoicePeriods(invoices) {
    const lockedPeriods = new Map();
    (Array.isArray(invoices) ? invoices : [invoices]).forEach((invoice) => {
      const label = String(invoice?.billingPeriod || "").trim();
      const normalized = periodLockKey(label);
      if (!normalized || !periodIsLocked(label) || lockedPeriods.has(normalized)) return;
      lockedPeriods.set(normalized, label);
    });
    return [...lockedPeriods.values()];
  }

  function confirmLockedInvoiceChange(invoices, actionLabel) {
    refreshCanonicalClosedPeriods();
    const periods = lockedInvoicePeriods(invoices);
    if (!periods.length) return true;
    const lockMessage =
      periods.length === 1 ? `${periods[0]} is locked.` : `${periods.join(" and ")} are locked.`;
    return window.confirm(
      `${lockMessage} This is a workflow safeguard, so the change is still allowed after confirmation. Continue to ${actionLabel}?`
    );
  }

  async function connectDrive() {
    saveDriveSettings(false);
    if (!appSettings.googleClientId) {
      renderDriveStatus("Setup needed: add the Drive client ID in Advanced Drive setup.");
      showToast("Add the Drive client ID first.");
      return;
    }
    if (!isValidGoogleClientId(appSettings.googleClientId)) {
      renderDriveStatus("Setup needed: Drive client ID is invalid.");
      showToast("Use the full OAuth client ID.");
      return;
    }

    try {
      renderDriveStatus("Opening Google Drive connection...");
      await requestDriveAccessToken(appSettings.driveRemembered ? "" : "consent");
      rememberDriveConnection();
      renderDriveStatus();
      showToast("Google Drive connected.");
      if (appSettings.driveAutoSync) {
        queueDriveSync("Initial state");
      }
    } catch (error) {
      console.error(error);
      driveAccessToken = "";
      renderDriveStatus("Google Drive connection was cancelled or failed.");
      showToast("Google Drive connection failed.");
    }
  }

  function rememberDriveConnection() {
    appSettings.driveRemembered = true;
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
  }

  async function ensureDriveAccess(actionLabel) {
    if (driveAccessToken) return true;
    if (!isValidGoogleClientId(appSettings.googleClientId)) {
      renderDriveStatus("Setup needed: Drive client ID is invalid.");
      showToast("Use the full OAuth client ID.");
      return false;
    }

    try {
      renderDriveStatus(`Google confirmation needed for ${actionLabel}...`);
      await requestDriveAccessToken(appSettings.driveRemembered ? "" : "consent");
      rememberDriveConnection();
      renderDriveStatus();
      return true;
    } catch (error) {
      console.error(error);
      driveAccessToken = "";
      renderDriveStatus("Google Drive confirmation was cancelled or expired.");
      showToast("Google Drive connection needed.");
      return false;
    }
  }

  function queueDriveSync(reason) {
    if (!appSettings.driveAutoSync) return;
    if (!driveAccessToken) {
      renderDriveStatus(
        appSettings.driveRemembered
          ? "Auto-sync paused after refresh: click Upload to Drive or Connect Drive."
          : "Auto-sync needs Drive connection."
      );
      return;
    }
    clearTimeout(driveSyncTimer);
    driveSyncTimer = window.setTimeout(() => {
      driveSyncTimer = 0;
      saveStateToDrive(reason).catch((error) => {
        console.error(error);
        renderDriveStatus("Drive sync failed. Local save kept.");
      });
    }, DRIVE_SYNC_DEBOUNCE_MS);
  }

  async function saveStateToDrive(reason = "Saved", options = {}) {
    saveDriveSettings(false);
    if (!(await ensureDriveAccess("saving"))) return;

    try {
      renderDriveStatus("Uploading app data to Drive...");
      if (!(await uploadDriveState(options))) return;
      renderDriveStatus(`${reason}: app data uploaded to Drive.`);
      showToast("Saved to Google Drive.");
    } catch (error) {
      if (String(error.message || error).includes("404")) {
        appSettings.driveStateFileId = "";
        appSettings.driveStateModifiedTime = "";
        localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
        try {
          if (!(await uploadDriveState(options))) return;
          renderDriveStatus(`${reason}: app data uploaded to Drive.`);
          showToast("Saved to Google Drive.");
        } catch (retryError) {
          console.error(retryError);
          renderDriveStatus("Drive save failed. Local save kept.");
          showToast("Google Drive save failed.");
        }
        return;
      }
      console.error(error);
      renderDriveStatus("Drive save failed. Local save kept.");
      showToast("Google Drive save failed.");
    }
  }

  async function saveInvoiceArtifactsToDrive(invoices, actionLabel = "saving invoice") {
    const invoiceList = Array.isArray(invoices) ? invoices : [invoices].filter(Boolean);
    const startingDraftRevision = draftEditRevision;
    const startingSelectedInvoiceId = selectedInvoiceId;
    saveDriveSettings(false);
    if (!invoiceList.length) return false;
    if (!appSettings.googleClientId) {
      renderDriveStatus("Setup needed: add the Drive client ID in Advanced Drive setup.");
      return false;
    }
    if (!isValidGoogleClientId(appSettings.googleClientId)) {
      renderDriveStatus("Setup needed: Drive client ID is invalid.");
      return false;
    }

    try {
      if (!(await ensureDriveAccess(actionLabel))) return false;
      const saveArtifacts = async () => {
        if (!await prepareCurrentStateForDriveUpload()) return null;
        const plural = invoiceList.length === 1 ? "" : "s";
        renderDriveStatus(`Uploading app data and invoice PDF${plural} to Drive...`);
        if (!(await uploadDriveStateWithCurrentData())) return null;
        const transactionRevision = stateWriteRevision;
        const uploadedArtifacts = [];
        for (const invoice of invoiceList) {
          if (!await prepareCurrentStateForDriveUpload()) return null;
          if (stateWriteRevision !== transactionRevision) {
            renderDriveStatus("Drive PDF upload stopped because saved data changed during the batch.");
            return null;
          }
          const currentInvoice = state.invoices.find((item) => item.id === invoice.id);
          if (!currentInvoice) {
            renderDriveStatus("Drive PDF upload stopped because the invoice is no longer in the current data.");
            return null;
          }
          const fingerprint = invoiceArtifactFingerprint(currentInvoice);
          const file = await uploadInvoicePdf(currentInvoice, createInvoicePdfBlob(currentInvoice));
          if (!await prepareCurrentStateForDriveUpload()) return null;
          const latestInvoice = state.invoices.find((item) => item.id === invoice.id);
          if (
            stateWriteRevision !== transactionRevision ||
            !latestInvoice ||
            invoiceArtifactFingerprint(latestInvoice) !== fingerprint
          ) {
            renderDriveStatus("Drive PDF upload stopped because invoice data changed while the PDF was uploading.");
            return null;
          }
          uploadedArtifacts.push({ id: latestInvoice.id, file, fingerprint });
        }
        if (
          stateWriteRevision !== transactionRevision ||
          uploadedArtifacts.some((artifact) => {
            const invoice = state.invoices.find((item) => item.id === artifact.id);
            return !invoice || invoiceArtifactFingerprint(invoice) !== artifact.fingerprint;
          })
        ) {
          renderDriveStatus("Drive PDF upload stopped because saved data changed during the batch.");
          return null;
        }
        uploadedArtifacts.forEach((artifact) =>
          markInvoiceDriveSaved(artifact.id, artifact.file, { write: false, updateDraft: false })
        );
        if (!await writeLocalState(invoiceList.length === 1 ? "Saved invoice to Drive" : "Saved invoices to Drive")) {
          renderDriveStatus("Drive PDF upload finished, but newer replacement data was kept locally.");
          return null;
        }
        const finalStateSaved = await uploadDriveStateWithCurrentData();
        const staleArtifacts = uploadedArtifacts.filter((artifact) => {
          const invoice = state.invoices.find((item) => item.id === artifact.id);
          return !invoice || invoiceArtifactFingerprint(invoice) !== artifact.fingerprint;
        });
        if (staleArtifacts.length) {
          let clearedMetadata = false;
          staleArtifacts.forEach((artifact) => {
            const invoice = state.invoices.find((item) => item.id === artifact.id);
            if (!invoice || String(invoice.drivePdfFileId || "") !== String(artifact.file?.id || "")) return;
            clearInvoiceDriveMetadata(invoice);
            if (
              selectedInvoiceId === invoice.id &&
              selectedInvoiceId === startingSelectedInvoiceId &&
              draftEditRevision === startingDraftRevision
            ) {
              draft = clone(invoice);
            }
            clearedMetadata = true;
          });
          if (clearedMetadata) {
            if (!await writeLocalState("Cleared stale Drive PDF metadata after a concurrent change")) return null;
            await uploadDriveStateWithCurrentData();
          }
          renderDriveStatus("Drive PDF upload stopped because invoice data changed before the batch finished.");
          return null;
        }
        if (!finalStateSaved) return null;
        const savedInvoice = invoiceList.length === 1
          ? state.invoices.find((invoice) => invoice.id === invoiceList[0].id)
          : null;
        renderDriveStatus(
          invoiceList.length === 1
            ? `Saved to Drive: ${savedInvoice?.drivePdfFileName || "invoice PDF"}.`
            : `Saved ${invoiceList.length} invoice PDFs to Drive.`
        );
        return true;
      };

      return await withDriveStateLock(saveArtifacts);
    } catch (error) {
      console.error(error);
      renderDriveStatus(
        invoiceList.length === 1
          ? "Drive upload failed. Local invoice stayed saved."
          : "Drive upload failed. Local invoices stayed saved."
      );
      return false;
    }
  }

  async function loadStateFromDrive() {
    saveDriveSettings(false);
    const checkpoint = captureLedgerCheckpoint();
    if (!window.confirm("Load Rent Ledger data from Google Drive and replace this browser's local data?")) {
      return;
    }

    clearTimeout(driveSyncTimer);
    driveSyncTimer = 0;
    if (!(await ensureDriveAccess("loading"))) return;

    const load = async () => {
      try {
        renderDriveStatus("Loading from Google Drive...");
        const folderId = await ensureDriveFolder();
        const file = await findDriveFile(DRIVE_STATE_FILE_NAME, "application/json", folderId);
        if (!file) {
          renderDriveStatus("No Drive state file found.");
          showToast("No Drive backup found.");
          return;
        }

        if (!(await importDriveStateFile(file, driveApi, checkpoint))) {
          renderDriveStatus("Drive load stopped because newer local data was kept.");
          showToast("Google Drive load was not applied.");
          return;
        }
        renderDriveStatus("Loaded from Google Drive.");
        showToast("Loaded from Google Drive.");
      } catch (error) {
        console.error(error);
        const message = error.message === INVALID_BACKUP_MESSAGE ? error.message : "Google Drive load failed.";
        renderDriveStatus(message);
        showToast(message);
      }
    };

    await withDriveStateLock(load);
  }

  async function importDriveStateFile(file, fetchDriveState = driveApi, checkpoint = captureLedgerCheckpoint()) {
    const imported = await fetchDriveState(`/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`);
    const replacement = readFullBackup(imported);
    if (!await replaceLedgerState(replacement, checkpoint, "Before Drive load", "Loaded from Google Drive")) return false;

    appSettings.driveStateFileId = file.id;
    appSettings.driveStateModifiedTime = file.modifiedTime || "";
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    return true;
  }

  async function uploadDriveState(options = {}) {
    const upload = () => uploadDriveStateWithCurrentData(0, options);
    return withDriveStateLock(upload);
  }

  async function withDriveStateLock(callback) {
    if (!navigator.locks?.request) {
      const message = "Safe Drive, full-import, and restore operations require Web Locks. Use HTTPS or localhost.";
      console.warn(message);
      renderDriveStatus(message);
      showToast(message);
      return null;
    }
    return navigator.locks.request("rent-ledger-drive-state", callback);
  }

  async function uploadDriveStateWithCurrentData(replacementRetry = 0, options = {}) {
    if (!await prepareCurrentStateForDriveUpload()) return false;
    const folderId = await ensureDriveFolder();
    let fileId = appSettings.driveStateFileId;
    if (!fileId) {
      const existing = await findDriveFile(DRIVE_STATE_FILE_NAME, "application/json", folderId);
      fileId = existing?.id || "";
    }

    if (!await prepareCurrentStateForDriveUpload()) return false;
    refreshCanonicalClosedPeriods();
    const uploadedStateRevision = stateWriteRevision;
    mergeLatestAuditEvents();
    const body = JSON.stringify(state, null, 2);
    if (fileId) {
      const metadata = await getDriveFileMetadata(fileId);
      if (!confirmDriveStateOverwrite(metadata, options)) return false;
      const updated = await driveApi(`/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,modifiedTime`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body,
      });
      appSettings.driveStateFileId = fileId;
      appSettings.driveStateModifiedTime = updated.modifiedTime || metadata.modifiedTime || "";
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
      return finishDriveStateUpload(replacementRetry, uploadedStateRevision, options);
    }

    const upload = multipartDriveBody(
      {
        name: DRIVE_STATE_FILE_NAME,
        mimeType: "application/json",
        parents: [folderId],
      },
      body
    );
    const created = await driveApi("/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime", {
      method: "POST",
      headers: { "Content-Type": upload.contentType },
      body: upload.body,
    });
    appSettings.driveStateFileId = created.id || "";
    appSettings.driveStateModifiedTime = created.modifiedTime || "";
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    return finishDriveStateUpload(replacementRetry, uploadedStateRevision, options);
  }

  async function finishDriveStateUpload(replacementRetry, uploadedStateRevision, options = {}) {
    const replacementPending = stateReplacementIsPending();
    const stateChanged = stateWriteRevision !== uploadedStateRevision;
    if (!replacementPending && !stateChanged) return true;
    if (replacementPending) await prepareCurrentStateForDriveUpload();
    if (replacementRetry >= 2) return false;
    return uploadDriveStateWithCurrentData(replacementRetry + 1, options);
  }

  async function prepareCurrentStateForDriveUpload() {
    await localWrite;
    await refreshVault();
    const replaced = stateReplacementIsPending();
    if (!replaced && !ledgerDataChanged()) return true;
    reloadAfterExternalStateReplacement("Saved records changed in another tab. Reloaded the current ledger.");
    renderDriveStatus(replaced
      ? "Drive upload stopped because data was replaced in another tab."
      : "Drive upload stopped because saved records changed in another tab.");
    return false;
  }

  async function uploadInvoicePdf(invoice, pdfBlob) {
    const folderId = await ensureDriveInvoiceFolder();
    const tenant = getTenant(invoice.tenantId);
    const fileName = invoicePdfFileName(invoice, tenant);
    const existing = await findDriveFile(fileName, "application/pdf", folderId);

    if (existing?.id) {
      const updated = await driveApi(
        `/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,name,modifiedTime`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/pdf" },
          body: pdfBlob,
        }
      );
      return updated;
    }

    const upload = multipartDriveBody(
      {
        name: fileName,
        mimeType: "application/pdf",
        parents: [folderId],
      },
      pdfBlob,
      "application/pdf"
    );
    return driveApi("/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime", {
      method: "POST",
      headers: { "Content-Type": upload.contentType },
      body: upload.body,
    });
  }

  async function ensureDriveFolder() {
    if (appSettings.driveFolderId) return appSettings.driveFolderId;

    const existing = await findDriveFile(DRIVE_FOLDER_NAME, "application/vnd.google-apps.folder");
    if (existing?.id) {
      appSettings.driveFolderId = existing.id;
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
      return existing.id;
    }

    const created = await driveApi("/drive/v3/files?fields=id,name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: DRIVE_FOLDER_NAME,
        mimeType: "application/vnd.google-apps.folder",
      }),
    });
    appSettings.driveFolderId = created.id || "";
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    return appSettings.driveFolderId;
  }

  async function ensureDriveInvoiceFolder() {
    if (appSettings.driveInvoiceFolderId) return appSettings.driveInvoiceFolderId;

    const rootId = await ensureDriveFolder();
    const existing = await findDriveFile(DRIVE_INVOICE_FOLDER_NAME, "application/vnd.google-apps.folder", rootId);
    if (existing?.id) {
      appSettings.driveInvoiceFolderId = existing.id;
      localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
      return existing.id;
    }

    const created = await driveApi("/drive/v3/files?fields=id,name", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: DRIVE_INVOICE_FOLDER_NAME,
        mimeType: "application/vnd.google-apps.folder",
        parents: [rootId],
      }),
    });
    appSettings.driveInvoiceFolderId = created.id || "";
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    return appSettings.driveInvoiceFolderId;
  }

  async function findDriveFile(name, mimeType, parentId = "") {
    const clauses = [`name = ${driveQueryLiteral(name)}`, "trashed = false"];
    if (mimeType) clauses.push(`mimeType = ${driveQueryLiteral(mimeType)}`);
    if (parentId) clauses.push(`${driveQueryLiteral(parentId)} in parents`);
    const params = new URLSearchParams({
      q: clauses.join(" and "),
      spaces: "drive",
      pageSize: "1",
      fields: "files(id,name,mimeType,modifiedTime)",
      orderBy: "modifiedTime desc",
    });
    const result = await driveApi(`/drive/v3/files?${params.toString()}`);
    return result.files?.[0] || null;
  }

  async function getDriveFileMetadata(fileId) {
    return driveApi(`/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,modifiedTime`);
  }

  function confirmDriveStateOverwrite(file, options = {}) {
    const remoteModifiedTime = String(file?.modifiedTime || "").trim();
    const lastSyncedModifiedTime = String(appSettings.driveStateModifiedTime || "").trim();
    if (!remoteModifiedTime || (lastSyncedModifiedTime && remoteModifiedTime === lastSyncedModifiedTime)) return true;

    const message = lastSyncedModifiedTime
      ? "Google Drive has a newer Rent Ledger backup. Load from Drive before uploading, or manually confirm replacement."
      : "A Rent Ledger backup already exists in Google Drive. Load it before enabling auto-sync, or manually confirm replacement.";
    if (options.allowConflictConfirmation) {
      const confirmed = window.confirm(`${message} Replace the Drive backup with this browser's current data?`);
      if (confirmed) return true;
    }

    appSettings.driveAutoSync = false;
    localStorage.setItem(APP_SETTINGS_KEY, JSON.stringify(appSettings));
    fillDriveSettingsForm();
    renderDriveStatus(`${message} Auto-sync was turned off to protect the Drive backup.`);
    showToast("Drive upload stopped to protect newer backup data.");
    return false;
  }

  function driveQueryLiteral(value) {
    return `'${String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }

  function cleanGoogleClientId(value) {
    return String(value || "").trim().replace(/^["']|["']$/g, "");
  }

  function isValidGoogleClientId(value) {
    return /^\d+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(cleanGoogleClientId(value));
  }

  async function requestDriveAccessToken(prompt = "") {
    await loadGoogleIdentityServices();
    return new Promise((resolve, reject) => {
      if (!driveTokenClient) {
        driveTokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: appSettings.googleClientId,
          scope: DRIVE_SCOPE,
          callback: () => {},
          error_callback: reject,
        });
      }

      driveTokenClient.callback = (response) => {
        if (response.error) {
          reject(new Error(response.error));
          return;
        }
        driveAccessToken = response.access_token || "";
        resolve(driveAccessToken);
      };
      driveTokenClient.requestAccessToken({ prompt });
    });
  }

  function loadGoogleIdentityServices() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    if (googleIdentityLoadPromise) return googleIdentityLoadPromise;

    googleIdentityLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.onload = () => {
        if (window.google?.accounts?.oauth2) resolve();
        else reject(new Error("Google Identity Services did not load."));
      };
      script.onerror = () => reject(new Error("Unable to load Google Identity Services."));
      document.head.appendChild(script);
    });
    return googleIdentityLoadPromise;
  }

  async function driveApi(path, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set("Authorization", `Bearer ${driveAccessToken}`);
    const response = await fetch(`https://www.googleapis.com${path}`, {
      ...options,
      headers,
    });

    if (response.status === 401) {
      driveAccessToken = "";
      renderDriveStatus("Drive connection expired. Click Connect Drive.");
    }

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Drive API ${response.status}: ${body}`);
    }

    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) return response.json();
    return response.text();
  }

  function multipartDriveBody(metadata, media, mediaType = "application/json") {
    const boundary = `rent-ledger-${Date.now()}`;
    const contentType = `multipart/related; boundary=${boundary}`;
    const body = new Blob(
      [
        `--${boundary}\r\n`,
        "Content-Type: application/json; charset=UTF-8\r\n\r\n",
        JSON.stringify(metadata),
        `\r\n--${boundary}\r\n`,
        `Content-Type: ${mediaType}\r\n\r\n`,
        media instanceof Blob ? media : String(media),
        `\r\n--${boundary}--\r\n`,
      ],
      { type: contentType }
    );
    return {
      contentType,
      body,
    };
  }

  function createInvoicePdfBlob(invoice) {
    const tenant = getTenant(invoice.tenantId) || {};
    const landlord = state.landlord;
    const invoiceType = normalizeInvoiceType(invoice.invoiceType);
    const utilityDetails = utilityCalculationDetails(invoice.utilityCalculation);
    const subtotal = sumLineItems(invoice.lineItems);
    const paymentTotal = invoicePaymentTotal(invoice);
    const totalDue = calculateTotal(invoice);
    const doc = createPdfDocument(invoiceTypeLabel(invoiceType), invoice.invoiceNumber || "");
    const commands = doc.commands;

    pdfText(commands, 36, 748, landlord.name || "Landlord", 14, "F2");
    let headerY = 730;
    headerY = pdfWrappedText(commands, landlord.address || "", 36, headerY, 240, 9, "F1", 12, 3);
    const contact = [landlord.email, formatPhoneNumber(landlord.phone)].filter(Boolean).join(" | ");
    if (contact) pdfText(commands, 36, headerY - 2, contact, 9, "F1", [0.31, 0.36, 0.35]);

    pdfTextRight(commands, 576, 748, invoiceTypeLabel(invoiceType), 20, "F2");
    pdfTextRight(commands, 576, 726, invoice.invoiceNumber || "", 10, "F1", [0.31, 0.36, 0.35]);
    pdfLine(commands, 36, 690, 576, 690, 1.5, [0.12, 0.2, 0.18]);

    pdfText(commands, 36, 664, "BILL TO", 8, "F2", [0.75, 0.39, 0.21]);
    pdfText(commands, 36, 646, tenant.name || "Tenant", 10, "F2");
    let billY = 630;
    if (tenant.unit) {
      pdfText(commands, 36, billY, tenant.unit, 9);
      billY -= 13;
    }
    billY = pdfWrappedText(commands, tenant.address || "", 36, billY, 220, 9, "F1", 12, 4);
    if (tenant.email) pdfText(commands, 36, billY - 1, tenant.email, 9, "F1", [0.31, 0.36, 0.35]);

    let factY = 664;
    factY = pdfFact(commands, 350, factY, "Issue date", formatDate(invoice.issueDate));
    factY = pdfFact(commands, 350, factY, "Due date", formatDate(invoice.dueDate));
    factY = pdfFact(commands, 350, factY, "Billing period", invoice.billingPeriod);
    factY = pdfFact(commands, 350, factY, "Invoice type", invoiceTypeLabel(invoiceType));
    pdfFact(commands, 350, factY, "Status", invoiceStatusText(invoice));

    doc.y = drawPdfLineItemHeader(commands, 560);

    (invoice.lineItems || []).forEach((item) => renderPdfLineItem(doc, item));

    ensurePdfSpace(doc, 104);
    let summaryY = doc.y - 12;
    summaryY = pdfSummary(doc.commands, 390, summaryY, "Subtotal", formatMoney(subtotal), false);
    summaryY = pdfSummary(doc.commands, 390, summaryY, "Previous balance", formatMoney(invoice.previousBalance), false);
    summaryY = pdfSummary(
      doc.commands,
      390,
      summaryY,
      "Credits / adjustments",
      formatMoney(-Number(invoice.credits || 0)),
      false
    );
    if (paymentTotal) {
      summaryY = pdfSummary(doc.commands, 390, summaryY, "Payments received", formatMoney(-paymentTotal), false);
    }
    pdfLine(doc.commands, 390, summaryY + 4, 576, summaryY + 4, 1.2, [0.12, 0.2, 0.18]);
    doc.y = pdfSummary(doc.commands, 390, summaryY - 18, "Balance due", formatMoney(totalDue), true) - 12;

    const footerBlocks = [];
    if (invoice.propertyName) footerBlocks.push({ title: "PROPERTY", body: invoice.propertyName });
    if (invoiceAllowsUtility(invoiceType) && utilityDetails.hasTotal) {
      footerBlocks.push({
        title: "UTILITY CALCULATION",
        body: `${utilityDetails.explanation}\n${utilityDetails.billSummary}`,
      });
    }
    const paymentInstructions = invoice.paymentInstructions || landlord.paymentInstructions || "";
    if (paymentInstructions) footerBlocks.push({ title: "PAYMENT", body: paymentInstructions });
    if (invoice.notes) footerBlocks.push({ title: "NOTES", body: invoice.notes });

    renderPdfFooterBlocks(doc, footerBlocks);

    return new Blob([assemblePdf(doc.pages)], { type: "application/pdf" });
  }

  function invoicePdfFileName(invoice, tenant) {
    const number = sanitizeFileName(invoice.invoiceNumber || "invoice");
    const tenantName = sanitizeFileName(tenant?.name || "tenant");
    return `${number}-${tenantName}.pdf`;
  }

  function createPdfDocument(title, invoiceNumber) {
    const firstPage = [];
    return {
      title,
      invoiceNumber,
      pages: [firstPage],
      commands: firstPage,
      pageNumber: 1,
      y: 0,
    };
  }

  function addPdfPage(doc, sectionTitle = "Invoice continued") {
    const commands = [];
    doc.pages.push(commands);
    doc.commands = commands;
    doc.pageNumber += 1;
    pdfText(commands, 36, 748, doc.title || "Invoice", 12, "F2");
    pdfTextRight(
      commands,
      576,
      748,
      `${doc.invoiceNumber || "Invoice"} | Page ${doc.pageNumber}`,
      9,
      "F1",
      [0.31, 0.36, 0.35]
    );
    pdfText(commands, 36, 724, sectionTitle, 8, "F2", [0.75, 0.39, 0.21]);
    pdfLine(commands, 36, 710, 576, 710, 0.7, [0.82, 0.84, 0.82]);
    doc.y = 688;
    return doc.y;
  }

  function ensurePdfSpace(doc, requiredHeight, options = {}) {
    const bottom = 72;
    if (doc.y && doc.y - requiredHeight >= bottom) return;
    addPdfPage(doc, options.sectionTitle);
    if (options.tableHeader) doc.y = drawPdfLineItemHeader(doc.commands, doc.y);
  }

  function drawPdfLineItemHeader(commands, y) {
    pdfText(commands, 36, y, "TYPE", 7.5, "F2", [0.38, 0.44, 0.42]);
    pdfText(commands, 130, y, "DESCRIPTION", 7.5, "F2", [0.38, 0.44, 0.42]);
    pdfTextRight(commands, 576, y, "AMOUNT", 7.5, "F2", [0.38, 0.44, 0.42]);
    pdfLine(commands, 36, y - 9, 576, y - 9, 0.7, [0.82, 0.84, 0.82]);
    return y - 28;
  }

  function renderPdfLineItem(doc, item) {
    const wrapped = pdfWrapLines(item.description || "", 310, 9, 10);
    const rowHeight = Math.max(22, wrapped.length * 11 + 10);
    ensurePdfSpace(doc, rowHeight, { tableHeader: true, sectionTitle: "Line items continued" });
    const y = doc.y;
    pdfText(doc.commands, 36, y, item.type || "", 9);
    wrapped.forEach((line, index) => pdfText(doc.commands, 130, y - index * 11, line, 9));
    pdfTextRight(doc.commands, 576, y, formatMoney(item.amount), 9);
    doc.y -= rowHeight;
    pdfLine(doc.commands, 36, doc.y + 9, 576, doc.y + 9, 0.5, [0.86, 0.88, 0.86]);
  }

  function renderPdfFooterBlocks(doc, footerBlocks) {
    if (!footerBlocks.length) return;
    ensurePdfSpace(doc, 24, { sectionTitle: "Invoice notes" });
    pdfLine(doc.commands, 36, doc.y, 576, doc.y, 0.7, [0.82, 0.84, 0.82]);
    doc.y -= 20;
    footerBlocks.forEach((block) => renderPdfFooterBlock(doc, block));
  }

  function renderPdfFooterBlock(doc, block) {
    const lines = pdfWrapLines(block.body || "", 500, 8.5);
    ensurePdfSpace(doc, 28, { sectionTitle: block.title });
    pdfText(doc.commands, 36, doc.y, block.title, 7.5, "F2", [0.75, 0.39, 0.21]);
    doc.y -= 17;
    lines.forEach((line) => {
      ensurePdfSpace(doc, 13, { sectionTitle: `${block.title} continued` });
      pdfText(doc.commands, 36, doc.y, line, 8.5, "F1");
      doc.y -= 11;
    });
    doc.y -= 10;
  }

  function sanitizeFileName(value) {
    const clean = toPdfText(value)
      .replace(/[^A-Za-z0-9._ -]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-");
    return clean || "invoice";
  }

  function pdfFact(commands, x, y, label, value) {
    pdfText(commands, x, y, label, 9, "F2", [0.38, 0.44, 0.42]);
    pdfText(commands, x + 90, y, value || "", 9, "F2");
    return y - 17;
  }

  function pdfSummary(commands, x, y, label, value, total) {
    pdfText(commands, x, y, label, total ? 12 : 9, total ? "F2" : "F1");
    pdfTextRight(commands, 576, y, value, total ? 12 : 9, "F2");
    return y - (total ? 18 : 16);
  }

  function pdfWrappedText(commands, value, x, y, width, size, font = "F1", lineHeight = size + 3, maxLines = 99) {
    const lines = pdfWrapLines(value, width, size, maxLines);
    lines.forEach((line, index) => {
      pdfText(commands, x, y - index * lineHeight, line, size, font);
    });
    return y - lines.length * lineHeight;
  }

  function pdfWrapLines(value, width, size, maxLines = 99) {
    const maxChars = Math.max(8, Math.floor(width / (size * 0.52)));
    const paragraphs = toPdfText(value).split(/\n/);
    const lines = [];

    paragraphs.forEach((paragraph) => {
      const words = paragraph.trim().split(/\s+/).filter(Boolean);
      if (!words.length) {
        lines.push("");
        return;
      }
      let line = "";
      words.forEach((word) => {
        const next = line ? `${line} ${word}` : word;
        if (next.length > maxChars && line) {
          lines.push(line);
          line = word;
        } else {
          line = next;
        }
      });
      if (line) lines.push(line);
    });

    if (lines.length > maxLines) {
      const clipped = lines.slice(0, maxLines);
      clipped[clipped.length - 1] = `${clipped[clipped.length - 1].slice(0, Math.max(0, maxChars - 3))}...`;
      return clipped;
    }
    return lines;
  }

  function pdfText(commands, x, y, value, size = 9, font = "F1", color = [0.1, 0.15, 0.14]) {
    commands.push(
      `${pdfColor(color, false)} BT /${font} ${size} Tf ${pdfNumber(x)} ${pdfNumber(y)} Td (${escapePdfString(
        value
      )}) Tj ET`
    );
  }

  function pdfTextRight(commands, x, y, value, size = 9, font = "F1", color = [0.1, 0.15, 0.14]) {
    const text = toPdfText(value);
    pdfText(commands, x - estimatePdfTextWidth(text, size, font), y, text, size, font, color);
  }

  function pdfLine(commands, x1, y1, x2, y2, width = 1, color = [0.1, 0.15, 0.14]) {
    commands.push(
      `q ${pdfColor(color, true)} ${pdfNumber(width)} w ${pdfNumber(x1)} ${pdfNumber(y1)} m ${pdfNumber(
        x2
      )} ${pdfNumber(y2)} l S Q`
    );
  }

  function pdfColor(color, stroke) {
    return `${color.map((item) => pdfNumber(item)).join(" ")} ${stroke ? "RG" : "rg"}`;
  }

  function pdfNumber(value) {
    return Number(value).toFixed(3).replace(/\.?0+$/, "");
  }

  function estimatePdfTextWidth(value, size, font) {
    return toPdfText(value).length * size * (font === "F2" ? 0.56 : 0.52);
  }

  function escapePdfString(value) {
    return toPdfText(value).replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  }

  function toPdfText(value) {
    return String(value || "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7E\n]/g, " ")
      .replace(/[ \t]+/g, " ")
      .trim();
  }

  function assemblePdf(pages) {
    const pageCommands = Array.isArray(pages?.[0]) ? pages : [pages || []];
    const pageCount = pageCommands.length;
    const pageObjectStart = 3;
    const font1Object = pageObjectStart + pageCount;
    const font2Object = font1Object + 1;
    const contentObjectStart = font2Object + 1;
    const pageKids = pageCommands.map((_, index) => `${pageObjectStart + index} 0 R`).join(" ");
    const pageObjects = pageCommands.map((_, index) => {
      return `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font1Object} 0 R /F2 ${font2Object} 0 R >> >> /Contents ${
        contentObjectStart + index
      } 0 R >>`;
    });
    const contentObjects = pageCommands.map((commands) => {
      const content = `${commands.join("\n")}\n`;
      return `<< /Length ${content.length} >>\nstream\n${content}endstream`;
    });
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      `<< /Type /Pages /Kids [${pageKids}] /Count ${pageCount} >>`,
      ...pageObjects,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
      ...contentObjects,
    ];

    let pdf = "%PDF-1.4\n% Rent Ledger\n";
    const offsets = [0];
    objects.forEach((object, index) => {
      offsets.push(pdf.length);
      pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xrefOffset = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    offsets.slice(1).forEach((offset) => {
      pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    });
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return pdf;
  }

  function captureLedgerCheckpoint() {
    return {
      data: ledgerValue(STORAGE_KEY),
      periods: ledgerValue(CLOSED_PERIODS_KEY),
      token: readStateReplacementToken(),
      draftRevision: draftEditRevision,
    };
  }

  function ledgerMatchesCheckpoint(checkpoint) {
    return (
      ledgerValue(STORAGE_KEY) === checkpoint.data &&
      ledgerValue(CLOSED_PERIODS_KEY) === checkpoint.periods &&
      readStateReplacementToken() === checkpoint.token &&
      draftEditRevision === checkpoint.draftRevision
    );
  }

  async function replaceLedgerState(replacement, checkpoint, backupReason, reason) {
    if (!await writeLocalState(reason, {
      persistClosedPeriods: true,
      replacement,
      checkpoint,
      beforeReason: backupReason,
    })) return false;

    resetLedgerForms();
    return true;
  }

  function stopStaleReplacement() {
    showToast("Local data changed while the replacement was pending. Review it before trying again.");
    return false;
  }

  function importBackup(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const imported = JSON.parse(String(reader.result || "{}"));
        const tenantImport = extractTenantImport(imported);

        if (tenantImport) {
          if (!window.confirm(`Import ${tenantImport.length} tenant${tenantImport.length === 1 ? "" : "s"} from this JSON? Existing tenants with matching names will be updated. Settings and invoices will be kept.`)) {
            event.target.value = "";
            return;
          }
          refreshCanonicalClosedPeriods();
          state = normalizeState({
            ...state,
            tenants: mergeImportedTenants(currentImportBaseTenants(), tenantImport),
          });
          clearInvoiceDraft();
          selectedTenantId = firstActiveTenantId() || "";
          selectedInvoiceId = "";
          draft = createBlankInvoice(selectedTenantId);
          if (!await saveState("Imported tenants", { beforeReason: "Before tenant import" })) return;
          fillLandlordForm();
          fillTenantForm(selectedTenantId);
          renderAll();
          showToast(`Imported ${tenantImport.length} tenant${tenantImport.length === 1 ? "" : "s"}.`);
          return;
        }

        const replacement = readFullBackup(imported);
        const checkpoint = captureLedgerCheckpoint();
        if (!window.confirm("Import this backup and replace local Rent Ledger data?")) return;
        await withDriveStateLock(async () => {
          if (!await replaceLedgerState(replacement, checkpoint, "Before import", "Imported backup")) return;
          queueDriveSync("Imported backup");
          showToast("Backup imported.");
        });
      } catch (error) {
        console.error(error);
        showToast(error.message === INVALID_BACKUP_MESSAGE ? error.message : "Backup import failed.");
      } finally {
        event.target.value = "";
      }
    };
    reader.readAsText(file);
  }

  function extractTenantImport(value) {
    if (isFullStateBackup(value)) return null;

    if (Array.isArray(value)) {
      const tenants = value.map((tenant) => importedTenantFromObject(tenant?.name || "", tenant)).filter(Boolean);
      return tenants.length ? tenants : null;
    }

    if (Array.isArray(value?.tenants)) {
      const tenants = value.tenants.map((tenant) => importedTenantFromObject(tenant?.name || "", tenant)).filter(Boolean);
      return tenants.length ? tenants : null;
    }

    if (!value || typeof value !== "object") return null;

    const entries = Object.entries(value).filter(([, tenant]) => looksLikeTenantRecord(tenant));
    if (!entries.length || entries.length !== Object.keys(value).length) return null;

    return entries.map(([name, tenant]) => importedTenantFromObject(name, tenant)).filter(Boolean);
  }

  function isFullStateBackup(value) {
    return Boolean(value && typeof value === "object" &&
      (Object.hasOwn(value, "landlord") || Object.hasOwn(value, "invoices")));
  }

  function readFullBackup(value) {
    const backup = typeof value === "string" ? JSON.parse(value) : value;
    const isRecord = (entry) => entry && typeof entry === "object" && !Array.isArray(entry);
    const hasId = (entry) => isRecord(entry) && typeof entry.id === "string" && entry.id.trim();
    if (
      !isRecord(backup) ||
      !isRecord(backup.landlord) ||
      !Array.isArray(backup.tenants) ||
      !backup.tenants.every((tenant) => hasId(tenant) && typeof tenant.name === "string" && tenant.name.trim()) ||
      !Array.isArray(backup.invoices) ||
      !backup.invoices.every((invoice) => hasId(invoice) && typeof invoice.tenantId === "string" && invoice.tenantId.trim()) ||
      new Set(backup.tenants.map((tenant) => tenant.id)).size !== backup.tenants.length ||
      new Set(backup.invoices.map((invoice) => invoice.id)).size !== backup.invoices.length
    ) {
      throw new Error(INVALID_BACKUP_MESSAGE);
    }
    return normalizeState(backup);
  }

  function looksLikeTenantRecord(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return ["rent", "securityDeposit", "address", "payments", "active", "utilityUnits", "occupancyUnits", "excludeUtilities"].some((key) =>
      Object.prototype.hasOwnProperty.call(value, key)
    );
  }

  function importedTenantFromObject(name, value) {
    if (!value || typeof value !== "object") return null;
    const tenantName = String(value.name || name || "").trim();
    if (!tenantName) return null;
    const hasExcludeUtilities = Object.prototype.hasOwnProperty.call(value, "excludeUtilities");
    const payments = Array.isArray(value.payments) ? value.payments.map(normalizeImportedPayment).filter(Boolean) : [];
    return {
      id: value.id || cryptoId(),
      name: tenantName,
      unit: value.unit || "",
      address: value.address || "",
      email: value.email || "",
      phone: formatPhoneNumber(value.phone),
      rent: toNumber(value.rent),
      securityDeposit: toNumber(value.securityDeposit),
      utilityUnits: toNumber(value.utilityUnits ?? value.occupancyUnits ?? 1),
      propertyId: value.propertyId || undefined,
      excludeUtilities: hasExcludeUtilities ? Boolean(value.excludeUtilities) : undefined,
      active: Object.prototype.hasOwnProperty.call(value, "active") ? Boolean(value.active) : true,
      payments,
      memo: importedTenantMemo(value, payments),
    };
  }

  function normalizeImportedPayment(value) {
    if (!value || typeof value !== "object") return null;
    return {
      amount: toNumber(value.amount),
      date: String(value.date || "").trim(),
      method: String(value.method || "").trim(),
    };
  }

  function importedTenantMemo(value, payments) {
    const parts = [];
    if (value.memo) parts.push(String(value.memo).trim());
    if (Object.prototype.hasOwnProperty.call(value, "active")) {
      parts.push(`Imported status: ${value.active ? "Active" : "Inactive"}.`);
    }
    if (payments.length) {
      parts.push(`Imported payments: ${payments.map(formatImportedPayment).join("; ")}.`);
    }
    return parts.filter(Boolean).join("\n");
  }

  function formatImportedPayment(payment) {
    return `${payment.date || "undated"} ${payment.method || "payment"} ${formatMoney(payment.amount)}`;
  }

  function mergeImportedTenants(existingTenants, importedTenants) {
    const merged = [...existingTenants];
    const indexByName = new Map(merged.map((tenant, index) => [tenant.name.trim().toLowerCase(), index]));

    importedTenants.forEach((tenant) => {
      const key = tenant.name.trim().toLowerCase();
      if (indexByName.has(key)) {
        const index = indexByName.get(key);
        const existing = merged[index];
        const hasImportedUtilityExclusion =
          Object.prototype.hasOwnProperty.call(tenant, "excludeUtilities") && tenant.excludeUtilities !== undefined;
        merged[index] = {
          ...existing,
          ...tenant,
          id: existing.id,
          email: tenant.email || existing.email || "",
          phone: tenant.phone || formatPhoneNumber(existing.phone) || "",
          unit: tenant.unit || existing.unit || "",
          propertyId: tenant.propertyId || existing.propertyId,
          securityDeposit: tenant.securityDeposit || existing.securityDeposit || 0,
          excludeUtilities: hasImportedUtilityExclusion ? tenant.excludeUtilities : Boolean(existing.excludeUtilities),
        };
      } else {
        indexByName.set(key, merged.length);
        merged.push(tenant);
      }
    });

    return merged;
  }

  function currentImportBaseTenants() {
    return hasOnlyDefaultSampleTenant(state.tenants) ? [] : state.tenants;
  }

  function hasOnlyDefaultSampleTenant(tenants) {
    if (!Array.isArray(tenants) || tenants.length !== 1) return false;
    const tenant = tenants[0];
    return tenant?.name === "Sample Tenant" && tenant?.email === "tenant@example.com" && toNumber(tenant?.rent) === 1450;
  }

  async function restoreSelectedBackup() {
    const selected = loadLocalBackups().find((backup) => backup.id === els.backupSnapshot.value);
    if (!selected) {
      showToast("Choose a local backup to restore.");
      renderBackupStatus();
      return;
    }
    try {
      const replacement = readFullBackup(selected.data);
      const checkpoint = captureLedgerCheckpoint();
      const label = formatDateTime(selected.timestamp);
      if (!window.confirm(`Restore "${selected.reason || "Saved"}" from ${label} and replace the local ledger?`)) return;
      await withDriveStateLock(async () => {
        if (!await replaceLedgerState(replacement, checkpoint, "Before local restore", "Restored local backup")) return;
        queueDriveSync("Restored local backup");
        showToast("Selected local backup restored.");
      });
    } catch (error) {
      console.error(error);
      showToast("Local backup restore failed.");
    }
  }

  function loadLocalBackups() {
    try {
      const parsed = JSON.parse(ledgerValue(BACKUP_KEY) || "[]");
      return Array.isArray(parsed) ? parsed.filter((item) => item?.data) : [];
    } catch (error) {
      console.warn("Unable to load Rent Ledger backup history.", error);
      return [];
    }
  }

  function recordLocalBackup(backups, reason, snapshot) {
    const data = normalizeState(snapshot);
    const latestData = backups[0]?.data ? JSON.stringify(normalizeState(backups[0].data)) : "";
    if (latestData === JSON.stringify(data) && backups[0]?.reason === reason) return;
    backups.unshift({
      id: cryptoId(),
      timestamp: new Date().toISOString(),
      reason,
      data,
    });
  }

  function renderBackupStatus() {
    if (!els.backupCount || !els.backupLatest) return;
    const backups = loadLocalBackups();
    els.exportEarlierRecords.hidden = earlierBrowserRecords().length === 0;
    els.backupCount.textContent = `${backups.length} local backup${backups.length === 1 ? "" : "s"}`;
    els.backupLatest.textContent = backups[0]
      ? `${backups[0].reason || "Saved"} - ${formatDateTime(backups[0].timestamp)}`
      : "No backup yet";
    const selected = els.backupSnapshot.value;
    els.backupSnapshot.replaceChildren(
      new Option("Choose a local backup", ""),
      ...backups.filter((backup) => backup.id).map((backup) => {
        const count = backup.data.invoices?.length ?? 0;
        return new Option(`${backup.reason || "Saved"} · ${formatDateTime(backup.timestamp)} · ${count} invoice${count === 1 ? "" : "s"}`, backup.id);
      })
    );
    if (backups.some((backup) => backup.id === selected)) els.backupSnapshot.value = selected;
    els.restoreLatestBackup.disabled = !els.backupSnapshot.value;
  }

  function normalizeState(value) {
    const landlord = { ...defaultState.landlord, ...(value?.landlord || {}) };
    const properties = normalizeProperties(value?.properties);
    landlord.phone = formatPhoneNumber(landlord.phone);
    return {
      landlord,
      properties,
      tenants: Array.isArray(value?.tenants) ? value.tenants.map((tenant) => normalizeTenant(tenant, properties)) : [],
      invoices: Array.isArray(value?.invoices) ? value.invoices.map(normalizeInvoice) : [],
      closedPeriods: normalizeClosedPeriods(value?.closedPeriods),
      auditEvents: normalizeAuditEvents(value?.auditEvents),
    };
  }

  function normalizeProperties(properties) {
    const byId = new Map();
    if (Array.isArray(properties)) {
      properties.forEach((property) => {
        const id = String(property?.id || "").trim();
        const name = String(property?.name || "").trim();
        if (id && name && !byId.has(id)) byId.set(id, { id, name });
      });
    }
    return byId.size ? [...byId.values()] : [{ ...DEFAULT_PROPERTY }];
  }

  function normalizeTenant(tenant, properties) {
    return {
      ...tenant,
      propertyId: properties.some((property) => property.id === tenant?.propertyId) ? tenant.propertyId : properties[0].id,
      phone: formatPhoneNumber(tenant?.phone),
      active: tenant?.active === false ? false : true,
      excludeUtilities: Boolean(tenant?.excludeUtilities),
      securityDeposit: toNumber(tenant?.securityDeposit),
      utilityUnits: toNumber(tenant?.utilityUnits ?? 1),
      utilities: toNumber(tenant?.utilities),
    };
  }

  function normalizeInvoice(invoice) {
    return {
      ...invoice,
      invoiceType: normalizeInvoiceType(inferInvoiceType(invoice)),
      status: normalizeInvoiceStatus(invoice?.status),
      utilityCalculation: normalizeUtilityCalculation(invoice?.utilityCalculation),
      lineItems: Array.isArray(invoice?.lineItems)
        ? invoice.lineItems.map((item) => ({
            ...item,
            amount: toNumber(item?.amount),
            generatedUtility: Boolean(item?.generatedUtility),
          }))
        : [],
      payments: normalizeInvoicePayments(invoice?.payments),
      drivePdfFileId: String(invoice?.drivePdfFileId || ""),
      drivePdfFileName: String(invoice?.drivePdfFileName || ""),
      driveSavedAt: String(invoice?.driveSavedAt || ""),
      driveModifiedTime: String(invoice?.driveModifiedTime || ""),
    };
  }

  function normalizeInvoiceStatus(status) {
    return ["open", "partial", "paid"].includes(status) ? status : "open";
  }

  function normalizeInvoicePayments(payments) {
    if (!Array.isArray(payments)) return [];
    return payments
      .map((payment) => ({
        id: payment?.id || cryptoId(),
        date: String(payment?.date || "").trim(),
        amount: toNumber(payment?.amount),
        method: String(payment?.method || "Payment").trim(),
      }))
      .filter((payment) => payment.amount > 0);
  }

  function normalizeClosedPeriods(periods) {
    if (!Array.isArray(periods)) return [];
    const normalizedPeriods = [];
    const seen = new Set();
    periods.forEach((period) => {
      const rawLabel = typeof period === "string" ? period : period?.label || period?.period || "";
      const label = String(rawLabel || "").trim();
      const normalized = periodLockKey(label);
      if (!label || !normalized || seen.has(normalized)) return;
      seen.add(normalized);
      normalizedPeriods.push({
        id: period?.id || cryptoId(),
        label,
        normalized,
        lockedAt: String(period?.lockedAt || period?.createdAt || ""),
      });
    });
    return normalizedPeriods;
  }

  function normalizeAuditEvents(events) {
    if (!Array.isArray(events)) return [];
    return events
      .map((event) => ({
        id: event?.id || cryptoId(),
        createdAt: String(event?.createdAt || event?.timestamp || ""),
        type: String(event?.type || "state"),
        message: String(event?.message || event?.reason || "Saved data"),
        tenantCount: Number.isFinite(Number(event?.tenantCount)) ? Number(event.tenantCount) : 0,
        invoiceCount: Number.isFinite(Number(event?.invoiceCount)) ? Number(event.invoiceCount) : 0,
        ...(event?.emailPurpose ? { emailPurpose: String(event.emailPurpose) } : {}),
        ...(event?.invoiceNumber ? { invoiceNumber: String(event.invoiceNumber) } : {}),
        ...(event?.sender ? { sender: String(event.sender) } : {}),
        ...(event?.recipient ? { recipient: String(event.recipient) } : {}),
      }))
      .filter((event) => event.message)
      .slice(0, MAX_AUDIT_EVENTS);
  }

  function registerServiceWorker() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    navigator.serviceWorker
      .register("sw.js", { updateViaCache: "none" })
      .then((registration) => {
        const announceUpdate = () => showToast("Update ready. Save your work, then close and reopen Rent Ledger.");
        if (registration.waiting && navigator.serviceWorker.controller) announceUpdate();
        registration.addEventListener("updatefound", () => {
          const worker = registration.installing;
          worker?.addEventListener("statechange", () => {
            if (worker.state === "installed" && navigator.serviceWorker.controller) announceUpdate();
          });
        });
      })
      .catch((error) => {
        console.warn("Service worker registration failed.", error);
      });
  }

  function nextInvoiceNumber(invoiceType = "rent", rentCycleDate = currentRentCycleDate()) {
    const invoicePeriodDate = invoiceNumberPeriodDate(invoiceType, rentCycleDate);
    const year = invoicePeriodDate.getFullYear();
    const month = String(invoicePeriodDate.getMonth() + 1).padStart(2, "0");
    const prefix = invoiceNumberPrefix(invoiceType);
    const existingNumbers = state.invoices
      .map((invoice) => invoice.invoiceNumber || "")
      .filter((number) => number.startsWith(`${prefix}-${year}-`))
      .map((number) => Number(number.split("-").pop()))
      .filter(Number.isFinite);
    const next = Math.max(0, ...existingNumbers) + 1;
    return `${prefix}-${year}-${month}-${String(next).padStart(4, "0")}`;
  }

  function invoiceNumberPeriodDate(invoiceType, rentCycleDate = currentRentCycleDate()) {
    return normalizeInvoiceType(invoiceType) === "utility" ? previousMonthDate(rentCycleDate) : rentCycleDate;
  }

  function invoiceNumberPrefix(invoiceType) {
    const normalizedType = normalizeInvoiceType(invoiceType);
    if (normalizedType === "utility") return "UTL";
    if (normalizedType === "security") return "DEP";
    if (normalizedType === "combined") return "INV";
    return "RNT";
  }

  function isGeneratedInvoiceNumber(value) {
    return /^(INV|RNT|UTL|DEP)-\d{4}-(\d{2}-)?\d{4}$/.test(value || "");
  }

  function docFact(label, value) {
    return `
      <div class="doc-fact">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value || "")}</strong>
      </div>`;
  }

  function summaryRow(label, value) {
    return `
      <div class="doc-summary-row">
        <span>${escapeHtml(label)}</span>
        <strong>${formatMoney(value)}</strong>
      </div>`;
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.classList.add("is-visible");
    toastTimer = window.setTimeout(() => els.toast.classList.remove("is-visible"), 2600);
  }

  function formatMoney(value) {
    return moneyFormatter.format(roundMoney(toNumber(value)));
  }

  function formatDate(value) {
    if (!value) return "";
    const date = parseDateInput(value);
    if (!date) return value;
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(date);
  }

  function parseDateInput(value) {
    if (!value) return null;
    const date = new Date(`${value}T00:00:00`);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function formatDateTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  }

  function formatNumber(value) {
    const number = toNumber(value);
    return Number.isInteger(number) ? String(number) : String(roundMoney(number));
  }

  function formatPhoneNumber(value) {
    const raw = String(value || "").trim();
    const digits = raw.replace(/\D/g, "");
    const tenDigits = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
    if (tenDigits.length !== 10) return raw;
    return `(${tenDigits.slice(0, 3)}) ${tenDigits.slice(3, 6)}-${tenDigits.slice(6)}`;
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

  function firstDayOfMonth(date) {
    return new Date(date.getFullYear(), date.getMonth(), 1);
  }

  function billingPeriodForInvoiceType(invoiceType, rentCycleDate = currentRentCycleDate()) {
    return normalizeInvoiceType(invoiceType) === "utility" ? monthLabel(previousMonthDate(rentCycleDate)) : monthLabel(rentCycleDate);
  }

  function formatMultiline(value) {
    const clean = escapeHtml(value || "");
    return clean.replace(/\n/g, "<br />");
  }

  function toDateInput(date) {
    const offset = date.getTimezoneOffset();
    const local = new Date(date.getTime() - offset * 60 * 1000);
    return local.toISOString().slice(0, 10);
  }

  function timestampForFile(date) {
    const local = toDateInput(date);
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    const seconds = String(date.getSeconds()).padStart(2, "0");
    return `${local}-${hours}${minutes}${seconds}`;
  }

  function toNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  }

  function roundMoney(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function roundMoneyUp(value) {
    return Math.ceil((toNumber(value) - 1e-9) * 100) / 100;
  }

  function normalizeNumberInput(value) {
    const number = toNumber(value);
    return number ? String(roundMoney(number)) : "";
  }

  function cryptoId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    const bytes = new Uint32Array(2);
    window.crypto.getRandomValues(bytes);
    return `id-${Date.now()}-${Array.from(bytes, (value) => value.toString(16).padStart(8, "0")).join("")}`;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function escapeAttr(value) {
    return escapeHtml(value).replace(/`/g, "&#096;");
  }

  if (window.__RENT_LEDGER_ENABLE_TEST_HOOKS__ === true &&
    ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) {
    window.__rentLedgerTest = {
      readLedgerValue: (key) => state ? ledgerValue(key) : null,
      buildGmailRawMessage,
      buildInvoiceEmail,
      createInvoicePdfBlob,
      currentCycleSummary,
      emailPurposeForInvoice,
      importDriveStateFile,
      invoiceArtifactFingerprint,
      openEmailDialog,
      sendInvoiceEmail,
      withDriveStateLock,
    };
  }
})();
