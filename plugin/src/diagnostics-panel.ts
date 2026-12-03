import { Modal, Notice, Setting } from "obsidian";
import type AVFSync from "./main";
import { anonymousReport, diagnosticLabel } from "./diagnostics";

export class DiagnosticPanel extends Modal {
  private offLanguage?: () => void;
  private offStatus?: () => void;
  constructor(private plugin: AVFSync, private closed: () => void) { super(plugin.app); }

  onOpen() {
    this.offLanguage = this.plugin.onLanguageChange(() => this.draw());
    this.draw();
  }

  onClose() {
    this.offLanguage?.(); this.offStatus?.(); this.contentEl.empty(); this.closed();
  }

  private draw() {
    this.offStatus?.();
    const p = this.plugin, lang = p.language, root = this.contentEl;
    const t = (ko:string,en:string) => lang === "en" ? en : ko;
    root.empty(); root.lang = lang;
    this.titleEl.setText(t("동기화 진단","Sync diagnostics"));
    const facts = root.createEl("dl");
    const fact = (name:string) => { facts.createEl("dt",{text:name}); return facts.createEl("dd"); };
    const phase = fact(t("이 기기의 상태","This device"));
    const waiting = fact(t("대기 중 변경","Pending changes"));
    const cursor = fact(t("서버 반영 위치","Sync cursor"));
    const conflicts = fact(t("최근 충돌 안내","Recent conflict notices"));
    const success = fact(t("이 기기의 최근 성공","Last successful sync on this device"));
    const failure = fact(t("최근 오류 분류","Last failure category"));
    const retries = fact(t("최근 성공 이후 재시도","Retries since last success"));
    const version = fact(t("플러그인 버전","Plugin version"));
    let retry!: HTMLButtonElement;
    new Setting(root).addButton(b => {
      b.setButtonText(t("지금 다시 시도","Retry now")).onClick(async () => {
        try { await p.syncNow(); } catch (e) { p.tell(e); }
      });
      retry = b.buttonEl;
    }).addButton(b => b.setButtonText(t("익명 진단 복사","Copy anonymous diagnostics")).onClick(async () => {
      const report = anonymousReport(p.diagnosticSnapshot());
      try {
        await navigator.clipboard.writeText(report);
        new Notice(t("익명 진단을 복사했습니다.","Anonymous diagnostics copied."));
      } catch {
        fallback.hidden = false; fallback.value = report; fallback.focus(); fallback.select();
        new Notice(t("선택한 익명 진단을 복사하세요.","Copy the selected anonymous diagnostics."));
      }
    }));
    const fallback = root.createEl("textarea");
    fallback.readOnly = true; fallback.hidden = true;
    fallback.setAttribute("aria-label",t("익명 진단","Anonymous diagnostics"));
    root.createEl("p",{text:t("서버는 Obsidian을 닫아도 변경을 보관합니다. 이 기기의 대기 중 편집은 Obsidian이 열려 있고 연결됐을 때 전송됩니다.",
      "The server keeps committed changes when Obsidian is closed. This device sends queued edits while Obsidian is open and connected.")});
    root.createEl("p",{text:t("충돌이 생기면 두 사본을 비교해 필요한 내용을 보존하세요. 서버의 암호화된 이력은 무기한 보관됩니다. 복구를 위해 서버 백업과 소유자 복구 키를 별도로 보관하세요.",
      "When a conflict occurs, compare both copies and keep the changes you need. The server retains encrypted history indefinitely. Back up the server and owner recovery key separately.")});
    root.createEl("h3",{text:t("이 실행의 최근 활동","Recent activity in this session")});
    root.createEl("p",{text:t("최근 50건까지 기기 메모리에만 유지하며 플러그인을 종료하면 지웁니다. 복사본에는 시각, 상태, 건수, 플러그인 버전이 포함됩니다.",
      "Up to 50 events stay in memory until the plugin closes. The report includes times, status, counts and plugin version.")});
    const log = root.createEl("ol");
    let logKey = "";
    const set = (el:HTMLElement,value:string) => { if (el.textContent !== value) el.setText(value); };
    const update = () => {
      const s = p.diagnosticSnapshot();
      set(phase,diagnosticLabel(lang,s.phase)); set(waiting,String(s.pending)); set(cursor,String(s.cursor));
      set(conflicts,String(s.conflicts)); set(version,s.version); set(retries,String(s.retries));
      set(success,s.lastSuccess ? new Date(s.lastSuccess).toLocaleString(lang) : t("기록 없음","No record"));
      set(failure,s.issue ? diagnosticLabel(lang,s.issue) : t("없음","None"));
      retry.disabled = !p.canSyncNow;
      const key = s.events.length + "/" + s.events.at(-1)?.time + "/" + s.events.at(-1)?.event;
      if (logKey !== key) {
        logKey = key; log.empty();
        for (const entry of [...s.events].reverse()) {
          log.createEl("li",{text:new Date(entry.time).toLocaleTimeString(lang) + " · " + diagnosticLabel(lang,entry.event)
            + (entry.issue ? " · " + diagnosticLabel(lang,entry.issue) : "")});
        }
      }
    };
    this.offStatus = p.onStatusChange(update);
    update();
  }
}
