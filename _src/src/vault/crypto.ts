export const MAX_DEAL_BYTES = 48 * 1024 * 1024;
export const MAX_BACKUP_PAYLOAD_BYTES = 96 * 1024 * 1024;
export const MAX_BACKUP_FILE_BYTES = Math.ceil((MAX_BACKUP_PAYLOAD_BYTES + 16) / 3) * 4 + 4096;
const ITERATIONS = 600_000;
const TAG_BYTES = 16;
const IV_BYTES = 12;

export class VaultError extends Error {
  constructor(
    message: string,
    readonly code: "conflict" | "limit" | "format" | "authentication" | "storage" | "locked" = "format",
  ) {
    super(message);
    this.name = "VaultError";
  }
}

export interface CipherBox { iv: ArrayBuffer; data: ArrayBuffer }
export interface WrappedKey {
  version: 1;
  kdf: "PBKDF2-SHA256";
  cipher: "AES-256-GCM";
  iterations: number;
  salt: ArrayBuffer;
  box: CipherBox;
}

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function browserCrypto(): Crypto {
  const crypto = globalThis.crypto;
  if (!crypto?.subtle || !crypto.randomUUID) {
    throw new VaultError("Encryption requires a supported browser and a secure connection (HTTPS or localhost).", "storage");
  }
  return crypto;
}

export function validatePassphrase(passphrase: string, creating: boolean) {
  if (!passphrase || passphrase.length > 256 || (creating && passphrase.trim().length < 12)) {
    throw new VaultError(creating
      ? "Use a passphrase of 12 to 256 characters. Several unrelated words work well."
      : "Enter the passphrase (up to 256 characters).");
  }
}

const params = (iv: ArrayBuffer, scope: string) => ({
  name: "AES-GCM",
  iv,
  additionalData: utf8.encode(scope),
  tagLength: TAG_BYTES * 8,
});

export function isBox(value: unknown, maxBytes: number): value is CipherBox {
  if (!value || typeof value !== "object") return false;
  const { iv, data } = value as CipherBox;
  return iv instanceof ArrayBuffer && iv.byteLength === IV_BYTES &&
    data instanceof ArrayBuffer && data.byteLength >= TAG_BYTES && data.byteLength <= maxBytes + TAG_BYTES;
}

export function isWrappedKey(value: unknown): value is WrappedKey {
  if (!value || typeof value !== "object") return false;
  const key = value as WrappedKey;
  return key.version === 1 && key.kdf === "PBKDF2-SHA256" && key.cipher === "AES-256-GCM" &&
    key.iterations === ITERATIONS && key.salt instanceof ArrayBuffer && key.salt.byteLength === 16 &&
    isBox(key.box, 32) && key.box.data.byteLength === 32 + TAG_BYTES;
}

function randomBytes(crypto: Crypto, length: number): ArrayBuffer {
  return crypto.getRandomValues(new Uint8Array(length)).buffer;
}

function wrappingScope(scope: string, header: Pick<WrappedKey, "version" | "kdf" | "cipher" | "iterations" | "salt">) {
  return JSON.stringify(["Autheo Close Desk wrapped key", scope, header.version, header.kdf, header.cipher, header.iterations, base64(header.salt)]);
}

async function passphraseKey(crypto: Crypto, passphrase: string, salt: ArrayBuffer, iterations: number) {
  const bytes = utf8.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["wrapKey", "unwrapKey"],
    );
  } finally {
    bytes.fill(0);
  }
}

export async function makeKey(crypto: Crypto, passphrase: string, scope: string): Promise<{ key: CryptoKey; wrapped: WrappedKey }> {
  validatePassphrase(passphrase, true);
  const header = { version: 1, kdf: "PBKDF2-SHA256", cipher: "AES-256-GCM", iterations: ITERATIONS, salt: randomBytes(crypto, 16) } as const;
  const wrapping = await passphraseKey(crypto, passphrase, header.salt, header.iterations);
  const dek = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);
  const iv = randomBytes(crypto, IV_BYTES);
  const algorithm = params(iv, wrappingScope(scope, header));
  const data = await crypto.subtle.wrapKey("raw", dek, wrapping, algorithm);
  const key = await crypto.subtle.unwrapKey("raw", data, wrapping, algorithm, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { key, wrapped: { ...header, box: { iv, data } } };
}

export async function unlockKey(crypto: Crypto, passphrase: string, scope: string, wrapped: WrappedKey): Promise<CryptoKey> {
  validatePassphrase(passphrase, false);
  if (!isWrappedKey(wrapped)) throw new VaultError("The encryption settings are invalid or unsupported.");
  const wrapping = await passphraseKey(crypto, passphrase, wrapped.salt, wrapped.iterations);
  try {
    return await crypto.subtle.unwrapKey(
      "raw", wrapped.box.data, wrapping, params(wrapped.box.iv, wrappingScope(scope, wrapped)), "AES-GCM", false, ["encrypt", "decrypt"],
    );
  } catch {
    throw new VaultError("The passphrase is incorrect or the encrypted data was changed.", "authentication");
  }
}

export async function sealJson(crypto: Crypto, key: CryptoKey, scope: string, value: unknown, maxBytes: number): Promise<CipherBox> {
  const bytes = utf8.encode(JSON.stringify(value));
  try {
    if (bytes.byteLength > maxBytes) throw new VaultError("This encrypted package would exceed its size limit.", "limit");
    const iv = randomBytes(crypto, IV_BYTES);
    return { iv, data: await crypto.subtle.encrypt(params(iv, scope), key, bytes) };
  } finally {
    bytes.fill(0);
  }
}

export async function openJson(crypto: Crypto, key: CryptoKey, scope: string, box: CipherBox, maxBytes: number): Promise<unknown> {
  if (!isBox(box, maxBytes)) throw new VaultError("The encrypted payload is invalid or too large.");
  let bytes: ArrayBuffer;
  try {
    bytes = await crypto.subtle.decrypt(params(box.iv, scope), key, box.data);
  } catch {
    throw new VaultError("The encrypted payload could not be authenticated.", "authentication");
  }
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VaultError("The decrypted data is not a supported document.");
  } finally {
    new Uint8Array(bytes).fill(0);
  }
}

export function base64(buffer: ArrayBuffer): string {
  const parts: string[] = [];
  const bytes = new Uint8Array(buffer);
  // Divisible by 3 so only the last segment can contain padding.
  for (let i = 0; i < bytes.length; i += 24_576) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576))));
  }
  return parts.join("");
}

export function fromBase64(value: unknown, maxBytes: number, minBytes = maxBytes): ArrayBuffer {
  const malformed = () => new VaultError("The backup contains invalid or oversized encrypted data.");
  if (typeof value !== "string" || value.length > Math.ceil(maxBytes / 3) * 4 || value.length % 4 !== 0 ||
    value.length < Math.ceil(minBytes / 3) * 4 || /[^A-Za-z0-9+/=]/.test(value)) throw malformed();
  const end = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const size = value.length / 4 * 3 - end;
  if (size < minBytes || size > maxBytes) throw malformed();
  const bytes = new Uint8Array(size);
  try {
    for (let i = 0, offset = 0; i < value.length; i += 32_768) {
      const part = atob(value.slice(i, i + 32_768));
      for (let j = 0; j < part.length; j += 1) bytes[offset++] = part.charCodeAt(j);
      if (i + 32_768 >= value.length && offset !== size) throw malformed();
    }
  } catch {
    throw malformed();
  }
  return bytes.buffer;
}
