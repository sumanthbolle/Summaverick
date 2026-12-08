/**
 * Encrypted blob storage for Document Intelligence.
 *
 * Every object under docint/<org>/... in R2 is AES-256-GCM encrypted with a key
 * derived per firm (HKDF-SHA-256 from DOCINT_DATA_KEY, info = org id), so one
 * firm's key never decrypts another firm's objects. The R2 key is bound into
 * the ciphertext as additional data: a blob copied to another path fails.
 *
 * Layout: 0x01 | 12-byte IV | ciphertext+tag.
 */

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class VaultError extends Error {}

export function masterKeyBytes(secret: string | undefined): Uint8Array {
  if (!secret) throw new VaultError("DOCINT_DATA_KEY is not configured.");
  const raw = b64ToBytes(secret.trim());
  if (raw.length < 32) throw new VaultError("DOCINT_DATA_KEY must be at least 32 random bytes (base64).");
  return raw;
}

async function orgKey(secret: string | undefined, orgId: string): Promise<CryptoKey> {
  const cacheKey = `${orgId}`;
  let k = keyCache.get(cacheKey);
  if (!k) {
    k = (async () => {
      const ikm = await crypto.subtle.importKey("raw", masterKeyBytes(secret), "HKDF", false, ["deriveKey"]);
      return crypto.subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: enc.encode("summaverick-docint-v1"), info: enc.encode(orgId) },
        ikm,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    })();
    keyCache.set(cacheKey, k);
  }
  return k;
}

export async function seal(secret: string | undefined, orgId: string, path: string, plain: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(path) }, await orgKey(secret, orgId), plain));
  const out = new Uint8Array(1 + 12 + ct.length);
  out[0] = 1;
  out.set(iv, 1);
  out.set(ct, 13);
  return out;
}

export async function open(secret: string | undefined, orgId: string, path: string, sealed: Uint8Array): Promise<Uint8Array> {
  if (sealed[0] !== 1 || sealed.length < 29) throw new VaultError("Unreadable stored object.");
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: sealed.slice(1, 13), additionalData: enc.encode(path) }, await orgKey(secret, orgId), sealed.slice(13));
    return new Uint8Array(pt);
  } catch {
    throw new VaultError("Stored object failed its integrity check.");
  }
}

/** Paths are always built here so every object sits under its firm's prefix. */
export const paths = {
  draftDoc: (org: string, draft: string, doc: string) => `docint/${org}/drafts/${draft}/${doc}.bin`,
  draftIr: (org: string, draft: string, doc: string) => `docint/${org}/drafts/${draft}/${doc}.ir.json`,
  draftPrefix: (org: string, draft: string) => `docint/${org}/drafts/${draft}/`,
  templateDoc: (org: string, tpl: string, v: number, doc: string) => `docint/${org}/templates/${tpl}/v${v}/${doc}.bin`,
  templateIr: (org: string, tpl: string, v: number, doc: string) => `docint/${org}/templates/${tpl}/v${v}/${doc}.ir.json`,
  templateBundle: (org: string, tpl: string, v: number) => `docint/${org}/templates/${tpl}/v${v}/bundle.zip`,
  templatePrefix: (org: string, tpl: string) => `docint/${org}/templates/${tpl}/`,
  jobValues: (org: string, job: string) => `docint/${org}/jobs/${job}/values.json`,
  jobOutput: (org: string, job: string, out: string) => `docint/${org}/jobs/${job}/out/${out}.bin`,
  jobPrefix: (org: string, job: string) => `docint/${org}/jobs/${job}/`,
  appSource: (org: string, app: string, att: string) => `docint/${org}/apps/${app}/src/${att}.bin`,
  /** Legacy single-slot dataset (applications created before revisions were immutable). */
  appData: (org: string, app: string) => `docint/${org}/apps/${app}/data.json`,
  /** Immutable dataset revision; the key is unique per write so a losing writer can never overwrite the winner. */
  appDataRev: (org: string, app: string, key: string) => `docint/${org}/apps/${app}/data/${key}.json`,
  appResidual: (org: string, app: string, out: string) => `docint/${org}/apps/${app}/out/${out}.residual.json`,
  appOutput: (org: string, app: string, out: string) => `docint/${org}/apps/${app}/out/${out}.bin`,
  appPrefix: (org: string, app: string) => `docint/${org}/apps/${app}/`,
};

export interface BlobStore {
  put(org: string, path: string, bytes: Uint8Array): Promise<void>;
  get(org: string, path: string): Promise<Uint8Array | null>;
  deletePrefix(prefix: string): Promise<number>;
}

export function r2Store(bucket: R2Bucket, secret: string | undefined): BlobStore {
  return {
    async put(org, path, bytes) {
      if (!path.startsWith(`docint/${org}/`)) throw new VaultError("Path outside the firm's storage.");
      await bucket.put(path, await seal(secret, org, path, bytes));
    },
    async get(org, path) {
      if (!path.startsWith(`docint/${org}/`)) throw new VaultError("Path outside the firm's storage.");
      const o = await bucket.get(path);
      if (!o) return null;
      return open(secret, org, path, new Uint8Array(await o.arrayBuffer()));
    },
    async deletePrefix(prefix) {
      if (!/^docint\/[^/]+\/(drafts|templates|jobs|apps)\/[^/]+\/$/.test(prefix)) throw new VaultError("Refusing a broad delete.");
      let n = 0;
      let cursor: string | undefined;
      do {
        const list = await bucket.list({ prefix, cursor, limit: 1000 });
        const keys = list.objects.map((o) => o.key);
        if (keys.length) await bucket.delete(keys);
        n += keys.length;
        cursor = list.truncated ? list.cursor : undefined;
      } while (cursor);
      return n;
    },
  };
}
