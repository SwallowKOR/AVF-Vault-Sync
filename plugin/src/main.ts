import { Notice, Plugin, PluginSettingTab, TFile, TFolder, requestUrl } from "obsidian";
import { VaultClient, deviceCard, generateDevice, type DeviceKeys } from "./core/client";
import { generateVaultKey, keyEpoch, open, validateKeyMaterial, validateKeyUpgrade } from "./core/crypto";
import { SyncEngine } from "./core/engine";
import { directPins, openDirect } from "./rtc/direct";
import { DeviceStore } from "./state";
import { ObsidianFiles } from "./vault-io";
import { AttachmentStore } from "./blobs/store";
import { ControlPanel, redrawForLanguage, renderControls } from "./panel";
import { BrowserConsole } from "./console";
import { LocalDiagnostics, type DiagnosticSnapshot, type Phase } from "./diagnostics";
import { DiagnosticPanel } from "./diagnostics-panel";
import { NoteStatus } from "./note-status";
import { readLanguage, uiText, type Language } from "./i18n";
import { displayError } from "./error-messages";
import { decodeSettings, decodeStatus, defaultSettings, encodeSettings, encodeStatus, parseSettings, syncDelay, type AppliedPolicy, type FleetSettings, type FleetStatus } from "./fleet";

export type Connection = { address: string; serverKey: string; vault: string; owner: string };
type Profile = { slot: string; paused: boolean; contact?: Connection; role?: string; lastOK?: string; fleet?: AppliedPolicy; language?: Language; showNoteStatus?: boolean };
const profileKey = "avf-vault-sync-profile-v1";

export default class AVFSync extends Plugin {
  profile!: Profile;
  keys!: DeviceKeys;
  files!: ObsidianFiles;
  engine?: SyncEngine;
  client?: VaultClient;
  browserConsole!: BrowserConsole;
  private store?: DeviceStore;
  private blobs?: AttachmentStore;
  private direct?: ReturnType<typeof openDirect>;
  private ticker?: number;
  private watching = false;
  private active = false;
  private syncing = false;
  private requested = false;
  private managing?: Promise<void>;
  private probeFleetAfter = 0;
  private statusBar!: HTMLElement;
  private languageListeners = new Set<() => void>();
  private statusListeners = new Set<() => void>();
  private diagnosticLog = new LocalDiagnostics();
  private indicators?: NoteStatus;
  private diagnosticView?: DiagnosticPanel;
  lastError = "";
  private vaultKey?: string;

  async onload() {
    this.active = true;
    const previous = this.app.loadLocalStorage(profileKey) as Profile | null;
    this.profile = previous ?? { slot: crypto.randomUUID(), paused: false };
    this.statusBar = this.addStatusBarItem();
    this.statusBar.setText("AVF · " + uiText(this.language, "준비 중"));
    try { await this.loadDevice(!!previous); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw Error(displayError(message, this.language));
    }
  }

  private async loadDevice(existing: boolean) {
    const storage = this.app.secretStorage;
    if (!storage) throw Error("Obsidian 비밀 저장소가 필요합니다.");
    const keyName = this.secretName("device");
    const saved = storage.getSecret(keyName);
    if (existing && !saved) throw Error("이 기기의 비밀 키를 열 수 없습니다.");
    this.keys = saved ? JSON.parse(saved) : await generateDevice();
    if (!saved) storage.setSecret(keyName, JSON.stringify(this.keys));
    let cacheKey = storage.getSecret(this.secretName("attachments"));
    if (!cacheKey) {
      cacheKey = generateVaultKey();
      storage.setSecret(this.secretName("attachments"), cacheKey);
    }
    this.blobs = new AttachmentStore(this.profile.slot, cacheKey, () => {
      if (!this.client) throw Error("서버 접속 정보를 확인하세요.");
      return this.client;
    });
    this.files = new ObsidianFiles(this.app, this.blobs);
    this.profile.fleet ??= { revision: 0, settings: defaultSettings(this.keys.device), nextRun: 0 };
    this.files.setFolders(this.profile.fleet.settings);
    this.browserConsole = new BrowserConsole(this);
    this.vaultKey = storage.getSecret(this.secretName("vault")) || undefined;
    this.saveProfile();
    const plugin = this;
    this.addSettingTab(new class extends PluginSettingTab {
      private unsubscribe?: () => void;
      display() {
        this.unsubscribe?.();
        this.unsubscribe = plugin.onLanguageChange(() => redrawForLanguage(this.containerEl, plugin));
        renderControls(this.containerEl, plugin);
      }
      hide() { this.unsubscribe?.(); this.unsubscribe = undefined; }
    }(this.app, this));
    this.addRibbonIcon("refresh-cw", "AVF Vault Sync", () => new ControlPanel(this).open());
    this.addControlCommand();
    this.app.workspace.onLayoutReady(() => {
      if (!this.active) return;
      this.initialize().catch(e => this.report(e));
    });
  }

  private async initialize() {
    const vault = this.app.vault;
    this.indicators = new NoteStatus(this);
    const updateViews = () => this.indicators?.update();
    this.registerEvent(this.app.workspace.on("file-open", updateViews));
    this.registerEvent(this.app.workspace.on("layout-change", updateViews));
    this.registerEvent(this.app.workspace.on("active-leaf-change", updateViews));
    updateViews();
    const changed = (path: string, old?: string) => {
      if (!this.engine) return;
      const now = this.files.includes(path);
      const before = old !== undefined && this.files.includes(old);
      if (!now && !before) return;
      const observation = this.engine.observe(now ? path : old!, now && before ? old : undefined);
      void observation.then(() => {
        if (this.engine?.noteState(path) === "pending" && this.engine.status().pending) this.diagnosticLog.record("queued");
        this.schedule();
      }).catch(e => this.report(e));
    };
    const rescan = () => {
      if (this.engine) void this.engine.reconcile().then(() => this.schedule()).catch(e => this.report(e));
    };
    this.registerEvent(vault.on("create", f => { if (f instanceof TFile) changed(f.path); }));
    this.registerEvent(vault.on("modify", f => { if (f instanceof TFile) changed(f.path); }));
    this.registerEvent(vault.on("delete", f => { if (f instanceof TFile) changed(f.path); else rescan(); }));
    this.registerEvent(vault.on("rename", (f, old) => {
      if (f instanceof TFile) changed(f.path, old);
      if (f instanceof TFolder) {
        const children = vault.getFiles().filter(file => file.path.startsWith(f.path + "/"));
        for (const child of children) changed(child.path, old + child.path.slice(f.path.length));
      }
    }));
    this.registerDomEvent(document, "visibilitychange", () => { if (!document.hidden) rescan(); });
    if (this.profile.contact) this.configureClient(this.profile.contact);
    if (this.vaultKey && this.client) await this.startEngine();
    this.registerInterval(window.setInterval(() => this.schedule(), 10000));
    this.registerInterval(window.setInterval(() => {
      void this.heartbeat().catch(e => { if (!this.profile.paused && this.active) this.report(e); });
    }, 5000));
    this.refresh();
  }

  publicCard() { return deviceCard(this.keys); }
  secretName(kind: string) { return "avf-sync-" + this.profile.slot + "-" + kind; }
  saveProfile() { this.app.saveLocalStorage(profileKey, this.profile); }

  onStatusChange(callback: () => void) {
    this.statusListeners.add(callback);
    return () => { this.statusListeners.delete(callback); };
  }

  get showNoteStatus() { return this.profile.showNoteStatus !== false; }
  setShowNoteStatus(visible: boolean) {
    this.profile.showNoteStatus = visible;
    this.saveProfile(); this.indicators?.update();
  }
  openDiagnostics() {
    if (this.diagnosticView) return;
    this.diagnosticView = new DiagnosticPanel(this,() => { this.diagnosticView = undefined; });
    this.diagnosticView.open();
  }

  private devicePhase(): Phase {
    if (this.profile.paused) return "localPause";
    if (this.profile.fleet?.settings.mode === "paused") return "remotePause";
    if (!this.engine) return "unapproved";
    if (this.syncing) return "syncing";
    if (this.diagnosticLog.issue) return "failed";
    if (this.engine.status().pending || !this.profile.lastOK) return "pending";
    return "complete";
  }
  notePhase(file: TFile): Phase {
    const state = this.devicePhase();
    if (state === "unapproved" || state === "localPause" || state === "remotePause") return state;
    if (!this.files.includedNote(file)) return "excluded";
    const note = this.engine!.noteState(file.path);
    if (state === "failed") return "failed";
    if (state === "syncing" && note === "pending") return "syncing";
    return note;
  }
  diagnosticSnapshot(): DiagnosticSnapshot {
    const s = this.engine?.status(), log = this.diagnosticLog;
    return {version:this.manifest.version,phase:this.devicePhase(),pending:s?.pending ?? 0,cursor:s?.cursor ?? 0,
      conflicts:s?.conflicts.length ?? 0,lastSuccess:this.profile.lastOK ?? null,issue:log.issue,retries:log.retries,events:[...log.events]};
  }

  get language(): Language { return readLanguage(this.profile?.language); }

  onLanguageChange(redraw: () => void) {
    this.languageListeners.add(redraw);
    return () => { this.languageListeners.delete(redraw); };
  }

  setLanguage(language: Language) {
    if (this.language === language) return;
    this.profile.language = language;
    this.saveProfile();
    this.removeCommand("control-panel");
    this.addControlCommand();
    this.refresh();
    for (const redraw of this.languageListeners) redraw();
  }

  private addControlCommand() {
    this.addCommand({ id: "control-panel", name: uiText(this.language, "동기화 관리"), callback: () => new ControlPanel(this).open() });
  }

  private configureClient(contact: Connection) {
    this.client = new VaultClient(async raw => {
      if (!this.active || this.profile.paused) throw Error("이 기기의 연결이 일시 중지되었습니다.");
      const address = this.profile.contact!.address;
      if (address.startsWith("/")) {
        const pending = this.direct ??= openDirect(address);
        try { return await (await pending).request(raw); }
        catch (error) {
          if (this.direct === pending) this.disconnect();
          throw error;
        }
      }
      const response = await requestUrl({ url: address + "/rpc", method: "POST", contentType: "application/json", body: raw });
      return response.text;
    }, contact.serverKey, contact.vault, this.keys);
  }

  async configure(contact: Connection) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(contact.vault) || !/^[\w-]{87}$/.test(contact.serverKey)) {
      throw Error("서버가 표시한 공개 키와 원격 Vault ID를 확인하세요.");
    }
    if (contact.address.startsWith("/")) directPins(contact.address);
    else {
      const url = new URL(contact.address);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
        throw Error("HTTP 주소에는 스킴, 호스트, 포트만 입력하세요.");
      }
      contact.address = url.origin;
    }
    const old = this.profile.contact;
    if (this.vaultKey && old && (old.serverKey !== contact.serverKey || old.vault !== contact.vault || old.owner !== contact.owner)) {
      throw Error("이미 가입한 Vault입니다. 다른 신원은 새 테스트 Vault에서 설정하세요.");
    }
    if (this.vaultKey && old?.address.startsWith("/") && (!contact.address.startsWith("/") || directPins(contact.address) !== directPins(old.address))) {
      throw Error("기존 WebRTC 인증서 또는 Peer ID와 다릅니다. 서버에서 신원을 다시 확인하세요.");
    }
    this.disconnect();
    this.profile.contact = { ...contact };
    this.saveProfile();
    this.configureClient(this.profile.contact);
    if (this.engine && !this.syncing) this.schedule();
    this.refresh();
  }

  async enroll(recovery = "") {
    if (!this.client || !this.profile.contact) throw Error("먼저 서버 접속 정보를 저장하세요.");
    const {role, epoch, envelope} = await this.client.access();
    let key = this.vaultKey;
    if (!key && role === "owner") {
      if (this.profile.contact.owner && this.profile.contact.owner !== this.keys.device) throw Error("소유자 공개 키가 이 기기와 다릅니다.");
      if (recovery) validateKeyMaterial(recovery);
      if (!recovery && envelope) key = await this.client.receiveKey(this.keys.device);
      else {
        const [first] = await this.client.pull(0);
        if (first && !recovery) throw Error("기존 이력이 있습니다. 소유자의 복구 키를 입력하세요.");
        if (first) await open(recovery, "avf-note-v1", first.cipher);
        key = recovery || generateVaultKey();
      }
      this.profile.contact.owner = this.keys.device;
    }
    if (!key) key = await this.client.receiveKey(this.profile.contact.owner);
    if (keyEpoch(key) !== epoch) throw Error("최근 키 교체 후에 백업한 복구 키가 필요합니다.");
    this.app.secretStorage.setSecret(this.secretName("vault"), key);
    this.vaultKey = key;
    this.profile.role = role;
    this.diagnosticLog.record("approved");
    this.saveProfile();
    if (!this.engine) await this.startEngine();
  }

  async approve(card: string) {
    if (!this.client || !this.vaultKey || this.profile.role !== "owner") throw Error("소유자 승인이 필요합니다.");
    await this.client.approve(card, this.vaultKey);
  }

  private async useKey(material: string) {
    if (!this.vaultKey || !this.engine || !this.store) throw Error("기기 상태를 먼저 여세요.");
    validateKeyUpgrade(this.vaultKey, material);
    // The new ring can decrypt an older saved snapshot. Persist it before the
    // first snapshot is encrypted with its newest key.
    this.app.secretStorage.setSecret(this.secretName("vault"), material);
    this.store.setKey(material);
    await this.engine.setKeyMaterial(material);
    this.vaultKey = material;
  }

  async rotate(remove?: string) {
    if (!this.client || !this.vaultKey || this.profile.role !== "owner") throw Error("소유자 권한이 필요합니다.");
    await this.useKey(await this.client.rotate(this.vaultKey, remove));
    this.schedule();
  }

  backupKey() {
    if (this.profile.role !== "owner" || !this.vaultKey) throw Error("소유자의 복구 키를 찾을 수 없습니다.");
    return this.vaultKey;
  }

  async startEngine() {
    if (!this.client || !this.vaultKey) return;
    this.store = new DeviceStore(this.profile.slot, this.vaultKey);
    this.engine = new SyncEngine(this.files, this.store, this.client, this.vaultKey);
    try { await this.engine.start(); } catch (e) { this.engine = undefined; throw e; }
    this.schedule();
  }

  private get policy() { return this.profile.fleet!; }
  private scope(device: string) { return {serverKey:this.client!.serverKey,vault:this.client!.vault,device}; }

  private telemetry(): FleetStatus {
    const state = this.engine!.status();
    // Raw transport or filesystem errors can contain a note path. The console receives
    // a bounded status code; full diagnostics stay in the local plugin panel.
    const safeErrors = ["forbidden","epoch_mismatch","version_conflict","invalid_signature","clock_skew","storage_error"];
    const error = !this.lastError ? "" : safeErrors.includes(this.lastError) ? this.lastError : "sync_error";
    return {
      phase: this.policy.settings.mode === "paused" || this.profile.paused ? "paused" :
        error ? "error" : this.syncing ? "syncing" : "ready",
      pending:state.pending,cursor:state.cursor,lastSuccess:this.profile.lastOK || "",error,
      conflicts:state.conflicts.length,held:this.files.skippedPaths().length,fileTypesSupported:true,
    };
  }

  private async withCurrentKey<T>(action: (key:string) => Promise<T>): Promise<T> {
    if (!this.client || !this.vaultKey || !this.profile.contact) throw Error("기기 승인이 필요합니다.");
    try { return await action(this.vaultKey); }
    catch (e) {
      if (!(e instanceof Error && e.message === "epoch_mismatch")) throw e;
      await this.useKey(await this.client.receiveKey(this.profile.contact.owner));
      return action(this.vaultKey);
    }
  }

  private async applyDesired(version: number, settings: FleetSettings) {
    const previous = this.policy;
    const changedTiming = previous.settings.mode !== settings.mode || previous.settings.intervalSeconds !== settings.intervalSeconds;
    const nextRun = changedTiming && settings.mode === "interval" ? Date.now() + settings.intervalSeconds * 1000 : previous.nextRun;
    this.cancelTimer();
    this.files.setFolders(settings);
    // Use the new selection immediately. Acknowledge its version only after earlier
    // engine operations finish and the local index has been reconciled.
    this.profile.fleet = {settings,nextRun,revision:previous.revision};
    await this.engine!.reconcile();
    this.profile.fleet.revision = version;
    if (previous.settings.mode !== settings.mode) {
      if (settings.mode === "paused") this.diagnosticLog.record("remotePause");
      else if (previous.settings.mode === "paused") this.diagnosticLog.record("resumed");
    }
    this.saveProfile();
    this.schedule();
  }

  private async checkDesired(key: string) {
    const {desiredVersion,config} = await this.client!.fleetGet();
    if (desiredVersion === this.policy.revision) return;
    if (!Number.isSafeInteger(desiredVersion) || desiredVersion < this.policy.revision) throw Error("기기 설정 버전을 확인하세요.");
    const settings = await decodeSettings(key,this.scope(this.keys.device),desiredVersion,config);
    await this.applyDesired(desiredVersion,settings);
  }

  private heartbeat(report = true): Promise<void> {
    if (!this.active || this.profile.paused || !this.engine || typeof this.client?.fleetGet !== "function") return Promise.resolve();
    if (Date.now() < this.probeFleetAfter) return Promise.resolve();
    if (this.managing) return this.managing;
    this.managing = this.withCurrentKey(async key => {
      await this.checkDesired(key);
      if (report && !this.profile.paused && this.active) {
        const version = this.policy.revision;
        const cipher = await encodeStatus(key,this.scope(this.keys.device),version,this.telemetry());
        await this.client!.fleetReport(cipher,version);
      }
    }).catch(error => {
      // A pre-console server still serves normal sync. Probe again after a live upgrade.
      if (error instanceof Error && error.message === "unknown_action") this.probeFleetAfter = Date.now() + 60000;
      else throw error;
    }).finally(() => { this.managing = undefined; });
    return this.managing;
  }

  async fleetSnapshot() {
    return this.withCurrentKey(async key => {
      const client = this.client!;
      const rows = await client.fleetList();
      const self = rows.find(row => row.device === this.keys.device);
      if (!self?.active) throw Error("forbidden");
      const devices = await Promise.all(rows.map(async row => {
        const scope = this.scope(row.device);
        const settings = row.config ? await decodeSettings(key,scope,row.desiredVersion,row.config) : defaultSettings(row.device);
        const status = row.telemetry ? await decodeStatus(key,scope,row.appliedVersion,row.telemetry) : null;
        return {device:row.device,role:row.role,active:row.active,revision:row.desiredVersion,appliedRevision:row.appliedVersion,
          lastSeen:row.lastReport,settings,status};
      }));
      return {vault:client.vault,device:this.keys.device,role:self.role,serverKey:client.serverKey,address:this.profile.contact!.address,devices};
    });
  }

  async fleetConfigure(target: string, expectedRevision: number, input: unknown) {
    if (!/^[\w-]{87}$/.test(target) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw Error("잘못된 기기 또는 설정 버전입니다.");
    const settings = parseSettings(input);
    const revision = await this.withCurrentKey(async key => {
      const scope = this.scope(target);
      // Earlier consoles edit schedules without a file type field. Keep the current
      // selection, and only send a restrictive policy to a client that understands it.
      const editsKinds = !!input && typeof input === "object" && "fileTypes" in input;
      if (settings.fileTypes || (!editsKinds && expectedRevision > 0)) {
        const row = (await this.client!.fleetList()).find(device => device.device === target);
        if (!row?.active) throw Error("forbidden");
        if (row.desiredVersion !== expectedRevision) throw Error("version_conflict");
        if (!editsKinds && row.config) {
          const previous = await decodeSettings(key,scope,expectedRevision,row.config);
          if (previous.fileTypes) settings.fileTypes = previous.fileTypes;
        }
        if (settings.fileTypes && editsKinds) {
          const report = row.telemetry && await decodeStatus(key,scope,row.appliedVersion,row.telemetry);
          if (!report || !report.fileTypesSupported) throw Error("file_types_unsupported");
        }
      }
      const cipher = await encodeSettings(key,this.scope(target),expectedRevision+1,settings);
      return this.client!.fleetSet(target,expectedRevision,cipher);
    });
    if (target === this.keys.device) await this.heartbeat();
    return {revision};
  }

  async consoleAction(action: string, args: Record<string,unknown> = {}): Promise<unknown> {
    if (!args || typeof args !== "object" || Array.isArray(args)) throw Error("invalid_request");
    switch (action) {
      case "snapshot": return this.fleetSnapshot();
      case "configure":
        if (typeof args.target !== "string" || typeof args.expectedRevision !== "number") throw Error("invalid_request");
        return this.fleetConfigure(args.target,args.expectedRevision,args.settings);
      case "approve":
        if (typeof args.card !== "string") throw Error("invalid_request");
        await this.approve(args.card); break;
      case "revoke":
        if (typeof args.target !== "string" || !args.target) throw Error("invalid_request");
        await this.rotate(args.target); break;
      case "rotate": await this.rotate(); break;
      default: throw Error("invalid_request");
    }
    return {ok:true};
  }

  setPaused(paused: boolean) {
    if (this.profile.paused !== paused) this.diagnosticLog.record(paused ? "localPause" : "resumed");
    this.profile.paused = paused;
    this.saveProfile();
    if (paused) { this.cancelTimer(); this.disconnect(); }
    else this.schedule();
    this.refresh();
  }

  schedule() {
    this.refresh();
    if (!this.active || !this.engine || this.profile.paused) return;
    const delay = syncDelay(this.policy,Date.now());
    if (delay === null) return;
    this.requested = true;
    if (this.syncing || this.ticker !== undefined) return;
    this.ticker = window.setTimeout(() => { this.ticker = undefined; void this.synchronize(); }, delay);
  }

  get canSyncNow() {
    return !!this.engine && this.active && !this.profile.paused && this.policy.settings.mode !== "paused";
  }

  async syncNow() {
    if (!this.engine || !this.active) throw Error("기기 승인이 필요합니다.");
    if (this.profile.paused || this.policy.settings.mode === "paused") throw Error("이 기기의 연결이 일시 중지되었습니다.");
    if (this.syncing) return false;
    this.cancelTimer();
    await this.synchronize(true);
    return true;
  }

  private async synchronize(manual = false) {
    if (!this.engine || !this.active || this.profile.paused || this.syncing) return;
    this.syncing = true;
    this.requested = false;
    if (this.diagnosticLog.issue) this.diagnosticLog.retry();
    try {
      await this.heartbeat(false);
      if (!this.active || this.profile.paused || this.policy.settings.mode === "paused") {
        if (manual) throw Error("이 기기의 연결이 일시 중지되었습니다.");
        return;
      }
      if (this.policy.settings.mode === "interval") {
        const now = Date.now();
        if (!manual && this.policy.nextRun > now) { this.requested = true; return; }
        if (this.policy.nextRun <= now) {
          this.policy.nextRun = now + this.policy.settings.intervalSeconds * 1000;
          this.saveProfile();
        }
      }
      this.diagnosticLog.record("syncing"); this.refresh();
      try { await this.engine.sync(); }
      catch (e) {
        if (!(e instanceof Error && e.message === "epoch_mismatch") || !this.client || !this.profile.contact) throw e;
        await this.useKey(await this.client.receiveKey(this.profile.contact.owner));
        await this.engine.sync();
      }
      this.profile.lastOK = new Date().toISOString();
      this.diagnosticLog.success();
      this.lastError = "";
      this.saveProfile();
      this.watch();
    } catch (e) {
      if (this.policy.settings.mode === "interval" && this.policy.nextRun <= Date.now()) {
        this.policy.nextRun = Date.now() + this.policy.settings.intervalSeconds * 1000;
        this.saveProfile();
      }
      if (!this.profile.paused) this.report(e);
      if (manual) throw e;
    }
    finally {
      this.syncing = false;
      this.refresh();
      if (this.requested || this.policy.settings.mode === "interval") this.schedule();
    }
  }

  private watch() {
    if (!this.client || !this.engine || this.watching || !this.active || this.profile.paused || this.policy.settings.mode !== "instant") return;
    this.watching = true;
    void this.client.wait(this.engine.status().cursor, 12000)
      .then(() => this.schedule())
      .catch(e => { if (this.active && !this.profile.paused) this.report(e); })
      .finally(() => { this.watching = false; });
  }

  summary() {
    const s = this.engine?.status();
    const phase = this.profile.paused || this.policy.settings.mode === "paused" ? "일시 중지" : this.lastError ? "연결 확인 필요" : this.syncing ? "동기화 중" : !s ? "가입 대기" : this.profile.lastOK ? "동기화 대기" : "첫 연결 대기";
    return uiText(this.language, phase) + " · " + uiText(this.language, "대기") + " " + (s?.pending ?? 0)
      + " · " + uiText(this.language, "위치") + " " + (s?.cursor ?? 0);
  }

  private refresh() {
    this.statusBar?.setText("AVF · " + this.summary());
    this.indicators?.update();
    for (const update of this.statusListeners) update();
  }
  report(e: unknown) {
    this.lastError = e instanceof Error ? e.message : String(e);
    this.diagnosticLog.failure(e);
    this.refresh();
  }
  get errorText() { return displayError(this.lastError, this.language); }
  tell(e: unknown) { this.report(e); new Notice(this.errorText); }
  private disconnect() {
    if (this.direct) void this.direct.then(link => link.close()).catch(() => {});
    this.direct = undefined;
  }
  private cancelTimer() { window.clearTimeout(this.ticker); this.ticker = undefined; }
  onunload() {
    this.active = false;
    this.languageListeners.clear();
    this.indicators?.close(); this.indicators = undefined;
    this.diagnosticView?.close();
    this.statusListeners.clear(); this.diagnosticLog = new LocalDiagnostics();
    this.cancelTimer();
    void this.browserConsole?.stop();
    this.disconnect();
    if (this.store) void this.store.close();
    if (this.blobs) void this.blobs.close();
  }
}
