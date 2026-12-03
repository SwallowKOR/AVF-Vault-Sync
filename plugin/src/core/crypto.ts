import { CompactEncrypt, CompactSign, base64url, compactDecrypt, compactVerify, decodeProtectedHeader } from "jose";

const utf8 = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
export const encode64 = (value: string | Uint8Array) => base64url.encode(value);
export const decode64 = (value: string) => new Uint8Array(base64url.decode(value));
export const fromBytes = (value: Uint8Array) => decoder.decode(value);
export const bytes = (value: string) => utf8.encode(value);
export const randomId = () => encode64(crypto.getRandomValues(new Uint8Array(16)));
export const generateVaultKey = () => encode64(crypto.getRandomValues(new Uint8Array(32)));

export interface DeviceKeys {
  device: string;
  receivingKey: string;
  signingPrivate: JsonWebKey;
  receivingPrivate: JsonWebKey;
}

async function publicKey(raw: string, name: "ECDSA" | "ECDH") {
  return crypto.subtle.importKey("raw", decode64(raw), { name, namedCurve: "P-256" }, true,
    name === "ECDSA" ? ["verify"] : []);
}

export function signingKey(keys: DeviceKeys) {
  return crypto.subtle.importKey("jwk", keys.signingPrivate, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

export const verifyKey = (device: string) => publicKey(device, "ECDSA");

export async function generateDevice(): Promise<DeviceKeys> {
  const sign = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const receive = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = async (key: CryptoKey) => encode64(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
  return {
    device: await raw(sign.publicKey), receivingKey: await raw(receive.publicKey),
    signingPrivate: await crypto.subtle.exportKey("jwk", sign.privateKey),
    receivingPrivate: await crypto.subtle.exportKey("jwk", receive.privateKey),
  };
}

export function deviceCard({ device, receivingKey }: DeviceKeys): string {
  return JSON.stringify({ v: 1, device, receivingKey });
}

function validSecret(key: unknown): key is string {
  return typeof key === "string" && /^[A-Za-z0-9_-]{43}$/.test(key) && encode64(decode64(key)) === key;
}

interface Keyring { v: 1; current: number; keys: string[] }

function keyring(material: string): Keyring {
  if (validSecret(material)) return { v: 1, current: 1, keys: [material] };
  let ring: Keyring | null;
  try { ring = JSON.parse(material); } catch { ring = null; }
  if (!ring || ring.v !== 1 || !Array.isArray(ring.keys) || !ring.keys.length ||
      ring.keys.length !== ring.current || !ring.keys.every(validSecret) || new Set(ring.keys).size !== ring.keys.length) {
    throw new Error("Invalid Vault recovery key or keyring");
  }
  return ring;
}

export function validateKeyMaterial(material: string): string { keyring(material); return material; }
export function keyEpoch(material: string) { return keyring(material).current; }
export function validateKeyUpgrade(current: string, next: string) {
  const oldRing = keyring(current), newRing = keyring(next);
  if (oldRing.keys.some((key, i) => newRing.keys[i] !== key)) throw new Error("Vault key history mismatch");
  return next;
}

export function nextKeyMaterial(material: string) {
  const prior = keyring(material);
  return JSON.stringify({ v: 1, current: prior.current + 1, keys: [...prior.keys, generateVaultKey()] } satisfies Keyring);
}

export function cipherEpoch(cipher: string) {
  const kid = decodeProtectedHeader(cipher).kid;
  if (kid === undefined) return 1;
  if (typeof kid !== "string" || !/^[1-9][0-9]*$/.test(kid) || !Number.isSafeInteger(Number(kid))) {
    throw new Error("Invalid encrypted key epoch");
  }
  return Number(kid);
}

// The owner verifies the full device card out-of-band. Its two keys have distinct uses.
export async function makeGrant(card: string, owner: DeviceKeys, server: string, vault: string, key: string) {
  const { v, device, receivingKey } = JSON.parse(card);
  if (v !== 1 || typeof device !== "string" || typeof receivingKey !== "string") throw new Error("Invalid device card");
  await verifyKey(device);
  validateKeyMaterial(key);
  const identity = { server, vault, device, receivingKey };
  const signer = await signingKey(owner);
  const signed = await new CompactSign(bytes(JSON.stringify({ ...identity, key })))
    .setProtectedHeader({ alg: "ES256", typ: "avf-vault-grant" }).sign(signer);
  const cardProof = await new CompactSign(bytes(JSON.stringify(identity)))
    .setProtectedHeader({ alg: "ES256", typ: "avf-approved-card" }).sign(signer);
  const envelope = await new CompactEncrypt(bytes(signed)).setProtectedHeader({ alg: "ECDH-ES", enc: "A256GCM" })
    .encrypt(await publicKey(receivingKey, "ECDH"));
  return { target: device, receivingKey, cardProof, envelope };
}

export async function verifyCardProof(owner: string, server: string, vault: string, device: string,
  receivingKey?: string, cardProof?: string) {
  if (!receivingKey || !cardProof) throw new Error("Reapprove the full device card before rotating keys");
  const verified = await compactVerify(cardProof, await verifyKey(owner), { algorithms: ["ES256"] });
  const card = JSON.parse(fromBytes(verified.payload));
  if (verified.protectedHeader.typ !== "avf-approved-card" || card.server !== server || card.vault !== vault ||
      card.device !== device || card.receivingKey !== receivingKey) throw new Error("Approved recipient card mismatch");
  return JSON.stringify({ v: 1, device, receivingKey });
}

export async function openGrant(envelope: string, own: DeviceKeys, owner: string, server: string, vault: string) {
  const privateKey = await crypto.subtle.importKey("jwk", own.receivingPrivate, { name: "ECDH", namedCurve: "P-256" },
    false, ["deriveBits"]);
  const result = await compactDecrypt(envelope, privateKey, {
    keyManagementAlgorithms: ["ECDH-ES"], contentEncryptionAlgorithms: ["A256GCM"],
  });
  const signed = await compactVerify(fromBytes(result.plaintext), await verifyKey(owner), { algorithms: ["ES256"] });
  const grant = JSON.parse(fromBytes(signed.payload));
  if (signed.protectedHeader.typ !== "avf-vault-grant" || grant.server !== server || grant.vault !== vault ||
      grant.device !== own.device || grant.receivingKey !== own.receivingKey) throw new Error("Vault grant recipient or origin mismatch");
  return validateKeyMaterial(grant.key);
}

export async function seal(key: string, type: string, value: unknown) {
  const ring = keyring(key);
  return new CompactEncrypt(bytes(JSON.stringify(value)))
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: type, kid: String(ring.current) })
    .encrypt(decode64(ring.keys[ring.current - 1]));
}

export async function open<T>(key: string, type: string, cipher: string): Promise<T> {
  const ring = keyring(key), epoch = cipherEpoch(cipher);
  if (epoch > ring.current) throw new Error("epoch_mismatch");
  const { plaintext, protectedHeader } = await compactDecrypt(cipher, decode64(ring.keys[epoch - 1]), {
    keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
  });
  if (protectedHeader.typ !== type) throw new Error("Unexpected encrypted object type");
  return JSON.parse(fromBytes(plaintext));
}

export const sealState = (key: string, state: unknown) => seal(key, "avf-local-state", state);
export const openState = <T>(key: string, cipher: string) => open<T>(key, "avf-local-state", cipher);
