import { MarkdownView, setIcon } from "obsidian";
import type AVFSync from "./main";
import { diagnosticLabel, type Phase } from "./diagnostics";

const icons: Record<Phase,string> = {
  unapproved:"key-round", pending:"clock", syncing:"refresh-cw", complete:"circle-check",
  failed:"circle-alert", localPause:"pause", remotePause:"pause", baseline:"file", excluded:"list-filter",
};

export class NoteStatus {
  private buttons = new Map<MarkdownView,HTMLButtonElement>();
  constructor(private plugin: AVFSync) {}

  update() {
    const p = this.plugin, live = new Set<MarkdownView>();
    if (p.showNoteStatus) for (const leaf of p.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || !view.file || !view.contentEl.parentElement) continue;
      live.add(view);
      let button = this.buttons.get(view);
      if (!button) {
        button = view.contentEl.ownerDocument.createElement("button");
        button.type = "button"; button.className = "avf-note-status clickable-icon";
        Object.assign(button.style,{display:"flex",alignSelf:"flex-start",flexShrink:"0",gap:"0.4em",
          marginInline:"var(--size-4-3)",fontSize:"var(--font-ui-smaller)",padding:"var(--size-2-2) var(--size-4-2)"});
        button.createSpan({attr:{"aria-hidden":"true"}});
        button.createSpan();
        button.addEventListener("click",() => p.openDiagnostics());
        this.buttons.set(view,button);
      }
      // A sibling above the public content element stays outside the Markdown document and editor.
      if (button.nextElementSibling !== view.contentEl) view.contentEl.before(button);
      const phase = p.notePhase(view.file), lang = p.language;
      button.lang = lang;
      const liveMode = p.app.workspace.getActiveViewOfType(MarkdownView) === view ? "polite" : "off";
      const caption = button.lastElementChild!;
      if (caption.getAttribute("aria-live") !== liveMode) caption.setAttribute("aria-live",liveMode);
      const label = diagnosticLabel(lang,phase);
      const last = p.profile.lastOK;
      const time = last ? new Date(last).toLocaleTimeString(lang,{hour:"2-digit",minute:"2-digit"}) : "";
      const text = phase === "complete" && time ? label + " · " + time : label;
      const action = lang === "en" ? "Open sync diagnostics" : "동기화 진단 열기";
      const detail = last ? (lang === "en" ? "Last successful sync on this device" : "이 기기의 최근 성공") + " · " + new Date(last).toLocaleString(lang) : "";
      const title = [label,detail,action].filter(Boolean).join(" — ");
      if (button.dataset.state !== phase) { setIcon(button.firstElementChild as HTMLElement,icons[phase]); button.dataset.state = phase; }
      if (caption.textContent !== text) caption.textContent = text;
      if (button.title !== title) { button.title = title; button.setAttribute("aria-label",title); }
    }
    for (const [view,button] of this.buttons) if (!live.has(view)) { button.remove(); this.buttons.delete(view); }
  }
  close() { for (const button of this.buttons.values()) button.remove(); this.buttons.clear(); }
}
