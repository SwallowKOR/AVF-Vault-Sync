import type { Language } from "./i18n";

export type Phase = "unapproved" | "pending" | "syncing" | "complete" | "failed" | "localPause" | "remotePause" | "baseline" | "excluded";
export type Issue = "approval" | "identity" | "network" | "storage" | "integrity" | "configuration" | "unknown";
type Event = "queued" | "syncing" | "complete" | "failed" | "retry" | "approved" | "localPause" | "remotePause" | "resumed";
export interface DiagnosticEvent { time: string; event: Event; issue?: Issue }
export interface DiagnosticSnapshot {
  version: string; phase: Phase; pending: number; cursor: number; conflicts: number;
  lastSuccess: string | null; issue: Issue | null; retries: number; events: DiagnosticEvent[];
}

const labels = {
  unapproved:["승인 대기","Awaiting approval"],pending:["동기화 대기","Pending sync"],syncing:["동기화 중","Syncing"],
  complete:["동기화 완료","Synced"],failed:["동기화 실패","Sync failed"],localPause:["이 기기 일시 중지","Paused on this device"],
  remotePause:["관리 설정으로 일시 중지","Paused by sync policy"],baseline:["기존 로컬 노트","Local baseline"],excluded:["동기화 대상 제외","Excluded from sync"],
  queued:["변경 대기","Change queued"],retry:["다시 시도","Retry"],approved:["기기 승인됨","Device approved"],resumed:["동기화 재개","Sync resumed"],
  approval:["기기 승인","Device approval"],identity:["서버 신원 또는 기기 시각","Server identity or device clock"],
  network:["서버 연결","Server connection"],storage:["저장소","Storage"],integrity:["암호화 또는 무결성","Encryption or integrity"],
  configuration:["설정","Configuration"],unknown:["원인 미확인","Unclassified"],
} satisfies Record<Phase | Issue | Event, [string,string]>;

export function diagnosticLabel(language: Language,key: keyof typeof labels) { return labels[key][language === "en" ? 1 : 0]; }

export function classifyIssue(error: unknown): Issue {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/forbidden|승인|pairing_|enroll|approval/i.test(message)) return "approval";
  if (/clock_skew|invalid_signature|pinned|peer id|인증서|공개 키|server signature/i.test(message)) return "identity";
  if (/quota|storage|indexeddb|disk|저장소/i.test(message)) return "storage";
  if (/epoch|cipher|decrypt|integrity|checksum|digest|jwe|envelope|복구 키/i.test(message)) return "integrity";
  if (/timeout|timed out|network|fetch|webrtc|connection|dial|unreachable|failed to connect|서버 접속/i.test(message)) return "network";
  if (/invalid_request|version_conflict|invalid_file_types|settings|설정/i.test(message)) return "configuration";
  return "unknown";
}

export class LocalDiagnostics {
  readonly events: DiagnosticEvent[] = [];
  issue: Issue | null = null;
  retries = 0;
  record(event: Event,issue?: Issue) {
    this.events.push({time:new Date().toISOString(),event,...(issue ? {issue} : {})});
    if (this.events.length > 50) this.events.shift();
  }
  failure(error: unknown) {
    this.issue = classifyIssue(error);
    this.record("failed",this.issue);
  }
  retry() { this.retries++; this.record("retry"); }
  success() { this.issue = null; this.retries = 0; this.record("complete"); }
}

// Build the exported object from selected primitives. Paths, host messages and account
// objects never enter the log or clipboard, even if a caller passes additional properties.
export function anonymousReport(input: DiagnosticSnapshot) {
  const date = (value: unknown) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const pick = <T extends string>(value:T | null,options:readonly T[]) => value && options.includes(value) ? value : null;
  const issues: Issue[] = ["approval","identity","network","storage","integrity","configuration","unknown"];
  const phases: Phase[] = ["unapproved","pending","syncing","complete","failed","localPause","remotePause","baseline","excluded"];
  const events: Event[] = ["queued","syncing","complete","failed","retry","approved","localPause","remotePause","resumed"];
  return JSON.stringify({pluginVersion:/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(input.version) ? input.version : null,
    phase:pick(input.phase,phases),pending:count(input.pending),cursor:count(input.cursor),conflicts:count(input.conflicts),
    lastSuccess:date(input.lastSuccess),issue:pick(input.issue,issues),retries:count(input.retries),
    events:input.events.slice(-50).map(e => ({time:date(e.time),event:pick(e.event,events),...(e.issue ? {issue:pick(e.issue,issues)} : {})}))},null,2);
}
