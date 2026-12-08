import {
  base64, fromBase64, isWrappedKey, makeKey, MAX_BACKUP_FILE_BYTES, MAX_BACKUP_PAYLOAD_BYTES,
  openJson, sealJson, unlockKey, VaultError, type WrappedKey,
} from "./crypto";

const FORMAT = "autheo-close-desk-encrypted-backup";
const VERSION = 1;
const SCOPE = JSON.stringify([FORMAT, VERSION]);

export async function makeBackup(crypto: Crypto, passphrase: string, value: unknown): Promise<string> {
  const { key, wrapped } = await makeKey(crypto, passphrase, SCOPE);
  const payload = await sealJson(crypto, key, SCOPE, value, MAX_BACKUP_PAYLOAD_BYTES);
  return JSON.stringify({
    format: FORMAT,
    version: VERSION,
    key: {
      version: wrapped.version,
      kdf: wrapped.kdf,
      cipher: wrapped.cipher,
      iterations: wrapped.iterations,
      salt: base64(wrapped.salt),
      iv: base64(wrapped.box.iv),
      data: base64(wrapped.box.data),
    },
    payload: { iv: base64(payload.iv), data: base64(payload.data) },
  });
}

function shape(value: unknown, fields: string): value is Record<string, unknown> {
  const keys = fields.split(" ");
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

export async function readBackup(crypto: Crypto, passphrase: string, file: Blob): Promise<unknown> {
  const malformed = () => new VaultError("This is not a supported Autheo Close Desk encrypted backup.");
  if (file.size === 0 || file.size > MAX_BACKUP_FILE_BYTES) {
    throw new VaultError("Choose a non-empty encrypted backup under the supported file size limit.", "limit");
  }
  let doc: unknown;
  try { doc = JSON.parse(await file.text()); } catch { throw malformed(); }
  if (!shape(doc, "format version key payload") || doc.format !== FORMAT || doc.version !== VERSION ||
    !shape(doc.key, "version kdf cipher iterations salt iv data") || !shape(doc.payload, "iv data")) throw malformed();
  const { key, payload } = doc;
  // Reject unsupported or attacker-controlled KDF settings before calling Web Crypto.
  const wrapped = {
    version: key.version,
    kdf: key.kdf,
    cipher: key.cipher,
    iterations: key.iterations,
    salt: fromBase64(key.salt, 16),
    box: { iv: fromBase64(key.iv, 12), data: fromBase64(key.data, 48) },
  };
  if (!isWrappedKey(wrapped)) throw malformed();
  const dek = await unlockKey(crypto, passphrase, SCOPE, wrapped as WrappedKey);
  return openJson(crypto, dek, SCOPE, {
    iv: fromBase64(payload.iv, 12),
    data: fromBase64(payload.data, MAX_BACKUP_PAYLOAD_BYTES + 16, 16),
  }, MAX_BACKUP_PAYLOAD_BYTES);
}
