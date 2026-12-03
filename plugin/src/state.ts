import type { EngineState, StateStore } from "./core/engine";
import { openState, sealState } from "./core/crypto";

export class DeviceStore implements StateStore {
  private database: Promise<IDBDatabase>;

  constructor(private slot: string, private key: string) {
    this.database = new Promise((resolve, reject) => {
      const request = indexedDB.open("avf-vault-sync-v1", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("state");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async load(): Promise<EngineState | null> {
    const db = await this.database;
    const cipher = await new Promise<string | undefined>((resolve, reject) => {
      const request = db.transaction("state").objectStore("state").get(this.slot);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return cipher === undefined ? null : await openState(this.key, cipher) as EngineState;
  }

  async save(state: EngineState) {
    const encrypted = await sealState(this.key, state);
    const db = await this.database;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("state", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error || Error("기기 상태 기록 실패"));
      tx.objectStore("state").put(encrypted, this.slot);
    });
  }

  async close() { (await this.database).close(); }
  setKey(key: string) { this.key = key; }
}
