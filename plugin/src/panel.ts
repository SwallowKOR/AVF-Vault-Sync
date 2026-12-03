import { Modal, Notice, Setting } from "obsidian";
import qrCode from "qrcode-generator";
import type AVFSync from "./main";
import type { Connection } from "./main";

export class ControlPanel extends Modal {
  constructor(private plugin: AVFSync) { super(plugin.app); }
  onOpen() {
    this.titleEl.setText("AVF Vault Sync");
    renderControls(this.contentEl, this.plugin);
  }
  onClose() { this.contentEl.empty(); }
}

export function renderControls(root: HTMLElement, plugin: AVFSync) {
  root.empty();
  const redraw = () => renderControls(root, plugin);
  const button = (caption: string, action: () => void | Promise<void>, desc?: string) => {
    const row = new Setting(root);
    if (desc) row.setDesc(desc);
    row.addButton(btn => btn.setButtonText(caption).onClick(async () => {
      btn.setDisabled(true);
      try { await action(); redraw(); }
      catch (e) { plugin.tell(e); btn.setDisabled(false); }
    }));
  };
  function readOnly(label: string, value: string) {
    new Setting(root).setName(label).addTextArea(area => {
      area.setValue(value);
      area.inputEl.readOnly = true;
      area.inputEl.setAttribute("aria-label", label);
      area.inputEl.onclick = () => area.inputEl.select();
    });
  }
  function field(label: string, value: string, secret = false) {
    let input!: HTMLInputElement;
    new Setting(root).setName(label).addText(text => {
      text.setValue(value);
      input = text.inputEl;
      input.setAttribute("aria-label", label);
      if (secret) { input.type = "password"; input.autocomplete = "off"; }
    });
    return input;
  }

  const status = root.createEl("p", { text: plugin.summary() });
  status.setAttribute("aria-live", "polite");
  if (plugin.profile.lastOK) root.createEl("p", { text: "최근 성공 · " + new Date(plugin.profile.lastOK).toLocaleString() });
  if (plugin.lastError) root.createEl("p", { text: "최근 오류 · " + plugin.lastError });
  for (const path of plugin.engine?.status().conflicts ?? []) root.createEl("p", { text: "충돌 · " + path });
  for (const path of plugin.files.skippedPaths()) root.createEl("p", { text: "크기 초과로 보류 · " + path });
  button("상태 새로고침", () => {});
  if (plugin.engine) {
    button(plugin.profile.paused ? "연결 재개" : "이 기기만 일시 중지", () => plugin.setPaused(!plugin.profile.paused));
    root.createEl("h3", { text: "웹 관리" });
    const session = plugin.browserConsole.active();
    if (session) {
      root.createEl("p", { text: "연결 만료 · " + new Date(session.expires * 1000).toLocaleTimeString() });
      new Setting(root).setName("웹 관리 연결 코드").setDesc("설치한 관리 HTML 또는 신뢰한 관리 페이지에 붙여 넣으세요. 이 코드는 기기 권한으로 동작합니다.")
        .addTextArea(input => {
          input.setValue(session.invitation);
          input.inputEl.readOnly = true;
          input.inputEl.setAttribute("aria-label", "웹 관리 연결 코드");
          input.inputEl.onclick = () => input.inputEl.select();
        }).addButton(b => b.setButtonText("코드 복사").onClick(async () => {
          try { await navigator.clipboard.writeText(session.invitation); new Notice("웹 관리 연결 코드를 복사했습니다."); }
          catch { new Notice("연결 코드를 선택해 복사하세요."); }
        }));
      button("새 연결 코드 발급", async () => { await plugin.browserConsole.start(); },
        "새 브라우저 탭에서 연결할 코드를 발급합니다. 이전 세션은 종료됩니다.");
      button("웹 관리 세션 종료", () => plugin.browserConsole.stop());
    } else {
      button("웹 관리 연결 코드 발급", async () => { await plugin.browserConsole.start(); },
        "브라우저에서 기기 상태·동기화 주기·폴더를 관리합니다. 이 Obsidian 창을 열어 두세요. 연결 코드는 30분간 유효합니다.");
    }
  }
  root.createEl("h3", { text: "서버 연결" });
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
    details.createEl("summary", { text: "공개 접속 정보와 QR 보기" });
    const qr = qrCode(0, "M");
    qr.addData(json);
    qr.make();
    const img = details.createEl("img", { attr: { alt: "공개 접속 정보 QR", src: qr.createDataURL(3) } });
    img.style.maxWidth = "100%";
    details.createEl("pre", { text: json });
  }
  const pasted = field("QR에서 읽은 접속 정보", "");
  button("접속 정보 불러오기", () => {
    const data = JSON.parse(pasted.value);
    for (const name of ["address", "serverKey", "vault", "owner"]) {
      if (typeof data[name] !== "string") throw Error("접속 정보 형식을 확인하세요.");
    }
    return plugin.configure({ address: data.address, serverKey: data.serverKey, vault: data.vault, owner: data.owner });
  }, "신뢰한 경로로 받은 접속 정보를 등록합니다.");
  root.createEl("h3", { text: "기기 승인" });
  readOnly("내 기기 공개 키", plugin.keys.device);
  readOnly("내 기기 카드", plugin.publicCard());
  if (!plugin.engine) {
    const recovery = field("소유자 복구 키 (기존 이력 복원 시)", "", true);
    button("승인 확인 및 동기화 시작", () => plugin.enroll(recovery.value.trim()), "첫 소유자는 서버의 owner 명령으로 등록합니다. 가입 기기는 소유자에게 기기 카드를 전달하세요.");
  }
  if (plugin.profile.role === "owner") {
    const card = field("확인한 기기 카드", "");
    button("기기 승인", async () => { await plugin.approve(card.value.trim()); new Notice("기기를 승인했습니다."); },
      "가입 기기 화면의 두 공개 키가 카드의 값과 같은지 확인하세요.");
    new Setting(root).setName("등록 기기").addButton(btn => btn.setButtonText("기기 목록 보기").onClick(async () => {
      try {
        list.empty();
        for (const member of await plugin.client!.devices()) {
          const row = new Setting(list).setName(member.role + (member.active ? " · 활성" : " · 회수됨")).setDesc(member.device);
          if (member.active && member.role === "member") row.addButton(b => b.setButtonText("회수 및 키 교체").onClick(async () => {
            try { await plugin.rotate(member.device); redraw(); new Notice("기기를 회수하고 Vault 키를 교체했습니다. 새 복구 키를 백업하세요."); }
            catch (e) { plugin.tell(e); }
          }));
        }
      } catch (e) { plugin.tell(e); }
    }));
    const list = root.createDiv();
    button("Vault 키 교체", async () => { await plugin.rotate(); new Notice("새 복구 키를 백업하세요."); });
    new Setting(root).setName("소유자 복구 키").setDesc("이 키와 서버 DB를 별도로 백업하세요.").addButton(btn =>
      btn.setButtonText("복구 키 표시").onClick(() => {
        recoveryOutput.setText(plugin.backupKey()); btn.setDisabled(true);
      }));
    const recoveryOutput = root.createEl("code");
    root.createEl("p", { text: "변경 이력 보관 기간 · 무기한" });
  }
  root.createEl("p", { text: "동기화 범위 · 노트, Canvas, 일반 첨부(파일당 256 MiB). 숨김 경로와 Vault 설정 폴더는 제외됩니다." });
}
