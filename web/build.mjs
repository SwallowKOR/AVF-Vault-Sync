import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path => fileURLToPath(new URL(path, import.meta.url));
const { build } = createRequire(new URL("../plugin/package.json", import.meta.url))("esbuild");
const bundle = await build({
  entryPoints: [here("app.ts")], bundle: true, minify: true, platform: "browser",
  format: "iife", target: "es2022", legalComments: "eof", write: false, metafile: true,
  nodePaths: [here("../plugin/node_modules/")],
});
if (bundle.outputFiles.length !== 1 || Object.values(bundle.metafile.outputs).some(o => o.imports.some(i => i.external))) {
  throw Error("The offline console must contain all JavaScript dependencies");
}
const script = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script").replace(/\r\n/g, "\n");
const scriptHash = createHash("sha256").update(script).digest("base64");
const css = await readFile(here("style.css"), "utf8");
const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; connect-src 'self' http: https:; img-src data:; base-uri 'none'; form-action 'none'">
<title>AVF Vault Sync</title><style>${css}</style></head>
<body><header class="topbar"><div class="top-inner"><div class="brand"><span class="mark" aria-hidden="true"><i></i><i></i><i></i></span><b>AVF</b><span class="brand-name">Vault Sync</span></div><div class="top-actions"></div></div></header>
<main><div id="notice" class="message" role="status" aria-live="polite"></div><div id="view"><p lang="ko">웹 관리 콘솔을 사용하려면 JavaScript를 켜세요.</p><p lang="en">Enable JavaScript to use the management console.</p></div></main>
<dialog></dialog><script>${script}</script></body></html>\n`;
await mkdir(here("../dist/web/"),{ recursive:true });
await mkdir(here("../server/webassets/"),{ recursive:true });
for (const dest of ["../dist/web/admin.html","../dist/web/index.html","../server/webassets/index.html"]) {
  await writeFile(here(dest),html);
}
console.log("Bundled offline management console (" + Buffer.byteLength(html) + " bytes)");
