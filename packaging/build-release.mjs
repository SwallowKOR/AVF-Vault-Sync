import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const fromRoot = name => path.resolve(root, name);
const version = JSON.parse(await readFile(fromRoot("plugin/manifest.json"), "utf8")).version;
const destination = fromRoot(process.argv[2] || `dist/release/v${version}`);
try {
  await lstat(destination);
  throw Error("Release destination already exists: choose a new directory");
} catch (error) { if (error.code !== "ENOENT") throw error; }
await mkdir(path.dirname(destination), { recursive: true });
const work = await mkdtemp(path.join(path.dirname(destination), ".release-"));
const assets = path.join(work, "assets"), source = path.join(work, "source");
const scratch = path.join(work, "build"), notices = path.join(scratch, "notices");
for (const dir of [assets, source, scratch]) await mkdir(dir);
const run = (exe, args, options = {}) => execFileSync(exe, args, { cwd: root, stdio: "inherit", ...options });
const go = process.env.AVF_GO || "go";
const node = (script, args = []) => run(process.execPath, [fromRoot(script), ...args]);
const git = (args, options = {}) => execFileSync("git",
  ["-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.attributesFile=" + (process.platform === "win32" ? "NUL" : "/dev/null"), ...args],
  { cwd: scratch, env: { ...process.env, GIT_ATTR_NOSYSTEM: "1" }, ...options });
const hash = data => createHash("sha256").update(data).digest("hex");
async function sums(dir, names) {
  const entries = [];
  for (const name of [...names].sort()) entries.push(hash(await readFile(path.join(dir, name))) + "  " + name);
  await writeFile(path.join(dir, "SHA256SUMS"), entries.join("\n") + "\n");
}

// Archive Git trees without commits, host ownership, absolute paths or filesystem timestamps.
async function archive(title, format, prefix, files) {
  const treeRoot = new Map();
  for (const [name, file, mode = "100644"] of files) {
    const pieces = name.split("/");
    if (pieces.some(s => !/^[\w-][\w.-]*$/.test(s))) throw Error("Unexpected archive entry");
    const object = git(["hash-object", "-w", "--no-filters", "--stdin"], {
      input: await readFile(file), encoding: "utf8",
    }).trim();
    let parent = treeRoot;
    const base = pieces.pop();
    for (const dir of pieces) {
      if (!parent.has(dir)) parent.set(dir, new Map());
      parent = parent.get(dir);
    }
    if (parent.has(base)) throw Error("Duplicate archive entry");
    parent.set(base, mode + " blob " + object);
  }
  function writeTree(members) {
    const entries = Array.from(members, ([name, value]) =>
      (typeof value === "string" ? value : "040000 tree " + writeTree(value)) + "\t" + name);
    return git(["mktree"], { input: entries.join("\n") + "\n", encoding: "utf8" }).trim();
  }
  const tree = writeTree(treeRoot);
  git(["-c", "tar.umask=0022", "archive", "--mtime=2000-01-01T00:00:00Z", "--format=" + format,
    "--prefix=" + prefix, "--output=" + path.join(assets, title), tree]);
}

// This is a publication allowlist. Local instructions, test fixtures and user data
// never enter the new source tree. New product files require deliberate inclusion.
const publishFiles = [
  "LICENSE", "plugin/build.mjs", "plugin/manifest.json", "plugin/package.json", "plugin/package-lock.json", "plugin/tsconfig.json",
  "plugin/src/blobs/store.ts", "plugin/src/console-link.ts", "plugin/src/console.ts",
  "plugin/src/core/client.ts", "plugin/src/core/crypto.ts", "plugin/src/core/engine.ts", "plugin/src/core/paths.ts",
  "plugin/src/fleet.ts", "plugin/src/main.ts", "plugin/src/panel.ts", "plugin/src/rtc/direct.ts",
  "plugin/src/i18n.ts", "plugin/src/error-messages.ts", "plugin/src/device-management.ts", "plugin/src/onboarding.ts",
  "plugin/src/diagnostics.ts", "plugin/src/diagnostics-panel.ts", "plugin/src/note-status.ts",
  "plugin/src/state.ts", "plugin/src/vault-io.ts",
  "server/blobs.go", "server/go.mod", "server/go.sum", "server/main.go", "server/management.go", "server/rotation.go",
  "server/rpc.go", "server/rtc/direct.go", "server/store.go", "server/webassets/README.md", "server/website.go",
  "server/pairing.go", "server/pair_terminal_linux.go", "server/pair_terminal_other.go",
  "server/health.go", "server/doctor.go", "server/private_files_unix.go", "server/backup.go",
  "server/cmd/avf-gateway/main.go", "packaging/avf/gateway.sh", "packaging/avf/install-gateway.ps1",
  "web/app.ts", "web/build.mjs", "web/session.ts", "web/style.css", "web/types.ts", "web/i18n.ts", "web/diagnostics.ts",
  "packaging/.gitattributes", "packaging/avf/install.sh", "packaging/avf/bootstrap.sh", "packaging/avf/service.sh", "packaging/avf/avf-vault-sync",
  "packaging/build-release.mjs", "packaging/third-party.mjs", "packaging/README.md", "packaging/README.ko.md",
  "packaging/FEATURES.md", "packaging/FEATURES.ko.md",
  "packaging/docker/Dockerfile", "packaging/docker/compose.yaml", "packaging/docker/docker-sync.sh", "packaging/docker/state-note.txt",
];
async function copySource(name) {
  const input = fromRoot(name), output = path.join(source, name);
  if (!(await lstat(input)).isFile()) throw Error("Expected regular file: " + name);
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, (await readFile(input, "utf8")).replace(/\r\n/g, "\n"));
}

try {
  for (const name of publishFiles) await copySource(name);
  for (const entry of await readdir(fromRoot("packaging/licenses"), { withFileTypes: true })) {
    if (!entry.isFile() || !/^[a-zA-Z0-9_.-]+\.(txt|json|md)$/.test(entry.name)) throw Error("Unexpected license entry");
    await copySource("packaging/licenses/" + entry.name);
  }
  await copyFile(path.join(source, "packaging/README.md"), path.join(source, "README.md"));
  await copyFile(path.join(source, "packaging/README.ko.md"), path.join(source, "README.ko.md"));
  const bootstrap = path.join(source, "packaging/avf/bootstrap.sh");
  await copyFile(bootstrap, path.join(source, "install.sh"));
  await copyFile(bootstrap, path.join(assets, "install.sh"));
  const versionFile = path.join(scratch, "VERSION");
  await writeFile(versionFile, version + "\n");
  await copyFile(versionFile, path.join(assets, "VERSION"));
  for (const name of ["FEATURES.md","FEATURES.ko.md"]) await copyFile(path.join(source,"packaging",name),path.join(source,name));
  const pluginManifest = path.join(source,"plugin/manifest.json");
  await copyFile(pluginManifest, path.join(source,"manifest.json"));
  const minAppVersion = JSON.parse(await readFile(pluginManifest,"utf8")).minAppVersion;
  await writeFile(path.join(source,"versions.json"),JSON.stringify({"0.1.2":"1.11.5","0.1.3":"1.11.5","0.1.4":"1.11.5",[version]:minAppVersion},null,2) + "\n");
  await writeFile(path.join(source, ".gitignore"),
    "dist/\nnode_modules/\nserver/webassets/index.html\n*.db*\n*.sqlite*\n*.rtc/\n*.pem\n*.key\n.env*\n.obsidian/\n");
  node("plugin/node_modules/typescript/bin/tsc", ["-p", fromRoot("plugin/tsconfig.json")]);
  node("plugin/build.mjs");
  node("web/build.mjs");
  const binary = path.join(scratch, "avfsync-linux-arm64");
  run(go, ["build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", binary, "."], {
    cwd: fromRoot("server"), env: { ...process.env, GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" },
  });
  node("packaging/third-party.mjs", ["--binary", binary, "--out", notices, "--go", go,
    ...(process.env.GOMODCACHE ? ["--modcache", process.env.GOMODCACHE] : [])]);
  git(["init", "--bare", "--quiet", "."]);
  const plugin = "avf-vault-sync-plugin.zip", kit = "avf-vault-sync-debian-arm64.tar.gz";
  // The in-app installer downloads main.js by itself. Retain the dependency notices there too.
  const jsTerms = await readFile(path.join(notices,"JS-NOTICES.txt"),"utf8");
  const bundle = await readFile(fromRoot("dist/plugin/main.js"),"utf8");
  await writeFile(path.join(assets,"main.js"), bundle + "\n/*!\n" + jsTerms.replaceAll("*/","* /") + "\n*/\n");
  await copyFile(pluginManifest,path.join(assets,"manifest.json"));
  await archive(plugin, "zip", "", [
    ["main.js", path.join(assets, "main.js")], ["manifest.json", pluginManifest],
    ["LICENSES.txt", path.join(notices, "JS-NOTICES.txt")],
  ]);
  await copyFile(fromRoot("dist/web/admin.html"), path.join(assets, "admin.html"));
  await copyFile(path.join(notices, "JS-NOTICES.txt"), path.join(assets, "JS-NOTICES.txt"));
  const kitFiles = [
    ["install.sh", path.join(source, "packaging/avf/install.sh"), "100755"],
    ["update.sh", bootstrap, "100755"], ["VERSION", versionFile],
    ["service.sh", path.join(source, "packaging/avf/service.sh"), "100755"],
    ["avf-vault-sync", path.join(source, "packaging/avf/avf-vault-sync"), "100755"],
    ["avfsync-linux-arm64", binary, "100755"], [plugin, path.join(assets, plugin)], ["admin.html", path.join(assets, "admin.html")],
    ["README.md", path.join(source, "README.md")], ["README.ko.md", path.join(source, "README.ko.md")],
    ["FEATURES.md", path.join(source, "FEATURES.md")], ["FEATURES.ko.md", path.join(source, "FEATURES.ko.md")],
    ["LICENSE", path.join(source, "LICENSE")],
    ["NOTICES.txt", path.join(notices, "NOTICES.txt")],
    ["third-party-source/go-yamux-v5.zip", path.join(notices, "third-party-source/go-yamux-v5.zip")],
  ];
  const gateway = path.join(scratch, "avf-gateway-arm64");
  run(go, ["build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", gateway, "./cmd/avf-gateway"], {
    cwd: fromRoot("server"), env: { ...process.env, GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" },
  });
  const gatewayZip = "avf-android-gateway.zip";
  const goRoot = execFileSync(go, ["env", "GOROOT"], { encoding: "utf8" }).trim();
  await archive(gatewayZip, "zip", "", [
    ["avf-gateway-arm64", gateway, "100755"], ["gateway.sh", path.join(source, "packaging/avf/gateway.sh")],
    ["install-gateway.ps1", path.join(source, "packaging/avf/install-gateway.ps1")],
    ["LICENSE", path.join(source, "LICENSE")], ["GO-LICENSE", path.join(goRoot, "LICENSE")],
  ]);
  kitFiles.push([gatewayZip, path.join(assets, gatewayZip)]);
  const dockerBundles = [];
  for (const arch of ["arm64", "amd64"]) {
    const executable = arch === "arm64" ? binary : path.join(scratch, "avfsync-linux-amd64");
    if (arch === "amd64") {
      run(go, ["build", "-mod=readonly", "-trimpath", "-buildvcs=false", "-ldflags=-s -w -buildid=", "-o", executable, "."], {
        cwd: fromRoot("server"), env: { ...process.env, GOOS: "linux", GOARCH: arch, CGO_ENABLED: "0" },
      });
    }
    const dockerFiles = [
      ["avfsync", executable, "100755"], ["VERSION", versionFile],
      ["Dockerfile", path.join(source, "packaging/docker/Dockerfile")],
      ["compose.yaml", path.join(source, "packaging/docker/compose.yaml")],
      ["docker-sync.sh", path.join(source, "packaging/docker/docker-sync.sh"), "100755"],
      ["rootfs/state/README", path.join(source, "packaging/docker/state-note.txt")],
      ...kitFiles.filter(([name]) => ["README.md","README.ko.md","FEATURES.md","FEATURES.ko.md","LICENSE","NOTICES.txt","third-party-source/go-yamux-v5.zip"].includes(name)),
    ];
    const manifest = path.join(scratch, "docker-" + arch + "-SHA256SUMS");
    const entries = await Promise.all(dockerFiles.map(async ([name,file]) => hash(await readFile(file)) + "  " + name));
    await writeFile(manifest, entries.sort().join("\n") + "\n");
    const title = "avf-vault-sync-docker-linux-" + arch + ".tar.gz";
    await archive(title, "tar.gz", "avf-vault-sync-docker/", [...dockerFiles, ["SHA256SUMS", manifest]]);
    dockerBundles.push(title);
  }
  const kitSums = path.join(scratch, "SHA256SUMS");
  const rows = [];
  for (const [name, file] of kitFiles) rows.push(hash(await readFile(file)) + "  " + name);
  await writeFile(kitSums, rows.sort().join("\n") + "\n");
  const completeKit = [...kitFiles, ["SHA256SUMS", kitSums]];
  await archive(kit, "tar.gz", "avf-vault-sync/", completeKit);
  // Check the distributed bytes after Git's archive conversion on every host.
  const extracted = path.join(scratch, "check");
  await mkdir(extracted);
  run("tar", ["-xzf", path.join(assets, kit), "-C", extracted]);
  for (const [name, file] of completeKit) {
    if (hash(await readFile(path.join(extracted, "avf-vault-sync", name))) !== hash(await readFile(file))) {
      throw Error("Archive payload changed: " + name);
    }
  }
  await sums(assets, [kit, plugin, gatewayZip, ...dockerBundles, "admin.html", "JS-NOTICES.txt", "main.js", "manifest.json", "install.sh", "VERSION"]);
  const downloads = path.join(source, "downloads");
  await mkdir(downloads);
  await copyFile(path.join(assets, kit), path.join(downloads, kit));
  await sums(downloads, [kit]);
  await rm(scratch, {recursive: true});
  await rename(work, destination);
  console.log("Release assets and publication source are ready in " + destination);
} catch (error) {
  // Only remove the directory returned by mkdtemp for this build.
  await rm(work, { recursive: true, force: true });
  throw error;
}
