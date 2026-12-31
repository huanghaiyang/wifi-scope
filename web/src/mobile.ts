import './mobile.css';
import {
  buildField,
  computeRayHits,
  rssiCss,
  rssiNorm,
  rssiRgb,
  signalGrade,
  clamp,
  type FieldGrid,
} from './model';
import type { DeviceNode, Snapshot } from './types';

function byId<T extends Element = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少界面元素 #${id}`);
  return el as unknown as T;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

const el = {
  connState: byId('connState'),
  connText: byId('connText'),
  joinView: byId('joinView'),
  mainView: byId('mainView'),
  nameInput: byId<HTMLInputElement>('nameInput'),
  joinBtn: byId<HTMLButtonElement>('joinBtn'),
  joinTip: byId('joinTip'),
  signalValue: byId('signalValue'),
  signalGrade: byId('signalGrade'),
  signalRing: byId('signalRing'),
  signalArc: byId<SVGElement>('signalArc'),
  signalDot: byId('signalDot'),
  mRtt: byId('mRtt'),
  mJitter: byId('mJitter'),
  mDown: byId('mDown'),
  mCount: byId('mCount'),
  sampleBtn: byId<HTMLButtonElement>('sampleBtn'),
  modePill: byId('modePill'),
  targetName: byId('targetName'),
  targetSub: byId('targetSub'),
  map: byId<HTMLCanvasElement>('map'),
  mapCoord: byId('mapCoord'),
  mapHint: byId('mapHint'),
  rosterCount: byId('rosterCount'),
  roster: byId('mobileRoster'),
  leaveBtn: byId<HTMLButtonElement>('leaveBtn'),
  toast: byId('mToast'),
};

const SIGNAL_CIRC = 2 * Math.PI * 42;

let session: { deviceId: string; token: string } | null = null;
const DEVICE_UID_KEY = 'wifiscope-mobile-device-uid';
const AUTOJOIN_KEY = 'wifiscope-mobile-autojoin';
/** 手机唯一识别码：localStorage 为主、Cookie 兜底，刷新/重开浏览器保持不变 */
let deviceUid = '';
let selfName = '';
let selfX = 0;
let selfZ = 0;
let sampling = false;
let sampleChainRunning = false;
let kickSample = false;
let forceNextDown = true;
let sampleCountLocal = 0;
let downMbps = 0;
let gatewayRttMs: number | null = null;
let lastGatewayProbe = 0;

let latestSnap: Snapshot | null = null;
let latestField: FieldGrid | null = null;
let lastRevision = -1;
let pollTimer = 0;
let mapRaf = 0;
let lastMapDraw = 0;
let toastTimer = 0;

let fieldCanvas: HTMLCanvasElement | null = null;

function showToast(text: string, ms = 2200) {
  el.toast.textContent = text;
  el.toast.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.toast.classList.remove('show'), ms);
}

function setConn(ok: boolean, text?: string) {
  el.connState.className = `m-conn${ok ? ' on' : session ? ' err' : ''}`;
  el.connText.textContent =
    text ?? (ok ? (sampling ? '采样中' : '已连接 · 暂停') : session ? '连接中断，重试中' : '未加入');
}

// ---------------------------------------------------------------------------
// 唯一识别码 / 加入 / 退出
// ---------------------------------------------------------------------------

function isValidUid(v: string): boolean {
  return /^[A-Za-z0-9_.-]{6,96}$/.test(v);
}

function readCookie(name: string): string {
  try {
    const hit = document.cookie
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith(`${name}=`));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : '';
  } catch {
    return '';
  }
}

function genUid(): string {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID().toLowerCase();
  } catch {
    /* 非安全上下文可能不支持 randomUUID */
  }
  try {
    if (typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(16);
      crypto.getRandomValues(buf);
      const hex = [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    /* 忽略，走时间戳兜底 */
  }
  const rnd = () => Math.random().toString(36).slice(2, 10);
  return `m-${Date.now().toString(36)}-${rnd()}${rnd()}`;
}

function loadOrCreateDeviceUid(): string {
  let uid = '';
  try {
    uid = localStorage.getItem(DEVICE_UID_KEY) ?? '';
  } catch {
    uid = '';
  }
  if (!isValidUid(uid)) uid = readCookie(DEVICE_UID_KEY);
  if (!isValidUid(uid)) uid = genUid();
  persistDeviceUid(uid);
  return uid;
}

function persistDeviceUid(uid: string) {
  if (!isValidUid(uid)) return;
  deviceUid = uid;
  try {
    localStorage.setItem(DEVICE_UID_KEY, uid);
  } catch {
    /* 忽略隐私模式存储失败 */
  }
  try {
    document.cookie = `${DEVICE_UID_KEY}=${encodeURIComponent(uid)}; max-age=31536000; path=/; SameSite=Lax`;
  } catch {
    /* 忽略 Cookie 写入失败 */
  }
}

function setAutoJoin(on: boolean) {
  try {
    if (on) localStorage.setItem(AUTOJOIN_KEY, '1');
    else localStorage.removeItem(AUTOJOIN_KEY);
  } catch {
    /* 忽略 */
  }
}

function shortUid(uid?: string | null): string {
  if (!uid) return '—';
  const clean = uid.replace(/-/g, '');
  return clean.slice(-6).toUpperCase();
}

async function join() {
  if (session) return;
  const name = el.nameInput.value.trim() || `手机节点 ${Math.floor(Math.random() * 90 + 10)}`;
  if (!deviceUid) deviceUid = loadOrCreateDeviceUid();
  el.joinBtn.disabled = true;
  el.joinTip.classList.remove('err');
  el.joinTip.textContent = '正在加入协同建图…';
  try {
    const res = await fetch('/api/mobile/join', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, deviceUid }),
    });
    if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
    const data = (await res.json()) as {
      deviceId: string;
      token: string;
      node: DeviceNode;
      deviceUid?: string;
      rejoined?: boolean;
    };
    session = { deviceId: data.deviceId, token: data.token };
    if (data.deviceUid) persistDeviceUid(data.deviceUid);
    selfName = data.node.name;
    selfX = data.node.x;
    selfZ = data.node.z;
    sampleCountLocal = 0;
    downMbps = 0;
    lastRevision = -1;
    try {
      localStorage.setItem('wifiscope-mobile-name', name);
    } catch {
      /* 忽略隐私模式存储失败 */
    }
    setAutoJoin(true);
    el.joinView.classList.add('hidden');
    el.mainView.classList.remove('hidden');
    sampling = true;
    updateSampleButton();
    setConn(true, '采样中');
    updateCoord();
    updateTarget();
    renderRoster();
    startPolling();
    startMapLoop();
    void pollState();
    forceNextDown = true;
    void runSampleLoop();
    setConn(true, data.rejoined ? `已恢复 · 唯一码 ${shortUid(deviceUid)}` : `采样中 · 唯一码 ${shortUid(deviceUid)}`);
  } catch (err) {
    el.joinTip.classList.add('err');
    el.joinTip.textContent = `加入失败：${
      err instanceof Error ? err.message : String(err)
    }。请确认手机与 PC 连接同一个 Wi-Fi，且 PC 端 WiFiScope 正在运行。`;
  } finally {
    el.joinBtn.disabled = false;
  }
}

function handleLost(reason: string) {
  stopPolling();
  session = null;
  setAutoJoin(false);
  sampling = false;
  latestSnap = null;
  latestField = null;
  el.mainView.classList.add('hidden');
  el.joinView.classList.remove('hidden');
  setConn(false, '未加入');
  el.joinTip.classList.add('err');
  el.joinTip.textContent = reason;
  showToast('协同会话已结束，请重新加入', 2600);
}

async function leave() {
  const old = session;
  sampling = false;
  stopPolling();
  session = null;
  setAutoJoin(false);
  latestSnap = null;
  latestField = null;
  if (old) {
    try {
      await fetch('/api/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'remove_node', node_id: old.deviceId }),
      });
    } catch {
      /* 忽略退出通知失败 */
    }
  }
  el.mainView.classList.add('hidden');
  el.joinView.classList.remove('hidden');
  setConn(false, '未加入');
  el.joinTip.classList.remove('err');
  el.joinTip.textContent = '已退出协同；如需继续采样，请重新加入。';
  showToast('已退出协同建图');
}

// ---------------------------------------------------------------------------
// 状态轮询
// ---------------------------------------------------------------------------

async function fetchState(): Promise<Snapshot> {
  const res = await fetch('/api/state', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Snapshot;
}

async function pollState() {
  if (!session) return;
  try {
    const snap = await fetchState();
    if (session && !snap.nodes.some((n) => n.id === session!.deviceId)) {
      handleLost('PC 端已移除该节点（或 PC 端已重启），请重新加入协同。');
      return;
    }
    setConn(true);
    if (snap.revision !== lastRevision) {
      lastRevision = snap.revision;
      latestSnap = snap;
      latestField = buildField(snap);
      const me = snap.nodes.find((n) => n.id === session?.deviceId);
      if (me && !samplingActive()) {
        // 暂停采样时跟随服务端最近位置，避免显示不一致
        selfX = me.x;
        selfZ = me.z;
        updateCoord();
      }
      updateTarget();
      renderRoster();
      updateSignalUI(me ?? null);
    }
  } catch {
    setConn(false);
  }
}

function samplingActive(): boolean {
  return sampleChainRunning;
}

function startPolling() {
  stopPolling();
  pollTimer = window.setInterval(() => void pollState(), 1600);
}

function stopPolling() {
  if (pollTimer) window.clearInterval(pollTimer);
  pollTimer = 0;
}

// ---------------------------------------------------------------------------
// 采样循环：RTT / 抖动 / 下行 → 等效 dBm
// ---------------------------------------------------------------------------

async function measureDownMbps(): Promise<number> {
  const bytes = 262_144;
  const t0 = performance.now();
  const res = await fetch(`/api/blob?bytes=${bytes}&t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`blob ${res.status}`);
  const buf = await res.arrayBuffer();
  const dt = Math.max(1, performance.now() - t0);
  return clamp(((buf.byteLength * 8) / 1e6) / (dt / 1000), 0, 600);
}

/** 近似探测手机→网关 HTTP 往返时间（浏览器不能 ICMP，只能 HTTP no-cors） */
async function measureGatewayRtt(ip: string): Promise<number | null> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 650);
  const t0 = performance.now();
  try {
    await fetch(`http://${ip}/?ws_gw=${Date.now()}`, {
      mode: 'no-cors',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    const dt = performance.now() - t0;
    return dt <= 650 ? Math.round(dt * 10) / 10 : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

async function sampleOnce(forceDown: boolean) {
  if (!session) return;
  try {
    const rtts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const res = await fetch(`/api/ping?t=${Date.now()}-${i}`, { cache: 'no-store' });
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`ping ${res.status}`);
      rtts.push(performance.now() - t0);
      await sleep(35);
    }
    const rtt = rtts.reduce((a, b) => a + b, 0) / rtts.length;
    let jitter = 0;
    for (let i = 1; i < rtts.length; i++) jitter += Math.abs(rtts[i] - rtts[i - 1]);
    jitter = rtts.length > 1 ? jitter / (rtts.length - 1) : 0;

    if (forceDown || downMbps <= 0 || sampleCountLocal % 5 === 0) {
      try {
        downMbps = await measureDownMbps();
      } catch {
        if (downMbps <= 0) downMbps = 0;
      }
    }

    // 手机→网关近似 RTT（每 4 秒探测一次，失败保持 null 不阻塞采样）
    const gwIp = latestSnap?.gateway?.ip;
    if (gwIp && performance.now() - lastGatewayProbe > 4000) {
      lastGatewayProbe = performance.now();
      gatewayRttMs = await measureGatewayRtt(gwIp);
    }

    const res = await fetch('/api/mobile/sample', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: session.deviceId,
        token: session.token,
        x: selfX,
        z: selfZ,
        rttMs: rtt,
        jitterMs: jitter,
        downMbps,
        gatewayRttMs,
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 400) {
        handleLost(`采样被拒绝：${text || 'token 已失效'}。请重新加入协同。`);
        return;
      }
      throw new Error(text || `HTTP ${res.status}`);
    }
    const snap = (await res.json()) as Snapshot;
    sampleCountLocal++;
    latestSnap = snap;
    lastRevision = snap.revision;
    latestField = buildField(snap);
    const me = snap.nodes.find((n) => n.id === session?.deviceId) ?? null;
    setConn(true);
    updateSignalUI(me);
    updateTarget();
    renderRoster();
  } catch {
    setConn(false);
  }
}

async function runSampleLoop() {
  if (sampleChainRunning) {
    kickSample = true;
    return;
  }
  sampleChainRunning = true;
  let forceDown = forceNextDown;
  forceNextDown = false;
  try {
    while (sampling && session) {
      await sampleOnce(forceDown);
      forceDown = false;
      kickSample = false;
      let waited = 0;
      while (waited < 1250 && sampling && session && !kickSample) {
        await sleep(100);
        waited += 100;
      }
    }
  } finally {
    sampleChainRunning = false;
    setConn(!!session, sampling ? '采样中' : '已连接 · 暂停');
  }
}

function kickSampling() {
  if (!session || !sampling) return;
  kickSample = true;
  if (!sampleChainRunning) void runSampleLoop();
}

function updateSampleButton() {
  el.sampleBtn.textContent = sampling ? '暂停采样' : '继续采样';
  el.sampleBtn.classList.toggle('paused', !sampling);
  el.signalRing.classList.toggle('live', sampling);
}

function toggleSampling() {
  if (!session) return;
  sampling = !sampling;
  updateSampleButton();
  setConn(true, sampling ? '采样中' : '已连接 · 暂停');
  if (sampling) {
    forceNextDown = true;
    void runSampleLoop();
  }
}

// ---------------------------------------------------------------------------
// UI 渲染
// ---------------------------------------------------------------------------

function updateCoord() {
  el.mapCoord.textContent = `(${selfX.toFixed(1)}, ${selfZ.toFixed(1)}) m`;
}

function updateSignalUI(node: DeviceNode | null) {
  const dbm = node?.dbm ?? null;
  if (dbm === null) {
    el.signalValue.textContent = '--';
    el.signalGrade.textContent = '等待首次采样…';
    el.signalArc.style.strokeDashoffset = `${SIGNAL_CIRC}`;
    el.signalArc.style.stroke = 'rgba(126,147,177,0.45)';
  } else {
    el.signalValue.textContent = Math.round(dbm).toString();
    const grade = signalGrade(dbm);
    el.signalGrade.textContent = `${grade.grade} · ${grade.desc}`;
    el.signalValue.style.color = rssiCss(dbm);
    el.signalDot.style.background = rssiCss(dbm);
    el.signalArc.style.stroke = rssiCss(dbm);
    el.signalArc.style.strokeDashoffset = `${SIGNAL_CIRC * (1 - rssiNorm(dbm))}`;
  }
  el.mRtt.textContent = node?.rttMs !== null && node?.rttMs !== undefined ? node.rttMs.toFixed(1) : '—';
  el.mJitter.textContent =
    node?.jitterMs !== null && node?.jitterMs !== undefined ? node.jitterMs.toFixed(1) : '—';
  el.mDown.textContent =
    node?.downMbps !== null && node?.downMbps !== undefined ? node.downMbps.toFixed(1) : '—';
  el.mCount.textContent = `${node?.sampleCount ?? sampleCountLocal}`;
}

function updateTarget() {
  const snap = latestSnap;
  const field = latestField;
  if (!snap) return;
  const target = snap.networks.find((n) => n.bssid === snap.selectedBssid);
  el.modePill.textContent = snap.singleNode ? '单节点模式' : '协同模式';
  el.modePill.className = `pill${snap.singleNode ? ' single' : ''}`;
  if (target) {
    el.targetName.textContent = target.ssid;
    const fieldTxt = field
      ? field.mode === 'idw'
        ? `IDW 多站位场（${field.positionCount} 站位 / ${field.siteCount} 采样点${field.barriers.length ? ` / ${field.barriers.length} 处推断遮挡` : ''}）`
        : field.mode === 'radial'
          ? '单点径向场（等待更多站位）'
          : '等待采样'
      : '';
    el.targetSub.textContent = `${target.band} · CH${target.channel} · PC 本机 ${target.rssi} dBm · ${fieldTxt}`;
  } else {
    el.targetName.textContent = snap.networks.length ? '等待 PC 选择建图目标' : 'PC 尚未扫描 WiFi 热点';
    el.targetSub.textContent = '你的采样仍会通过等效 dBm 参与链路质量场；PC 选择目标后即可一起构建 3D 场。';
  }
}

function renderRoster() {
  const snap = latestSnap;
  if (!snap) {
    el.roster.innerHTML = '';
    el.rosterCount.textContent = '0 台在线';
    return;
  }
  const online = snap.nodes.filter((n) => n.online).length;
  el.rosterCount.textContent = `${online} / ${snap.nodes.length} 台在线`;
  el.roster.innerHTML = snap.nodes
    .map((n) => {
      const isSelf = n.id === session?.deviceId;
      const col = n.dbm !== null ? rssiCss(n.dbm) : '#7e93b1';
      const val = n.dbm !== null ? `${n.dbm.toFixed(0)} ${n.native ? 'dBm' : '等效'}` : '—';
      const meta = `${n.kind === 'pc' ? '本机 PC · 原生 RSSI' : isSelf ? '我 · 手机代理' : '手机代理'} · (${n.x.toFixed(
        1,
      )}, ${n.z.toFixed(1)}) m · ${n.sampleCount} 次${
        n.kind === 'mobile' ? ` · 码 ${shortUid(n.deviceUid ?? (isSelf ? deviceUid : null))}` : ''
      }`;
      return `<div class="m-roster-row${isSelf ? ' self' : ''}${n.online ? '' : ' offline'}" style="--c:${escapeHtml(
        n.color,
      )}">
        <span class="m-roster-dot"></span>
        <div style="min-width:0;flex:1">
          <div class="m-roster-name">${escapeHtml(n.name)}${isSelf ? '（我）' : ''}</div>
          <div class="m-roster-meta">${meta}</div>
        </div>
        <div class="m-roster-val" style="color:${col}">${val}</div>
      </div>`;
    })
    .join('');
}

// ---------------------------------------------------------------------------
// 2D 协同点位图（复用 PC 端同一套空间场求解）
// ---------------------------------------------------------------------------

interface ViewMap {
  cx: number;
  cz: number;
  half: number;
}

let viewMap: ViewMap = { cx: 0, cz: 0, half: 12 };
const MAP_PAD = 14;

function computeView(): ViewMap {
  const f = latestField;
  let minX = selfX - 3;
  let maxX = selfX + 3;
  let minZ = selfZ - 3;
  let maxZ = selfZ + 3;
  const inc = (x: number, z: number) => {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  };
  if (f && f.mode !== 'none') {
    inc(f.cx - f.halfX, f.cz - f.halfZ);
    inc(f.cx + f.halfX, f.cz + f.halfZ);
  }
  if (latestSnap) latestSnap.nodes.forEach((n) => inc(n.x, n.z));
  const half = Math.max(8, (maxX - minX) / 2, (maxZ - minZ) / 2);
  return { cx: (minX + maxX) / 2, cz: (minZ + maxZ) / 2, half };
}

function worldToPx(x: number, z: number): [number, number] {
  const W = el.map.width;
  const usable = W - MAP_PAD * 2;
  const v = viewMap;
  return [
    MAP_PAD + ((x - (v.cx - v.half)) / (2 * v.half)) * usable,
    MAP_PAD + ((z - (v.cz - v.half)) / (2 * v.half)) * usable,
  ];
}

function pxToWorld(px: number, py: number): [number, number] {
  const W = el.map.width;
  const usable = W - MAP_PAD * 2;
  const v = viewMap;
  return [
    v.cx - v.half + ((px - MAP_PAD) / usable) * 2 * v.half,
    v.cz - v.half + ((py - MAP_PAD) / usable) * 2 * v.half,
  ];
}

function drawFieldLayer(ctx: CanvasRenderingContext2D, field: FieldGrid) {
  const n = field.n;
  if (!fieldCanvas || fieldCanvas.width !== n) {
    fieldCanvas = document.createElement('canvas');
    fieldCanvas.width = n;
    fieldCanvas.height = n;
  }
  const fctx = fieldCanvas.getContext('2d')!;
  const img = fctx.createImageData(n, n);
  const d = img.data;
  for (let i = 0; i < n * n; i++) {
    const dbm = field.data[i];
    const o = i * 4;
    if (Number.isNaN(dbm)) {
      d[o + 3] = 0;
      continue;
    }
    const [r, g, b] = rssiRgb(dbm);
    d[o] = r;
    d[o + 1] = g;
    d[o + 2] = b;
    d[o + 3] = 185;
  }
  fctx.putImageData(img, 0, 0);
  const [x0, y0] = worldToPx(field.cx - field.halfX, field.cz - field.halfZ);
  const [x1, y1] = worldToPx(field.cx + field.halfX, field.cz + field.halfZ);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x0, y0, x1 - x0, y1 - y0);
  ctx.clip();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(fieldCanvas, 0, 0, n, n, x0, y0, x1 - x0, y1 - y0);
  ctx.restore();
}

function drawMap(now: number) {
  const canvas = el.map;
  const ctx = canvas.getContext('2d')!;
  const W = canvas.width;
  viewMap = computeView();
  ctx.clearRect(0, 0, W, W);
  ctx.fillStyle = '#050d18';
  ctx.fillRect(0, 0, W, W);

  const f = latestField;
  if (f && f.mode !== 'none') drawFieldLayer(ctx, f);

  // 5m 网格
  const v = viewMap;
  const step = v.half > 18 ? 10 : 5;
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(110,160,220,0.11)';
  const startX = Math.ceil((v.cx - v.half) / step) * step;
  const startZ = Math.ceil((v.cz - v.half) / step) * step;
  for (let x = startX; x <= v.cx + v.half + 0.001; x += step) {
    const [px] = worldToPx(x, v.cz);
    ctx.beginPath();
    ctx.moveTo(px, MAP_PAD);
    ctx.lineTo(px, W - MAP_PAD);
    ctx.stroke();
  }
  for (let z = startZ; z <= v.cz + v.half + 0.001; z += step) {
    const [, py] = worldToPx(v.cx, z);
    ctx.beginPath();
    ctx.moveTo(MAP_PAD, py);
    ctx.lineTo(W - MAP_PAD, py);
    ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(110,160,220,0.22)';
  ctx.strokeRect(MAP_PAD, MAP_PAD, W - MAP_PAD * 2, W - MAP_PAD * 2);

  // 单位说明
  const [, yTop] = worldToPx(v.cx, v.cz - v.half);
  ctx.fillStyle = 'rgba(150,185,225,0.55)';
  ctx.font = '600 20px "Inter", "Microsoft YaHei", sans-serif';
  ctx.fillText(`网格 ${step} m · 上北下南`, MAP_PAD + 10, (yTop || MAP_PAD) + 28);

  const source = f?.source ?? null;

  // 推断遮挡体
  if (f) {
    for (const b of f.barriers) {
      const [bx, by] = worldToPx(b.x, b.z);
      const usable = W - MAP_PAD * 2;
      const pxPerM = usable / (2 * v.half);
      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(Math.atan2(b.az, b.ax));
      const len = b.length * pxPerM;
      const thick = Math.max(7, b.thickness * pxPerM);
      ctx.fillStyle = 'rgba(255,154,77,0.38)';
      ctx.strokeStyle = '#ffc56e';
      ctx.lineWidth = 2.5;
      ctx.fillRect(-len / 2, -thick / 2, len, thick);
      ctx.strokeRect(-len / 2, -thick / 2, len, thick);
      ctx.restore();
      ctx.fillStyle = '#ffd28a';
      ctx.font = '700 18px "Inter", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`遮挡#${b.id + 1} −${b.lossDb.toFixed(0)}dB`, bx, by - Math.max(12, thick / 2 + 9));
      ctx.textAlign = 'left';
    }
  }

  // 源点到我的链路（若穿过推断遮挡体则变琥珀色）
  if (source) {
    const hits = f ? computeRayHits(source, { x: selfX, z: selfZ }, f.barriers) : [];
    const [sx, sy] = worldToPx(source.x, source.z);
    const [tx, ty] = worldToPx(selfX, selfZ);
    ctx.save();
    ctx.setLineDash(hits.length ? [] : [10, 9]);
    ctx.strokeStyle = hits.length ? 'rgba(255,190,100,0.85)' : 'rgba(120,220,255,0.55)';
    ctx.lineWidth = hits.length ? 4 : 3;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(tx, ty);
    ctx.stroke();
    ctx.restore();

    // 估算源点
    const pulse = (now % 1600) / 1600;
    ctx.strokeStyle = `rgba(99,232,255,${0.55 * (1 - pulse)})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(sx, sy, 12 + pulse * 26, 0, Math.PI * 2);
    ctx.stroke();
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(Math.PI / 4);
    ctx.fillStyle = '#63e8ff';
    ctx.strokeStyle = '#e9feff';
    ctx.lineWidth = 2.5;
    ctx.fillRect(-8, -8, 16, 16);
    ctx.strokeRect(-8, -8, 16, 16);
    ctx.restore();
    ctx.fillStyle = '#bdf3ff';
    ctx.font = '700 20px "Inter", "Microsoft YaHei", sans-serif';
    ctx.fillText('源', sx + 15, sy - 11);
  }

  // 其它节点
  if (latestSnap) {
    for (const n of latestSnap.nodes) {
      if (n.id === session?.deviceId) continue;
      const [nx, ny] = worldToPx(n.x, n.z);
      ctx.globalAlpha = n.online ? 1 : 0.4;
      ctx.fillStyle = n.color;
      ctx.strokeStyle = 'rgba(5,13,24,0.9)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(nx, ny, 11, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#dbeaff';
      ctx.font = '650 19px "Inter", "Microsoft YaHei", sans-serif';
      const label = n.kind === 'pc' ? 'PC 本机' : n.name;
      ctx.fillText(label.length > 9 ? `${label.slice(0, 8)}…` : label, nx + 15, ny + 7);
      ctx.globalAlpha = 1;
    }
  }

  // 自己
  const [mx, my] = worldToPx(selfX, selfZ);
  const pulse = (now % 1400) / 1400;
  ctx.strokeStyle = `rgba(169,147,255,${0.8 * (1 - pulse)})`;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.arc(mx, my, 14 + pulse * 30, 0, Math.PI * 2);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#a993ff';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.arc(mx, my, 13, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#a993ff';
  ctx.beginPath();
  ctx.arc(mx, my, 5, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f3efff';
  ctx.font = '800 22px "Inter", "Microsoft YaHei", sans-serif';
  ctx.fillText('我', mx + 18, my - 12);
}

function startMapLoop() {
  if (mapRaf) return;
  const tick = (now: number) => {
    mapRaf = requestAnimationFrame(tick);
    if (!session || el.mainView.classList.contains('hidden')) return;
    if (now - lastMapDraw < 55) return;
    lastMapDraw = now;
    drawMap(now);
  };
  mapRaf = requestAnimationFrame(tick);
}

// ---------------------------------------------------------------------------
// 位置交互
// ---------------------------------------------------------------------------

function setSelfPosition(x: number, z: number, fromUser = true) {
  selfX = clamp(x, -40, 40);
  selfZ = clamp(z, -40, 40);
  if (Number.isFinite(selfX) && Number.isFinite(selfZ)) {
    selfX = Math.round(selfX * 10) / 10;
    selfZ = Math.round(selfZ * 10) / 10;
  }
  updateCoord();
  if (fromUser) kickSampling();
}

function eventToWorld(ev: PointerEvent): [number, number] {
  const rect = el.map.getBoundingClientRect();
  const px = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * el.map.width;
  const py = ((ev.clientY - rect.top) / Math.max(1, rect.height)) * el.map.height;
  return pxToWorld(px, py);
}

function bindMap() {
  let dragging = false;
  const moveTo = (ev: PointerEvent) => {
    const [wx, wz] = eventToWorld(ev);
    setSelfPosition(wx, wz, false);
  };
  el.map.addEventListener('pointerdown', (ev) => {
    if (!session) return;
    dragging = true;
    try {
      el.map.setPointerCapture(ev.pointerId);
    } catch {
      /* 某些浏览器不支持 */
    }
    moveTo(ev);
    ev.preventDefault();
  });
  el.map.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    moveTo(ev);
    ev.preventDefault();
  });
  const end = (ev: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    moveTo(ev);
    kickSampling();
    try {
      el.map.releasePointerCapture(ev.pointerId);
    } catch {
      /* 忽略 */
    }
  };
  el.map.addEventListener('pointerup', end);
  el.map.addEventListener('pointercancel', () => {
    dragging = false;
  });
}

function bindEvents() {
  el.joinBtn.addEventListener('click', () => void join());
  el.nameInput.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void join();
  });
  el.sampleBtn.addEventListener('click', toggleSampling);
  el.leaveBtn.addEventListener('click', () => void leave());
  bindMap();
  document.querySelectorAll<HTMLButtonElement>('.move-pad button').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!session) return;
      const dx = Number(btn.dataset.dx ?? 0);
      const dz = Number(btn.dataset.dz ?? 0);
      setSelfPosition(selfX + dx, selfZ + dz);
    });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && session) {
      void pollState();
      kickSampling();
    }
  });
}

function init() {
  let savedName = '';
  let autoJoin = false;
  try {
    savedName = localStorage.getItem('wifiscope-mobile-name') ?? '';
    autoJoin = localStorage.getItem(AUTOJOIN_KEY) === '1';
  } catch {
    savedName = '';
    autoJoin = false;
  }
  deviceUid = loadOrCreateDeviceUid();
  el.nameInput.value = savedName || `手机节点 ${Math.floor(Math.random() * 90 + 10)}`;
  el.mapHint.textContent =
    '拖动白色圆点或直接点击地图移动你的位置；每移动一步都会自动重新采样，PC 端 3D 场同步更新。';
  bindEvents();
  setConn(false, '未加入');
  // 刷新页面后自动用同一唯一识别码恢复为同一台手机（不新增节点）
  if (autoJoin && savedName) void join();
}

init();
