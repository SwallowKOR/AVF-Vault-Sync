export interface DeviceSettings {
  name: string;
  ownerName?: string;
  mode: "instant" | "interval" | "paused";
  intervalSeconds: number;
  includeFolders: string[];
  excludeFolders: string[];
  fileTypes?: ("markdown" | "canvas" | "attachment")[];
}

export interface Device {
  device: string;
  role: "owner" | "member";
  active: boolean;
  revision: number;
  appliedRevision: number;
  lastSeen: number;
  settings: DeviceSettings;
  status: null | {
    phase: "ready" | "syncing" | "paused" | "error";
    pending: number;
    cursor: number;
    lastSuccess: string;
    error: string;
    conflicts: number;
    held: number;
    fileTypesSupported?: true;
  };
}

export interface Snapshot {
  vault: string;
  device: string;
  role: "owner" | "member";
  address: string;
  serverKey: string;
  devices: Device[];
}
