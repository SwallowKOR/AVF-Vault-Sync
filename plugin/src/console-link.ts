import { bytes, decode64, encode64, fromBytes } from "./core/crypto";

export interface ConsoleLink {
  v: 1;
  address: string;
  session: string;
  cap: string;
  key: string;
  expires: number;
}
export interface ConsoleCommand {
  session: string;
  id: string;
  action: string;
  args: Record<string, unknown>;
}
export interface ConsoleResult {
  session: string;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}
export const requestType = "avf-console-request";
export const responseType = "avf-console-response";
export function encodeInvitation(link: ConsoleLink) {
  return "avf1." + encode64(bytes(JSON.stringify(link)));
}
export function parseInvitation(raw: string): ConsoleLink {
  const value = raw.trim().replace(/^#/, "");
  if (value.length > 8192 || !value.startsWith("avf1.")) throw Error("Obsidian에서 발급한 웹 관리 연결 코드를 입력하세요.");
  let link;
  try { link = JSON.parse(fromBytes(decode64(value.slice(5)))); } catch { throw Error("연결 코드 형식을 확인하세요."); }
  if (!link || link.v !== 1 || typeof link.address !== "string" || typeof link.session !== "string" ||
      !/^[\w-]{22}$/.test(link.session) || typeof link.key !== "string" || !/^[\w-]{43}$/.test(link.key) ||
      typeof link.cap !== "string" || !/^[\w-]{43}$/.test(link.cap) || !Number.isSafeInteger(link.expires)) {
    throw Error("웹 관리 연결 코드가 손상되었습니다.");
  }
  if (link.expires <= Date.now() / 1000) throw Error("웹 관리 세션이 만료됐습니다. Obsidian에서 새 코드를 발급하세요.");
  return link;
}
