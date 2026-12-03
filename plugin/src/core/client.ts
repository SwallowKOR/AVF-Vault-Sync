import { bytes, decode64, deviceCard, encode64, fromBytes, generateVaultKey, keyEpoch, makeGrant, nextKeyMaterial, openGrant, randomId, signingKey, validateKeyUpgrade, verifyCardProof, verifyKey, type DeviceKeys } from "./crypto";
export { generateDevice, generateVaultKey, deviceCard, type DeviceKeys } from "./crypto";

export type Exchange = (request: string) => Promise<string>;

export interface WireChange {
  changeId: string;
  fileId: string;
  base: number;
  cipher: string;
  epoch?: number;
}

export interface WireEvent extends WireChange {
  device: string;
  seq: number;
  version: number;
  conflict: boolean;
}

export interface Remote {
  readonly vault: string;
  readonly device: string;
  epoch?(): Promise<number>;
  push(change: WireChange): Promise<unknown>;
  pull(after: number): Promise<WireEvent[]>;
  ack(seq: number): Promise<void>;
}

export interface Member { device: string; role: string; active: boolean; receivingKey?: string; cardProof?: string }
export interface FleetConfig { desiredVersion:number; config:string }
export interface FleetDevice extends FleetConfig {
  device:string; role:"owner"|"member"; active:boolean; cursor:number;
  lastReport:number; telemetry:string; appliedVersion:number;
}
export interface ConsolePacket { id:string; cipher:string }
const es256 = { name: "ECDSA", hash: "SHA-256" };

export class VaultClient implements Remote {
  readonly device: string;
  private signer?: Promise<CryptoKey>;
  private verifier?: Promise<CryptoKey>;
  private observedEpoch = 1;

  constructor(private exchange: Exchange, readonly serverKey: string, readonly vault: string, private keys: DeviceKeys) {
    this.device = keys.device;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(vault)) throw new Error("Invalid Vault ID");
  }

  private async call<T>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const nonce = randomId();
    const time = Math.floor(Date.now() / 1000);
    const payload = encode64(JSON.stringify({ action, vault: this.vault, ...params }));
    const message = ["avf-request-v1", this.serverKey, this.device, nonce, String(time), payload].join("\n");
    const signer = await (this.signer ??= signingKey(this.keys));
    const signature = encode64(new Uint8Array(await crypto.subtle.sign(es256, signer, bytes(message))));
    const response = JSON.parse(await this.exchange(JSON.stringify({ device: this.device, nonce, time, payload, signature })));
    if (response.nonce !== nonce || typeof response.payload !== "string" || typeof response.signature !== "string") {
      throw new Error("Unexpected or unsigned server response");
    }
    const reply = ["avf-response-v1", this.serverKey, nonce, response.payload].join("\n");
    const verifier = await (this.verifier ??= verifyKey(this.serverKey));
    if (!await crypto.subtle.verify(es256, verifier, decode64(response.signature), bytes(reply))) {
      throw new Error("Pinned server signature mismatch");
    }
    const data = JSON.parse(fromBytes(decode64(response.payload)));
    if (data.ok !== true) throw new Error(typeof data.error === "string" ? data.error : "RPC failed");
    return data;
  }

  async approve(card: string, key: string) {
    const grant = await makeGrant(card, this.keys, this.serverKey, this.vault, key);
    await this.call("approve", { ...grant, epoch: keyEpoch(key) });
  }

  /** Called only with a transport pinned to the setup code's WebRTC endpoint. */
  async claimOwner(secret: string) {
    try {
      const access = await this.access();
      if (access.role === "owner" && access.envelope) return;
      throw new Error("pairing_invalid");
    } catch (error) {
      // Authenticate the server's signed response before disclosing the invitation.
      if (!(error instanceof Error && error.message === "forbidden")) throw error;
    }
    const grant = await makeGrant(deviceCard(this.keys), this.keys, this.serverKey, this.vault, generateVaultKey());
    try {
      await this.call("owner.claim", { secret, ...grant });
    } catch (error) {
      // The committed self-grant lets the same device recover a lost acknowledgement.
      const access = await this.access().catch(() => null);
      if (access?.role !== "owner" || !access.envelope) throw error;
    }
  }
  async revoke(target: string) { await this.call("revoke", { target }); }
  async devices() { return (await this.call<{ devices: Member[] }>("devices")).devices; }
  async fleetReport(telemetry:string,appliedVersion:number) { await this.call("fleet.report",{telemetry,appliedVersion}); }
  async fleetList(){return (await this.call<{devices:FleetDevice[]}>("fleet.list")).devices;}
  fleetGet(){return this.call<FleetConfig>("fleet.get");}
  async fleetSet(target:string,expectedVersion:number,config:string){
    return (await this.call<{desiredVersion:number}>("fleet.set",{target,expectedVersion,config})).desiredVersion;
  }
  async consoleOpen(session:string,capHash:string,ttl:number){
    return (await this.call<{expires:number}>("console.open",{session,capHash,ttl})).expires;
  }
  async consolePoll(session:string){return (await this.call<{request:ConsolePacket|null}>("console.poll",{session})).request;}
  async consoleReply(session:string,id:string,cipher:string){await this.call("console.reply",{session,id,cipher});}
  async consoleClose(session:string){await this.call("console.close",{session});}
  access() { return this.call<{ role: string; envelope: string; epoch: number }>("key"); }
  async receiveKey(owner: string) {
    const access = await this.access();
    const material = await openGrant(access.envelope, this.keys, owner, this.serverKey, this.vault);
    if (keyEpoch(material) !== access.epoch) throw new Error("Vault grant epoch mismatch");
    return material;
  }
  async epoch() {
    const { epoch } = await this.call<{ epoch: number }>("epoch");
    if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Invalid server key epoch");
    this.observedEpoch = epoch;
    return epoch;
  }
  async rotate(material: string, target?: string): Promise<string> {
    const access = await this.access();
    if (access.role !== "owner") throw new Error("forbidden");
    if (access.epoch !== keyEpoch(material)) throw new Error("epoch_mismatch");
    if (access.envelope) {
      const current = await openGrant(access.envelope, this.keys, this.device, this.serverKey, this.vault);
      validateKeyUpgrade(current, material);
    }
    const roster = (await this.devices()).filter(m => m.active);
    if (target && !roster.some(m => m.device === target && m.role === "member")) throw new Error("Invalid revocation target");
    if (!roster.some(m => m.device === this.device && m.role === "owner")) throw new Error("Invalid owner roster");
    const next = nextKeyMaterial(material);
    const grants = [];
    for (const member of roster.filter(m => m.device !== target)) {
      const card = member.device === this.device ? deviceCard(this.keys) :
        await verifyCardProof(this.device, this.serverKey, this.vault, member.device, member.receivingKey, member.cardProof);
      grants.push(await makeGrant(card, this.keys, this.serverKey, this.vault, next));
    }
    const result = await this.call<{ epoch: number }>("rotate", { epoch: access.epoch, target, grants });
    if (result.epoch !== access.epoch + 1) throw new Error("Unexpected rotation result");
    return next;
  }
  push(change: WireChange) {
    const { changeId, fileId, base, cipher, epoch = 1 } = change;
    return this.call<{ seq: number; version: number; conflict: boolean }>("push", { changeId, fileId, base, cipher, epoch });
  }
  async putBlob(id: string, cipher: string, epoch = this.observedEpoch) {
    await this.call("blob.put", { fileId: id, cipher, epoch });
  }
  async getBlob(id: string) { return (await this.call<{ cipher: string }>("blob.get", { fileId: id })).cipher; }
  async missingBlobs(ids: string[]) { return (await this.call<{ missing: string[] }>("blob.missing", { blobIds: ids })).missing; }
  async pull(after: number) { return (await this.call<{ events: WireEvent[] }>("pull", { after })).events; }
  async wait(after: number, waitMs: number) { await this.call("pull", { after, waitMs }); }
  async ack(seq: number) { await this.call("ack", { seq }); }
}
