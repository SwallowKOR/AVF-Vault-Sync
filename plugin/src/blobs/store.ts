import { bytes, decode64, encode64, generateVaultKey, open, seal } from "../core/crypto";

export const chunkSize = 256 * 1024;
export const maximumAttachmentBytes = 1024 * chunkSize;
const cacheType = "avf-attachment-cache-v1";

interface Manifest {
  v: 1;
  size: number;
  digest: string;
  key: string;
  chunks: string[];
}
interface Remote {
  missingBlobs(ids: string[]): Promise<string[]>;
  putBlob(id: string, cipher: string): Promise<void>;
  getBlob(id: string): Promise<string>;
}

function checkManifest(value: Manifest, complete = true): Manifest {
  const hash = /^[A-Za-z0-9_-]{43}$/;
  if (!value || value.v !== 1 || !Number.isSafeInteger(value.size) || value.size < 0 ||
      value.size > maximumAttachmentBytes || typeof value.digest !== "string" || !hash.test(value.digest) ||
      typeof value.key !== "string" || !hash.test(value.key) ||
      !Array.isArray(value.chunks) || value.chunks.length > Math.ceil(value.size / chunkSize) ||
      (complete && value.chunks.length !== Math.ceil(value.size / chunkSize)) ||
      !value.chunks.every(id => typeof id === "string" && hash.test(id))) {
    throw new Error("Invalid encrypted attachment manifest");
  }
  return value;
}

async function sha(data: BufferSource): Promise<string> {
  return encode64(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
}

async function indexKey(secret: string) {
  const key = await crypto.subtle.importKey("raw", decode64(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(),
    info: bytes("avf-attachment-cache-index-v1") }, key, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"]);
}

export class AttachmentStore {
  private db: Promise<IDBDatabase>;
  private index: Promise<CryptoKey>;

  constructor(slot: string, private deviceCacheKey: string, private remote: () => Remote) {
    this.index = indexKey(deviceCacheKey);
    this.db = new Promise((resolve, reject) => {
      const req = indexedDB.open("avf-attachments-v1-" + slot, 1);
      req.onupgradeneeded = () => req.result.createObjectStore("cache");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async close() { (await this.db).close(); }

  private async get(key: string): Promise<string | undefined> {
    const db = await this.db;
    return new Promise((resolve, reject) => {
      const req = db.transaction("cache").objectStore("cache").get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  private async save(entries: [string, string | undefined][]) {
    const db = await this.db;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("cache", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error("Attachment cache transaction failed"));
      const store = tx.objectStore("cache");
      for (const [key, value] of entries) {
        if (value === undefined) store.delete(key);
        else store.put(value, key);
      }
    });
  }

  private async tag(path: string, digest: string) {
    const signature = await crypto.subtle.sign("HMAC", await this.index, bytes(JSON.stringify([path, digest])));
    return encode64(new Uint8Array(signature));
  }

  /** Produce a stable body for the sync engine, including on offline restarts. */
  async stage(path: string, data: ArrayBuffer): Promise<string> {
    if (data.byteLength > maximumAttachmentBytes) throw new Error("Attachment exceeds the 256 MiB limit");
    const digest = await sha(data);
    const pathTag = await this.tag(path, digest), contentTag = await this.tag("", digest);
    const existing = await this.get(pathTag);
    const cached = existing ?? await this.get(contentTag);
    if (cached) {
      const result = checkManifest(await open<Manifest>(this.deviceCacheKey, cacheType, cached));
      if (result.digest !== digest || result.size !== data.byteLength) throw new Error("Invalid attachment cache entry");
      if (!existing) await this.save([[pathTag, cached]]);
      return JSON.stringify(result);
    }

    const progressTag = "staging-" + pathTag;
    const progress = await this.get(progressTag);
    const manifest: Manifest = progress
      ? checkManifest(await open<Manifest>(this.deviceCacheKey, cacheType, progress), false)
      : { v: 1, size: data.byteLength, digest, key: generateVaultKey(), chunks: [] };
    if (manifest.size !== data.byteLength || manifest.digest !== digest) throw new Error("Invalid attachment staging state");
    const key = await crypto.subtle.importKey("raw", decode64(manifest.key), "AES-GCM", false, ["encrypt"]);
    for (let offset = manifest.chunks.length * chunkSize; offset < data.byteLength; offset += chunkSize) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const part = new Uint8Array(data, offset, Math.min(chunkSize, data.byteLength - offset));
      const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, part));
      const packet = new Uint8Array(iv.length + cipher.length);
      packet.set(iv);
      packet.set(cipher, iv.length);
      const id = await sha(packet);
      manifest.chunks.push(id);
      const checkpoint = await seal(this.deviceCacheKey, cacheType, manifest);
      await this.save([["chunk-" + id, encode64(packet)], [progressTag, checkpoint]]);
    }
    const wrapped = await seal(this.deviceCacheKey, cacheType, manifest);
    await this.save([[pathTag, wrapped], [contentTag, wrapped], [progressTag, undefined]]);
    return JSON.stringify(manifest);
  }

  /** The caller publishes the encrypted manifest event only after this resolves. */
  async prepare(body: string) {
    const manifest = checkManifest(JSON.parse(body));
    if (!manifest.chunks.length) return;
    const remote = this.remote();
    const missing = await remote.missingBlobs(manifest.chunks);
    const allowed = new Set(manifest.chunks);
    if (!Array.isArray(missing) || missing.length > allowed.size) throw new Error("Invalid missing-chunk response");
    for (const id of missing) {
      if (!allowed.delete(id)) throw new Error("Invalid missing-chunk identifier");
      const packet = await this.get("chunk-" + id);
      if (!packet || await sha(decode64(packet)) !== id) throw new Error("Local attachment chunk is missing or corrupt");
      await remote.putBlob(id, packet);
    }
  }

  /** Cache verified chunks as they arrive. Return only a fully authenticated file. */
  async restore(path: string, body: string): Promise<ArrayBuffer> {
    const manifest = checkManifest(JSON.parse(body));
    const key = await crypto.subtle.importKey("raw", decode64(manifest.key), "AES-GCM", false, ["decrypt"]);
    const output = new Uint8Array(manifest.size);
    for (const [i, id] of manifest.chunks.entries()) {
      const offset = i * chunkSize;
      const size = Math.min(chunkSize, output.length - offset);
      const cached = await this.get("chunk-" + id);
      let packet: Uint8Array<ArrayBuffer> | undefined;
      if (cached) {
        try { packet = decode64(cached); }
        catch { /* Recover a damaged local cache entry from its content-addressed copy. */ }
      }
      let fetched: string | undefined;
      if (!packet || packet.length !== size + 28 || await sha(packet) !== id) {
        fetched = await this.remote().getBlob(id);
        if (typeof fetched !== "string" || fetched.length > Math.ceil((size + 28) * 4 / 3)) throw new Error("Invalid attachment packet size");
        packet = decode64(fetched);
        if (packet.length !== size + 28 || await sha(packet) !== id) throw new Error("Attachment chunk integrity check failed");
      }
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: packet.subarray(0, 12) }, key, packet.subarray(12));
      output.set(new Uint8Array(plain), offset);
      if (fetched) await this.save([["chunk-" + id, fetched]]);
    }
    if (await sha(output) !== manifest.digest) throw new Error("Attachment file integrity check failed");
    const wrapped = await seal(this.deviceCacheKey, cacheType, manifest);
    await this.save([[await this.tag(path, manifest.digest), wrapped], [await this.tag("", manifest.digest), wrapped]]);
    return output.buffer;
  }
}
