import { Modal, Setting } from "obsidian";
import type AVFSync from "./main";
import { fileTypes, parseSettings, type FleetSettings, type FileKind } from "./fleet";
import { displayError } from "./error-messages";

type Snapshot = Awaited<ReturnType<AVFSync["fleetSnapshot"]>>;
type Device = Snapshot["devices"][number];
type Form = { name: string; ownerName: string; mode: FleetSettings["mode"]; interval: string; included: string; excluded: string } & Record<FileKind,boolean>;
type Draft = { revision: number; form: Form; original: Form };

function formOf(s: FleetSettings): Form {
  const types = s.fileTypes ?? fileTypes;
  return {name:s.name, ownerName:s.ownerName ?? "", mode:s.mode, interval:String(s.intervalSeconds),
    included:s.includeFolders.join("\n"), excluded:s.excludeFolders.join("\n"),
    markdown:types.includes("markdown"), canvas:types.includes("canvas"), attachment:types.includes("attachment")};
}

function edited(draft: Draft) {
  return (Object.keys(draft.form) as (keyof Form)[]).some(key => draft.form[key] !== draft.original[key]);
}

function folders(value: string) { return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean); }

export class DeviceManagement extends Modal {
  private snapshot?: Snapshot;
  private selected = "";
  private drafts = new Map<string,Draft>();
  private busy = false;
  private generation = 0;
  private unsubscribe?: () => void;
  private message: "saved" | "updated" | "" = "";
  private problem = "";

  constructor(private plugin: AVFSync) { super(plugin.app); }

  private t(ko:string, en:string) { return this.plugin.language === "en" ? en : ko; }

  onOpen() {
    this.generation++;
    this.unsubscribe = this.plugin.onLanguageChange(() => this.render());
    void this.refresh();
  }

  onClose() {
    this.generation++;
    this.unsubscribe?.();
    this.drafts.clear();
    this.contentEl.empty();
  }

  private async load(generation: number) {
    const snapshot = await this.plugin.fleetSnapshot();
    if (this.generation !== generation) return;
    this.snapshot = snapshot;
    if (!snapshot.devices.some(d => d.device === this.selected)) this.selected = snapshot.device;
    for (const d of snapshot.devices) {
      const draft = this.drafts.get(d.device);
      if (!draft || !edited(draft)) this.drafts.delete(d.device);
    }
  }

  private async refresh() {
    if (this.busy) return;
    const current = this.generation;
    this.busy = true; this.problem = ""; this.message = "";
    this.render();
    try { await this.load(current); this.message = "updated"; }
    catch (e) { this.problem = e instanceof Error ? e.message : String(e); }
    finally { this.busy = false; if (this.generation === current) this.render(); }
  }

  private async save(device: Device, draft: Draft) {
    if (this.busy || !device.active || device.revision !== draft.revision) return;
    const current = this.generation, form = draft.form;
    this.busy = true; this.problem = ""; this.message = "";
    this.render();
    try {
      const kindsChanged = device.status?.fileTypesSupported && fileTypes.some(kind => form[kind] !== draft.original[kind]);
      const request = {
        name:form.name, ownerName:form.ownerName, mode:form.mode,
        intervalSeconds:form.mode === "interval" ? Number(form.interval) : device.settings.intervalSeconds,
        includeFolders:folders(form.included), excludeFolders:folders(form.excluded),
        ...(kindsChanged ? {fileTypes:fileTypes.filter(kind => form[kind])} : {}),
      };
      const settings = parseSettings({...request,fileTypes:request.fileTypes ?? device.settings.fileTypes});
      const {revision} = await this.plugin.fleetConfigure(device.device, draft.revision, request);
      if (this.generation !== current) return;
      this.message = "saved";
      // The server committed this revision even if the following status read fails.
      device.revision = revision;
      device.settings = settings;
      this.drafts.delete(device.device);
      await this.load(current);
    } catch (e) {
      this.problem = e instanceof Error ? e.message : String(e);
      if (this.problem === "version_conflict" && this.generation === current) {
        try { await this.load(current); } catch { /* Keep the draft so the user can refresh and retry. */ }
      }
    } finally { this.busy = false; if (this.generation === current) this.render(); }
  }

  private render() {
    const root = this.contentEl, t = (ko:string, en:string) => this.t(ko,en);
    root.empty(); root.lang = this.plugin.language;
    this.titleEl.setText(t("기기 관리","Device management"));
    new Setting(root).addButton(b => b.setButtonText(t("기기 새로고침","Refresh devices")).setDisabled(this.busy).onClick(() => this.refresh()));
    const feedback = root.createEl("p");
    feedback.setAttribute("aria-live","polite");
    const state = this.busy ? t("처리 중…","Working…") : this.message === "saved" ? t("기기 설정을 저장했습니다.","Device settings saved.") :
      this.message === "updated" ? t("기기 정보를 갱신했습니다.","Device information updated.") : "";
    feedback.setText([state, this.problem && displayError(this.problem,this.plugin.language)].filter(Boolean).join(" "));
    const snap = this.snapshot;
    if (!snap) return;
    const label = t("기기","Device");
    new Setting(root).setName(label).addDropdown(choice => {
      choice.selectEl.setAttribute("aria-label",label);
      for (const d of snap.devices) {
        const id = d.device.slice(-8);
        choice.addOption(d.device,d.settings.name + " · " + id + (d.device === snap.device ? t(" · 이 기기"," · This device") : ""));
      }
      choice.setValue(this.selected).setDisabled(this.busy).onChange(id => {
        this.selected = id; this.message = ""; this.problem = ""; this.render();
      });
    });
    const d = snap.devices.find(row => row.device === this.selected);
    if (!d) return;
    const facts = root.createEl("dl");
    const fact = (name:string, value:string) => { facts.createEl("dt",{text:name}); facts.createEl("dd",{text:value}); };
    fact(t("기기 공개 키","Device public key"), d.device);
    const role = d.role === "owner" ? t("소유자","Owner") : t("구성원","Member");
    fact(t("권한","Access"), role + " · " + (d.active ? t("활성","Active") : t("회수됨","Revoked")));
    fact(t("요청한 설정 버전","Requested revision"), String(d.revision));
    fact(t("적용한 설정 버전","Applied revision"), String(d.appliedRevision));
    const never = t("보고 없음","Not reported");
    fact(t("최근 기기 보고","Last device report"), d.lastSeen ? new Date(d.lastSeen * 1000).toLocaleString(this.plugin.language) : never);
    const s = d.status;
    if (s) {
      const phases = {ready:t("대기 중","Ready"),syncing:t("동기화 중","Syncing"),paused:t("일시 중지","Paused"),error:t("오류","Error")};
      fact(t("동기화 상태","Sync status"),phases[s.phase]);
      fact(t("최근 성공","Last successful sync"),s.lastSuccess ? new Date(s.lastSuccess).toLocaleString(this.plugin.language) : never);
      fact(t("대기 중 변경","Pending changes"),String(s.pending));
      fact(t("반영 위치","Cursor"),String(s.cursor));
      fact(t("충돌","Conflicts"),String(s.conflicts));
      fact(t("보류 파일","Held files"),String(s.held));
      if (s.error) fact(t("최근 오류","Last error"),displayError(s.error,this.plugin.language));
    }
    if (!d.active || (snap.role !== "owner" && d.device !== snap.device)) return;
    this.form(d);
  }

  private form(d: Device) {
    const root = this.contentEl, t = (ko:string, en:string) => this.t(ko,en);
    let draft = this.drafts.get(d.device);
    if (!draft) {
      const original = formOf(d.settings);
      draft = {revision:d.revision,original,form:{...original}};
      this.drafts.set(d.device,draft);
    }
    const current = draft, form = current.form;
    const text = (label:string, key:"name"|"ownerName") => {
      new Setting(root).setName(label).addText(input => {
        input.inputEl.setAttribute("aria-label",label);
        input.inputEl.maxLength = 80;
        input.setValue(form[key]).setDisabled(this.busy).onChange(value => { form[key] = value; });
      });
    };
    text(t("기기 이름","Device name"),"name");
    text(t("기기 소유자","Device owner"),"ownerName");
    const label = t("동기화 방식","Sync mode");
    let interval:HTMLElement;
    new Setting(root).setName(label).addDropdown(select => {
      select.selectEl.setAttribute("aria-label",label);
      select.addOption("instant",t("즉시","Immediate")).addOption("interval",t("주기","Periodic")).addOption("paused",t("일시 중지","Paused"));
      select.setValue(form.mode).setDisabled(this.busy).onChange(value => {
        if (value === "instant" || value === "interval" || value === "paused") form.mode = value;
        interval.hidden = form.mode !== "interval";
      });
    });
    const intervalLabel = t("주기(초)","Interval (seconds)");
    const presets:Record<string,string> = {"10":t("10초","10 seconds"),"60":t("1분","1 minute"),
      "300":t("5분","5 minutes"),"900":t("15분","15 minutes"),"3600":t("1시간","1 hour")};
    let numberInput:HTMLInputElement, preset:HTMLSelectElement;
    interval = new Setting(root).setName(intervalLabel).addDropdown(choice => {
      preset = choice.selectEl;
      preset.setAttribute("aria-label", t("주기 선택","Interval presets"));
      choice.addOption("", t("직접 입력","Custom"));
      for (const [seconds,name] of Object.entries(presets)) choice.addOption(seconds,name);
      choice.setValue(Object.hasOwn(presets, form.interval) ? form.interval : "").setDisabled(this.busy).onChange(value => {
        if (value) { numberInput.value = value; form.interval = value; }
        else numberInput.focus();
      });
    }).addText(input => {
      numberInput = input.inputEl; numberInput.setAttribute("aria-label",intervalLabel);
      numberInput.type = "number"; numberInput.min = "5"; numberInput.max = "86400"; numberInput.step = "1";
      input.setValue(form.interval).setDisabled(this.busy).onChange(value => {
        form.interval = value; preset.value = Object.hasOwn(presets,value) ? value : "";
      });
    }).settingEl;
    interval.hidden = form.mode !== "interval";
    const area = (name:string, desc:string, key:"included"|"excluded") => {
      new Setting(root).setName(name).setDesc(desc).addTextArea(input => {
        input.inputEl.setAttribute("aria-label",name);
        input.setValue(form[key]).setDisabled(this.busy).onChange(value => { form[key] = value; });
      });
    };
    area(t("포함 폴더","Included folders"),t("Vault 안의 폴더를 한 줄에 하나씩 입력하세요. 비워 두면 모든 일반 폴더를 포함합니다.","Enter one vault-relative folder per line. Leave blank to include all regular folders."),"included");
    area(t("제외 폴더","Excluded folders"),t("한 줄에 하나씩 입력하세요. 제외 규칙이 포함 규칙보다 우선합니다.","Enter one folder per line. Exclusions take priority over inclusions."),"excluded");
    const kindNames = {markdown:t("Markdown 노트","Markdown notes"),canvas:t("Canvas 파일","Canvas files"),attachment:t("첨부 파일","Attachments")};
    for (const kind of fileTypes) {
      const label = kindNames[kind];
      new Setting(root).setName(label).addToggle(toggle => {
        toggle.toggleEl.setAttribute("aria-label",label);
        toggle.setValue(form[kind]).setDisabled(this.busy || !d.status?.fileTypesSupported)
          .onChange(value => { form[kind] = value; });
      });
    }
    if (!d.status?.fileTypesSupported) root.createEl("p", {text:t(
      "기기가 파일 형식 설정 지원을 보고하면 이 항목을 바꿀 수 있습니다. 대상 기기에서 최신 플러그인을 여세요.",
      "Open the updated plugin on this device. You can change file types after the device reports support.")});
    if (d.revision !== current.revision) {
      new Setting(root).setDesc(t("다른 기기에서 설정을 바꿨습니다. 작성 중인 값을 검토한 뒤 최신 버전에 반영하거나 저장된 설정을 불러오세요.",
        "Another device changed these settings. Keep your edited fields against the latest revision, or load the saved settings."))
        .addButton(b => b.setButtonText(t("내 수정 유지","Keep my edits")).onClick(() => {
          const latest = formOf(d.settings);
          for (const key of Object.keys(form) as (keyof Form)[]) {
            if (form[key] === current.original[key]) Object.assign(form,{[key]:latest[key]});
          }
          current.original = latest; current.revision = d.revision; this.problem = ""; this.render();
        }))
        .addButton(b => b.setButtonText(t("저장된 설정 불러오기","Load saved settings")).onClick(() => {
          this.drafts.delete(d.device); this.problem = ""; this.render();
        }));
    }
    new Setting(root).addButton(b => b.setButtonText(t("기기 설정 저장","Save device settings"))
      .setDisabled(this.busy || d.revision !== current.revision).setCta().onClick(() => this.save(d,current)));
  }
}
