import { cipherEpoch, keyEpoch, open, randomId, seal, validateKeyUpgrade } from "./crypto";
import type { Remote, WireChange, WireEvent } from "./client";
import { conflictPath, pathKey, safeNotePath } from "./paths";

export interface VaultIO {
  list(): Promise<string[]>;
  // An unavailable path remains on disk. Missing paths are available so deletions propagate.
  available?(path: string): boolean | Promise<boolean>;
  read(path: string): Promise<string | null>;
  // If specified, compare expected with current contents before changing the Vault.
  write(path: string, body: string, expected?: string | null): Promise<void>;
  remove(path: string, expected?: string | null): Promise<void>;
  // Binary adapters must finish uploading authenticated chunks before publishing their manifest.
  prepare?(path: string, body: string): Promise<void>;
}

interface Note { path: string; body: string | null }
interface LiveNote { path: string; body: string; base: number; deferredRename?: boolean }
interface Head extends Note { version: number; first: number }
interface Pending extends Note {
  fileId: string;
  changeId: string;
  base: number;
  after?: string;
  // Once transmitted the same change ID must always carry the very same ciphertext.
  cipher?: string;
}
interface DiskEdit { path: string; from: string | null; to: string | null }
interface Journal { target: Record<string, LiveNote>; edits: DiskEdit[] }
export interface EngineState {
  schema: 1;
  vault: string;
  device: string;
  cursor: number;
  heads: Record<string, Head>;
  local: Record<string, LiveNote>;
  pending: Pending[];
  conflicts: string[];
  journal?: Journal;
}
export interface StateStore {
  load(): Promise<EngineState | null>;
  save(state: EngineState): Promise<void>;
}
interface Content extends Note {
  vault: string;
  device: string;
  changeId: string;
  fileId: string;
  base: number;
}

export class SyncEngine {
  private state!: EngineState;
  private chain: Promise<unknown> = Promise.resolve();
  private reloadRequired = false;

  constructor(private io: VaultIO, private store: StateStore, private remote: Remote, private vaultKey: string) {}

  private run<T>(job: () => Promise<T>): Promise<T> {
    const next = this.chain.then(async () => {
      if (this.reloadRequired) {
        // The failed transaction may have aborted or already committed. Read the durable state
        // before replaying any journal, then pick up local events missed during the failure.
        await this.initialize();
        this.reloadRequired = false;
      }
      return job();
    });
    this.chain = next.catch(() => {});
    return next;
  }

  private async save() {
    try { await this.store.save(this.state); }
    catch (error) { this.reloadRequired = true; throw error; }
  }
  private available(path: string) { return this.io.available?.(path) ?? true; }
  status() { return { pending: this.state?.pending.length ?? 0, cursor: this.state?.cursor ?? 0, conflicts: [...(this.state?.conflicts ?? [])] }; }
  noteState(path: string): "pending" | "complete" | "baseline" {
    if (!this.state || this.reloadRequired) return "pending";
    const local = this.byPath(path);
    if (this.state.pending.some(p => p.path === path || p.fileId === local?.[0]) ||
        this.state.journal?.edits.some(e => e.path === path) || !local) return "pending";
    const head = this.state.heads[local[0]];
    if (!head) return "baseline";
    return head.version === local[1].base && head.body === local[1].body ? "complete" : "pending";
  }
  private notice(path: string) {
    if (!this.state.conflicts.includes(path)) this.state.conflicts = [...this.state.conflicts.slice(-99), path];
  }

  start() { return this.run(() => this.initialize()); }
  setKeyMaterial(material: string) {
    return this.run(async () => { this.vaultKey = validateKeyUpgrade(this.vaultKey, material); });
  }

  private async initialize() {
    const existing = await this.store.load();
    if (existing) {
      if (existing.schema !== 1 || existing.vault !== this.remote.vault || existing.device !== this.remote.device) {
        throw new Error("Client state belongs to a different device or Vault");
      }
      this.state = existing;
      await this.applyJournal();
      await this.scan();
      await this.materialize();
      return;
    }
    this.state = { schema: 1, vault: this.remote.vault, device: this.remote.device, cursor: 0, local: {},
      heads: {}, pending: [], conflicts: [] };
    for (const path of (await this.io.list()).filter(safeNotePath)) {
      if (!await this.available(path)) continue;
      const body = await this.io.read(path);
      if (body !== null) this.state.local[randomId()] = { path, body, base: 0 };
    }
    await this.save();
  }

  private byPath(path: string) {
    return Object.entries(this.state.local).find(([, note]) => note.path === path);
  }

  private queue(fileId: string, base: number, note: Note) {
    const last = this.state.pending.filter(p => p.fileId === fileId).pop();
    if (last && !last.cipher) {
      last.path = note.path;
      last.body = note.body;
      return;
    }
    this.state.pending.push({ fileId, base, ...note, changeId: randomId(), after: last?.changeId });
  }

  private capture(path: string, body: string | null, oldPath?: string) {
    const old = this.byPath(oldPath ?? path) ?? this.byPath(path);
    if (!old && body === null) return false;
    if (old && old[1].path === path && old[1].body === body && !old[1].deferredRename) return false;
    const fileId = old?.[0] ?? randomId();
    const base = old?.[1].base ?? 0;
    this.queue(fileId, base, { path, body });
    if (body === null) delete this.state.local[fileId];
    else this.state.local[fileId] = { path, body, base };
    return true;
  }

  observe(path: string, oldPath?: string) {
    return this.run(async () => {
      await this.applyJournal();
      let changed = false;
      if (safeNotePath(path)) {
        const source = oldPath && safeNotePath(oldPath) ? oldPath : undefined;
        if (!await this.available(path)) {
          const prior = source && this.byPath(source);
          if (prior && prior[1].path !== path) {
            this.state.local[prior[0]] = { ...prior[1], path, deferredRename: true };
            await this.save();
          }
          return;
        }
        const current = await this.io.read(path);
        // Another queued rename may already have moved this destination. Carry its file ID
        // through the observed rename chain; the subsequent event or scan reads the final file.
        const body = current ?? (source ? this.byPath(source)?.[1].body : undefined) ?? null;
        changed = this.capture(path, body, source);
      } else if (oldPath && safeNotePath(oldPath)) {
        changed = this.capture(oldPath, null);
      }
      if (changed) await this.save();
    });
  }

  private async scan() {
    const paths = new Set((await this.io.list()).filter(safeNotePath));
    let missing = Object.entries(this.state.local).filter(([, note]) => !paths.has(note.path));
    if (missing.length && this.io.available) {
      // A partially replayed rename may already have removed its source while
      // an oversized destination defers the second write. This is not a local deletion.
      const held = await this.holdUnavailable(this.targets());
      missing = missing.filter(([, note]) => !held.has(pathKey(note.path)));
    }
    const added = new Map<string, string>();
    const byPath = new Map(Object.values(this.state.local).map(note => [note.path, note]));
    let changed = false;
    for (const path of paths) {
      if (!await this.available(path)) continue;
      const body = await this.io.read(path);
      const old = byPath.get(path);
      if (!old && body !== null) added.set(path, body);
      else if (old && (old.body !== body || old.deferredRename)) changed = this.capture(path, body) || changed;
    }
    // Pair an offline rename only when its matching contents uniquely identify both sides.
    for (const [, old] of missing) {
      const matches = [...added].filter(([, value]) => value === old.body);
      if (matches.length === 1 && missing.filter(([, item]) => item.body === old.body).length === 1) {
        const [path, body] = matches[0];
        changed = this.capture(path, body, old.path) || changed;
        added.delete(path);
      } else changed = this.capture(old.path, null) || changed;
    }
    for (const [path, body] of added) changed = this.capture(path, body) || changed;
    if (changed) await this.save();
  }

  reconcile() { return this.run(async () => { await this.applyJournal(); await this.scan(); }); }

  private async packet(p: Pending): Promise<WireChange> {
    const { fileId, changeId, base, path, body } = p;
    if (!p.cipher) {
      p.cipher = await seal(this.vaultKey, "avf-note-v1", {
        vault: this.remote.vault, device: this.remote.device, fileId, changeId, base, path, body,
      } satisfies Content);
      await this.save();
    }
    return { fileId, changeId, base, cipher: p.cipher, epoch: cipherEpoch(p.cipher) };
  }

  private async accept(event: WireEvent) {
    const note = await open<Content>(this.vaultKey, "avf-note-v1", event.cipher);
    if (cipherEpoch(event.cipher) !== (event.epoch ?? 1) ||
        note.vault !== this.remote.vault || note.device !== event.device || note.fileId !== event.fileId ||
        note.changeId !== event.changeId || note.base !== event.base || !safeNotePath(note.path) ||
        !(note.body === null || typeof note.body === "string") ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(note.fileId) || Object.hasOwn(Object.prototype, note.fileId) ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(note.changeId) || !Number.isSafeInteger(event.version) || event.version < 0) {
      throw new Error("Invalid encrypted change or mismatched event metadata");
    }
    let fileId = event.fileId;
    let version = event.version;
    let path = note.path.normalize("NFC");
    if (event.conflict) {
      fileId = "c_" + event.changeId;
      version = 0;
      path = conflictPath(path, event.changeId);
      this.notice(note.body === null ? note.path + " (concurrent deletion)" : path);
    }
    this.state.heads[fileId] = { path, body: note.body, version, first: this.state.heads[fileId]?.first ?? event.seq };
    if (event.device === this.remote.device) {
      this.state.pending = this.state.pending.filter(p => p.changeId !== event.changeId);
      for (const p of this.state.pending.filter(item => item.after === event.changeId)) {
        p.after = undefined;
        p.fileId = fileId;
        p.base = version;
        if (event.conflict) p.path = conflictPath(p.path, event.changeId);
      }
    }
    this.state.cursor = event.seq;
  }

  private async pull() {
    for (;;) {
      const events = await this.remote.pull(this.state.cursor);
      if (!Array.isArray(events)) throw new Error("Invalid event page");
      if (!events.length) break;
      for (const event of events) {
        if (!Number.isSafeInteger(event.seq) || event.seq <= this.state.cursor) throw new Error("Invalid event sequence");
        await this.accept(event);
      }
      await this.save();
    }
  }

  sync() {
    return this.run(async () => {
      await this.applyJournal();
      const epoch = keyEpoch(this.vaultKey);
      if (this.remote.epoch && await this.remote.epoch() !== epoch) throw new Error("epoch_mismatch");
      if (this.state.pending.some(p => p.cipher && cipherEpoch(p.cipher) !== epoch)) {
        // A lost response can straddle rotation. Consume committed events before changing
        // any attempted packet. The server has already closed the prior epoch to new writes.
        await this.pull();
        for (const p of this.state.pending) {
          if (p.cipher && cipherEpoch(p.cipher) !== epoch) delete p.cipher;
        }
        await this.save();
      }
      for (;;) {
        const ready: Pending[] = [];
        for (const p of this.state.pending) {
          if (p.after || !await this.available(p.path)) continue;
          const observed = this.state.local[p.fileId]?.path;
          if (observed && observed !== p.path && !await this.available(observed)) continue;
          ready.push(p);
        }
        for (const p of ready) {
          if (p.body !== null) await this.io.prepare?.(p.path, p.body);
          await this.remote.push(await this.packet(p));
        }
        await this.pull();
        if (ready.some(p => this.state.pending.some(other => other.changeId === p.changeId))) {
          throw new Error("Acknowledged change missing from server history");
        }
        if (!this.state.pending.length || !ready.length) break;
      }
      await this.materialize();
      await this.remote.ack(this.state.cursor);
    });
  }

  private targets() {
    const entries = new Map<string, Head>(Object.entries(this.state.heads));
    // Baseline files on a first install are preserved and remain local until edited.
    for (const [id, local] of Object.entries(this.state.local)) {
      if (!entries.has(id)) entries.set(id, { ...local, version: 0, first: Number.MAX_SAFE_INTEGER });
    }
    for (const p of this.state.pending) {
      entries.set(p.fileId, { path: p.path, body: p.body, version: p.base, first: entries.get(p.fileId)?.first ?? Number.MAX_SAFE_INTEGER });
    }
    const living = [...entries].filter(([, h]) => h.body !== null).sort(([a, x], [b, y]) =>
      x.first - y.first || (a < b ? -1 : a > b ? 1 : 0));
    const requested = new Set(living.map(([, h]) => pathKey(h.path)));
    const used = new Set<string>();
    const target: Record<string, LiveNote> = {};
    for (const [id, head] of living) {
      let path = head.path;
      if (used.has(pathKey(path))) {
        let n = 0;
        do { path = conflictPath(head.path, id, n++); } while (requested.has(pathKey(path)) || used.has(pathKey(path)));
        this.notice(path);
      }
      used.add(pathKey(path));
      target[id] = { path, body: head.body!, base: head.version };
    }
    return target;
  }

  // Keep the last applied state for a blocked path and for any rename or path
  // exchange connected to it. Otherwise half a rename could delete the source.
  private async holdUnavailable(target: Record<string, LiveNote>) {
    const held = new Set<string>();
    if (!this.io.available) return held;
    const paths = new Map<string, Set<string>>();
    const links = new Map<string, Set<string>>();
    for (const id of new Set([...Object.keys(this.state.local), ...Object.keys(target)])) {
      const names = new Set<string>();
      for (const note of [this.state.local[id], target[id]]) {
        if (!note || names.has(note.path)) continue;
        names.add(note.path);
        const key = pathKey(note.path);
        const occupants = paths.get(key) ?? new Set();
        occupants.add(id);
        paths.set(key, occupants);
        if (!await this.available(note.path)) held.add(key);
      }
      links.set(id, names);
    }
    for (const key of held) {
      for (const id of paths.get(key) ?? []) {
        for (const name of links.get(id)!) held.add(pathKey(name));
        if (this.state.local[id]) target[id] = this.state.local[id];
        else delete target[id];
      }
    }
    return held;
  }

  private async materialize() {
    const target = this.targets();
    const unchanged = () => Object.keys(target).length === Object.keys(this.state.local).length && Object.entries(target).every(([id, n]) => {
      const prior = this.state.local[id];
      return prior && n.base === prior.base && n.path === prior.path && n.body === prior.body;
    });
    if (unchanged()) return;
    await this.holdUnavailable(target);
    if (unchanged()) return;
    const before = new Map(Object.values(this.state.local).map(n => [n.path, n.body]));
    const after = new Map(Object.values(target).map(n => [n.path, n.body]));
    const edits: DiskEdit[] = [];
    // Remove obsolete spellings first so a case-only rename works on Windows.
    for (const [path, body] of before) if (!after.has(path)) edits.push({ path, from: body, to: null });
    for (const [path, body] of after) {
      if (before.get(path) !== body) edits.push({ path, from: before.get(path) ?? null, to: body });
    }
    this.state.journal = { target, edits };
    await this.save();
    await this.applyJournal();
  }

  private async applyJournal() {
    const journal = this.state.journal;
    if (!journal) return;
    const deferBlocked = async (path?: string) => {
      const held = await this.holdUnavailable(journal.target);
      if (path) held.add(pathKey(path));
      if (!held.size) return;
      journal.edits = journal.edits.filter(edit => !held.has(pathKey(edit.path)));
      await this.save();
    };
    await deferBlocked();
    while (journal.edits.length) {
      const edit = journal.edits[0];
      if (!await this.available(edit.path)) { await deferBlocked(edit.path); continue; }
      const current = await this.io.read(edit.path);
      if (current !== edit.to) {
        if (current !== edit.from) {
          // Preserve edits made after the scan (including during a partial application).
          const old = this.byPath(edit.path);
          if (current === null && old) this.queue(old[0], old[1].base, { path: edit.path, body: null });
          if (current !== null) {
            const id = randomId();
            const path = conflictPath(edit.path, id);
            this.queue(id, 0, { path, body: current });
            this.notice(path);
          }
          edit.from = current;
          await this.save();
        }
        if (edit.to === null) await this.io.remove(edit.path, current);
        else await this.io.write(edit.path, edit.to, current);
      }
      journal.edits.shift();
      await this.save();
    }
    this.state.local = journal.target;
    delete this.state.journal;
    await this.save();
  }
}
