import { connectConsole } from "./session";
import type { Device, DeviceSettings, Snapshot } from "./types";
import { chooseLanguage, language, locale, recognizedMessage, text, tr, type Copy } from "./i18n";
import { displayError } from "../plugin/src/error-messages";
import { diagnosticReport } from "./diagnostics";

const toolbar = document.querySelector<HTMLElement>(".top-actions")!;
const kinds = ["markdown", "canvas", "attachment"] as const;
const notice = document.querySelector<HTMLElement>("#notice")!;
const view = document.querySelector<HTMLElement>("#view")!;
const indicator = document.querySelector<HTMLDialogElement>("dialog")!;
type Session = Awaited<ReturnType<typeof connectConsole>>;
let session: Session | undefined, snapshot: Snapshot | undefined;
let selected = "", tab: "devices" | "access" | "diagnostics" = "devices", generation = 0, busy = false, refreshing = false;
let refreshed = 0;

// Keep the actual controls and their values, selection, focus and listeners alive
// while translating. Detached view nodes release their bindings automatically.
const translations = new WeakMap<HTMLElement, Map<string, () => void>>();
function setCopy(node: HTMLElement, copy: Copy, attribute = "") {
  const apply = () => {
    if (attribute) node.setAttribute(attribute, text(copy));
    else node.textContent = text(copy);
  };
  if (typeof copy === "function") {
    let bindings = translations.get(node);
    if (!bindings) { bindings = new Map(); translations.set(node, bindings); }
    bindings.set(attribute, apply);
  } else {
    translations.get(node)?.delete(attribute);
  }
  apply();
}
function updateLanguage() {
  document.documentElement.lang = language();
  document.title = text(tr("dashboard")) + " · AVF Vault Sync";
  for (const node of document.querySelectorAll<HTMLElement>("*")) translations.get(node)?.forEach(apply => apply());
  for (const select of document.querySelectorAll<HTMLSelectElement>("[data-language]")) select.value = language();
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input,textarea")) {
    if (field.validity.customError) localizeValidation(field);
  }
}
function languageSelect(inDialog = false) {
  const select = el("select", "language-select");
  setCopy(select, tr("language"), "aria-label");
  select.dataset.language = ""; select.dataset.testid = inDialog ? "dialog-language" : "language";
  for (const [code, label] of [["ko", "한국어"], ["en", "English"]]) {
    const option = el("option", "", label); option.lang = code; option.value = code; select.append(option);
  }
  select.value = language();
  select.addEventListener("change", () => { chooseLanguage(select.value === "en" ? "en" : "ko"); updateLanguage(); });
  return select;
}
function localizeValidation(field: HTMLInputElement | HTMLTextAreaElement) {
  field.setCustomValidity("");
  if (!field.validity.valid) field.setCustomValidity(text(tr(field.validity.valueMissing ? "required" :
    field instanceof HTMLInputElement && field.type === "number" ? "validInterval" : "validField")));
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", content: Copy = "") {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (content !== "") setCopy(node, content);
  return node;
}
function button(label: Copy, action: () => void, cls = "btn") {
  const node = el("button", cls, label);
  node.type = "button";
  node.addEventListener("click", action);
  return node;
}
function notify(message: Copy = "", failure = false) {
  setCopy(notice, message);
  notice.classList.toggle("error", failure);
}
function message(error: unknown): Copy {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!raw || raw.length > 250 || raw.includes("avf1.") || /[\w-]{45,}/.test(raw)) return tr("failure");
  const known = recognizedMessage(raw);
  if (known) return tr(known);
  if (/revision|stale.settings|policy.conflict/i.test(raw)) return tr("revision");
  if (/forbidden|owner.only/i.test(raw)) return tr("forbidden");
  if (/epoch_mismatch/.test(raw)) return tr("epoch");
  const ko = displayError(raw, "ko"), en = displayError(raw, "en");
  if (ko !== en) return () => language() === "en" ? en : ko;
  return () => text(tr("failure")) + (/^[a-z_]{2,40}$/.test(raw) ? " (" + raw + ")" : "");
}
function ended(error: unknown) {
  return error instanceof Error && ["sessionEnded","unavailable","mismatch","timedOut","badResponse"].includes(recognizedMessage(error.message) ?? "");
}
function fieldLabel(label: Copy, input: HTMLElement, hint: Copy = "") {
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
  return !value || !Number.isFinite(t.getTime()) ? tr("unknownDate") : () => t.toLocaleString(locale(), { dateStyle: "short", timeStyle: "medium" });
}
const role = (value: string) => value === "owner" ? tr("owner") : tr("member");
const short = (str: string) => str.length > 20 ? str.slice(0, 8) + "…" + str.slice(-6) : str;
const name = (d: Device) => d.settings.name || (d.role === "owner" ? tr("ownerDevice") : tr("memberDevice"));
const ownerName = (d: Device) => d.settings.ownerName?.trim() || tr("unassigned");
const recent = (d: Device) => d.lastSeen > 0 && d.lastSeen * 1000 >= Date.now() - 90_000;
function chip(d: Device) {
  if (!d.active) return el("span", "chip", tr("revoked"));
  if (!d.lastSeen) return el("span", "chip", tr("neverSeen"));
  if (!recent(d)) return el("span", "chip warn", tr("stale"));
  if (d.status?.phase === "error") return el("span", "chip bad", tr("syncError"));
  if (d.status?.phase === "paused") return el("span", "chip warn", tr("paused"));
  return el("span", "chip ok", d.status?.phase === "syncing" ? tr("syncing") : tr("online"));
}
function setToolbar() {
  toolbar.replaceChildren(languageSelect());
  if (snapshot) toolbar.append(el("span", "role", role(snapshot.role)), button(tr("disconnect"), () => disconnect(), ""));
}
function disconnect(text: Copy = "") {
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
  formArea.append(el("h1", "", safe ? tr("connectHeading") : tr("localHeading")),
    el("p", "", safe ? tr("connectHelp")
      : tr("localHelp")));
  if (safe) {
    const form = el("form");
    form.autocomplete = "off";
    const code = input("", "password");
    code.placeholder = "avf1.…"; code.dataset.testid = "invite";
    code.spellcheck = false;
    code.required = true;
    code.maxLength = 32000;
    const submit = el("button", "btn primary", tr("connect"));
    submit.type = "submit"; submit.dataset.testid = "connect";
    form.append(fieldLabel(tr("invite"), code), submit);
    form.addEventListener("submit", ev => { ev.preventDefault(); const value = code.value.trim(); code.value = ""; void login(value, submit); });
    formArea.append(form);
  } else {
    const hint = el("p", "meta"); hint.append(el("code", "", "dist/web/admin.html")); formArea.append(hint);
  }
  diagram.append(el("h2", "", tr("route")));
  for (const [icon, label] of [["browser",tr("browser")],["server",tr("server")],["device",tr("approvedDevice")]] as const) {
    const row = el("div", "route"), glyph = el("span", "glyph " + icon);
    glyph.setAttribute("aria-hidden", "true");
    row.append(glyph, el("span", "", label)); diagram.append(row);
    if (icon !== "device") diagram.append(el("div", "wire"));
  }
  diagram.append(el("p", "", tr("sessionHelp")));
  wrap.append(formArea, diagram); view.append(wrap);
}
async function login(invitation: string, submit?: HTMLButtonElement) {
  if (busy || !trustedOrigin()) return;
  busy = true;
  const current = ++generation;
  const action = submit ?? view.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (action) { action.disabled = true; setCopy(action, tr("connecting")); }
  notify(tr("waiting"));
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
  if (!result || !Array.isArray(result.devices) || typeof result.vault !== "string") throw Error(text(tr("invalidSnapshot")));
  snapshot = result;
  if (!result.devices.some(d => d.device === selected)) selected = result.devices.find(d => d.device === result.device)?.device ?? result.devices[0]?.device ?? "";
  refreshed = Date.now();
  render();
}
async function refresh(visible = true) {
  if (!session || busy || refreshing || indicator.open) return;
  const current = generation;
  refreshing = true;
  if (visible) notify(tr("checking"));
  try {
    await load(current);
    if (current === generation && visible) notify(tr("refreshed"));
  } catch (error) {
    if (current === generation) {
      if (ended(error)) disconnect();
      notify(message(error), true);
    }
  } finally { if (current === generation) refreshing = false; }
}
function card(title: Copy) {
  const outer = el("section", "card"), header = el("div", "card-head"), body = el("div", "card-body");
  header.append(el("h2", "", title)); outer.append(header, body);
  return { outer, header, body };
}
function facts(items: [Copy, Copy, boolean?][]) {
  const list = el("dl", "definition");
  for (const [label, value, code] of items) list.append(el("dt", "", label), el("dd", code ? "tech" : "", value));
  return list;
}
function metric(label: Copy, count: number) {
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
  titles.append(el("h1", "", tr("dashboard")), sub);
  actions.append(button(tr("refresh"), () => void refresh()));
  if (current.role === "owner") actions.append(button(tr("approveDevice"), approval, "btn primary"));
  head.append(titles, actions);
  const nav = el("nav", "tabs");
  setCopy(nav, tr("navigation"), "aria-label");
  for (const [value, label] of [["devices",tr("devices")],["access",tr("access")],["diagnostics",tr("diagnostics")]] as const) {
    const item = button(label, () => { tab = value; render(); }, "tab");
    item.setAttribute("aria-pressed", String(value === tab)); nav.append(item);
  }
  view.append(head, nav);
  if (tab === "diagnostics") {
    const report = diagnosticReport(current);
    const c = report.counts;
    const summary = card(tr("healthSummary")), help = card(tr("followUp"));
    summary.body.append(facts([
      [tr("recent"), c.recentlySeen + " / " + c.activeDevices], [tr("notReported"),c.awaitingReport],
      [tr("staleReports"),c.outdatedReport], [tr("syncing"),c.syncing], [tr("paused"),c.paused], [tr("error"),c.errors],
      [tr("pending"),c.pendingChanges], [tr("heldChanges"),c.heldChanges], [tr("conflicts"),c.conflicts], [tr("pendingSettings"),c.awaitingSettings],
    ]));
    const steps = el("ul","diagnostic-steps");
    if (c.errors || c.awaitingReport || c.outdatedReport) steps.append(el("li","",tr("checkClient")));
    if (c.paused || c.awaitingSettings) steps.append(el("li","",tr("checkMode")));
    if (c.pendingChanges || c.heldChanges) steps.append(el("li","",tr("checkQueue")));
    if (c.conflicts) steps.append(el("li","",tr("checkConflicts")));
    if (!steps.childElementCount) steps.append(el("li","",tr("checkRoundTrip")));
    help.body.append(steps, el("p","hint",tr("safeReportHelp")), button(tr("downloadReport"),() => {
      const data = new Blob([JSON.stringify(diagnosticReport(current), null, 2) + "\n"], {type:"application/json"});
      const link = el("a"), url = URL.createObjectURL(data);
      link.href = url; link.download = "avf-sync-diagnostics.json"; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }));
    const layout = el("div","workspace"); layout.append(summary.outer,help.outer); view.append(layout); return;
  }
  if (tab === "access") {
    const layout = el("div", "workspace"), connection = card(tr("connection")), rights = card(tr("vaultRole"));
    connection.body.append(facts([[tr("remoteVault"),current.vault],[tr("transport"),current.address.startsWith("/") ? "WebRTC Direct" : "HTTP(S)"],
      [tr("address"),current.address,true],[tr("serverKey"),current.serverKey,true],[tr("connectedDevice"),current.device,true]]));
    rights.body.append(facts([[tr("currentRole"),role(current.role)],[tr("retention"),tr("indefinite")],[tr("lastViewed"),date(refreshed)]]));
    if (current.role === "owner") {
      const line = el("div", "line"), info = el("div");
      info.append(el("h3", "", tr("vaultKey")), el("p", "", tr("rotationHelp")));
      line.append(info, button(tr("rotateVault"), () => confirmAction("rotate"), "btn")); rights.body.append(line);
    }
    layout.append(connection.outer, rights.outer); view.append(layout); return;
  }
  const active = current.devices.filter(d => d.active);
  const metrics = el("div", "metrics");
  metrics.append(metric(tr("active"), active.length), metric(tr("recent"), active.filter(recent).length),
    metric(tr("pendingMetric"), active.reduce((n,d) => n + (d.status?.pending ?? 0),0)),
    metric(tr("pendingSettings"), active.filter(d => d.appliedRevision !== d.revision).length));
  const layout = el("div", "workspace"), roster = card(tr("roster"));
  const viewedAt = new Date(refreshed);
  roster.header.append(el("small", "", tr("seenAt", () => viewedAt.toLocaleTimeString(locale(), {hour:"2-digit",minute:"2-digit"}))));
  roster.body.className = "rows";
  if (!current.devices.length) roster.body.append(el("p", "empty", tr("emptyRoster")));
  for (const device of current.devices) {
    const row = button("", () => {
      selected = device.device; render();
      if (window.matchMedia("(max-width:680px)").matches) document.getElementById("detail")?.scrollIntoView({block:"start"});
    }, "device-row");
    row.setAttribute("aria-pressed", String(device.device === selected));
    row.dataset.device = device.device; row.dataset.testid = "device-row";
    const identity = el("span", "device-main");
    const owner = el("span", "device-owner", tr("deviceOwnedBy", ownerName(device)));
    setCopy(owner, ownerName(device), "title");
    identity.append(el("strong", "", name(device)), owner, el("small", "", tr("deviceRole", role(device.role), short(device.device))));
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
  if (d.active && (current.role === "owner" || current.device === d.device)) commands.append(button(tr("editDevice"), () => configure(d),"btn primary"));
  if (d.active && current.role === "owner" && d.role === "member") commands.append(button(tr("revokeDevice"), () => confirmAction("revoke",d),"btn danger"));
  if (commands.childElementCount) entry.body.append(commands);
  const phase = {ready:tr("ready"),syncing:tr("syncing"),paused:tr("paused"),error:tr("error")};
  entry.body.append(facts([[tr("deviceOwner"),ownerName(d)],[tr("vaultRole"),role(d.role)],[tr("syncStatus"),reported ? phase[reported.phase] : tr("notReported")],[tr("lastSeen"),d.lastSeen ? date(d.lastSeen * 1000) : tr("unknownDate")],
    [tr("lastSuccess"),date(reported?.lastSuccess ?? "")],[tr("lastError"),reported?.error ? message(reported.error) : tr("noError")],
    [tr("pending"),reported?.pending ?? tr("notReported")],[tr("cursor"),reported?.cursor ?? tr("notReported")],
    [tr("conflictsHeld"), reported ? reported.conflicts + " / " + reported.held : tr("notReported")]]));
  entry.body.append(facts([[tr("mode"),modeLabel(d.settings)],
    [tr("fileTypes"), () => (d.settings.fileTypes ?? kinds).map(k => text(tr(k))).join(", ")],
    [tr("included"),d.settings.includeFolders.join(", ") || tr("all")],
    [tr("excluded"),d.settings.excludeFolders.join(", ") || tr("noExclusions")],
    [tr("revisionLabel"), tr("versionNumbers", d.revision, d.appliedRevision)], [tr("deviceKey"),d.device,true]]));
  return entry.outer;
}
function modeLabel(settings: DeviceSettings) {
  return settings.mode === "paused" ? tr("paused") : settings.mode === "interval" ? tr("everySeconds", settings.intervalSeconds) : tr("instant");
}

type Mutation = { action: string; args: Record<string, unknown> };
function dialog(title: Copy, description: Copy) {
  const form = el("form","dialog-form"), h = el("h2","",title), status = el("div","message error");
  h.id = "dialog-title"; status.setAttribute("role","alert");
  indicator.setAttribute("aria-labelledby", h.id); indicator.replaceChildren(form);
  const header = el("div", "dialog-heading");
  header.append(h, languageSelect(true)); form.append(header, el("p","",description));
  return {
    form,
    show(label: Copy, change: () => Mutation, success: Copy, danger = false) {
      const actions = el("div","dialog-actions"), cancel = button(tr("cancel"),() => indicator.close()),
        submit = el("button",danger ? "btn solid-danger" : "btn primary",label);
      submit.type = "submit"; submit.dataset.testid = "confirm-action"; actions.append(cancel,submit); form.append(status,actions);
      form.addEventListener("submit", async ev => {
        ev.preventDefault();
        if (!session || busy) return;
        const current = generation;
        try {
          const m = change();
          busy = true; submit.disabled = true; cancel.disabled = true; setCopy(status, "");
          await session.call(m.action,m.args);
          if (current !== generation) return;
          indicator.close(); notify(success);
          try { await load(current); }
          catch (e) { if (current === generation) { const problem = message(e); notify(() => text(success) + " " + text(problem), true); } }
        } catch (e) {
          if (current === generation) {
            if (ended(e)) { disconnect(); notify(message(e), true); }
            else setCopy(status, message(e));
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
  const d = dialog(tr("approveDevice"), tr("approveHelp"));
  const card = textArea(); card.required = true; card.maxLength = 16000; card.classList.add("credential"); card.dataset.testid = "device-card";
  d.form.append(fieldLabel(tr("deviceCard"), card));
  d.show(tr("approve"), () => ({ action:"approve", args:{ card:card.value.trim() } }), tr("approved"));
}
function confirmAction(action: "rotate" | "revoke", device?: Device) {
  const revoke = action === "revoke";
  const d = dialog(revoke ? tr("confirmRevoke") : tr("confirmRotate"),
    revoke ? tr("revokeHelp")
      : tr("confirmRotateHelp"));
  if (device) d.form.append(facts([[tr("target"),name(device)],[tr("deviceOwner"),ownerName(device)],[tr("deviceKey"),device.device,true]]));
  d.show(revoke ? tr("revokeRotate") : tr("rotate"), () => ({ action, args:device ? {target:device.device} : {} }),
    revoke ? tr("didRevoke") : tr("didRotate"), true);
}
function configure(device: Device) {
  const settings = device.settings, d = dialog(tr("editDevice"), tr("configHelp"));
  const label = input(settings.name); label.maxLength = 80; label.dataset.testid = "device-name";
  const owner = input(settings.ownerName ?? ""); owner.maxLength = 80; owner.dataset.testid = "device-owner";
  const mode = el("select","field"), interval = input(String(settings.intervalSeconds),"number");
  interval.min = "5"; interval.max = "86400"; interval.step = "1"; interval.required = true;
  for (const [value,title] of [["instant",tr("instant")],["interval",tr("intervalMode")],["paused",tr("paused")]] as const) {
    const item = el("option","",title); item.value = value; mode.append(item);
  }
  mode.value = settings.mode; mode.dataset.testid = "sync-mode"; interval.dataset.testid = "sync-interval";
  const frequency = fieldLabel(tr("seconds"),interval);
  const toggle = () => { frequency.hidden = mode.value !== "interval"; interval.disabled = frequency.hidden; };
  mode.onchange = toggle; toggle();
  const grid = el("div","form-grid"); grid.append(fieldLabel(tr("mode"),mode),frequency);
  const include = textArea(settings.includeFolders.join("\n")), exclude = textArea(settings.excludeFolders.join("\n"));
  include.dataset.testid = "include-folders"; exclude.dataset.testid = "exclude-folders";
  const split = (value: string) => {
    const list = [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    if (list.length > 64 || list.some(p => p.startsWith("/") || p.includes("\\") || p.split("/").some(s => !s || s.startsWith(".")))) {
      throw Error(text(tr("invalidFolders")));
    }
    return list;
  };
  const identity = el("div", "form-grid"); identity.append(fieldLabel(tr("deviceName"), label), fieldLabel(tr("ownerName"), owner));
  const group = el("fieldset", "file-types");
  group.append(el("legend","",tr("fileTypes")));
  const boxes = kinds.map(kind => {
    const line = el("label"), box = el("input");
    box.type = "checkbox"; box.checked = !settings.fileTypes || settings.fileTypes.includes(kind);
    box.dataset.testid = "type-" + kind; box.disabled = !device.status?.fileTypesSupported;
    line.append(box, el("span","",tr(kind))); group.append(line);
    return {kind,box};
  });
  if (!device.status?.fileTypesSupported) group.append(el("small","",tr("waitForTypes")));
  d.form.append(identity, grid, group, fieldLabel(tr("included"),include,tr("includeHelp")),
    fieldLabel(tr("excluded"),exclude,tr("excludeHelp")));
  d.show(tr("save"), () => {
    const selected = boxes.filter(({box}) => box.checked).map(({kind}) => kind);
    if (!selected.length) throw Error(text(tr("pickOneType")));
    return {action:"configure", args:{target:device.device, expectedRevision:device.revision,
    settings:{name:label.value.trim(), ownerName:owner.value.trim(), mode:mode.value, intervalSeconds:mode.value === "interval" ? Number(interval.value) : settings.intervalSeconds,
      includeFolders:split(include.value), excludeFolders:split(exclude.value),
      ...(device.status?.fileTypesSupported ? {fileTypes:selected} : {})}}};
  }, tr("saved"));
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
document.addEventListener("invalid", event => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) localizeValidation(target);
}, true);
document.addEventListener("input", event => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) target.setCustomValidity("");
});
window.setInterval(() => { if (!document.hidden) void refresh(false); }, 30_000);
showLogin();
updateLanguage();
if (fragment && trustedOrigin()) void login(fragment);
fragment = "";
