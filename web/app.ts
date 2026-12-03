import { connectConsole } from "./session";
import type { Device, DeviceSettings, Snapshot } from "./types";

const toolbar = document.querySelector<HTMLElement>(".top-actions")!;
const notice = document.querySelector<HTMLElement>("#notice")!;
const view = document.querySelector<HTMLElement>("#view")!;
const indicator = document.querySelector<HTMLDialogElement>("dialog")!;
type Session = Awaited<ReturnType<typeof connectConsole>>;
let session: Session | undefined, snapshot: Snapshot | undefined;
let selected = "", tab: "devices" | "access" = "devices", generation = 0, busy = false, refreshing = false;
let refreshed = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function button(label: string, action: () => void, cls = "btn") {
  const node = el("button", cls, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
function notify(message = "", failure = false) {
  notice.textContent = message;
  notice.classList.toggle("error", failure);
}
function message(error: unknown) {
  const text = error instanceof Error ? error.message : "";
  if (/revision|stale.settings|policy.conflict/i.test(text)) return "다른 기기가 설정을 변경했습니다. 새로고침한 뒤 다시 편집하세요.";
  if (/forbidden|owner.only/i.test(text)) return "이 작업을 수행할 권한이 없습니다.";
  if (/epoch_mismatch/.test(text)) return "Vault 키가 교체됐습니다. 연결한 Obsidian에서 키를 갱신하세요.";
  if (text.includes("avf1.") || /[\w-]{45,}/.test(text)) return "관리 요청에 실패했습니다. 연결과 기기 상태를 확인하세요.";
  if (/[가-힣]/.test(text)) return text.slice(0, 200);
  return "관리 요청에 실패했습니다. 연결과 기기 상태를 확인하세요." + (/^[a-z_]{2,50}$/.test(text) ? " (" + text + ")" : "");
}
function ended(error: unknown) {
  return error instanceof Error && /세션이 종료됐|세션을 사용할 수 없|응답의 세션이 일치|새 세션에서 반영 결과/.test(error.message);
}
function fieldLabel(label: string, input: HTMLElement, hint = "") {
  const wrapper = el("label", "labeled");
  wrapper.append(el("span", "", label), input);
  if (hint) wrapper.append(el("span", "hint", hint));
  return wrapper;
}
function input(value = "", type = "text") {
  const node = el("input", "field");
  node.type = type;
  node.value = value;
  node.autocomplete = "off";
  return node;
}
function textArea(value = "") {
  const node = el("textarea", "field");
  node.value = value;
  node.spellcheck = false;
  node.autocomplete = "off";
  return node;
}
function date(value: string | number) {
  const t = new Date(value);
  return !value || !Number.isFinite(t.getTime()) ? "기록 없음" : t.toLocaleString("ko-KR", { dateStyle: "short", timeStyle: "medium" });
}
const role = (value: string) => value === "owner" ? "소유자" : "구성원";
const short = (str: string) => str.length > 20 ? str.slice(0, 8) + "…" + str.slice(-6) : str;
const name = (d: Device) => d.settings.name || (d.role === "owner" ? "소유자 기기" : "구성원 기기");
const ownerName = (d: Device) => d.settings.ownerName?.trim() || "미지정";
const recent = (d: Device) => d.lastSeen > 0 && d.lastSeen * 1000 >= Date.now() - 90_000;
function chip(d: Device) {
  if (!d.active) return el("span", "chip", "회수됨");
  if (!d.lastSeen) return el("span", "chip", "응답 기록 없음");
  if (!recent(d)) return el("span", "chip warn", "응답 지연");
  if (d.status?.phase === "error") return el("span", "chip bad", "동기화 오류");
  if (d.status?.phase === "paused") return el("span", "chip warn", "일시 중지");
  return el("span", "chip ok", d.status?.phase === "syncing" ? "동기화 중" : "온라인");
}
function setToolbar() {
  toolbar.replaceChildren();
  if (snapshot) toolbar.append(el("span", "role", role(snapshot.role)), button("연결 종료", () => disconnect(), ""));
}
function disconnect(text = "") {
  generation++;
  const old = session;
  session = undefined;
  snapshot = undefined;
  selected = "";
  busy = false;
  refreshing = false;
  tab = "devices";
  indicator.close();
  void old?.close().catch(() => {});
  showLogin();
  notify(text);
}
function trustedOrigin() {
  return window.isSecureContext && Boolean(crypto.subtle) &&
    (location.protocol === "file:" || location.protocol === "https:" ||
      location.hostname === "localhost" || location.hostname.endsWith(".localhost") ||
      /^127\.\d+\.\d+\.\d+$/.test(location.hostname) || location.hostname === "[::1]");
}
function showLogin() {
  setToolbar();
  view.replaceChildren();
  const wrap = el("section", "intro"), formArea = el("div", "intro-form"), diagram = el("aside", "diagram");
  const safe = trustedOrigin();
  formArea.append(el("h1", "", safe ? "관리 콘솔 연결" : "로컬 관리 콘솔"),
    el("p", "", safe ? "관리할 Vault를 Obsidian에서 열고 AVF Vault Sync가 발급한 웹 관리 연결 코드를 입력하세요."
      : "설치한 admin.html 파일이나 서버의 localhost 관리 주소에서 콘솔을 여세요. 신뢰한 HTTPS 주소도 사용할 수 있습니다."));
  if (safe) {
    const form = el("form");
    form.autocomplete = "off";
    const code = input("", "password");
    code.placeholder = "avf1.…"; code.dataset.testid = "invite";
    code.spellcheck = false;
    code.required = true;
    code.maxLength = 32000;
    const submit = el("button", "btn primary", "연결하기");
    submit.type = "submit"; submit.dataset.testid = "connect";
    form.append(fieldLabel("웹 관리 연결 코드", code), submit);
    form.addEventListener("submit", ev => { ev.preventDefault(); const value = code.value.trim(); code.value = ""; void login(value, submit); });
    formArea.append(form);
  } else {
    const hint = el("p", "meta"); hint.append(el("code", "", "dist/web/admin.html")); formArea.append(hint);
  }
  diagram.append(el("h2", "", "관리 요청 경로"));
  for (const [icon, label] of [["browser","관리 브라우저"],["server","로컬 동기화 서버"],["device","승인된 Obsidian 기기"]]) {
    const row = el("div", "route"), glyph = el("span", "glyph " + icon);
    glyph.setAttribute("aria-hidden", "true");
    row.append(glyph, el("span", "", label)); diagram.append(row);
    if (icon !== "device") diagram.append(el("div", "wire"));
  }
  diagram.append(el("p", "", "관리하는 동안 연결 코드를 발급한 Obsidian을 열어 두세요. 세션은 발급 후 30분 동안 유효합니다."));
  wrap.append(formArea, diagram); view.append(wrap);
}
async function login(invitation: string, submit?: HTMLButtonElement) {
  if (busy || !trustedOrigin()) return;
  busy = true;
  const current = ++generation;
  const action = submit ?? view.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (action) { action.disabled = true; action.textContent = "연결 중…"; }
  notify("Obsidian의 응답을 기다리는 중입니다.");
  try {
    const incoming = await connectConsole(invitation);
    if (current !== generation) { await incoming.close(); return; }
    session = incoming;
    await load(current);
    if (current === generation) notify();
  } catch (error) {
    if (current === generation) { disconnect(); notify(message(error), true); }
  } finally { if (current === generation) busy = false; }
}
async function load(current: number) {
  const result = await session!.call("snapshot", {}) as Snapshot;
  if (current !== generation) return;
  if (!result || !Array.isArray(result.devices) || typeof result.vault !== "string") throw Error("기기 상태 응답을 확인할 수 없습니다.");
  snapshot = result;
  if (!result.devices.some(d => d.device === selected)) selected = result.devices.find(d => d.device === result.device)?.device ?? result.devices[0]?.device ?? "";
  refreshed = Date.now();
  render();
}
async function refresh(visible = true) {
  if (!session || busy || refreshing || indicator.open) return;
  const current = generation;
  refreshing = true;
  if (visible) notify("기기 상태를 확인하는 중입니다.");
  try {
    await load(current);
    if (current === generation && visible) notify("기기 상태를 새로고침했습니다.");
  } catch (error) {
    if (current === generation) {
      if (ended(error)) disconnect();
      notify(message(error), true);
    }
  } finally { if (current === generation) refreshing = false; }
}
function card(title: string) {
  const outer = el("section", "card"), header = el("div", "card-head"), body = el("div", "card-body");
  header.append(el("h2", "", title)); outer.append(header, body);
  return { outer, header, body };
}
function facts(items: [string, string | number, boolean?][]) {
  const list = el("dl", "definition");
  for (const [label, value, code] of items) list.append(el("dt", "", label), el("dd", code ? "tech" : "", String(value)));
  return list;
}
function metric(label: string, count: number) {
  const item = el("div", "metric");
  item.append(el("span", "meta", label), el("strong", "", String(count)));
  return item;
}
function render() {
  if (!snapshot) return;
  const current = snapshot;
  setToolbar(); view.replaceChildren();
  const head = el("div", "heading"), titles = el("div"), actions = el("div", "actions");
  const sub = el("div", "sub");
  sub.append(el("span", "", "Vault"), el("code", "", current.vault));
  titles.append(el("h1", "", "Vault 관리"), sub);
  actions.append(button("새로고침", () => void refresh()));
  if (current.role === "owner") actions.append(button("기기 승인", approval, "btn primary"));
  head.append(titles, actions);
  const nav = el("nav", "tabs");
  nav.setAttribute("aria-label", "관리 메뉴");
  for (const [value, label] of [["devices","기기 현황"],["access","권한과 연결 정보"]] as const) {
    const item = button(label, () => { tab = value; render(); }, "tab");
    item.setAttribute("aria-pressed", String(value === tab)); nav.append(item);
  }
  view.append(head, nav);
  if (tab === "access") {
    const layout = el("div", "workspace"), connection = card("연결 정보"), rights = card("Vault 권한");
    connection.body.append(facts([["원격 Vault",current.vault],["접속 방식",current.address.startsWith("/") ? "WebRTC Direct" : "HTTP(S)"],
      ["접속 주소",current.address,true],["서버 공개 키",current.serverKey,true],["연결한 기기",current.device,true]]));
    rights.body.append(facts([["현재 권한",role(current.role)],["변경 이력 보관","무기한"],["마지막 조회",date(refreshed)]]));
    if (current.role === "owner") {
      const line = el("div", "line"), info = el("div");
      info.append(el("h3", "", "Vault 암호화 키"), el("p", "", "새 키를 활성 기기에 전달하고 이후 변경을 새 키로 암호화합니다."));
      line.append(info, button("Vault 키 교체", () => confirmAction("rotate"), "btn")); rights.body.append(line);
    }
    layout.append(connection.outer, rights.outer); view.append(layout); return;
  }
  const active = current.devices.filter(d => d.active);
  const metrics = el("div", "metrics");
  metrics.append(metric("활성 기기", active.length), metric("최근 90초 내 응답", active.filter(recent).length),
    metric("보고된 대기 변경", active.reduce((n,d) => n + (d.status?.pending ?? 0),0)),
    metric("설정 반영 대기", active.filter(d => d.appliedRevision !== d.revision).length));
  const layout = el("div", "workspace"), roster = card("기기 목록");
  roster.header.append(el("small", "", new Date(refreshed).toLocaleTimeString("ko-KR", {hour:"2-digit",minute:"2-digit"}) + " 조회"));
  roster.body.className = "rows";
  if (!current.devices.length) roster.body.append(el("p", "empty", "등록된 기기가 없습니다."));
  for (const device of current.devices) {
    const row = button("", () => {
      selected = device.device; render();
      if (window.matchMedia("(max-width:680px)").matches) document.getElementById("detail")?.scrollIntoView({block:"start"});
    }, "device-row");
    row.setAttribute("aria-pressed", String(device.device === selected));
    row.dataset.device = device.device; row.dataset.testid = "device-row";
    const identity = el("span", "device-main");
    const owner = el("span", "device-owner", "기기 소유자 · " + ownerName(device));
    owner.title = ownerName(device);
    identity.append(el("strong", "", name(device)), owner, el("small", "", "Vault 권한 · " + role(device.role) + " · " + short(device.device)));
    row.append(identity, chip(device)); roster.body.append(row);
  }
  layout.append(roster.outer);
  const d = current.devices.find(x => x.device === selected);
  if (d) layout.append(deviceDetails(d, current));
  view.append(metrics,layout);
}
function deviceDetails(d: Device, current: Snapshot) {
  const entry = card(name(d));
  entry.outer.id = "detail"; entry.header.append(chip(d));
  const reported = d.status;
  const commands = el("div","actions detail-actions");
  if (d.active && (current.role === "owner" || current.device === d.device)) commands.append(button("기기 설정 편집", () => configure(d),"btn primary"));
  if (d.active && current.role === "owner" && d.role === "member") commands.append(button("기기 회수", () => confirmAction("revoke",d),"btn danger"));
  if (commands.childElementCount) entry.body.append(commands);
  const phase = {ready:"대기 중",syncing:"동기화 중",paused:"일시 중지",error:"오류"};
  entry.body.append(facts([["기기 소유자",ownerName(d)],["Vault 권한",role(d.role)],["동기화 상태",reported ? phase[reported.phase] : "미보고"],["마지막 응답",d.lastSeen ? date(d.lastSeen * 1000) : "기록 없음"],
    ["최근 동기화 성공",date(reported?.lastSuccess ?? "")],["최근 오류",reported?.error || "보고 없음"],
    ["대기 중 변경",reported?.pending ?? "미보고"],["반영 위치",reported?.cursor ?? "미보고"],
    ["충돌 / 크기 보류", reported ? reported.conflicts + " / " + reported.held : "미보고"]]));
  entry.body.append(facts([["동기화 방식",modeLabel(d.settings)],["포함 폴더",d.settings.includeFolders.join(", ") || "전체"],
    ["제외 폴더",d.settings.excludeFolders.join(", ") || "추가 제외 없음"],
    ["설정 버전", "요청 " + d.revision + " · 반영 " + d.appliedRevision], ["기기 공개 키",d.device,true]]));
  return entry.outer;
}
function modeLabel(settings: DeviceSettings) {
  return settings.mode === "paused" ? "일시 중지" : settings.mode === "interval" ? settings.intervalSeconds + "초 간격" : "변경 즉시";
}

type Mutation = { action: string; args: Record<string, unknown> };
function dialog(title: string, description: string) {
  const form = el("form","dialog-form"), h = el("h2","",title), status = el("div","message error");
  h.id = "dialog-title"; status.setAttribute("role","alert");
  indicator.setAttribute("aria-labelledby", h.id); indicator.replaceChildren(form);
  form.append(h, el("p","",description));
  return {
    form,
    show(label: string, change: () => Mutation, success: string, danger = false) {
      const actions = el("div","dialog-actions"), cancel = button("취소",() => indicator.close()),
        submit = el("button",danger ? "btn solid-danger" : "btn primary",label);
      submit.type = "submit"; submit.dataset.testid = "confirm-action"; actions.append(cancel,submit); form.append(status,actions);
      form.addEventListener("submit", async ev => {
        ev.preventDefault();
        if (!session || busy) return;
        const current = generation;
        try {
          const m = change();
          busy = true; submit.disabled = true; cancel.disabled = true; status.textContent = "";
          await session.call(m.action,m.args);
          if (current !== generation) return;
          indicator.close(); notify(success);
          try { await load(current); }
          catch (e) { if (current === generation) notify(success + " " + message(e), true); }
        } catch (e) {
          if (current === generation) {
            if (ended(e)) { disconnect(); notify(message(e), true); }
            else status.textContent = message(e);
          }
        }
        finally { if (current === generation) { busy = false; submit.disabled = false; cancel.disabled = false; } }
      });
      indicator.showModal();
      if (danger) cancel.focus();
    },
  };
}
function approval() {
  const d = dialog("기기 승인", "가입 기기에 표시된 공개 키 두 개를 확인한 후 전체 기기 카드를 붙여넣으세요.");
  const card = textArea(); card.required = true; card.maxLength = 16000; card.classList.add("credential"); card.dataset.testid = "device-card";
  d.form.append(fieldLabel("기기 카드", card));
  d.show("승인", () => ({ action:"approve", args:{ card:card.value.trim() } }), "기기를 승인했습니다.");
}
function confirmAction(action: "rotate" | "revoke", device?: Device) {
  const revoke = action === "revoke";
  const d = dialog(revoke ? "기기를 회수할까요?" : "Vault 키를 교체할까요?",
    revoke ? "이 기기의 서버 접근을 차단하고 나머지 활성 기기용 Vault 키를 교체합니다."
      : "활성 기기에 새 키를 전달합니다. 교체 후 소유자 기기에서 복구 키 백업을 갱신하세요.");
  if (device) d.form.append(facts([["회수 대상",name(device)],["기기 소유자",ownerName(device)],["기기 공개 키",device.device,true]]));
  d.show(revoke ? "회수 및 키 교체" : "키 교체", () => ({ action, args:device ? {target:device.device} : {} }),
    revoke ? "기기를 회수하고 Vault 키를 교체했습니다." : "Vault 키를 교체했습니다.", true);
}
function configure(device: Device) {
  const settings = device.settings, d = dialog("기기 설정 편집", "연결된 기기는 새 설정을 받은 뒤 반영 버전을 보고합니다.");
  const label = input(settings.name); label.maxLength = 80; label.dataset.testid = "device-name";
  const owner = input(settings.ownerName ?? ""); owner.maxLength = 80; owner.dataset.testid = "device-owner";
  const mode = el("select","field"), interval = input(String(settings.intervalSeconds),"number");
  interval.min = "5"; interval.max = "86400"; interval.step = "1"; interval.required = true;
  for (const [value,title] of [["instant","변경 즉시"],["interval","지정한 간격"],["paused","일시 중지"]]) {
    const item = el("option","",title); item.value = value; mode.append(item);
  }
  mode.value = settings.mode; mode.dataset.testid = "sync-mode"; interval.dataset.testid = "sync-interval";
  const frequency = fieldLabel("동기화 간격(초)",interval);
  const toggle = () => { frequency.hidden = mode.value !== "interval"; interval.disabled = frequency.hidden; };
  mode.onchange = toggle; toggle();
  const grid = el("div","form-grid"); grid.append(fieldLabel("동기화 방식",mode),frequency);
  const include = textArea(settings.includeFolders.join("\n")), exclude = textArea(settings.excludeFolders.join("\n"));
  include.dataset.testid = "include-folders"; exclude.dataset.testid = "exclude-folders";
  const split = (value: string) => {
    const list = [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    if (list.length > 64 || list.some(p => p.startsWith("/") || p.includes("\\") || p.split("/").some(s => !s || s.startsWith(".")))) {
      throw Error("각 목록에 Vault 내부의 상대 폴더 경로를 최대 64개까지 입력하세요.");
    }
    return list;
  };
  const identity = el("div", "form-grid"); identity.append(fieldLabel("기기 이름", label), fieldLabel("기기 소유자 이름", owner));
  d.form.append(identity, grid, fieldLabel("포함 폴더",include,"한 줄에 한 폴더를 입력합니다. 비워 두면 전체 폴더를 포함합니다."),
    fieldLabel("제외 폴더",exclude,"포함 범위에서 제외할 폴더를 한 줄에 하나씩 입력합니다."));
  d.show("설정 저장", () => ({action:"configure", args:{target:device.device, expectedRevision:device.revision,
    settings:{name:label.value.trim(), ownerName:owner.value.trim(), mode:mode.value, intervalSeconds:mode.value === "interval" ? Number(interval.value) : settings.intervalSeconds,
      includeFolders:split(include.value), excludeFolders:split(exclude.value)}}}), "설정을 저장했습니다. 기기 상세에서 반영 버전을 확인하세요.");
}

let fragment = location.hash.slice(1);
if (fragment) {
  const clean = location.href.split("#")[0];
  try { history.replaceState(null, "", clean); } catch { location.replace(clean); }
}
indicator.addEventListener("cancel", ev => { if (busy) ev.preventDefault(); });
indicator.addEventListener("close", () => indicator.replaceChildren());
window.addEventListener("pagehide", () => { generation++; void session?.close().catch(() => {}); });
window.addEventListener("pageshow", event => { if (event.persisted) disconnect(); });
window.setInterval(() => { if (!document.hidden) void refresh(false); }, 30_000);
showLogin();
if (fragment && trustedOrigin()) void login(fragment);
fragment = "";
