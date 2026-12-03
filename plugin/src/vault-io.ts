import { App, TFile, TFolder, normalizePath } from "obsidian";
import type { VaultIO } from "./core/engine";
import { pathKey, safeNotePath } from "./core/paths";
import { maximumAttachmentBytes, type AttachmentStore } from "./blobs/store";
import { folderFilter, type FleetSettings } from "./fleet";

// A 4 MiB compact JWE can contain just under 3 MiB of encoded JSON.
// Reserve space for authenticated metadata and the escaped portable path.
const markdownBodyLimit = 3 * 1024 * 1024 - 24 * 1024;
const utf8 = new TextEncoder();

export class ObsidianFiles implements VaultIO {
  private markdownSizes = new WeakMap<TFile, { mtime: number; size: number; fits: boolean }>();
  private heldNames = new Map<string, string>();
  private selected = (_path: string) => true;
  constructor(private app: App, private blobs: AttachmentStore) {}
  setFolders(settings: FleetSettings) { this.selected = folderFilter(settings); }

  includedNote(file: TFile) {
    if (!this.includes(file.path) || !this.selected(file.path) || file.stat.size > this.sizeLimit(file)) return false;
    const cached = this.markdownSizes.get(file);
    return !cached || cached.mtime !== file.stat.mtime || cached.size !== file.stat.size || cached.fits;
  }

  includes(path: string): boolean {
    const config = this.app.vault.configDir.toLowerCase();
    return safeNotePath(path) && path.toLowerCase() !== config && !path.toLowerCase().startsWith(config + "/");
  }

  private assertPath(path: string) {
    if (!this.includes(path) || normalizePath(path) !== path || path.includes("\\") || path.startsWith("/")) {
      throw Error("Vault 내부의 일반 파일 경로만 사용할 수 있습니다.");
    }
  }

  private sizeLimit(file: TFile) { return /\.md$/i.test(file.path) ? markdownBodyLimit : maximumAttachmentBytes; }

  skippedPaths() {
    return this.app.vault.getFiles().filter(file => {
      if (!this.includes(file.path)) return false;
      const info = this.markdownSizes.get(file);
      return file.stat.size > this.sizeLimit(file) ||
        (info?.mtime === file.stat.mtime && info.size === file.stat.size && !info.fits);
    }).map(file => file.path).sort();
  }

  async available(path: string) {
    if (!this.includes(path) || !this.selected(path)) return false;
    const key = pathKey(path);
    const alias = this.heldNames.get(key);
    const file = this.app.vault.getAbstractFileByPath(path) ??
      (alias && alias !== path ? this.app.vault.getAbstractFileByPath(alias) : null);
    if (!(file instanceof TFile)) { this.heldNames.delete(key); return true; }
    const fits = await this.fits(file);
    if (fits) this.heldNames.delete(key);
    else this.heldNames.set(key, file.path);
    return fits;
  }

  private async fits(file: TFile) {
    const { size, mtime } = file.stat;
    if (size > this.sizeLimit(file)) return false;
    if (!/\.md$/i.test(file.path) || size * 6 + 2 <= markdownBodyLimit) return true;
    const cached = this.markdownSizes.get(file);
    if (cached && cached.size === size && cached.mtime === mtime) return cached.fits;
    const text = await this.app.vault.read(file);
    const fits = utf8.encode(JSON.stringify(text)).length <= markdownBodyLimit;
    this.markdownSizes.set(file, { size, mtime, fits });
    return fits;
  }

  async list() {
    return this.app.vault.getFiles().map(file => file.path).filter(path => this.includes(path));
  }

  async read(path: string): Promise<string | null> {
    this.assertPath(path);
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFolder) throw Error("같은 이름의 폴더가 있습니다.");
    if (!(file instanceof TFile)) return null;
    if (!await this.available(path)) throw Error("크기 제한으로 파일을 보류합니다.");
    return /\.md$/i.test(path) ? this.app.vault.read(file) : this.blobs.stage(path, await this.app.vault.readBinary(file));
  }

  async prepare(path: string, body: string) {
    if (!/\.md$/i.test(path)) await this.blobs.prepare(body);
  }

  async write(path: string, body: string, expected?: string | null) {
    this.assertPath(path);
    const vault = this.app.vault;
    const binary = /\.md$/i.test(path) ? undefined : await this.blobs.restore(path, body);
    const file = vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      if (!await this.available(path)) throw Error("크기 제한으로 파일을 보류합니다.");
      if (binary) {
        const stamp = file.stat.mtime;
        if ((expected !== undefined && await this.read(path) !== expected) || stamp !== file.stat.mtime) {
          throw Error("첨부 반영 중 편집을 발견했습니다.");
        }
        await vault.modifyBinary(file, binary);
        return;
      }
      await vault.process(file, current => {
        if (expected !== undefined && current !== expected) throw Error("반영 중 편집을 발견했습니다. 다시 확인합니다.");
        return body;
      });
      return;
    }
    if (file || (expected !== undefined && expected !== null)) throw Error("반영 중 파일 또는 폴더가 변경되었습니다.");
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (!vault.getAbstractFileByPath(parent)) await vault.createFolder(parent);
    }
    if (binary) await vault.createBinary(path, binary);
    else await vault.create(path, body);
  }

  async remove(path: string, expected?: string | null) {
    this.assertPath(path);
    const vault = this.app.vault;
    const file = vault.getAbstractFileByPath(path);
    if (!file) return;
    if (!await this.available(path)) throw Error("크기 제한으로 파일을 보류합니다.");
    if (!(file instanceof TFile) || (expected !== undefined && await this.read(path) !== expected)) {
      throw Error("삭제 전에 변경된 파일을 발견했습니다.");
    }
    await vault.trash(file, false);
  }
}
