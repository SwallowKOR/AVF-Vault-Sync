const forbiddenPart = /[<>:"|?*\\]/u;
const reserved = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const encoder = new TextEncoder();

export function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function safeNotePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > 2048 || hasAsciiControl(path)) return false;
  return path.split("/").every(part => part.length > 0 && !part.startsWith(".") &&
    !/[ .]$/.test(part) && !forbiddenPart.test(part) && !reserved.test(part) &&
    encoder.encode(part.normalize("NFC")).length <= 255);
}

export function pathKey(path: string) {
  return path.normalize("NFC").toUpperCase();
}

export function conflictPath(path: string, id: string, attempt = 0) {
  const slash = path.lastIndexOf("/");
  let folder = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const marker = " (conflict-" + id + (attempt ? "-" + attempt : "") + ")";
  const stem = Array.from(dot > 0 ? name.slice(0, dot) : name);
  const extension = Array.from(dot > 0 ? name.slice(dot) : "");
  while (extension.length && encoder.encode(stem[0] + marker + extension.join("")).length > 255) extension.pop();
  while (extension.length && /[ .]/.test(extension.at(-1)!)) extension.pop();
  const suffix = marker + extension.join("");
  while (stem.length && encoder.encode(stem.join("") + suffix).length > 255) stem.pop();
  const filename = stem.join("") + suffix;
  while (folder && folder.length + filename.length > 2048) folder = folder.slice(0, folder.slice(0, -1).lastIndexOf("/") + 1);
  return folder + filename;
}
