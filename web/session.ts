import { openDirect } from "../plugin/src/rtc/direct";
import { open, seal } from "../plugin/src/core/crypto";
import { parseInvitation, requestType, responseType, type ConsoleCommand, type ConsoleResult } from "../plugin/src/console-link";

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

export async function connectConsole(invitation: string) {
  if (!window.isSecureContext || !crypto.subtle) throw Error("설치한 관리 HTML 파일, localhost 또는 신뢰한 HTTPS 주소에서 여세요.");
  const link = parseInvitation(invitation);
  let exchange: (body: string) => Promise<string>;
  let disconnect: () => Promise<void> = async () => {};
  if (link.address.startsWith("/")) {
    const rtc = await openDirect(link.address, "console");
    exchange = rtc.request;
    disconnect = async () => { await rtc.close(); };
  } else {
    const base = new URL(link.address);
    if (base.username || base.password || base.search || base.hash || base.pathname !== "/" ||
        !(base.protocol === "https:" || (base.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(base.hostname)))) {
      throw Error("관리 연결에는 WebRTC Direct, localhost 또는 신뢰한 HTTPS 서버 주소가 필요합니다.");
    }
    exchange = async body => {
      const response = await fetch(new URL("/console/session", base), {
        method: "POST", body, headers: { "Content-Type": "text/plain" }, credentials: "omit", cache: "no-store",
        redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10000),
      });
      return response.text();
    };
  }
  let counter = 0, closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const close = async () => { closed = true; await disconnect(); };
  const submit = async (action: string, args: Record<string, unknown>) => {
    if (closed || link.expires <= Date.now() / 1000) throw Error("세션이 종료됐습니다. 새 연결 코드를 사용하세요.");
    const id = String(++counter);
    const command: ConsoleCommand = { session: link.session, id, action, args };
    const cipher = await seal(link.key, requestType, command);
    const packet = JSON.stringify({session: link.session, cap: link.cap, id, cipher});
    const deadline = Math.min(Date.now() + 60000, link.expires * 1000);
    while (!closed && Date.now() < deadline) {
      let text;
      try { text = await exchange(packet); }
      catch { await sleep(750); continue; }
      let reply;
      try { reply = JSON.parse(text); } catch { await close(); throw Error("서버의 웹 관리 응답을 확인할 수 없습니다."); }
      if (!reply.ok) { await close(); throw Error("세션을 사용할 수 없습니다. Obsidian에서 새 연결 코드를 발급하세요."); }
      if (reply.pending) { await sleep(420); continue; }
      const data = await open<ConsoleResult>(link.key, responseType, reply.cipher);
      if (data.id !== id || data.session !== link.session) { await close(); throw Error("관리 응답의 세션이 일치하지 않습니다."); }
      if (!data.ok) throw Error(data.error || "관리 작업에 실패했습니다.");
      return data.result;
    }
    await close();
    throw Error("Obsidian의 응답을 받지 못했습니다. 해당 기기의 앱과 연결 상태를 확인하고 새 세션에서 반영 결과를 확인하세요.");
  };
  return {
    call(action: string, args: Record<string, unknown> = {}) {
      const next = queue.then(() => submit(action, args));
      queue = next.catch(() => {});
      return next;
    },
    close,
  };
}
