import { Modal, Notice, PluginSettingTab, Setting } from "obsidian";
import qrCode from "qrcode-generator";
import type AVFSync from "./main";
import { conflictLabel, readLanguage, uiText, type UiText } from "./i18n";
import { renderOnboarding } from "./onboarding";
import { DeviceManagement } from "./device-management";
import type { Connection } from "./main";

/** Keep unsaved form entries in the open panel while changing its labels. */
export function redrawForLanguage(root: HTMLElement, plugin: AVFSync) {
  const entries = new Map<string,string>();
  for (const input of Array.from(root.querySelectorAll<HTMLInputElement>("[data-avf-field]"))) {
    entries.set(input.dataset.avfField!, input.value);
  }
  const focused = root.querySelector("[data-avf-language]") === root.ownerDocument.activeElement;
  renderControls(root, plugin);
  for (const input of Array.from(root.querySelectorAll<HTMLInputElement>("[data-avf-field]"))) {
    const value = entries.get(input.dataset.avfField!);
    if (value !== undefined) input.value = value;
  }
  if (focused) root.querySelector<HTMLSelectElement>("[data-avf-language]")?.focus();
}

export class ControlPanel extends Modal {
  private unsubscribe?: () => void;
  constructor(private plugin: AVFSync) { super(plugin.app); }
  onOpen() {
    this.titleEl.setText("AVF Vault Sync");
    this.unsubscribe = this.plugin.onLanguageChange(() => redrawForLanguage(this.contentEl, this.plugin));
    renderControls(this.contentEl, this.plugin);
  }
  onClose() { this.unsubscribe?.(); this.contentEl.empty(); }
}

export class SyncSettingsTab extends PluginSettingTab {
  private unsubscribe?: () => void;
  constructor(private plugin: AVFSync) { super(plugin.app, plugin); }

  display() {
    this.unsubscribe?.();
    this.unsubscribe = this.plugin.onLanguageChange(() => redrawForLanguage(this.containerEl, this.plugin));
    renderControls(this.containerEl, this.plugin);
  }

  hide() { this.unsubscribe?.(); this.unsubscribe = undefined; }
}

export function renderControls(root: HTMLElement, plugin: AVFSync) {
  root.empty();
  root.lang = plugin.language;
  const t = (text: UiText) => uiText(plugin.language, text);
  const redraw = () => renderControls(root, plugin);
  const button = (caption: UiText, action: () => void | Promise<void>, desc?: UiText, disabled = false) => {
    const row = new Setting(root);
    if (desc) row.setDesc(t(desc));
    row.addButton(btn => btn.setButtonText(t(caption)).setDisabled(disabled).onClick(async () => {
      btn.setDisabled(true);
      try { await action(); redraw(); }
      catch (e) { plugin.tell(e); btn.setDisabled(false); }
    }));
  };
  async function copy(value: string, select: () => void) {
    try { await navigator.clipboard.writeText(value); new Notice(t("클립보드에 복사했습니다.")); }
    catch { select(); new Notice(t("선택한 내용을 복사하세요.")); }
  }
  function readOnly(text: UiText, value: string, copyCaption?: UiText) {
    const label = t(text);
    let input: HTMLTextAreaElement;
    const row = new Setting(root).setName(label).addTextArea(area => {
      input = area.inputEl;
      area.setValue(value);
      area.inputEl.readOnly = true;
      area.inputEl.setAttribute("aria-label", label);
      area.inputEl.onclick = () => area.inputEl.select();
    });
    if (copyCaption) row.addButton(b => b.setButtonText(t(copyCaption)).onClick(() =>
      copy(value, () => { input.focus(); input.select(); })));
  }
  function field(labelKey: UiText, value: string, secret = false) {
    const label = t(labelKey);
    let input!: HTMLInputElement;
    new Setting(root).setName(label).addText(text => {
      text.setValue(value);
      input = text.inputEl;
      input.dataset.avfField = labelKey;
      input.setAttribute("aria-label", label);
      if (secret) { input.type = "password"; input.autocomplete = "off"; }
    });
    return input;
  }

  new Setting(root).setName(t("언어")).addDropdown(dropdown => {
    dropdown.selectEl.dataset.avfLanguage = "";
    dropdown.selectEl.setAttribute("aria-label", t("언어"));
    dropdown.addOption("ko", "한국어").addOption("en", "English").setValue(plugin.language)
      .onChange(value => plugin.setLanguage(readLanguage(value)));
  });
  if (!plugin.engine) renderOnboarding(root, plugin, redraw);
  new Setting(root).setName(t("노트 상단에 동기화 상태 표시")).addToggle(toggle => {
    toggle.toggleEl.setAttribute("aria-label",t("노트 상단에 동기화 상태 표시"));
    toggle.setValue(plugin.showNoteStatus).onChange(value => plugin.setShowNoteStatus(value));
  });
  button("동기화 진단",() => plugin.openDiagnostics());
  const status = root.createEl("p", { text: plugin.summary() });
  status.setAttribute("aria-live", "polite");
  if (plugin.profile.lastOK) root.createEl("p", { text: t("최근 성공") + " · " + new Date(plugin.profile.lastOK).toLocaleString(plugin.language) });
  if (plugin.lastError) root.createEl("p", { text: t("최근 오류") + " · " + plugin.errorText });
  for (const path of plugin.engine?.status().conflicts ?? []) root.createEl("p", { text: t("충돌") + " · " + conflictLabel(plugin.language, path) });
  for (const path of plugin.files.skippedPaths()) root.createEl("p", { text: t("크기 초과로 보류") + " · " + path });
  button("상태 새로고침", () => {});
  if (plugin.engine) {
    button("지금 동기화", async () => {
      new Notice(t(await plugin.syncNow() ? "동기화를 완료했습니다." : "동기화가 진행 중입니다."));
    }, undefined, !plugin.canSyncNow);
    button("기기 관리", () => new DeviceManagement(plugin).open());
    button(plugin.profile.paused ? "연결 재개" : "이 기기만 일시 중지", () => plugin.setPaused(!plugin.profile.paused));
    root.createEl("h3", { text: t("웹 관리") });
    const session = plugin.browserConsole.active();
    if (session) {
      root.createEl("p", { text: t("연결 만료") + " · " + new Date(session.expires * 1000).toLocaleTimeString(plugin.language) });
      new Setting(root).setName(t("웹 관리 연결 코드")).setDesc(t("설치한 관리 HTML 또는 신뢰한 관리 페이지에 붙여 넣으세요. 이 코드는 기기 권한으로 동작합니다."))
        .addTextArea(input => {
          input.setValue(session.invitation);
          input.inputEl.readOnly = true;
          input.inputEl.setAttribute("aria-label", t("웹 관리 연결 코드"));
          input.inputEl.onclick = () => input.inputEl.select();
        }).addButton(b => b.setButtonText(t("코드 복사")).onClick(async () => {
          try { await navigator.clipboard.writeText(session.invitation); new Notice(t("웹 관리 연결 코드를 복사했습니다.")); }
          catch { new Notice(t("연결 코드를 선택해 복사하세요.")); }
        }));
      button("새 연결 코드 발급", async () => { await plugin.browserConsole.start(); },
        "새 브라우저 탭에서 연결할 코드를 발급합니다. 이전 세션은 종료됩니다.");
      button("웹 관리 세션 종료", () => plugin.browserConsole.stop());
    } else {
      button("웹 관리 연결 코드 발급", async () => { await plugin.browserConsole.start(); },
        "브라우저에서 기기 상태·동기화 주기·폴더를 관리합니다. 이 Obsidian 창을 열어 두세요. 연결 코드는 30분간 유효합니다.");
    }
  }
  root.createEl("h3", { text: t("서버 연결") });
  const saved = plugin.profile.contact;
  const address = field("접속 주소", saved?.address || "");
  const serverKey = field("서버 공개 키", saved?.serverKey || "");
  const vault = field("원격 Vault ID", saved?.vault || "");
  const owner = field("소유자 공개 키", saved?.owner || "");
  button("접속 정보 저장", async () => {
    await plugin.configure({ address: address.value.trim(), serverKey: serverKey.value.trim(),
      vault: vault.value.trim(), owner: owner.value.trim() });
  }, "서버 콘솔의 WebRTC 주소와 공개 키를 확인하세요. 가입 기기는 소유자의 공개 키도 확인합니다.");
  if (saved) {
    const contact: Connection = { ...saved };
    if (plugin.profile.role === "owner") contact.owner = plugin.keys.device;
    const json = JSON.stringify(contact);
    const details = root.createEl("details");
    details.createEl("summary", { text: t("공개 접속 정보와 QR 보기") });
    const qr = qrCode(0, "M");
    qr.addData(json);
    qr.make();
    const img = details.createEl("img", { attr: { alt: t("공개 접속 정보 QR"), src: qr.createDataURL(3) } });
    img.setCssStyles({maxWidth:"100%"});
    const visible = details.createEl("pre", { text: json });
    new Setting(root).addButton(b => b.setButtonText(t("접속 정보 복사")).onClick(() => copy(json, () => {
      details.open = true;
      const range = root.ownerDocument.createRange();
      range.selectNodeContents(visible);
      const selection = root.ownerDocument.getSelection();
      selection?.removeAllRanges(); selection?.addRange(range);
    })));
  }
  const pasted = field("QR에서 읽은 접속 정보", "");
  button("접속 정보 불러오기", () => {
    let data;
    try { data = JSON.parse(pasted.value); } catch { throw Error("접속 정보 형식을 확인하세요."); }
    for (const name of ["address", "serverKey", "vault", "owner"]) {
      if (typeof data?.[name] !== "string") throw Error("접속 정보 형식을 확인하세요.");
    }
    return plugin.configure({ address: data.address, serverKey: data.serverKey, vault: data.vault, owner: data.owner });
  }, "신뢰한 경로로 받은 접속 정보를 등록합니다.");
  root.createEl("h3", { text: plugin.language === "en" ? "Device approval" : t("기기 승인") });
  readOnly("내 기기 공개 키", plugin.keys.device);
  readOnly("내 기기 카드", plugin.publicCard(), "기기 카드 복사");
  if (!plugin.engine) {
    const recovery = field("소유자 복구 키 (기존 이력 복원 시)", "", true);
    button("승인 확인 및 동기화 시작", () => plugin.enroll(recovery.value.trim()), "첫 소유자는 서버의 owner 명령으로 등록합니다. 가입 기기는 소유자에게 기기 카드를 전달하세요.");
  }
  if (plugin.profile.role === "owner") {
    const card = field("확인한 기기 카드", "");
    button("기기 승인", async () => { await plugin.approve(card.value.trim()); new Notice(t("기기를 승인했습니다.")); },
      "가입 기기 화면의 두 공개 키가 카드의 값과 같은지 확인하세요.");
    new Setting(root).setName(t("등록 기기")).addButton(btn => btn.setButtonText(t("기기 목록 보기")).onClick(async () => {
      try {
        list.empty();
        for (const member of await plugin.client!.devices()) {
          const row = new Setting(list).setName(t(member.role === "owner" ? "소유자" : "구성원") + " · " + t(member.active ? "활성" : "회수됨")).setDesc(member.device);
          if (member.active && member.role === "member") row.addButton(b => b.setButtonText(t("회수 및 키 교체")).onClick(async () => {
            try { await plugin.rotate(member.device); redraw(); new Notice(t("기기를 회수하고 Vault 키를 교체했습니다. 새 복구 키를 백업하세요.")); }
            catch (e) { plugin.tell(e); }
          }));
        }
      } catch (e) { plugin.tell(e); }
    }));
    const list = root.createDiv();
    button("Vault 키 교체", async () => { await plugin.rotate(); new Notice(t("새 복구 키를 백업하세요.")); });
    new Setting(root).setName(t("소유자 복구 키")).setDesc(t("이 키와 서버 DB를 별도로 백업하세요.")).addButton(btn =>
      btn.setButtonText(t("복구 키 표시")).onClick(() => {
        recoveryOutput.setText(plugin.backupKey()); btn.setDisabled(true);
      }));
    const recoveryOutput = root.createEl("code");
    root.createEl("p", { text: t("변경 이력 보관 기간 · 무기한") });
  }
  root.createEl("p", { text: t("동기화 범위 · 노트, Canvas, 일반 첨부(파일당 256 MiB). 숨김 경로와 Vault 설정 폴더는 제외됩니다.") });
}
