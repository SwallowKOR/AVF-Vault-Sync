import type { Snapshot } from "./types";

// The support download is formed only from counters and fixed categories.
// It must be safe to share even when settings or reports contain private names.
export function diagnosticReport(snapshot: Snapshot, now = Date.now()) {
  const devices = snapshot.devices.filter(device => device.active);
  const counts = {
    activeDevices: devices.length, recentlySeen: 0, awaitingReport: 0, outdatedReport: 0,
    syncing: 0, paused: 0, errors: 0, awaitingSettings: 0, pendingChanges: 0, heldChanges: 0, conflicts: 0,
  };
  const count = (value: number) => Number.isSafeInteger(value) && value > 0 ? value : 0;
  for (const device of devices) {
    if (device.appliedRevision !== device.revision) counts.awaitingSettings++;
    if (device.lastSeen > 0 && now - device.lastSeen * 1000 <= 90_000) counts.recentlySeen++;
    if (!device.status) { counts.awaitingReport++; continue; }
    if (!device.lastSeen || now - device.lastSeen * 1000 > 90_000) counts.outdatedReport++;
    if (device.status.phase === "syncing") counts.syncing++;
    if (device.status.phase === "paused" || device.settings.mode === "paused") counts.paused++;
    if (device.status.phase === "error") counts.errors++;
    counts.pendingChanges += count(device.status.pending);
    counts.heldChanges += count(device.status.held);
    counts.conflicts += count(device.status.conflicts);
  }
  return { format: 1, transport: snapshot.address.startsWith("/") ? "webrtc-direct" : "http", counts };
}
