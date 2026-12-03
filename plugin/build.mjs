import { build } from "esbuild";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const destination = new URL("../dist/plugin/", import.meta.url);
await mkdir(destination, { recursive: true });
const result = await build({
  absWorkingDir: fileURLToPath(new URL("./", import.meta.url)),
  entryPoints: [fileURLToPath(new URL("src/main.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("main.js", destination)),
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["obsidian"],
  bundle: true,
  minify: true,
  legalComments: "eof",
  metafile: true,
  logLevel: "info",
});
await copyFile(new URL("manifest.json", import.meta.url), new URL("manifest.json", destination));
const components = new Set();
for (const name of Object.keys(result.metafile.inputs)) {
  const marker = "node_modules/";
  const start = name.lastIndexOf(marker);
  if (start < 0) continue;
  const pkg = /^(?:@[^/]+\/)?[^/]+/.exec(name.slice(start + marker.length))[0];
  components.add(name.slice(0, start + marker.length) + pkg + "/");
}
const notices = [await readFile(new URL("../LICENSE", import.meta.url), "utf8")];
for (const dir of [...components].sort()) {
  const base = fileURLToPath(new URL(dir, import.meta.url));
  const pkg = JSON.parse(await readFile(path.join(base, "package.json"), "utf8"));
  const files = (await readdir(base, { withFileTypes: true })).filter(e =>
    e.isFile() && /^(?:licen[sc]e|copying|notice)(?:\.|$|-)/i.test(e.name));
  const terms = await Promise.all(files.map(e => readFile(path.join(base, e.name), "utf8")));
  notices.push([pkg.name + " " + pkg.version, pkg.license, ...terms].join("\n"));
}
await writeFile(new URL("LICENSES.txt", destination), notices.join("\n\n--------------------\n\n"));
