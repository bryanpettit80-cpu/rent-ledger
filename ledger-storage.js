/* The passphrase and derived key live only in this page. */
(function () {
  const DATABASE_NAME = "rent-ledger-encrypted";
  const OBJECT_STORE = "records";
  const RECORD_KEY = "current";
  const FORMAT_VERSION = 1;
  const ITERATIONS = 600000;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DATABASE_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(OBJECT_STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("Browser storage is busy. Close other Rent Ledger tabs and retry."));
    });
  }

  async function deriveKey(passphrase, salt) {
    const input = encoder.encode(passphrase);
    try {
      const material = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveKey"]);
      return await crypto.subtle.deriveKey(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
      );
    } finally {
      input.fill(0);
    }
  }

  function parameters(record) {
    return {
      name: "AES-GCM",
      iv: record.iv,
      additionalData: encoder.encode(JSON.stringify([DATABASE_NAME, record.version, record.revision, [...record.salt]])),
    };
  }

  function validateRecord(record) {
    if (
      record?.version !== FORMAT_VERSION ||
      !Number.isSafeInteger(record.revision) || record.revision < 1 ||
      !(record.salt instanceof Uint8Array) || record.salt.length !== 16 ||
      !(record.iv instanceof Uint8Array) || record.iv.length !== 12 ||
      !(record.ciphertext instanceof ArrayBuffer) || record.ciphertext.byteLength < 16
    ) {
      throw new Error("The encrypted ledger format is invalid or unsupported.");
    }
    return record;
  }

  async function decryptRecord(record, key) {
    validateRecord(record);
    const bytes = await crypto.subtle.decrypt(parameters(record), key, record.ciphertext);
    try {
      const values = JSON.parse(decoder.decode(bytes));
      if (!values || typeof values !== "object" || Array.isArray(values) ||
        Object.values(values).some((value) => typeof value !== "string")) {
        throw new Error("The encrypted ledger contents are invalid.");
      }
      return { revision: record.revision, values };
    } finally {
      new Uint8Array(bytes).fill(0);
    }
  }

  async function encryptRecord(values, key, salt, revision) {
    const record = { version: FORMAT_VERSION, revision, salt, iv: crypto.getRandomValues(new Uint8Array(12)) };
    const bytes = encoder.encode(JSON.stringify(values));
    try {
      record.ciphertext = await crypto.subtle.encrypt(parameters(record), key, bytes);
      return record;
    } finally {
      bytes.fill(0);
    }
  }

  class RentLedgerVault {
    #database;
    #key = null;
    #salt = null;

    static async open() {
      return new RentLedgerVault(await openDatabase());
    }

    constructor(database) {
      this.#database = database;
      database.onversionchange = () => database.close();
    }

    #readRecord() {
      return new Promise((resolve, reject) => {
        const request = this.#database.transaction(OBJECT_STORE).objectStore(OBJECT_STORE).get(RECORD_KEY);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }

    #replaceRecord(expectedRevision, record) {
      return new Promise((resolve, reject) => {
        const transaction = this.#database.transaction(OBJECT_STORE, "readwrite", { durability: "strict" });
        const store = transaction.objectStore(OBJECT_STORE);
        let conflict = false;
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => {
          if (conflict) {
            const error = new Error("The ledger changed in another tab.");
            error.name = "LedgerConflictError";
            reject(error);
          } else {
            reject(transaction.error || new Error("Browser storage did not commit the ledger."));
          }
        };
        const request = store.get(RECORD_KEY);
        request.onsuccess = () => {
          const revision = request.result === undefined ? 0 : request.result?.revision;
          if (revision !== expectedRevision) {
            conflict = true;
            transaction.abort();
            return;
          }
          store.put(record, RECORD_KEY);
        };
      });
    }

    async exists() {
      return Boolean(await this.#readRecord());
    }

    async create(passphrase, values) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKey(passphrase, salt);
      await this.#replaceRecord(0, await encryptRecord(values, key, salt, 1));
      const written = await decryptRecord(await this.#readRecord(), key);
      if (JSON.stringify(written.values) !== JSON.stringify(values)) {
        throw new Error("The encrypted copy could not be verified. Browser records were kept.");
      }
      this.#salt = salt;
      this.#key = key;
      return written;
    }

    async unlock(passphrase) {
      const record = validateRecord(await this.#readRecord());
      const key = await deriveKey(passphrase, record.salt);
      const snapshot = await decryptRecord(record, key);
      this.#salt = record.salt;
      this.#key = key;
      return snapshot;
    }

    async read() {
      if (!this.#key) throw new Error("Unlock the ledger first.");
      return decryptRecord(await this.#readRecord(), this.#key);
    }

    async commit(snapshot, values) {
      if (!this.#key) throw new Error("Unlock the ledger first.");
      const revision = snapshot.revision + 1;
      if (!Number.isSafeInteger(revision)) throw new Error("The ledger revision is invalid.");
      await this.#replaceRecord(snapshot.revision, await encryptRecord(values, this.#key, this.#salt, revision));
      return { revision, values };
    }
  }

  window.RentLedgerVault = RentLedgerVault;
})();
