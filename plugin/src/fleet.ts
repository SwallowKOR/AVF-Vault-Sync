import { open, seal } from "./core/crypto";
import { pathKey, safeNotePath } from "./core/paths";

export const fileTypes = ["markdown", "canvas", "attachment"] as const;
export type FileKind = typeof fileTypes[number];

export interface FleetSettings {
  name: string;
  ownerName?: string;
  mode: "instant" | "interval" | "paused";
  intervalSeconds: number;
  includeFolders: string[];
  excludeFolders: string[];
  fileTypes?: FileKind[];
}
export interface FleetStatus {
  phase: "ready" | "syncing" | "paused" | "error";
  pending: number;
  cursor: number;
  lastSuccess: string;
  error: string;
  conflicts: number;
  held: number;
  fileTypesSupported?: true;
}
export interface AppliedPolicy { revision: number; settings: FleetSettings; nextRun: number }
interface Scope { serverKey: string; vault: string; device: string }
interface Packet<T> extends Scope { version: number; value: T }
const configType = "avf-fleet-config-v1", statusType = "avf-fleet-status-v1";

export const defaultSettings = (device: string): FleetSettings => ({
  name: "Obsidian " + device.slice(-6), ownerName: "", mode: "instant", intervalSeconds: 60, includeFolders: [], excludeFolders: [],
});

function folders(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 64) throw Error("폴더 목록을 확인하세요. 최대 64개까지 등록할 수 있습니다.");
  const unique = new Map<string,string>();
  for (const input of value) {
    if (typeof input !== "string") throw Error("폴더 이름이 필요합니다.");
    const path = input.trim().normalize("NFC").replace(/\/+$/, "");
    if (!path || path.length > 512 || !safeNotePath(path + "/file")) throw Error("Vault 내부의 상대 폴더 경로가 필요합니다.");
    unique.set(pathKey(path),path);
  }
  return [...unique.values()];
}

export function parseSettings(input: unknown): FleetSettings {
  if (!input || typeof input !== "object") throw Error("기기 설정이 필요합니다.");
  const raw = input as Partial<FleetSettings>;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name)) throw Error("기기 이름은 1~80자여야 합니다.");
  const ownerName = raw.ownerName === undefined ? "" : raw.ownerName;
  if (typeof ownerName !== "string" || ownerName.trim().length > 80 || /[\u0000-\u001f\u007f]/u.test(ownerName)) {
    throw Error("소유자 이름은 제어 문자 없이 80자 이내로 입력하세요.");
  }
  if (raw.mode !== "instant" && raw.mode !== "interval" && raw.mode !== "paused") throw Error("동기화 방식을 확인하세요.");
  if (!Number.isInteger(raw.intervalSeconds) || raw.intervalSeconds! < 5 || raw.intervalSeconds! > 86400) {
    throw Error("동기화 주기는 5~86400초 사이의 정수여야 합니다.");
  }
  const kinds = raw.fileTypes;
  if (kinds !== undefined && (!Array.isArray(kinds) || !kinds.length || kinds.some(k => !fileTypes.includes(k)))) {
    throw Error("invalid_file_types");
  }
  const selected = kinds && fileTypes.filter(k => kinds.includes(k));
  return {name,ownerName:ownerName.trim(),mode:raw.mode,intervalSeconds:raw.intervalSeconds!,includeFolders:folders(raw.includeFolders),excludeFolders:folders(raw.excludeFolders),
    ...(selected && selected.length < fileTypes.length ? {fileTypes: selected} : {})};
}

export function folderFilter(settings: Pick<FleetSettings,"includeFolders"|"excludeFolders"|"fileTypes">) {
  const included = settings.includeFolders.map(p => pathKey(p) + "/");
  const excluded = settings.excludeFolders.map(p => pathKey(p) + "/");
  return (path: string) => {
    const key = pathKey(path);
    const kind = key.endsWith(".MD") ? "markdown" : key.endsWith(".CANVAS") ? "canvas" : "attachment";
    if (settings.fileTypes && !settings.fileTypes.includes(kind)) return false;
    return (!included.length || included.some(p => key.startsWith(p))) && !excluded.some(p => key.startsWith(p));
  };
}

export function syncDelay(policy: AppliedPolicy, now: number): number | null {
  if (policy.settings.mode === "paused") return null;
  if (policy.settings.mode === "instant") return 250;
  return Math.max(0, Math.min(policy.nextRun - now, policy.settings.intervalSeconds * 1000));
}

function parseStatus(raw: FleetStatus): FleetStatus {
  if (!raw || !["ready","syncing","paused","error"].includes(raw.phase) ||
    ![raw.pending,raw.cursor,raw.conflicts,raw.held].every(n => Number.isSafeInteger(n) && n >= 0) ||
    typeof raw.lastSuccess !== "string" || (raw.lastSuccess && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw.lastSuccess)) ||
    typeof raw.error !== "string" || !/^[a-z_]{0,40}$/.test(raw.error)) throw Error("기기 상태를 확인할 수 없습니다.");
  const {phase,pending,cursor,lastSuccess,error,conflicts,held} = raw;
  return {phase,pending,cursor,lastSuccess,error,conflicts,held,...(raw.fileTypesSupported === true ? {fileTypesSupported:true as const} : {})};
}
async function read<T>(key: string, type: string, scope: Scope, version: number, cipher: string) {
  const packet = await open<Packet<T>>(key,type,cipher);
  if (!packet || packet.serverKey !== scope.serverKey || packet.vault !== scope.vault || packet.device !== scope.device ||
      packet.version !== version) throw Error("기기 설정 또는 상태의 대상과 버전이 일치하지 않습니다.");
  return packet.value;
}
export const encodeSettings = (key: string, scope: Scope, version: number, value: FleetSettings) =>
  seal(key,configType,{...scope,version,value:parseSettings(value)});
export const decodeSettings = async (key: string, scope: Scope, version: number, cipher: string) =>
  parseSettings(await read<FleetSettings>(key,configType,scope,version,cipher));
export const encodeStatus = (key: string, scope: Scope, version: number, value: FleetStatus) =>
  seal(key,statusType,{...scope,version,value:parseStatus(value)});
export const decodeStatus = async (key: string, scope: Scope, version: number, cipher: string) =>
  parseStatus(await read<FleetStatus>(key,statusType,scope,version,cipher));
