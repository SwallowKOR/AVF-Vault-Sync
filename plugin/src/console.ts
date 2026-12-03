import type AVFSync from "./main";
import type { VaultClient } from "./core/client";
import { decode64, encode64, generateVaultKey, open, randomId, seal } from "./core/crypto";
import { encodeInvitation, requestType, responseType, type ConsoleCommand, type ConsoleLink, type ConsoleResult } from "./console-link";

type Session = { link: ConsoleLink; client: VaultClient; cached?: { id: string; cipher: string }; timer?: number };

export class BrowserConsole {
  private session?: Session;
  private generation = 0;
  constructor(private plugin: AVFSync) {}

  active() {
    const current = this.session;
    return current && current.link.expires > Date.now() / 1000
      ? { invitation: encodeInvitation(current.link), expires: current.link.expires } : undefined;
  }

  async start() {
    await this.stop();
    const generation = ++this.generation;
    const client = this.plugin.client;
    const address = this.plugin.profile.contact?.address;
    if (!address || !client || !this.plugin.engine) throw Error("이 Vault의 기기 승인을 먼저 완료하세요.");
    const cap = generateVaultKey();
    const session = randomId();
    const capHash = encode64(new Uint8Array(await crypto.subtle.digest("SHA-256", decode64(cap))));
    const expires = await client.consoleOpen(session, capHash, 1800);
    if (generation !== this.generation) {
      await client.consoleClose(session);
      throw Error("웹 관리 세션 열기가 취소됐습니다.");
    }
    const entry: Session = { link: { v: 1, address, session, cap, key: generateVaultKey(), expires }, client };
    this.session = entry;
    void this.poll(entry);
    return this.active()!;
  }

  async stop() {
    this.generation++;
    const current = this.session;
    this.session = undefined;
    if (!current) return;
    window.clearTimeout(current.timer);
    // Dropping the local key immediately ends command execution, even offline.
    await current.client.consoleClose(current.link.session).catch(() => {});
  }

  private async poll(entry: Session) {
    if (this.session !== entry) return;
    if (entry.link.expires <= Date.now() / 1000) { await this.stop(); return; }
    let delay = 700;
    try {
      const job = await entry.client.consolePoll(entry.link.session);
      if (this.session !== entry) return;
      if (job) {
        if (entry.cached?.id !== job.id) {
          const reply: ConsoleResult = { session: entry.link.session, id: job.id, ok: false };
          try {
            const cmd = await open<ConsoleCommand>(entry.link.key, requestType, job.cipher);
            if (cmd.session !== reply.session || cmd.id !== reply.id || typeof cmd.action !== "string" ||
                !cmd.args || typeof cmd.args !== "object" || Array.isArray(cmd.args)) throw Error("관리 요청을 확인할 수 없습니다.");
            if (this.session !== entry || Date.now() / 1000 >= entry.link.expires) return;
            reply.result = await this.plugin.consoleAction(cmd.action, cmd.args);
            reply.ok = true;
          } catch (e) { reply.error = e instanceof Error ? e.message : "관리 작업에 실패했습니다."; }
          entry.cached = { id: job.id, cipher: await seal(entry.link.key, responseType, reply) };
        }
        if (this.session === entry) await entry.client.consoleReply(entry.link.session, job.id, entry.cached.cipher);
        delay = 100;
      }
    } catch { delay = 2000; }
    if (this.session === entry) entry.timer = window.setTimeout(() => void this.poll(entry), delay);
  }
}
