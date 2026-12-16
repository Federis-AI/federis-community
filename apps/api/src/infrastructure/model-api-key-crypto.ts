/**
 * Encrypts/decrypts a third-party inference provider credential stored in
 * an `apiKey` field — both ApprovedModelRecord.apiKey (external_openai/
 * bedrock/external_anthropic targets, e.g. an Azure AI Foundry deployment
 * key) and OperationsCatalog.llmProviderProfiles[].apiKey (the "LLM
 * Providers" registry, which is frequently just a copy of an
 * already-deployed model's own apiKey — see syncProviderForDeployedModel
 * in admin.ts). Same AES-256-GCM shape this repo already uses for the
 * tokenization vault and dataset storage credentials (see
 * dataset-storage-credential-crypto.ts's `deriveAesKey`/
 * `createCipheriv("aes-256-gcm", ...)`), keyed from its own
 * FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY rather than either of those. Both
 * apiKey fields share one key/module rather than each getting their own,
 * since they're the same class of secret and frequently the literal same
 * value — a second key would add operational overhead for zero security
 * benefit.
 *
 * Unlike the dataset credential (which has its own dedicated
 * `storageCredentialEncrypted` field), this reuses the existing `apiKey`
 * string field on both record types to avoid a wider schema/contract
 * change across every consumer that already reads `.apiKey` as a plain
 * string (model-builds.ts, admin.ts, the inference-gateway catalog sync,
 * capability-discovery.ts) — the encrypted form is a self-describing
 * string (an "encv1:" prefix + JSON envelope) so it round-trips through
 * the same `z.string().optional()` field with zero contract changes.
 * `encodeModelApiKeyForStorage`/`decodeModelApiKeyFromStorage` are what
 * admin-registry.ts's write/read boundaries call (getModelCatalog/
 * upsertModel and getOperations/readOperations/writeOperations) — nowhere
 * else needs to know this encoding exists; every other consumer keeps
 * reading `.apiKey` as a plain, already-decrypted string exactly as before.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const ENCODED_PREFIX = "encv1:";

interface ModelApiKeyEnvelope {
  alg: "aes-256-gcm";
  ciphertext: string;
  iv: string;
  authTag: string;
}

const deriveAesKey = (keyMaterial: string): Buffer => createHash("sha256").update(keyMaterial).digest();

const encryptModelApiKey = (plaintext: string, keyMaterial: string): ModelApiKeyEnvelope => {
  const key = deriveAesKey(keyMaterial);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    alg: "aes-256-gcm",
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64")
  };
};

const decryptModelApiKey = (envelope: ModelApiKeyEnvelope, keyMaterial: string): string => {
  const key = deriveAesKey(keyMaterial);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
  return plaintext.toString("utf8");
};

// Logged at most once per process — a misconfigured-key warning on every
// single model write/read would just be noise once the operator has
// already seen it.
let warnedMissingKeyOnWrite = false;
let warnedMissingKeyOnRead = false;
let warnedDecryptFailure = false;

/**
 * Called on every model catalog write that sets/changes `apiKey`. Encrypts
 * when a key is configured; otherwise returns the plaintext unchanged (with
 * a one-time warning) rather than hard-failing the write — this protects
 * an already-live registration path (external model deploys existed before
 * this key did), so an operator who hasn't yet provisioned
 * FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY doesn't have every external model
 * registration/edit start failing outright. The next write after the key
 * is configured re-encrypts it.
 */
export const encodeModelApiKeyForStorage = (plaintext: string, keyMaterial: string | undefined): string => {
  if (!keyMaterial) {
    if (!warnedMissingKeyOnWrite) {
      warnedMissingKeyOnWrite = true;
      console.warn(
        "FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY is not configured — model catalog apiKey values are being stored in plaintext. Configure this to encrypt them at rest."
      );
    }
    return plaintext;
  }
  return ENCODED_PREFIX + JSON.stringify(encryptModelApiKey(plaintext, keyMaterial));
};

/**
 * Called whenever a stored model record is read back into memory (the one
 * place inside admin-registry.ts that understands the "encv1:" encoding —
 * every downstream consumer gets the real plaintext exactly as before). A
 * value with no "encv1:" prefix is legacy/unencrypted plaintext, returned
 * as-is. A prefixed value that can't be decrypted (key not configured, key
 * rotated, corrupted data) resolves to `undefined` rather than handing a
 * consumer raw ciphertext it would mistake for a real, usable credential —
 * that model's outbound calls then fail the same honest way an
 * unconfigured/missing apiKey already does today, instead of a confusing
 * upstream 401 with garbage in the Authorization/api-key header.
 */
export const decodeModelApiKeyFromStorage = (
  stored: string | undefined,
  keyMaterial: string | undefined
): string | undefined => {
  if (!stored || !stored.startsWith(ENCODED_PREFIX)) return stored;
  if (!keyMaterial) {
    if (!warnedMissingKeyOnRead) {
      warnedMissingKeyOnRead = true;
      console.warn(
        "Encountered an encrypted model apiKey but FEDERIS_MODEL_API_KEY_ENCRYPTION_KEY is not configured — treating it as absent."
      );
    }
    return undefined;
  }
  try {
    const envelope = JSON.parse(stored.slice(ENCODED_PREFIX.length)) as ModelApiKeyEnvelope;
    return decryptModelApiKey(envelope, keyMaterial);
  } catch (error) {
    if (!warnedDecryptFailure) {
      warnedDecryptFailure = true;
      console.warn("Failed to decrypt a stored model apiKey — treating it as absent.", error);
    }
    return undefined;
  }
};
