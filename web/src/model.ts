import type { DeviceNode, Sample, Snapshot } from './types';

// ---------------------------------------------------------------------------
// 基础刻度：与 Rust 端 rssi_norm / rssi_color / signal_grade 保持一致
// ---------------------------------------------------------------------------

export const FIELD_MIN_DBM = -96;
export const FIELD_MAX_DBM = -30;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function rssiNorm(dbm: number): number {
  return clamp((dbm - FIELD_MIN_DBM) / (FIELD_MAX_DBM - FIELD_MIN_DBM), 0, 1);
}

const COLOR_STOPS: [number, [number, number, number]][] = [
  [0.0, [255, 45, 85]],
  [0.24, [255, 106, 61]],
  [0.44, [255, 181, 71]],
  [0.62, [215, 242, 93]],
  [0.8, [75, 234, 155]],
  [1.0, [57, 213, 255]],
];

export function rssiRgb(dbm: number): [number, number, number] {
  const v = rssiNorm(dbm);
  for (let i = 0; i < COLOR_STOPS.length - 1; i++) {
    const [a, ca] = COLOR_STOPS[i];
    const [b, cb] = COLOR_STOPS[i + 1];
    if (v <= b) {
      const t = clamp((v - a) / (b - a), 0, 1);
      return [
        ca[0] + (cb[0] - ca[0]) * t,
        ca[1] + (cb[1] - ca[1]) * t,
        ca[2] + (cb[2] - ca[2]) * t,
      ];
    }
  }
  return [57, 213, 255];
}

export function rssiCss(dbm: number): string {
  const [r, g, b] = rssiRgb(dbm);
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
}

export function signalGrade(dbm: number): { grade: string; desc: string } {
  if (dbm >= -50) return { grade: '极佳', desc: '信号很强，适合 4K / 低时延业务' };
  if (dbm >= -60) return { grade: '优秀', desc: '高速率可用，VR / 大文件传输无压力' };
  if (dbm >= -70) return { grade: '良好', desc: '日常上网与高清视频稳定' };
  if (dbm >= -80) return { grade: '一般', desc: '网页与标清视频可用，高速率下降' };
  if (dbm >= -88) return { grade: '较弱', desc: '易掉线，建议缩短距离或增加节点' };
  return { grade: '极弱', desc: '接近盲区，连接可能失败' };
}

export function estimateThroughputMbps(dbm: number): number {
  return Math.round(clamp(20 + (dbm + 90) * 11, 5, 900));
}

export function formatDistance(m: number): string {
  return m >= 10 ? `${m.toFixed(1)} m` : `${m.toFixed(2)} m`;
}

/** 由单个 RSSI 估计到 AP 的距离（自由空间 n=3.0 的粗略值，仅用于单点径向场与源点布置）。 */
export function estimateDistanceFromRssi(dbm: number): number {
  return clamp(Math.pow(10, (-30 - dbm) / 30), 1.5, 28);
}

function hashAngle(bssid: string | null): number {
  if (!bssid) return -0.62;
  let h = 2166136261;
  for (let i = 0; i < bssid.length; i++) {
    h ^= bssid.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 360) * (Math.PI / 180) - Math.PI;
}

// ---------------------------------------------------------------------------
// 空间场重建：没有任何预设户型/墙体；全部来自采样点
// ---------------------------------------------------------------------------

export const GRID_N = 72;

export interface FieldSite {
  x: number;
  z: number;
  dbm: number;
  kind: 'rssi' | 'proxy';
  nodeId: string;
}

export interface Barrier {
  id: number;
  x: number;
  z: number;
  /** 主轴单位向量（XZ 平面） */
  ax: number;
  az: number;
  length: number;
  thickness: number;
  lossDb: number;
  gradient: number;
  cells: number;
  /** 支持该遮挡体的 WiFi 源数量；≥2 表示多 WiFi 源联合共识推断 */
  sources: number;
}

export interface MultiSourceInfo {
  /** 有原生 RSSI 的 WiFi 源总数 */
  totalAp: number;
  /** 具备 ≥2 个空间站位、可独立计算残差场的 WiFi 源数量 */
  fusedAp: number;
  /** 参与联合推断的 WiFi 源名称 */
  names: string[];
  /** 跨源共识残差单元数 */
  consensusCells: number;
  /** 最终场中由多源共识贡献的遮挡体数量 */
  barriers: number;
}

/** 自动定位出的 WiFi 信号源（无预设 AP 坐标） */
export interface ApLocation {
  /** 该 WiFi 源（按 SSID 合并后）信号最强的代表 BSSID */
  bssid: string;
  /** 同一 SSID 下的全部 BSSID（双频 / Mesh 多 BSSID 合并为一个源） */
  bssids: string[];
  ssid: string;
  dbm: number;
  x: number;
  z: number;
  /** 估计到最近站位的距离（m） */
  distance: number;
  stations: number;
  /** 三边定位残差（dB RMS）；非三边定位为 null */
  residualDb: number | null;
  /** trilateration=≥3 站位三边最小二乘；two-station=双站圆交会；range=单站位自动测距定向；weighted=强信号加权质心 */
  method: 'trilateration' | 'two-station' | 'range' | 'weighted';
  estimated: boolean;
}

export interface FieldSource {
  x: number;
  z: number;
  dbm: number;
  /** 由多采样点反推 / 径向合成，不是预设位置 */
  estimated: boolean;
}

export interface TriPoint {
  role: 'pc' | 'phone' | 'gateway';
  label: string;
  x: number;
  z: number;
  rttMs: number | null;
  dbm: number | null;
}

export interface TriEdge {
  a: string;
  b: string;
  rttMs: number | null;
  distM: number;
}

export interface TriangulationInfo {
  active: boolean;
  pc: TriPoint;
  phone: TriPoint | null;
  gateway: TriPoint | null;
  edges: TriEdge[];
  gatewayIp: string | null;
  note: string;
}

export interface WallSegment3D {
  id: number;
  x: number;
  z: number;
  ax: number;
  az: number;
  length: number;
  thickness: number;
  lossDb: number;
  heightM: number;
  layers: number;
  voxels: number;
  sources: number;
}

export interface WallScanInfo {
  active: boolean;
  voxelCount: number;
  wallSegments: WallSegment3D[];
  note: string;
}

export type FieldMode = 'none' | 'radial' | 'idw';

export interface FieldGrid {
  n: number;
  cx: number;
  cz: number;
  halfX: number;
  halfZ: number;
  /** 单元中心 dBm，NaN 表示无数据 */
  data: Float32Array;
  anomaly: Float32Array;
  grad: Float32Array;
  nearestDist: Float32Array;
  /** RGBA 纹理数据：R=归一化场强，G=衰减残差，B=梯度，A=有效性 */
  tex: Uint8Array;
  validCount: number;
  minDbm: number;
  maxDbm: number;
  meanDbm: number;
  mode: FieldMode;
  siteCount: number;
  positionCount: number;
  nativeCount: number;
  proxyCount: number;
  source: FieldSource | null;
  barriers: Barrier[];
  /** 多 WiFi 源联合推断遮挡结构的状态（无多源数据时 fusedAp=0） */
  multi: MultiSourceInfo;
  /** 每次扫描后自动定位出的全部 WiFi 信号源 */
  apLocations: ApLocation[];
  /** 手机 / 网关 / 电脑 三角定位（RTT 近似） */
  triangle: TriangulationInfo;
  /** 三维遮挡物 / 墙面结构扫描（由残差遮挡体体素化） */
  wallScan: WallScanInfo;
  sites: FieldSite[];
  bssid: string | null;
  /** 代理采样相对本机原生 RSSI 的标定偏移（dB）；仅在混合原生/代理采样时非 0 */
  proxyShiftDb: number;
  /** IDW 自由空间标定常数 C：expected = C − 25·log10(d) */
  calibC: number;
  anomalyThreshold: number;
}

function relatedSample(s: Sample, bssid: string | null): boolean {
  if (s.kind === 'rssi') {
    return bssid === null || s.bssid === bssid;
  }
  // 手机代理采样：非单节点模式下 bssid 为 null，任意目标都参与；单节点模式下锁定了目标
  return s.bssid === null || bssid === null || s.bssid === bssid;
}

function dedupeSites(samples: Sample[], bssid: string | null): FieldSite[] {
  const map = new Map<string, Sample>();
  for (const s of samples) {
    if (!relatedSample(s, bssid)) continue;
    const key = `${s.nodeId}|${s.kind}|${s.bssid ?? ''}|${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`;
    const prev = map.get(key);
    if (!prev || s.id > prev.id) map.set(key, s);
  }
  const latest = [...map.values()].sort((a, b) => a.id - b.id).slice(-320);
  return latest.map((s) => ({
    x: s.x,
    z: s.z,
    dbm: s.dbm,
    kind: s.kind,
    nodeId: s.nodeId,
  }));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const arr = [...values].sort((a, b) => a - b);
  const mid = arr.length >> 1;
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}

function emptyField(bssid: string | null): FieldGrid {
  const n = GRID_N;
  const total = n * n;
  return {
    n,
    cx: 0,
    cz: 0,
    halfX: 12,
    halfZ: 12,
    data: new Float32Array(total).fill(NaN),
    anomaly: new Float32Array(total),
    grad: new Float32Array(total),
    nearestDist: new Float32Array(total).fill(Infinity),
    tex: new Uint8Array(total * 4),
    validCount: 0,
    minDbm: FIELD_MIN_DBM,
    maxDbm: FIELD_MIN_DBM,
    meanDbm: FIELD_MIN_DBM,
    mode: 'none',
    siteCount: 0,
    positionCount: 0,
    nativeCount: 0,
    proxyCount: 0,
    source: null,
    barriers: [],
    multi: { totalAp: 0, fusedAp: 0, names: [], consensusCells: 0, barriers: 0 },
    apLocations: [],
    triangle: {
      active: false,
      pc: { role: 'pc', label: '电脑', x: 0, z: 0, rttMs: null, dbm: null },
      phone: null,
      gateway: null,
      edges: [],
      gatewayIp: null,
      note: '等待手机接入与网关探测',
    },
    wallScan: { active: false, voxelCount: 0, wallSegments: [], note: '尚未扫描到墙面遮挡' },
    sites: [],
    bssid,
    proxyShiftDb: 0,
    calibC: -35,
    anomalyThreshold: 7,
  };
}

/** 核心：由快照实时重建空间场（IDW / 单点径向合成），并自动推断遮挡带。 */
export function buildField(snap: Snapshot): FieldGrid {
  const bssid = snap.selectedBssid;
  const sites = dedupeSites(snap.samples, bssid);
  const field = emptyField(bssid);
  field.sites = sites;
  field.siteCount = sites.length;
  field.nativeCount = sites.filter((s) => s.kind === 'rssi').length;
  field.proxyCount = sites.filter((s) => s.kind === 'proxy').length;
  const posSet = new Set<string>();
  for (const s of sites) posSet.add(`${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`);
  field.positionCount = posSet.size;

  if (sites.length === 0) return field;

  // 手机代理 dBm 与 PC 原生 RSSI 不在同一绝对刻度：手机端几乎总是拿到「-30 等效」的满格，
  // 若直接混入会把 PC 原生采样反衬成假残差（误判遮挡）。有原生采样时把代理整体平移到
  // 「最强代理 ≈ 最强原生 + 10 dB」的刻度上，只保留代理之间的相对强弱。
  const nativeBest = sites.reduce((m, s) => (s.kind === 'rssi' && s.dbm > m ? s.dbm : m), -Infinity);
  const proxyBest = sites.reduce((m, s) => (s.kind === 'proxy' && s.dbm > m ? s.dbm : m), -Infinity);
  if (Number.isFinite(nativeBest) && Number.isFinite(proxyBest)) {
    const shift = Math.min(0, nativeBest + 10 - proxyBest);
    if (shift < -0.5) {
      field.proxyShiftDb = shift;
      for (const s of sites) {
        if (s.kind === 'proxy') s.dbm = clamp(s.dbm + shift, FIELD_MIN_DBM, -25);
      }
    }
  }

  const n = GRID_N;
  const total = n * n;

  // ---- 单点：由 RSSI 径向合成球面场（唯一能做的物理假设：自由空间衰减） ----
  if (field.positionCount < 2) {
    const anchor =
      [...sites].reverse().find((s) => s.kind === 'rssi') ?? sites[sites.length - 1];
    const d0 = estimateDistanceFromRssi(anchor.dbm);
    const angle = hashAngle(bssid);
    const sx = anchor.x + Math.cos(angle) * d0;
    const sz = anchor.z + Math.sin(angle) * d0;
    field.mode = 'radial';
    field.cx = 0;
    field.cz = 0;
    field.halfX = 12;
    field.halfZ = 12;
    field.source = { x: sx, z: sz, dbm: anchor.dbm, estimated: true };
    field.calibC = anchor.dbm + 30 * Math.log10(d0);
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let count = 0;
    for (let iz = 0; iz < n; iz++) {
      const z = field.cz - field.halfZ + ((iz + 0.5) / n) * (2 * field.halfZ);
      for (let ix = 0; ix < n; ix++) {
        const x = field.cx - field.halfX + ((ix + 0.5) / n) * (2 * field.halfX);
        const idx = iz * n + ix;
        const d = Math.hypot(x - sx, z - sz);
        const dbm = clamp(anchor.dbm - 30 * Math.log10(Math.max(d, 0.8) / d0), FIELD_MIN_DBM, -25);
        field.data[idx] = dbm;
        field.anomaly[idx] = 0;
        field.grad[idx] = clamp(30 / (Math.LN10 * Math.max(d, 1.2)), 0, 18);
        field.nearestDist[idx] = d;
        min = Math.min(min, dbm);
        max = Math.max(max, dbm);
        sum += dbm;
        count++;
      }
    }
    field.validCount = count;
    field.minDbm = min;
    field.maxDbm = max;
    field.meanDbm = sum / Math.max(1, count);
    // 单点/径向模式也统计已采集到的 WiFi 源，供“多 WiFi 信号判断”面板显示进度
    const nativeAps = collectNativeAps(snap);
    const elig = nativeAps.filter((a) => a.sites.length >= 2);
    field.multi = {
      totalAp: nativeAps.length,
      fusedAp: elig.length,
      names: elig.map((a) => a.ssid).slice(0, 6),
      consensusCells: 0,
      barriers: 0,
    };
    field.apLocations = localizeAps(snap);
    field.triangle = computeTriangle(snap, field);
    field.wallScan = computeWallScan(field);
    writeTexture(field);
    return field;
  }

  // ---- 多站位：IDW 空间场 ----
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const include = (x: number, z: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  };
  sites.forEach((s) => include(s.x, s.z));
  snap.nodes.forEach((nd) => include(nd.x, nd.z));

  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  const halfX = clamp(Math.max((maxX - minX) / 2 + 4, 10), 10, 52);
  const halfZ = clamp(Math.max((maxZ - minZ) / 2 + 4, 10), 10, 52);
  field.mode = 'idw';
  field.cx = cx;
  field.cz = cz;
  field.halfX = halfX;
  field.halfZ = halfZ;

  const dx = (2 * halfX) / n;
  const dz = (2 * halfZ) / n;

  // 估算 AP 源点：只使用 PC 原生 RSSI 样本（手机代理 dBm 只是链路质量，且会被整体抬高，
  // 混入后会让最强窗口只剩手机样本，把 WiFi 源点错误地钉在手机节点位置上）。
  // 有 ≥2 个原生站位时用最强 8 dB 窗口加权质心；只有一个原生站位（或没有原生样本）时，
  // 按 RSSI 测距 + 自动方位放在站位外侧，避免源点与节点重合。
  const nativeSites = sites.filter((s) => s.kind === 'rssi');
  const estSites = nativeSites.length > 0 ? nativeSites : sites;
  const estPos = new Set(estSites.map((s) => `${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`));
  let source: FieldSource;
  if (estPos.size < 2) {
    const anchor = estSites.reduce((best, s) => (s.dbm > best.dbm ? s : best), estSites[0]);
    const d = rangeFromRssi(anchor.dbm);
    const ang = hashAngle(bssid ?? '00:00:00:00:00:00');
    source = {
      x: anchor.x + Math.cos(ang) * d,
      z: anchor.z + Math.sin(ang) * d,
      dbm: anchor.dbm,
      estimated: true,
    };
  } else {
    const sorted = [...estSites].sort((a, b) => b.dbm - a.dbm);
    const maxDbm = sorted[0].dbm;
    // 仅取最强 8 dB 窗口内的站点做加权质心（按功率比加权），避免把较弱的远端站位拉向源点
    const top = sorted
      .filter((s) => s.dbm >= maxDbm - 8)
      .slice(0, Math.max(2, Math.ceil(sorted.length * 0.25)));
    let sw = 0;
    let sx = 0;
    let sz = 0;
    for (const s of top) {
      const w = Math.max(0.06, Math.pow(10, (s.dbm - maxDbm) / 10));
      sw += w;
      sx += s.x * w;
      sz += s.z * w;
    }
    source = {
      x: sw > 0 ? sx / sw : estSites[0].x,
      z: sw > 0 ? sz / sw : estSites[0].z,
      dbm: maxDbm,
      estimated: true,
    };
  }
  field.source = source;

  // 自由空间参考标定：C = median(dbm + 25·log10(d))
  const cs = sites.map((s) => {
    const d = Math.max(Math.hypot(s.x - source.x, s.z - source.z), 1);
    return s.dbm + 25 * Math.log10(d);
  });
  field.calibC = median(cs);

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let valid = 0;
  for (let iz = 0; iz < n; iz++) {
    const z = cz - halfZ + (iz + 0.5) * dz;
    for (let ix = 0; ix < n; ix++) {
      const x = cx - halfX + (ix + 0.5) * dx;
      const idx = iz * n + ix;
      let wsum = 0;
      let vsum = 0;
      let nearest = Infinity;
      for (let k = 0; k < sites.length; k++) {
        const s = sites[k];
        const ddx = x - s.x;
        const ddz = z - s.z;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 < nearest) nearest = d2;
        // 平滑反距离权重（p=2）：远处采样快速衰减，避免把局部峰值抹平，同时保留站位间的连续过渡
        const t = d2 + 0.55;
        const w = 1 / (t * t);
        wsum += w;
        vsum += w * s.dbm;
      }
      const dbm = clamp(vsum / wsum, FIELD_MIN_DBM - 6, -22);
      field.data[idx] = dbm;
      field.nearestDist[idx] = Math.sqrt(nearest);
      const dSrc = Math.max(Math.hypot(x - source.x, z - source.z), 1);
      const expected = field.calibC - 25 * Math.log10(dSrc);
      field.anomaly[idx] = expected - dbm;
      min = Math.min(min, dbm);
      max = Math.max(max, dbm);
      sum += dbm;
      valid++;
    }
  }
  field.validCount = valid;
  field.minDbm = min;
  field.maxDbm = max;
  field.meanDbm = sum / Math.max(1, valid);

  // 梯度幅值（dB/m）
  for (let iz = 0; iz < n; iz++) {
    for (let ix = 0; ix < n; ix++) {
      const idx = iz * n + ix;
      const xl = field.data[iz * n + Math.max(0, ix - 1)];
      const xr = field.data[iz * n + Math.min(n - 1, ix + 1)];
      const zu = field.data[Math.max(0, iz - 1) * n + ix];
      const zd = field.data[Math.min(n - 1, iz + 1) * n + ix];
      const gx = (xr - xl) / ((ix > 0 && ix < n - 1 ? 2 : 1) * dx);
      const gz = (zd - zu) / ((iz > 0 && iz < n - 1 ? 2 : 1) * dz);
      field.grad[idx] = Math.min(20, Math.hypot(gx, gz));
    }
  }

  // 推断遮挡带：自由空间衰减残差高 + 局部梯度明显，且必须被实测采样覆盖
  inferBarriers(field, dx, dz);
  // 多 WiFi 源联合推断：每个 AP 独立算残差场，再在跨 AP 共识残差上提取共享遮挡结构
  fuseMultiSource(snap, field, dx, dz);
  // 自动定位全部 WiFi 信号源（≥3 站位三边最小二乘；单/双站位自动测距定向）
  field.apLocations = localizeAps(snap);
  field.triangle = computeTriangle(snap, field);
  field.wallScan = computeWallScan(field);
  writeTexture(field);
  return field;
}

/**
 * 手机 / 网关 / 电脑 三角定位（近似）：
 * - 电脑固定在 (0,0)；
 * - 网关锚点优先取已自动定位的当前连接 AP 位置，否则用电脑连接 RSSI 估距放在 +X，
 *   再退化为 PC↔网关 RTT 的经验伪距；
 * - 手机点取协同节点当前平面位置；三条边分别标注 PC↔手机 RTT、PC↔网关 RTT、手机↔网关 HTTP RTT。
 */
function computeTriangle(snap: Snapshot, field: FieldGrid): TriangulationInfo {
  const pcNode = snap.nodes.find((n) => n.kind === 'pc');
  const pc: TriPoint = {
    role: 'pc',
    label: '电脑 PC',
    x: pcNode?.x ?? 0,
    z: pcNode?.z ?? 0,
    rttMs: null,
    dbm: pcNode?.dbm ?? snap.connected?.rssi ?? null,
  };
  const gatewayIp = snap.gateway?.ip ?? null;
  let gw: TriPoint | null = null;
  if (gatewayIp || snap.connected) {
    let gx = 0;
    let gz = 0;
    let located = false;
    const conn = snap.connected;
    if (conn) {
      const hit = field.apLocations.find((l) => l.bssids.includes(conn.bssid));
      if (hit) {
        gx = hit.x;
        gz = hit.z;
        located = true;
      } else if (conn.rssi < 0) {
        const d = rangeFromRssi(conn.rssi);
        gx = pc.x + d;
        gz = pc.z;
        located = true;
      }
    }
    if (!located) {
      const rtt = snap.gateway?.pcRttMs;
      const d = rtt != null ? clamp(rtt * 3 + 2, 3, 18) : 8;
      gx = pc.x + d;
      gz = pc.z;
    }
    gw = {
      role: 'gateway',
      label: '网关/AP',
      x: Math.round(gx * 100) / 100,
      z: Math.round(gz * 100) / 100,
      rttMs: snap.gateway?.pcRttMs ?? null,
      dbm: conn?.rssi ?? null,
    };
  }
  const phoneNode = snap.nodes
    .filter((n) => n.kind === 'mobile' && n.online)
    .sort((a, b) => b.lastSeenMs - a.lastSeenMs)[0];
  let phone: TriPoint | null = null;
  if (phoneNode) {
    phone = {
      role: 'phone',
      label: phoneNode.name || '手机',
      x: phoneNode.x,
      z: phoneNode.z,
      rttMs: phoneNode.rttMs,
      dbm: phoneNode.dbm,
    };
  }
  const edges: TriEdge[] = [];
  if (phone) {
    edges.push({
      a: 'pc',
      b: 'phone',
      rttMs: phone.rttMs,
      distM: Math.hypot(phone.x - pc.x, phone.z - pc.z),
    });
  }
  if (gw) {
    edges.push({
      a: 'pc',
      b: 'gateway',
      rttMs: gw.rttMs,
      distM: Math.hypot(gw.x - pc.x, gw.z - pc.z),
    });
  }
  if (phone && gw) {
    edges.push({
      a: 'phone',
      b: 'gateway',
      rttMs: phoneNode?.gatewayRttMs ?? null,
      distM: Math.hypot(phone.x - gw.x, phone.z - gw.z),
    });
  }
  const active = !!phone && !!gw;
  const note = active
    ? `三角定位：手机→网关 ${phoneNode?.gatewayRttMs != null ? phoneNode.gatewayRttMs.toFixed(1) + ' ms' : '待探测'} · PC→网关 ${
        gw?.rttMs != null ? gw.rttMs.toFixed(1) + ' ms' : '待探测'
      } · 手机→PC ${phone?.rttMs != null ? phone.rttMs.toFixed(1) + ' ms' : '—'}（RTT 近似）`
    : !phone
      ? `网关 ${gatewayIp ?? '未发现'} · 等待手机加入协同后形成三角定位`
      : `等待网关探测（PC→网关 RTT）`;
  return { active, pc, phone, gateway: gw, edges, gatewayIp, note };
}

/** 三维遮挡物 / 墙面扫描：把残差推断出的遮挡体按长度+高度分层体素化（X,Z × 7 层高度）。 */
function computeWallScan(field: FieldGrid): WallScanInfo {
  const layers = 7;
  const heightM = 2.8;
  const voxelSize = 0.6;
  const wallSegments: WallSegment3D[] = field.barriers.map((b) => {
    const cols = Math.max(1, Math.ceil(b.length / voxelSize));
    return {
      id: b.id,
      x: b.x,
      z: b.z,
      ax: b.ax,
      az: b.az,
      length: b.length,
      thickness: b.thickness,
      lossDb: b.lossDb,
      heightM,
      layers,
      voxels: cols * layers,
      sources: b.sources,
    };
  });
  const voxelCount = wallSegments.reduce((s, w) => s + w.voxels, 0);
  return {
    active: wallSegments.length > 0,
    voxelCount,
    wallSegments,
    note:
      wallSegments.length > 0
        ? `3D 墙面扫描：${wallSegments.length} 段 × ${layers} 层（${heightM.toFixed(1)} m 高）· ${voxelCount} 体素`
        : '尚未扫描到墙面遮挡（需要多位置采样残差达到阈值）',
  };
}

function rangeFromRssi(dbm: number): number {
  return clamp(Math.pow(10, (-30 - dbm) / 30), 1.2, 30);
}

/** 用自由空间对数距离模型自动定位每个 WiFi 源：自动判断可用站位数量并选择定位方法。 */
function localizeAps(snap: Snapshot): ApLocation[] {
  const aps = collectNativeAps(snap);
  // 同一个 WiFi（相同 SSID）的双频 / Mesh / 多 BSSID 记录合并为一个信号源；
  // 隐藏网络没有可比较的 SSID，只能按 BSSID 各自成组。
  interface SourceGroup {
    ssid: string;
    bssid: string;
    bssids: string[];
    sites: FieldSite[];
    latest: FieldSite;
    latestId: number;
  }
  const groups = new Map<string, SourceGroup>();
  for (const ap of aps) {
    const hidden = !ap.ssid || ap.ssid === '隐藏网络' || ap.ssid.startsWith('AP ');
    const key = hidden ? `bssid:${ap.bssid}` : `ssid:${ap.ssid}`;
    let g = groups.get(key);
    const lastSite = ap.sites[ap.sites.length - 1];
    if (!g) {
      g = {
        ssid: ap.ssid,
        bssid: ap.bssid,
        bssids: [ap.bssid],
        sites: [],
        latest: lastSite,
        latestId: ap.latestId,
      };
      groups.set(key, g);
    } else {
      if (!g.bssids.includes(ap.bssid)) g.bssids.push(ap.bssid);
      if (ap.latestId >= g.latestId) {
        g.latestId = ap.latestId;
        g.latest = lastSite;
        g.bssid = ap.bssid;
      }
    }
    for (const s of ap.sites) g.sites.push(s);
  }

  const out: ApLocation[] = [];
  for (const ap of groups.values()) {
    const sites = ap.sites;
    const latest = ap.latest;
    const posKey = new Set(sites.map((s) => `${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`));
    const stationCount = posKey.size;

    // 1) ≥3 个非重合站位：对数距离模型最小二乘（未知每 AP 参考功率 P0，最小化残差方差）
    if (stationCount >= 3) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const s of sites) {
        minX = Math.min(minX, s.x);
        maxX = Math.max(maxX, s.x);
        minZ = Math.min(minZ, s.z);
        maxZ = Math.max(maxZ, s.z);
      }
      const pad = 22;
      const evalPos = (x: number, z: number): { rms: number; p0: number } => {
        let sum = 0;
        const vals: number[] = [];
        for (const s of sites) {
          const d = Math.max(Math.hypot(s.x - x, s.z - z), 1);
          const v = s.dbm + 25 * Math.log10(d);
          vals.push(v);
          sum += v;
        }
        const mean = sum / vals.length;
        let sq = 0;
        for (const v of vals) sq += (v - mean) * (v - mean);
        return { rms: Math.sqrt(sq / vals.length), p0: mean };
      };
      let bestX = 0;
      let bestZ = 0;
      let bestRms = Infinity;
      const step = 0.9;
      for (let x = minX - pad; x <= maxX + pad; x += step) {
        for (let z = minZ - pad; z <= maxZ + pad; z += step) {
          const r = evalPos(x, z).rms;
          if (r < bestRms) {
            bestRms = r;
            bestX = x;
            bestZ = z;
          }
        }
      }
      let rx = bestX;
      let rz = bestZ;
      for (let x = bestX - 1.2; x <= bestX + 1.2; x += 0.15) {
        for (let z = bestZ - 1.2; z <= bestZ + 1.2; z += 0.15) {
          const r = evalPos(x, z).rms;
          if (r < bestRms) {
            bestRms = r;
            rx = x;
            rz = z;
          }
        }
      }
      // 厘米级精修：在最优解附近按 1 cm 步长搜索
      const midX = rx;
      const midZ = rz;
      for (let x = midX - 0.25; x <= midX + 0.25; x += 0.01) {
        for (let z = midZ - 0.25; z <= midZ + 0.25; z += 0.01) {
          const r = evalPos(x, z).rms;
          if (r < bestRms) {
            bestRms = r;
            rx = x;
            rz = z;
          }
        }
      }
      if (Number.isFinite(bestRms) && bestRms <= 9.5) {
        const near = sites.reduce((m, s) => Math.min(m, Math.hypot(s.x - rx, s.z - rz)), Infinity);
        out.push({
          bssid: ap.bssid,
          bssids: ap.bssids,
          ssid: ap.ssid,
          dbm: latest.dbm,
          x: Math.round(rx * 100) / 100,
          z: Math.round(rz * 100) / 100,
          distance: near,
          stations: stationCount,
          residualDb: bestRms,
          method: 'trilateration',
          estimated: false,
        });
        continue;
      }
    }

    // 2) 双站位：两圆交会，取与 BSSID 方位一致的交点
    if (stationCount === 2) {
      let s1 = sites[0];
      let s2 = sites[1];
      let sep = Math.hypot(s2.x - s1.x, s2.z - s1.z);
      for (let i = 0; i < sites.length; i++) {
        for (let j = i + 1; j < sites.length; j++) {
          const d = Math.hypot(sites[j].x - sites[i].x, sites[j].z - sites[i].z);
          if (d > sep) {
            sep = d;
            s1 = sites[i];
            s2 = sites[j];
          }
        }
      }
      const d1 = rangeFromRssi(s1.dbm);
      const d2 = rangeFromRssi(s2.dbm);
      const ok = sep > 0.25 && Math.abs(d1 - d2) <= sep + 1.5 && sep <= d1 + d2 + 1.5;
      if (ok) {
        const ux = (s2.x - s1.x) / sep;
        const uz = (s2.z - s1.z) / sep;
        const a = (d1 * d1 - d2 * d2 + sep * sep) / (2 * sep);
        const h = Math.sqrt(Math.max(0, d1 * d1 - a * a));
        const mx = s1.x + ux * a;
        const mz = s1.z + uz * a;
        const c1 = { x: mx - uz * h, z: mz + ux * h };
        const c2 = { x: mx + uz * h, z: mz - ux * h };
        const ang = hashAngle(ap.bssid);
        const pick = Math.cos(ang) * (c1.x - mx) + Math.sin(ang) * (c1.z - mz) >= 0 ? c1 : c2;
        out.push({
          bssid: ap.bssid,
          bssids: ap.bssids,
          ssid: ap.ssid,
          dbm: latest.dbm,
          x: Math.round(pick.x * 100) / 100,
          z: Math.round(pick.z * 100) / 100,
          distance: Math.min(d1, d2),
          stations: stationCount,
          residualDb: null,
          method: 'two-station',
          estimated: true,
        });
        continue;
      }
    }

    // 3) 多站位但三边定位失败：强信号加权质心
    if (stationCount >= 2) {
      const maxDbm = Math.max(...sites.map((s) => s.dbm));
      let sw = 0;
      let sx = 0;
      let sz = 0;
      for (const s of sites) {
        const w = Math.max(0.05, Math.pow(10, (s.dbm - maxDbm) / 10));
        sw += w;
        sx += s.x * w;
        sz += s.z * w;
      }
      out.push({
        bssid: ap.bssid,
        bssids: ap.bssids,
        ssid: ap.ssid,
        dbm: latest.dbm,
        x: Math.round((sx / sw) * 100) / 100,
        z: Math.round((sz / sw) * 100) / 100,
        distance: rangeFromRssi(latest.dbm),
        stations: stationCount,
        residualDb: null,
        method: 'weighted',
        estimated: true,
      });
      continue;
    }

    // 4) 单站位：自动按 RSSI 测距 + 自动方位（无法测向，仅作为自动估算位置）
    const d = rangeFromRssi(latest.dbm);
    const ang = hashAngle(ap.bssid);
    out.push({
      bssid: ap.bssid,
      bssids: ap.bssids,
      ssid: ap.ssid,
      dbm: latest.dbm,
      x: Math.round((latest.x + Math.cos(ang) * d) * 100) / 100,
      z: Math.round((latest.z + Math.sin(ang) * d) * 100) / 100,
      distance: d,
      stations: stationCount,
      residualDb: null,
      method: 'range',
      estimated: true,
    });
  }
  out.sort((a, b) => b.dbm - a.dbm);
  return out.slice(0, 12);
}

function inferBarriers(field: FieldGrid, dx: number, dz: number): void {
  const n = field.n;
  const total = n * n;
  if (field.mode !== 'idw' || field.sites.length < 4 || field.positionCount < 3) return;

  const anomalies: number[] = [];
  for (let i = 0; i < total; i++) anomalies.push(field.anomaly[i]);
  const medAnom = median(anomalies);
  const threshold = Math.max(6.5, medAnom + 3.0);
  field.anomalyThreshold = threshold;

  const cand = new Uint8Array(total);
  let candCount = 0;
  for (let iz = 1; iz < n - 1; iz++) {
    for (let ix = 1; ix < n - 1; ix++) {
      const idx = iz * n + ix;
      if (
        // 只在实测站位附近判遮挡：站位稀疏时 IDW 插值空档的残差不算遮挡，避免误报
        field.nearestDist[idx] <= 1.35 &&
        field.anomaly[idx] >= threshold &&
        field.grad[idx] >= 1.1 &&
        field.data[idx] >= field.minDbm + 1.5
      ) {
        cand[idx] = 1;
        candCount++;
      }
    }
  }
  if (candCount < 3) return;

  const seen = new Uint8Array(total);
  const stack: number[] = [];
  const barriers: Barrier[] = [];
  const maxCells = Math.max(8, Math.floor(field.validCount * 0.3));

  for (let start = 0; start < total; start++) {
    if (!cand[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const comp: number[] = [];
    while (stack.length) {
      const cur = stack.pop()!;
      comp.push(cur);
      const ix = cur % n;
      const iz = (cur / n) | 0;
      const neigh = [
        [ix - 1, iz],
        [ix + 1, iz],
        [ix, iz - 1],
        [ix, iz + 1],
      ];
      for (const [nx, nz] of neigh) {
        if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
        const ni = nz * n + nx;
        if (cand[ni] && !seen[ni]) {
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    if (comp.length < 3 || comp.length > maxCells) continue;

    // PCA：把不规则的衰减残差区域拟合成一段带方向的遮挡体
    let mx = 0;
    let mz = 0;
    let gsum = 0;
    let asum = 0;
    for (const idx of comp) {
      const ix = idx % n;
      const iz = (idx / n) | 0;
      mx += field.cx - field.halfX + (ix + 0.5) * dx;
      mz += field.cz - field.halfZ + (iz + 0.5) * dz;
      gsum += field.grad[idx];
      asum += field.anomaly[idx];
    }
    mx /= comp.length;
    mz /= comp.length;
    let sxx = 0;
    let sxz = 0;
    let szz = 0;
    for (const idx of comp) {
      const ix = idx % n;
      const iz = (idx / n) | 0;
      const px = field.cx - field.halfX + (ix + 0.5) * dx - mx;
      const pz = field.cz - field.halfZ + (iz + 0.5) * dz - mz;
      sxx += px * px;
      sxz += px * pz;
      szz += pz * pz;
    }
    sxx /= comp.length;
    sxz /= comp.length;
    szz /= comp.length;
    const tr = sxx + szz;
    const det = sxx * szz - sxz * sxz;
    const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
    const l1 = Math.max(0, tr / 2 + disc);
    const l2 = Math.max(0, tr / 2 - disc);
    const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz);
    const ax = Math.cos(theta);
    const az = Math.sin(theta);
    const length = clamp(3.4 * Math.sqrt(l1), 1.4, 9.5);
    const thickness = clamp(3.4 * Math.sqrt(Math.max(l2, 0.015)), 0.28, 1.6);
    const lossDb = clamp(asum / comp.length, 3, 24);
    barriers.push({
      id: 0,
      x: mx,
      z: mz,
      ax,
      az,
      length,
      thickness,
      lossDb,
      gradient: gsum / comp.length,
      cells: comp.length,
      sources: 1,
    });
  }

  barriers.sort((a, b) => b.lossDb * b.cells - a.lossDb * a.cells);
  const limited = barriers.slice(0, 6);
  limited.forEach((b, i) => (b.id = i));
  field.barriers = limited;
}

// ---------------------------------------------------------------------------
// 多 WiFi 源联合推断遮挡结构
// 1) 每个有 ≥2 个原生 RSSI 站位的 AP 独立重建自己的 IDW 场与衰减残差；
// 2) 同一网格单元上若有 ≥2 个 AP 同时出现高残差 + 高梯度，记为“跨源共识”；
// 3) 对共识区域做连通域 + PCA，得到共享遮挡体，并与单源推断结果合并去重。
// 没有预设户型：遮挡体的位置/方向/损耗全部来自多 AP 实测残差。
// ---------------------------------------------------------------------------

interface NativeAp {
  bssid: string;
  ssid: string;
  sites: FieldSite[];
  latestId: number;
}

function collectNativeAps(snap: Snapshot): NativeAp[] {
  const byAp = new Map<string, Map<string, Sample>>();
  for (const s of snap.samples) {
    if (s.kind !== 'rssi' || !s.bssid) continue;
    const key = `${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`;
    let cells = byAp.get(s.bssid);
    if (!cells) {
      cells = new Map();
      byAp.set(s.bssid, cells);
    }
    const prev = cells.get(key);
    if (!prev || s.id > prev.id) cells.set(key, s);
  }
  const out: NativeAp[] = [];
  for (const [bssid, cells] of byAp) {
    const list = [...cells.values()].sort((a, b) => a.id - b.id).slice(-90);
    const net = snap.networks.find((n) => n.bssid === bssid);
    out.push({
      bssid,
      ssid: net?.ssid || `AP ${bssid.slice(-5)}`,
      sites: list.map((s) => ({ x: s.x, z: s.z, dbm: s.dbm, kind: 'rssi', nodeId: s.nodeId })),
      latestId: list.length ? list[list.length - 1].id : 0,
    });
  }
  return out;
}

function fuseMultiSource(snap: Snapshot, field: FieldGrid, dx: number, dz: number): void {
  const total = field.n * field.n;
  const aps = collectNativeAps(snap);
  const info: MultiSourceInfo = {
    totalAp: aps.length,
    fusedAp: 0,
    names: [],
    consensusCells: 0,
    barriers: 0,
  };
  field.multi = info;
  // 单节点扫描：只围绕锁定 AP 建模，不做跨源融合
  if (snap.singleNode || aps.length < 2) return;

  const contributors = aps.filter((a) => a.sites.length >= 2);
  info.fusedAp = contributors.length;
  info.names = contributors.map((a) => a.ssid).slice(0, 6);
  if (contributors.length < 2) return;

  const n = field.n;
  const sumAnom = new Float32Array(total);
  const sumGrad = new Float32Array(total);
  const support = new Uint16Array(total);

  for (const ap of contributors) {
    const sites = ap.sites;
    // 与主求解一致的源点估计：最强 8 dB 窗口功率加权质心
    const sorted = [...sites].sort((a, b) => b.dbm - a.dbm);
    const maxDbm = sorted[0].dbm;
    const top = sorted
      .filter((s) => s.dbm >= maxDbm - 8)
      .slice(0, Math.max(2, Math.ceil(sorted.length * 0.25)));
    let sw = 0;
    let sx = 0;
    let sz = 0;
    for (const s of top) {
      const w = Math.max(0.06, Math.pow(10, (s.dbm - maxDbm) / 10));
      sw += w;
      sx += s.x * w;
      sz += s.z * w;
    }
    const srcX = sw > 0 ? sx / sw : sites[0].x;
    const srcZ = sw > 0 ? sz / sw : sites[0].z;
    const cs = sites.map((s) => {
      const d = Math.max(Math.hypot(s.x - srcX, s.z - srcZ), 1);
      return s.dbm + 25 * Math.log10(d);
    });
    const calibC = median(cs);

    const data = new Float32Array(total);
    const anomaly = new Float32Array(total);
    const grad = new Float32Array(total);
    const nearest = new Float32Array(total);
    const allAnom: number[] = [];
    let minDbm = Infinity;
    for (let iz = 0; iz < n; iz++) {
      const z = field.cz - field.halfZ + (iz + 0.5) * dz;
      for (let ix = 0; ix < n; ix++) {
        const x = field.cx - field.halfX + (ix + 0.5) * dx;
        const idx = iz * n + ix;
        let wsum = 0;
        let vsum = 0;
        let near = Infinity;
        for (let k = 0; k < sites.length; k++) {
          const s = sites[k];
          const ddx = x - s.x;
          const ddz = z - s.z;
          const d2 = ddx * ddx + ddz * ddz;
          if (d2 < near) near = d2;
          const t = d2 + 0.55;
          const w = 1 / (t * t);
          wsum += w;
          vsum += w * s.dbm;
        }
        const dbm = clamp(vsum / wsum, FIELD_MIN_DBM - 6, -22);
        data[idx] = dbm;
        nearest[idx] = Math.sqrt(near);
        const dSrc = Math.max(Math.hypot(x - srcX, z - srcZ), 1);
        const anom = calibC - 25 * Math.log10(dSrc) - dbm;
        anomaly[idx] = anom;
        allAnom.push(anom);
        if (dbm < minDbm) minDbm = dbm;
      }
    }
    for (let iz = 0; iz < n; iz++) {
      for (let ix = 0; ix < n; ix++) {
        const idx = iz * n + ix;
        const xl = data[iz * n + Math.max(0, ix - 1)];
        const xr = data[iz * n + Math.min(n - 1, ix + 1)];
        const zu = data[Math.max(0, iz - 1) * n + ix];
        const zd = data[Math.min(n - 1, iz + 1) * n + ix];
        const gx = (xr - xl) / ((ix > 0 && ix < n - 1 ? 2 : 1) * dx);
        const gz = (zd - zu) / ((iz > 0 && iz < n - 1 ? 2 : 1) * dz);
        grad[idx] = Math.min(20, Math.hypot(gx, gz));
      }
    }
    const threshold = Math.max(6.0, median(allAnom) + 2.5);
    for (let idx = 0; idx < total; idx++) {
      if (
        nearest[idx] <= 1.35 &&
        anomaly[idx] >= threshold &&
        grad[idx] >= 0.9 &&
        data[idx] >= minDbm + 1.0
      ) {
        sumAnom[idx] += anomaly[idx];
        sumGrad[idx] += grad[idx];
        support[idx]++;
      }
    }
  }

  const fusedAnom = new Float32Array(total);
  const fusedGrad = new Float32Array(total);
  const cand = new Uint8Array(total);
  let validCells = 0;
  let candCount = 0;
  for (let idx = 0; idx < total; idx++) {
    if (support[idx] === 0) continue;
    validCells++;
    fusedAnom[idx] = sumAnom[idx] / support[idx];
    fusedGrad[idx] = sumGrad[idx] / support[idx];
    if (support[idx] >= 2 && fusedAnom[idx] >= 4.5 && fusedGrad[idx] >= 0.85) {
      cand[idx] = 1;
      candCount++;
    }
  }
  info.consensusCells = candCount;
  if (candCount < 3) return;

  const seen = new Uint8Array(total);
  const stack: number[] = [];
  const fused: Barrier[] = [];
  const maxCells = Math.max(8, Math.floor(Math.max(1, validCells) * 0.3));

  for (let start = 0; start < total; start++) {
    if (!cand[start] || seen[start]) continue;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    const comp: number[] = [];
    while (stack.length) {
      const cur = stack.pop()!;
      comp.push(cur);
      const ix = cur % n;
      const iz = (cur / n) | 0;
      for (const [nx, nz] of [
        [ix - 1, iz],
        [ix + 1, iz],
        [ix, iz - 1],
        [ix, iz + 1],
      ]) {
        if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
        const ni = nz * n + nx;
        if (cand[ni] && !seen[ni]) {
          seen[ni] = 1;
          stack.push(ni);
        }
      }
    }
    if (comp.length < 3 || comp.length > maxCells) continue;

    let mx = 0;
    let mz = 0;
    let gsum = 0;
    let asum = 0;
    let ssum = 0;
    for (const idx of comp) {
      const ix = idx % n;
      const iz = (idx / n) | 0;
      mx += field.cx - field.halfX + (ix + 0.5) * dx;
      mz += field.cz - field.halfZ + (iz + 0.5) * dz;
      gsum += fusedGrad[idx];
      asum += fusedAnom[idx];
      ssum += support[idx];
    }
    mx /= comp.length;
    mz /= comp.length;
    let sxx = 0;
    let sxz = 0;
    let szz = 0;
    for (const idx of comp) {
      const ix = idx % n;
      const iz = (idx / n) | 0;
      const px = field.cx - field.halfX + (ix + 0.5) * dx - mx;
      const pz = field.cz - field.halfZ + (iz + 0.5) * dz - mz;
      sxx += px * px;
      sxz += px * pz;
      szz += pz * pz;
    }
    sxx /= comp.length;
    sxz /= comp.length;
    szz /= comp.length;
    const tr = sxx + szz;
    const det = sxx * szz - sxz * sxz;
    const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
    const l1 = Math.max(0, tr / 2 + disc);
    const l2 = Math.max(0, tr / 2 - disc);
    const theta = 0.5 * Math.atan2(2 * sxz, sxx - szz);
    fused.push({
      id: 0,
      x: mx,
      z: mz,
      ax: Math.cos(theta),
      az: Math.sin(theta),
      length: clamp(3.4 * Math.sqrt(l1), 1.4, 9.5),
      thickness: clamp(3.4 * Math.sqrt(Math.max(l2, 0.015)), 0.28, 1.6),
      lossDb: clamp(asum / comp.length, 3, 24),
      gradient: gsum / comp.length,
      cells: comp.length,
      sources: Math.max(2, Math.round(ssum / comp.length)),
    });
  }
  if (fused.length === 0) return;

  // 与单源推断结果合并去重：同一处遮挡保留并标注多源共识来源数
  let multiCount = 0;
  for (const mb of fused) {
    let merged = false;
    for (const e of field.barriers) {
      const dist = Math.hypot(e.x - mb.x, e.z - mb.z);
      const dirDot = Math.abs(e.ax * mb.ax + e.az * mb.az);
      if (dist <= Math.max(2.0, 0.45 * Math.min(e.length, mb.length) + 0.5) && dirDot >= 0.5) {
        e.x = (e.x + mb.x) / 2;
        e.z = (e.z + mb.z) / 2;
        e.lossDb = Math.max(e.lossDb, mb.lossDb);
        e.sources = Math.max(e.sources, mb.sources);
        e.cells = Math.max(e.cells, mb.cells);
        e.gradient = Math.max(e.gradient, mb.gradient);
        if (mb.cells >= e.cells) {
          e.ax = mb.ax;
          e.az = mb.az;
          e.length = Math.max(e.length, mb.length);
          e.thickness = Math.max(e.thickness, mb.thickness);
        }
        merged = true;
        break;
      }
    }
    if (!merged) field.barriers.push({ ...mb });
  }
  field.barriers.sort(
    (a, b) => b.lossDb * b.cells * (1 + 0.35 * (b.sources - 1)) - a.lossDb * a.cells * (1 + 0.35 * (a.sources - 1)),
  );
  const limited = field.barriers.slice(0, 6);
  limited.forEach((b, i) => (b.id = i));
  field.barriers = limited;
  multiCount = limited.filter((b) => b.sources >= 2).length;
  info.barriers = multiCount;
}

function writeTexture(field: FieldGrid): void {
  const total = field.n * field.n;
  const tex = field.tex;
  for (let i = 0; i < total; i++) {
    const dbm = field.data[i];
    const o = i * 4;
    if (Number.isNaN(dbm)) {
      tex[o] = 0;
      tex[o + 1] = 0;
      tex[o + 2] = 0;
      tex[o + 3] = 0;
      continue;
    }
    tex[o] = Math.round(rssiNorm(dbm) * 255);
    tex[o + 1] = Math.round(clamp(field.anomaly[i] / 24, 0, 1) * 255);
    tex[o + 2] = Math.round(clamp(field.grad[i] / 12, 0, 1) * 255);
    tex[o + 3] = 255;
  }
}

/** 在网格上取场强（双线性），超出范围或无效返回 null。 */
export function sampleFieldDbm(field: FieldGrid, x: number, z: number): number | null {
  if (field.mode === 'none') return null;
  const n = field.n;
  const fx = ((x - (field.cx - field.halfX)) / (2 * field.halfX)) * n - 0.5;
  const fz = ((z - (field.cz - field.halfZ)) / (2 * field.halfZ)) * n - 0.5;
  if (fx < 0 || fz < 0 || fx > n - 1 || fz > n - 1) return null;
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const at = (i: number, j: number) => field.data[j * n + i];
  const v00 = at(ix, iz);
  const v10 = at(ix + 1, iz);
  const v01 = at(ix, iz + 1);
  const v11 = at(ix + 1, iz + 1);
  if ([v00, v10, v01, v11].some((v) => Number.isNaN(v))) return null;
  return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
}

export function sampleAnomaly(field: FieldGrid, x: number, z: number): number | null {
  if (field.mode !== 'idw') return null;
  const n = field.n;
  const ix = Math.round(((x - (field.cx - field.halfX)) / (2 * field.halfX)) * n - 0.5);
  const iz = Math.round(((z - (field.cz - field.halfZ)) / (2 * field.halfZ)) * n - 0.5);
  if (ix < 0 || iz < 0 || ix >= n || iz >= n) return null;
  return field.anomaly[iz * n + ix];
}

// ---------------------------------------------------------------------------
// 射线 × 推断遮挡体 求交
// ---------------------------------------------------------------------------

export interface RayHit {
  x: number;
  z: number;
  lossDb: number;
  barrierId: number;
  t: number;
  sources: number;
}

export function computeRayHits(
  from: { x: number; z: number },
  to: { x: number; z: number },
  barriers: Barrier[],
): RayHit[] {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.6 || barriers.length === 0) return [];
  const step = Math.max(0.12, Math.min(0.3, 1.8 / dist));
  const hits: RayHit[] = [];
  const entered = new Map<number, RayHit>();
  for (let t = 0.06; t <= 0.94; t += step / dist) {
    const px = from.x + dx * t;
    const pz = from.z + dz * t;
    for (const b of barriers) {
      if (entered.has(b.id)) continue;
      const rx = px - b.x;
      const rz = pz - b.z;
      const along = rx * b.ax + rz * b.az;
      const across = -rx * b.az + rz * b.ax;
      if (Math.abs(along) <= b.length / 2 + 0.12 && Math.abs(across) <= b.thickness / 2 + 0.12) {
        const hit: RayHit = { x: px, z: pz, lossDb: b.lossDb, barrierId: b.id, t, sources: b.sources };
        entered.set(b.id, hit);
        hits.push(hit);
      }
    }
  }
  return hits.sort((a, b) => a.t - b.t);
}

// ---------------------------------------------------------------------------
// 诊断：节点链路事件、遮挡损耗与结论
// ---------------------------------------------------------------------------

export interface PathEvent {
  title: string;
  desc: string;
  db: string;
  kind: 'source' | 'hit' | 'node';
}

export interface FieldDiagnostics {
  node: DeviceNode;
  dbm: number | null;
  norm: number;
  grade: string;
  gradeDesc: string;
  distanceToSource: number | null;
  hits: RayHit[];
  totalLossDb: number;
  throughputText: string;
  throughputNote: string;
  fieldAtNode: number | null;
  anomalyAtNode: number | null;
  events: PathEvent[];
  verdictTitle: string;
  verdictDesc: string;
  verdictLevel: 'ok' | 'warn' | 'dim';
  source: FieldSource | null;
  targetPoint: { x: number; z: number };
}

export function buildDiagnostics(
  snap: Snapshot,
  field: FieldGrid,
  selectedNodeId: string,
): FieldDiagnostics {
  const node = snap.nodes.find((n) => n.id === selectedNodeId) ?? snap.nodes[0];
  const targetPoint = { x: node.x, z: node.z };
  const rawDbm = node.dbm;
  const dbm =
    rawDbm === null
      ? null
      : !node.native && field.proxyShiftDb !== 0
        ? clamp(rawDbm + field.proxyShiftDb, FIELD_MIN_DBM, -25)
        : rawDbm;
  const target = snap.networks.find((n) => n.bssid === snap.selectedBssid);
  const source = field.source;
  const hits = source ? computeRayHits(source, targetPoint, field.barriers) : [];
  const totalLossDb = hits.reduce((s, h) => s + h.lossDb, 0);
  const distanceToSource = source
    ? Math.hypot(targetPoint.x - source.x, targetPoint.z - source.z)
    : null;
  const fieldAtNode = sampleFieldDbm(field, targetPoint.x, targetPoint.z);
  const anomalyAtNode = sampleAnomaly(field, targetPoint.x, targetPoint.z);

  const events: PathEvent[] = [];
  if (source) {
    events.push({
      title: `${target ? target.ssid : '目标 WiFi 节点'} · 估算源点`,
      desc: source.estimated
        ? '由高信号采样点加权反推 / 径向合成，无预设 AP 位置与户型'
        : '由采样点反推',
      db: '源',
      kind: 'source',
    });
  }
  for (const h of hits) {
    events.push({
      title: `推断遮挡体 #${h.barrierId + 1}${h.sources >= 2 ? ` · ${h.sources} 个 WiFi 源共识` : ''}`,
      desc:
        h.sources >= 2
          ? `多个 AP 的衰减残差在同一区域一致偏高（多 WiFi 源联合推断），主链路推断附加损耗`
          : '链路穿过信号衰减残差带（由实测场自动识别）',
      db: `−${h.lossDb.toFixed(1)} dB`,
      kind: 'hit',
    });
  }
  if (dbm !== null) {
    const desc = node.native
      ? 'Windows WLAN API 实测 RSSI'
      : `RTT ${node.rttMs !== null ? node.rttMs.toFixed(1) : '—'} ms · 抖动 ${
          node.jitterMs !== null ? node.jitterMs.toFixed(1) : '—'
        } ms · 下行 ${node.downMbps !== null ? node.downMbps.toFixed(1) : '—'} Mbps${
          field.proxyShiftDb !== 0 ? ' · 已按本机 RSSI 标定' : ''
        }`;
    events.push({
      title: `${node.name} · ${node.native ? '原生 RSSI' : '等效链路代理'}`,
      desc,
      db: `${dbm.toFixed(0)}${node.native ? '' : ' 等效'}`,
      kind: 'node',
    });
  }

  const gradeInfo = dbm !== null ? signalGrade(dbm) : { grade: '—', desc: '等待该节点上报采样' };
  let throughputText = '—';
  let throughputNote = '等待采样';
  if (node.native && dbm !== null) {
    throughputText = `~${estimateThroughputMbps(dbm)} Mbps`;
    throughputNote = '模型估算';
  } else if (!node.native && node.downMbps !== null && node.downMbps > 0) {
    throughputText = `${node.downMbps.toFixed(0)} Mbps`;
    throughputNote = '手机实测下行';
  } else if (dbm !== null) {
    throughputText = `~${estimateThroughputMbps(dbm)} Mbps`;
    throughputNote = '等效估算';
  }

  let verdictTitle = '等待采样';
  let verdictDesc = '尚未获得可用信号采样。点击左侧「立即扫描」，或让手机浏览器扫码加入协同建图。';
  let verdictLevel: 'ok' | 'warn' | 'dim' = 'dim';
  if (dbm !== null) {
    if (hits.length > 0) {
      verdictTitle = '存在推断遮挡';
      verdictDesc = `链路穿过 ${hits.length} 处由信号场自动识别的衰减带，推断附加损耗约 ${totalLossDb.toFixed(
        1,
      )} dB。该结果来自 ${field.positionCount} 个空间站位 / ${field.siteCount} 个有效采样${
        node.native ? '' : '（手机端为 RTT/下行代理，非真实 RSSI）'
      }。`;
      verdictLevel = 'warn';
    } else if (field.mode === 'idw') {
      verdictTitle = '未见明显遮挡';
      verdictDesc = `当前链路未穿过推断遮挡体；场由 ${field.positionCount} 个空间站位 / ${field.siteCount} 个有效采样实时重建，继续采样会自动更新推断。`;
      verdictLevel = 'ok';
    } else if (field.mode === 'radial') {
      verdictTitle = '单点径向场';
      verdictDesc =
        '目前只有 1 个空间站位，3D 场由 RSSI 按自由空间衰减径向合成，无法反推遮挡体；让手机浏览器在多个位置采样后会自动构建空间与推断遮挡。';
      verdictLevel = 'dim';
    } else {
      verdictTitle = '等待采样';
      verdictDesc = '尚无足够采样构建空间场。';
    }
  }

  return {
    node,
    dbm,
    norm: dbm !== null ? rssiNorm(dbm) : 0,
    grade: node.online ? gradeInfo.grade : '离线',
    gradeDesc: node.online ? gradeInfo.desc : '等待该手机继续上报采样',
    distanceToSource,
    hits,
    totalLossDb,
    throughputText,
    throughputNote,
    fieldAtNode,
    anomalyAtNode,
    events,
    verdictTitle,
    verdictDesc,
    verdictLevel,
    source,
    targetPoint,
  };
}
