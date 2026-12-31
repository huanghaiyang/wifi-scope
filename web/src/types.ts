export type ScanStatus = 'idle' | 'scanning' | 'ok' | 'empty' | 'error';

export interface Network {
  bssid: string;
  ssid: string;
  rssi: number;
  channel: number;
  band: string;
  freqMhz: number;
  phy: string;
  security: string;
  quality: number;
  connected: boolean;
}

export interface Connected {
  ssid: string;
  bssid: string;
  rssi: number;
  rxRateMbps: number;
  txRateMbps: number;
}

export interface ScanInfo {
  status: ScanStatus;
  message: string;
  scannedAtMs: number;
  scannedAtText: string;
  durationMs: number;
  source: string;
  interfaceName: string;
  adapter: string;
}

export interface Overlays {
  floorHeat: boolean;
  fieldSlices: boolean;
  link: boolean;
  barriers: boolean;
  labels: boolean;
  autoRotate: boolean;
}

export interface DeviceNode {
  id: string;
  name: string;
  kind: 'pc' | 'mobile';
  x: number;
  z: number;
  online: boolean;
  color: string;
  lastSeenMs: number;
  sampleCount: number;
  /** PC：原生 RSSI(dBm)；手机：RTT/抖动/下行换算的等效 dBm */
  dbm: number | null;
  native: boolean;
  rttMs: number | null;
  jitterMs: number | null;
  downMbps: number | null;
  /** 手机 HTTP 探测网关的近似 RTT（ms） */
  gatewayRttMs?: number | null;
  /** 手机端持久化的唯一识别码（刷新 / 重开浏览器复用同一节点） */
  deviceUid?: string | null;
}

export interface Sample {
  id: number;
  tsMs: number;
  nodeId: string;
  /** PC 原生采样关联的 BSSID；手机代理采样在单节点模式下也带目标 BSSID */
  bssid: string | null;
  kind: 'rssi' | 'proxy';
  dbm: number;
  x: number;
  z: number;
}

export interface GatewayInfo {
  ip: string | null;
  pcRttMs: number | null;
}

export interface Snapshot {
  revision: number;
  scan: ScanInfo;
  connected: Connected | null;
  networks: Network[];
  selectedBssid: string | null;
  /** 构建方式：multi_ap=多 WiFi 信号判断；collab=手机浏览器多设备协同 */
  buildMode: 'multi_ap' | 'collab';
  singleNode: boolean;
  targetBssid: string | null;
  overlays: Overlays;
  viewPreset: string;
  viewToken: number;
  autoScan: boolean;
  scanIntervalSec: number;
  nodes: DeviceNode[];
  samples: Sample[];
  mobileUrls: string[];
  mobileCount: number;
  serverPort: number;
  gateway: GatewayInfo;
}

export type Action =
  | { type: 'scan' }
  | { type: 'select'; bssid: string }
  | { type: 'toggle'; key: keyof Overlays; value: boolean }
  | { type: 'auto_scan'; enabled: boolean; interval_sec?: number }
  | { type: 'view'; preset: 'iso' | 'top' | 'focus' | 'reset' }
  | { type: 'build_mode'; mode: 'multi_ap' | 'collab' }
  | { type: 'single_node'; enabled: boolean; bssid?: string | null }
  | { type: 'remove_node'; node_id: string }
  | { type: 'move_node'; node_id: string; x: number; z: number };
