import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const options = parseArgs({ options: Object.fromEntries(["binary", "out", "go", "modcache"].map(key => [key, { type: "string" }])) }).values;
if (!options.binary || !options.out) throw Error("Usage: node packaging/third-party.mjs --binary ELF --out OUTPUT [--go GO] [--modcache CACHE]");
const output = path.resolve(options.out);
const env = { ...process.env, GOPROXY: "off", GOSUMDB: "off", GOTOOLCHAIN: "local", GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" };
if (options.modcache) env.GOMODCACHE = path.resolve(options.modcache);
const go = (...args) => execFileSync(options.go || "go", args, { encoding: "utf8", cwd: path.join(root, "server"), env, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "pipe"] }).trim();
const clean = text => text.replaceAll("\r\n", "\n").trim();
const read = async file => clean(await readFile(file, "utf8"));
const project = "AVF Vault Sync\n\n" + await read(path.join(root, "LICENSE"));
const divider = "\n\n----------------------------------------\n\n";
const headerFile = /^(licen[cs]es?|copying|notices?|patents|copyright)(?:[._-]|$)/i;

async function noticeFiles(directory) {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, "en"));
  const found = [];
  for (const entry of entries) {
    if (!headerFile.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (entry.isFile()) found.push(file);
    if (entry.isDirectory() && /^licen[cs]es?$/i.test(entry.name)) {
      for (const item of (await readdir(file, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name, "en"))) {
        if (item.isFile()) found.push(path.join(file, item.name));
      }
    }
  }
  return found;
}

const slash = name => name.replaceAll("\\", "/");
const jsFallback = JSON.parse(await readFile(new URL("./licenses/npm.json", import.meta.url), "utf8"));
const { build } = createRequire(new URL("../plugin/package.json", import.meta.url))("esbuild");
const graph = await build({
  absWorkingDir: root, entryPoints: ["plugin/src/main.ts", "web/app.ts"], nodePaths: [path.join(root, "plugin", "node_modules")],
  outdir: "notices-virtual", external: ["obsidian"], platform: "browser", format: "iife", target: "es2022",
  bundle: true, minify: true, write: false, metafile: true, logLevel: "silent",
});
const jsRoots = new Set();
for (const name of Object.keys(graph.metafile.inputs)) {
  const normalized = slash(path.resolve(root, name));
  const marker = "/node_modules/", index = normalized.lastIndexOf(marker);
  if (index < 0) continue;
  const start = index + marker.length;
  const id = normalized.slice(start).match(/^(?:@[^/]+\/)?[^/]+/)[0];
  jsRoots.add(normalized.slice(0, start) + id);
}
const jsComponents = [];
for (const dir of jsRoots) {
  const pkg = JSON.parse(await readFile(path.join(dir, "package.json"), "utf8"));
  const label = pkg.name + " " + pkg.version, lines = [label, "Declared license: " + pkg.license];
  const files = await noticeFiles(dir);
  if (files.length) {
    for (const file of files) lines.push(slash(path.relative(dir, file)) + "\n" + await read(file));
  } else {
    const ref = jsFallback.packages[label], text = jsFallback.texts[ref?.text];
    if (!text || createHash("sha256").update(text).digest("hex") !== ref.text) throw Error("Missing verified upstream license for " + label);
    lines.push("Selected license: " + ref.license, ref.source, clean(text));
  }
  if (pkg.name === "qrcode-generator") {
    const distribution = await read(path.join(dir, "dist/qrcode.mjs"));
    const banner = distribution.split(/\r?\n/).slice(0, 17).filter(line => line.startsWith("//")).join("\n");
    if (!banner.includes("Copyright") || !banner.includes("DENSO")) throw Error("QR code source banner changed");
    lines.push(banner);
  }
  jsComponents.push({ label, text: lines.join("\n\n") });
}
jsComponents.sort((a,b) => a.label.localeCompare(b.label, "en"));
const js = ["JavaScript components in the Obsidian plugin and offline management console", ...jsComponents.map(item => item.text)].join(divider);

const binary = path.resolve(options.binary), metadata = go("version", "-m", binary).split(/\r?\n/);
const moduleList = metadata.map(line => line.trim().split(/\s+/)).filter(parts => parts[0] === "dep");
if (!moduleList.length || metadata.some(line => /^\s*=>/.test(line))) throw Error("Expected an unmodified module graph in the release binary");
const cache = go("env", "GOMODCACHE"), goroot = go("env", "GOROOT"), goVersion = metadata[0].split(/\s+/).at(-1);
if (!go("env", "GOVERSION").includes(goVersion)) throw Error("Build and license collection need the same Go SDK");
// Only cached, checksum-verified module source is eligible. No network resolution.
go("mod", "verify");
const graphDirs = go("list", "-mod=readonly", "-deps", "-f", "{{.Dir}}", ".").split(/\r?\n/).map(dir => path.resolve(dir));
function ancestors(base) {
  const directories = new Set([base]);
  for (const linked of graphDirs) {
    if (!linked.startsWith(base + path.sep)) continue;
    for (let dir = linked; dir !== base; dir = path.dirname(dir)) directories.add(dir);
  }
  return [...directories].sort();
}
async function goComponent(base, label) {
  const parts = [label], seen = new Set();
  for (const dir of ancestors(base)) {
    for (const file of await noticeFiles(dir)) {
      const content = await read(file);
      if (seen.has(content)) continue;
      seen.add(content);
      parts.push(slash(path.relative(base, file)) + "\n" + content);
    }
  }
  if (!seen.size) throw Error("Missing Go component license for " + label);
  return parts.join("\n\n");
}
const runtime = [await goComponent(goroot, "Go standard library and runtime " + goVersion)];
const escaped = s => s.replace(/[A-Z]/g, char => "!" + char.toLowerCase());
const yamux = "github.com/libp2p/go-yamux/v5";
let sourceZip;
for (const [, id, version, sum] of moduleList.sort((a,b) => a[1].localeCompare(b[1], "en"))) {
  const cached = JSON.parse(go("mod", "download", "-json", id + "@" + version));
  if (!sum?.startsWith("h1:") || cached.Sum !== sum) throw Error("Module checksum mismatch for " + id);
  const base = path.resolve(cache, escaped(id) + "@" + escaped(version));
  runtime.push(await goComponent(base, id + " " + version));
  if (id === yamux) {
    sourceZip = cached.Zip;
    runtime.push("Mozilla Public License 2.0 source availability\nThe complete corresponding unmodified module source is included in third-party-source/go-yamux-v5.zip.\nhttps://proxy.golang.org/" + id + "/@v/" + version + ".zip");
  }
  if (id === "github.com/ncruces/go-sqlite3-wasm/v6") {
    if (version !== "v6.3.35304") throw Error("Review the SQLite and runtime notices for the new binary version");
    runtime.push(await read(new URL("./licenses/sqlite-runtime.txt", import.meta.url)));
  }
}
if (!sourceZip) throw Error("Expected MPL component missing from binary metadata");
const goNotices = ["Go server components", ...runtime].join(divider);
await mkdir(path.join(output, "third-party-source"), { recursive: true });
await copyFile(sourceZip, path.join(output, "third-party-source", "go-yamux-v5.zip"));
for (const [name, sections] of [["JS-NOTICES.txt", [js]], ["GO-NOTICES.txt", [goNotices]], ["NOTICES.txt", [js, goNotices]]]) {
  await writeFile(path.join(output, name), [project, ...sections].join(divider) + "\n");
}
console.log("Full notices generated for " + jsComponents.length + " JavaScript packages, " + moduleList.length + " Go modules, the Go runtime and translated SQLite runtime.");
