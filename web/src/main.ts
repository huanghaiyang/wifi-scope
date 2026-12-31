import './style.css';
import * as QRCode from 'qrcode';
import {
  buildDiagnostics,
  buildField,
  clamp,
  formatDistance,
  rssiCss,
  type FieldDiagnostics,
  type FieldGrid,
} from './model';
import { SignalScene } from './scene';
import type { Action, DeviceNode, Snapshot } from './types';

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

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

const dom = {
  canvas: byId<HTMLCanvasElement>('scene'),
  sourceDot: byId('sourceDot'),
  sourceTitle: byId('sourceTitle'),
  sourceChip: byId('sourceChip'),
  sourceSub: byId('sourceSub'),
  nodesBar: byId('nodesBar'),
  inspector: byId('inspector'),
  hitChip: byId('hitChip'),
  apAvatar: byId('apAvatar'),
  apName: byId('apName'),
  apMeta: byId('apMeta'),
  gaugeArc: byId<SVGElement>('gaugeArc'),
  gaugeValue: byId('gaugeValue'),
  gaugeUnit: byId('gaugeUnit'),
  gradeBadge: byId('gradeBadge'),
  gradeDesc: byId('gradeDesc'),
  meterFill: byId('meterFill'),
  metricDistance: byId('metricDistance'),
  metricLoss: byId('metricLoss'),
  metricThroughput: byId('metricThroughput'),
  metricThroughputNote: byId('metricThroughputNote'),
  pathList: byId('pathList'),
  verdict: byId('verdict'),
  verdictIcon: byId('verdictIcon'),
  verdictTitle: byId('verdictTitle'),
  verdictDesc: byId('verdictDesc'),
  modelNote: byId('modelNote'),
  dataNote: byId('dataNote'),
  mobilePanel: byId('mobilePanel'),
  btnMobile: byId<HTMLButtonElement>('btnMobile'),
  mobileBadge: byId('mobileBadge'),
  btnCloseMobile: byId<HTMLButtonElement>('btnCloseMobile'),
  qrImg: byId<HTMLImageElement>('qrImg'),
  qrFallback: byId('qrFallback'),
  mobileUrl: byId('mobileUrl'),
  mobileUrlAlt: byId('mobileUrlAlt'),
  mobileRoster: byId('mobileRoster'),
  rosterCount: byId('rosterCount'),
  loading: byId('loading'),
  emptyState: byId('emptyState'),
  emptyTitle: byId('emptyTitle'),
  emptyDesc: byId('emptyDesc'),
  emptyActions: byId('emptyActions'),
  toast: byId('toast'),
  btnOrbit: byId<HTMLButtonElement>('btnOrbit'),
  viewButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('.view-btn[data-view]')),
  modeButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-btn[data-mode]')),
  multiPanel: byId('multiPanel'),
  mpBadge: byId('mpBadge'),
  mpStatus: byId('mpStatus'),
  mpList: byId('mpList'),
  mpListNote: byId('mpListNote'),
};

const GAUGE_CIRC = 2 * Math.PI * 49;

// ---------------------------------------------------------------------------
// 全局状态
// ---------------------------------------------------------------------------

let scene: SignalScene | null = null;
let currentSnap: Snapshot | null = null;
let currentField: FieldGrid | null = null;
let currentDiag: FieldDiagnostics | null = null;
let selectedNodeId = 'pc';
let lastRevision = -1;
let lastViewToken = -1;
let loaded = false;
let pollBusy = false;
let pollFailures = 0;
let toastTimer = 0;
let mobilePanelOpen = false;
let mobileAutoOpened = false;
let lastQrUrl = '';
let qrBusy = false;

function showToast(text: string, ms = 2200) {
  dom.toast.textContent = text;
  dom.toast.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => dom.toast.classList.remove('show'), ms);
}

// ---------------------------------------------------------------------------
// 后端通信
// ---------------------------------------------------------------------------

async function fetchState(): Promise<Snapshot> {
  const res = await fetch('/api/state', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Snapshot;
}

async function postAction(action: Action): Promise<Snapshot | null> {
  try {
    const res = await fetch('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = (await res.json()) as Snapshot;
    applySnapshot(snap);
    return snap;
  } catch (err) {
    showToast(`操作失败：${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function pollState(force = false) {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const snap = await fetchState();
    pollFailures = 0;
    const changed =
      force ||
      !currentSnap ||
      snap.revision !== lastRevision ||
      snap.viewToken !== lastViewToken ||
      snap.scan.status !== currentSnap.scan.status;
    if (changed) applySnapshot(snap);
  } catch {
    pollFailures++;
    if (pollFailures === 3) showToast('与本地服务通信中断，正在重试…', 3000);
  } finally {
    pollBusy = false;
  }
}

// ---------------------------------------------------------------------------
// 快照 → 空间场 → 3D / HUD
// ---------------------------------------------------------------------------

function applySnapshot(snap: Snapshot) {
  const first = !loaded;
  const prevViewToken = lastViewToken;
  currentSnap = snap;
  lastRevision = snap.revision;
  lastViewToken = snap.viewToken;

  if (!snap.nodes.some((n) => n.id === selectedNodeId)) selectedNodeId = 'pc';

  const field = buildField(snap);
  const diag = buildDiagnostics(snap, field, selectedNodeId);
  currentField = field;
  currentDiag = diag;

  if (scene) {
    scene.setData(snap, field, diag);
    if (first || prevViewToken === -1 || snap.viewToken !== prevViewToken) {
      scene.applyView(snap.viewPreset, first);
    }
  }

  renderSourceCard(snap, field);
  renderModeSwitch(snap);
  renderNodesBar(snap);
  renderInspector(snap, field, diag);
  renderMultiPanel(snap, field);
  renderMobilePanel(snap);
  renderEmpty(snap, field);
  renderViewButtons(snap);

  if (first) {
    loaded = true;
    dom.loading.classList.add('hidden');
  }
}

function refreshLocal() {
  if (!currentSnap || !currentField) return;
  const diag = buildDiagnostics(currentSnap, currentField, selectedNodeId);
  currentDiag = diag;
  if (scene) scene.setData(currentSnap, currentField, diag);
  renderNodesBar(currentSnap);
  renderInspector(currentSnap, currentField, diag);
  renderMultiPanel(currentSnap, currentField);
}

// ---------------------------------------------------------------------------
// 方式 1：多 WiFi 信号判断 —— 走位扫描控制
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitScanDone(prevAtMs: number, timeoutMs = 7000): Promise<Snapshot | null> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    await sleep(280);
    try {
      const s = await fetchState();
      if (s.scan.status !== 'scanning' && s.scan.scannedAtMs !== prevAtMs) return s;
    } catch {
      /* 继续等待下一轮 */
    }
  }
  return null;
}

function selectNode(id: string) {
  if (!currentSnap) return;
  const node = currentSnap.nodes.find((n) => n.id === id);
  if (!node) return;
  selectedNodeId = id;
  refreshLocal();
  const moveHint = node.kind === 'mobile' ? ' · 点击 3D 地面可由电脑端调整其位置' : '';
  if (node.dbm !== null) {
    showToast(`诊断节点：${node.name} · ${node.dbm.toFixed(0)} ${node.native ? 'dBm' : '等效 dBm'}${moveHint}`, 2000);
  } else {
    showToast(`诊断节点：${node.name}（等待采样）${moveHint}`, 2000);
  }
}

/** 电脑端统一控制节点位置：选中 PC 或手机节点后点击 3D 地面移动（手机端本身禁止自行调整） */
function handleGroundPick(x: number, z: number) {
  if (!currentSnap) return;
  const node = currentSnap.nodes.find((n) => n.id === selectedNodeId);
  if (!node) return;
  const isPc = node.kind === 'pc';
  void postAction({ type: 'move_node', node_id: node.id, x, z }).then((s) => {
    if (!s) return;
    const label = isPc ? '电脑站位已移至' : `手机「${node.name}」位置已由电脑端设为`;
    showToast(`${label} (${x.toFixed(1)}, ${z.toFixed(1)}) m`, 1800);
    if (isPc && s.buildMode === 'multi_ap' && !s.singleNode) void postAction({ type: 'scan' });
  });
}

// ---------------------------------------------------------------------------
// HUD 渲染
// ---------------------------------------------------------------------------

function renderSourceCard(snap: Snapshot, field: FieldGrid) {
  const target = snap.networks.find((n) => n.bssid === snap.selectedBssid);
  dom.sourceDot.className = 'live-dot';
  if (snap.scan.status === 'scanning') dom.sourceDot.classList.add('scanning');
  if (snap.scan.status === 'error') dom.sourceDot.classList.add('offline');

  dom.sourceChip.className = 'source-chip';
  if (snap.singleNode) {
    dom.sourceTitle.textContent = `单节点扫描 · ${target ? target.ssid : '等待锁定节点'}`;
    dom.sourceChip.textContent = '单节点';
    dom.sourceChip.classList.add('single');
  } else if (snap.buildMode === 'collab') {
    dom.sourceTitle.textContent = '构建方式 ② · 多设备协同';
    dom.sourceChip.textContent = `协同 · ${snap.mobileCount + 1} 节点`;
    dom.sourceChip.classList.add('mesh');
  } else {
    const apCount = field.apLocations.length || field.multi.totalAp || snap.networks.length;
    dom.sourceTitle.textContent = '构建方式 ① · 多 WiFi 信号判断';
    dom.sourceChip.textContent = `自动定位 ${apCount} AP`;
    dom.sourceChip.classList.add('multi');
  }

  const modeTxt = field.mode === 'idw' ? 'IDW 空间场' : field.mode === 'radial' ? '单点径向场' : '等待采样';
  const multiTxt =
    !snap.singleNode && field.apLocations.length > 0
      ? ` · 自动定位 ${field.apLocations.length} 个 WiFi 源${
          field.multi.fusedAp >= 2 ? `（${field.multi.fusedAp} AP 可融合` : ''
        }${field.multi.fusedAp >= 2 && field.multi.barriers > 0 ? ` · ${field.multi.barriers} 处共识遮挡）` : field.multi.fusedAp >= 2 ? '）' : ''}`
      : '';
  const multiHint =
    snap.buildMode === 'multi_ap' && !snap.singleNode && field.multi.totalAp > 0 && field.multi.fusedAp < 2
      ? ` · 已自动定位 ${field.apLocations.length}/${field.multi.totalAp} 个 WiFi 源（走位 ≥3 站位后升级三边定位）`
      : '';
  let sub = snap.scan.message;
  if (target) {
    sub = `${target.ssid} · ${target.band} CH${target.channel} · 本机 ${target.rssi} dBm · ${field.positionCount} 站位 / ${field.siteCount} 采样点 · ${modeTxt}${multiTxt}${multiHint}`;
  } else if (field.siteCount > 0) {
    sub = `${snap.scan.message} · ${field.positionCount} 站位 / ${field.siteCount} 采样点 · ${modeTxt}${multiTxt}${multiHint}`;
  }
  dom.sourceSub.textContent = sub;
  dom.sourceSub.title = sub;
}

function renderModeSwitch(snap: Snapshot) {
  for (const b of dom.modeButtons) {
    const active = b.dataset.mode === snap.buildMode;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  }
  dom.multiPanel.classList.toggle('hidden', snap.buildMode !== 'multi_ap');
}

/** 方式 1 面板：多 WiFi 源清单、站位进度、走位扫描控制。 */
function renderMultiPanel(snap: Snapshot, field: FieldGrid | null) {
  if (snap.buildMode !== 'multi_ap') return;
  const groups = new Map<
    string,
    { bssid: string; dbm: number; latestId: number; stations: Set<string> }
  >();
  for (const s of snap.samples) {
    if (s.kind !== 'rssi' || !s.bssid) continue;
    let g = groups.get(s.bssid);
    if (!g) {
      g = { bssid: s.bssid, dbm: s.dbm, latestId: -1, stations: new Set() };
      groups.set(s.bssid, g);
    }
    if (s.id >= g.latestId) {
      g.latestId = s.id;
      g.dbm = s.dbm;
    }
    g.stations.add(`${Math.round(s.x * 2)}|${Math.round(s.z * 2)}`);
  }
  const locs = field?.apLocations ?? [];
  // 同一个 SSID 已合并为一个源，面板与 3D 信标保持一一对应
  const list =
    locs.length > 0
      ? locs.map((l) => ({ bssid: l.bssid, ssid: l.ssid, dbm: l.dbm, stations: l.stations }))
      : [...groups.values()]
          .map((g) => ({
            bssid: g.bssid,
            ssid: snap.networks.find((n) => n.bssid === g.bssid)?.ssid || `AP ${g.bssid.slice(-5)}`,
            dbm: g.dbm,
            stations: g.stations.size,
          }))
          .sort((a, b) => b.dbm - a.dbm);
  const total = list.length;
  const consensus =
    field?.multi.barriers ?? field?.barriers.filter((b) => b.sources >= 2).length ?? 0;
  const locByBssid = new Map<string, FieldGrid['apLocations'][number]>();
  for (const l of locs) {
    locByBssid.set(l.bssid, l);
    for (const b of l.bssids) locByBssid.set(b, l);
  }
  const selectedLoc = snap.selectedBssid ? locByBssid.get(snap.selectedBssid) : undefined;
  const located = locs.length;
  const trilaterated = locs.filter((l) => l.method === 'trilateration').length;
  dom.mpBadge.textContent = `已定位 ${located} WiFi`;
  let status = '';
  if (snap.singleNode) {
    status = `单节点扫描已开启：只围绕锁定 AP，<b>不参与多 WiFi 联合判断</b>。关闭左侧「单 WiFi 节点扫描」即可启用方式 1。`;
  } else if (total === 0) {
    status = `等待自动扫描：软件会自动读取周边最多 12 个 WiFi 源的原生 RSSI，并<b>自动定位每个信号源</b>的 3D 位置，无需手动移动或输入坐标。`;
  } else if (trilaterated >= 2) {
    status = `已自动定位 <b>${located}</b> 个 WiFi 信号源：其中 <b>${trilaterated}</b> 个已用 ≥3 个采样位置三边最小二乘锁定位置；已提取 <b>${consensus}</b> 处多源共识遮挡体${
      consensus === 0 ? '（当前区域残差尚未形成跨 AP 共识）' : ''
    }。`;
  } else {
    status = `已自动侦测到 <b>${located}</b> 个 WiFi 信号源（<b>自动测距定向估算</b>），位置随每次自动扫描实时更新。多设备协同采集到 ≥3 个位置后会自动升级为<b>三边最小二乘定位</b>，并联合构建多源遮挡结构。`;
  }
  const tri = field?.triangle;
  const ws = field?.wallScan;
  const scanInfo =
    tri || ws
      ? `<div class="scan-info"><div>${escapeHtml(tri?.note ?? '')}</div><div>${escapeHtml(ws?.note ?? '')}</div></div>`
      : '';
  dom.mpStatus.innerHTML = status + scanInfo;
  dom.mpStatus.classList.toggle('done', consensus > 0 || trilaterated > 0);
  dom.mpListNote.textContent = total > 0 ? `${located} 个无线源 · 点击高亮` : '按信号排序';
  dom.mpList.innerHTML =
    list.length === 0
      ? `<div class="mp-empty">尚未采集到原生 RSSI。左侧「立即扫描」后，软件会自动定位周边 WiFi 源并绘制径向场。</div>`
      : list
          .slice(0, 10)
          .map((a) => {
            const loc = locByBssid.get(a.bssid);
            const tri = loc?.method === 'trilateration';
            const posTxt = loc
              ? `X${Math.round(loc.x * 100)} Z${Math.round(loc.z * 100)}cm`
              : a.stations >= 2
                ? `${a.stations} 位置`
                : '测距中';
            const tagTxt = tri ? '三边定位' : loc ? '自动估算' : '待定位';
            const selected = !!loc && loc === selectedLoc;
            const disabled = snap.singleNode ? ' disabled' : '';
            return `<button type="button" class="mp-row${selected ? ' selected' : ''}" data-bssid="${escapeHtml(
              a.bssid,
            )}"${disabled} title="${escapeHtml(a.ssid)} · ${a.stations} 个采样位置 · 点击高亮该 WiFi 径向场 · ${escapeHtml(
              posTxt,
            )}">
              <span class="mp-dot" style="background:${rssiCss(a.dbm)}"></span>
              <span class="mp-name">${escapeHtml(a.ssid)}</span>
              <span class="mp-meta">${escapeHtml(posTxt)}</span>
              <span class="mp-tag${tri ? ' ready' : ''}">${tagTxt}</span>
              <span class="mp-dbm" style="color:${rssiCss(a.dbm)}">${Math.round(a.dbm)}</span>
            </button>`;
          })
          .join('');
}

function nodeValueText(node: DeviceNode): string {
  if (node.dbm === null) return '--';
  return `${node.dbm.toFixed(0)}${node.native ? '' : ' 等效'}`;
}

function renderNodesBar(snap: Snapshot) {
  dom.nodesBar.innerHTML = snap.nodes
    .map((n) => {
      const cls = [
        'node-chip',
        n.id === selectedNodeId ? 'selected' : '',
        n.online ? '' : 'offline',
      ]
        .filter(Boolean)
        .join(' ');
      const valColor = n.dbm !== null ? rssiCss(n.dbm) : '#7e93b1';
      return `<button type="button" class="${cls}" data-id="${escapeHtml(n.id)}" style="--c:${escapeHtml(
        n.color,
      )}" title="${escapeHtml(`${n.name} · 站位 (${n.x.toFixed(1)}, ${n.z.toFixed(1)}) m`)}">
        <span class="n-dot"></span>
        <span class="n-kind">${n.kind === 'pc' ? 'PC' : 'MOB'}</span>
        <span class="n-name">${escapeHtml(n.name)}</span>
        <span class="n-val" style="color:${valColor}">${nodeValueText(n)}${n.dbm !== null ? ' dBm' : ''}</span>
      </button>`;
    })
    .join('');
}

function renderInspector(snap: Snapshot, field: FieldGrid, diag: FieldDiagnostics) {
  const node = diag.node;
  const dbm = diag.dbm;
  const isMobile = node.kind === 'mobile';

  // 遮挡标签
  dom.hitChip.className = 'hit-chip';
  if (field.multi.barriers > 0) {
    dom.hitChip.textContent = `${field.barriers.length} 处遮挡 · ${field.multi.barriers} 多源共识`;
    dom.hitChip.classList.add('warn');
  } else if (diag.hits.length > 0) {
    dom.hitChip.textContent = `${diag.hits.length} 处推断遮挡`;
    dom.hitChip.classList.add('warn');
  } else if (dbm === null) {
    dom.hitChip.textContent = '等待采样';
    dom.hitChip.classList.add('dim');
  } else if (field.mode === 'radial') {
    dom.hitChip.textContent = '单点 · 无法推断遮挡';
    dom.hitChip.classList.add('dim');
  } else {
    dom.hitChip.textContent = '无推断遮挡';
  }

  // 节点身份
  dom.apAvatar.textContent = isMobile ? 'MOB' : 'PC';
  dom.apAvatar.classList.toggle('mobile', isMobile);
  dom.apName.textContent = node.name;
  dom.apMeta.textContent = node.native
    ? '原生 RSSI · Windows WLAN API'
    : node.online
      ? '等效 dBm · RTT / 抖动 / 下行代理'
      : '手机节点离线 · 等待上报';
  dom.inspector.style.opacity = node.online ? '1' : '0.86';

  // 仪表
  dom.gaugeValue.textContent = dbm === null ? '--' : Math.round(dbm).toString();
  dom.gaugeUnit.textContent = node.native ? 'dBm' : '等效 dBm';
  dom.gaugeArc.style.strokeDashoffset = `${GAUGE_CIRC * (1 - diag.norm)}`;
  dom.gaugeArc.style.stroke = dbm === null ? 'rgba(126,147,177,0.45)' : rssiCss(dbm);
  dom.gradeBadge.textContent = diag.grade;
  dom.gradeBadge.className = 'grade-badge';
  if (dbm === null || !node.online) dom.gradeBadge.classList.add('dim');
  else if (dbm < -80) dom.gradeBadge.classList.add('bad');
  else if (dbm < -65) dom.gradeBadge.classList.add('warn');
  dom.gradeDesc.textContent = diag.gradeDesc;
  dom.meterFill.style.width = `${Math.round(diag.norm * 100)}%`;
  dom.meterFill.style.opacity = dbm === null ? '0.35' : '1';

  // 指标
  dom.metricDistance.textContent =
    diag.distanceToSource !== null ? formatDistance(diag.distanceToSource) : '—';
  dom.metricLoss.className = 'metric-value';
  if (diag.hits.length > 0) {
    dom.metricLoss.textContent = `−${diag.totalLossDb.toFixed(1)} dB`;
    dom.metricLoss.classList.add('warn');
  } else if (field.mode === 'idw' && dbm !== null) {
    dom.metricLoss.textContent = '0.0 dB';
  } else {
    dom.metricLoss.textContent = '—';
  }
  dom.metricThroughput.textContent = diag.throughputText;
  dom.metricThroughputNote.textContent = diag.throughputNote;

  // 链路事件
  if (diag.events.length === 0) {
    dom.pathList.innerHTML = `<div class="path-item"><div class="path-dot"></div><div class="path-body"><div class="path-title">等待信号采样</div><div class="path-desc">点击左侧「立即扫描」，或在手机浏览器打开协同地址开始采样。</div></div><div class="path-db">—</div></div>`;
  } else {
    dom.pathList.innerHTML = diag.events
      .map((ev) => {
        const cls = ev.kind === 'node' && isMobile ? 'node mobile' : ev.kind;
        const icon = ev.kind === 'source' ? '◎' : ev.kind === 'hit' ? '!' : '●';
        return `<div class="path-item ${cls}">
          <div class="path-dot"></div>
          <div class="path-body">
            <div class="path-title">${icon} ${escapeHtml(ev.title)}</div>
            <div class="path-desc">${escapeHtml(ev.desc)}</div>
          </div>
          <div class="path-db">${escapeHtml(ev.db)}</div>
        </div>`;
      })
      .join('');
  }

  // 结论
  dom.verdict.className = `verdict${diag.verdictLevel === 'ok' ? '' : ` ${diag.verdictLevel}`}`;
  dom.verdictIcon.textContent =
    diag.verdictLevel === 'ok' ? '✓' : diag.verdictLevel === 'warn' ? '!' : '…';
  dom.verdictTitle.textContent = diag.verdictTitle;
  dom.verdictDesc.textContent = diag.verdictDesc;

  const modeLabel =
    field.mode === 'idw' ? 'IDW 空间场重建' : field.mode === 'radial' ? '单点径向合成' : '等待采样';
  const multiNote =
    !snap.singleNode && field.multi.fusedAp >= 2
      ? ` · 多 WiFi 源联合推断（${field.multi.fusedAp}/${field.multi.totalAp} AP）`
      : '';
  dom.modelNote.textContent = `无预设户型 · ${modeLabel} + 衰减残差推断遮挡${multiNote}`;
  dom.dataNote.textContent = `${field.positionCount} 空间站位 · 有效采样 原生 ${field.nativeCount} / 代理 ${field.proxyCount}${
    field.barriers.length > 0 ? ` · 推断遮挡体 ${field.barriers.length} 处` : ''
  }${
    field.multi.fusedAp >= 2
      ? ` · 多源 ${field.multi.fusedAp} AP（${field.multi.names.join('、')}）`
      : ''
  }`;
}

function renderEmpty(snap: Snapshot, field: FieldGrid) {
  const isEmpty =
    field.mode === 'none' && snap.samples.length === 0 && snap.networks.length === 0;
  dom.emptyState.classList.toggle('hidden', !isEmpty);
  if (!isEmpty) return;
  if (snap.scan.status === 'scanning') {
    dom.emptyTitle.textContent = '正在扫描附近 WiFi…';
    dom.emptyDesc.textContent =
      '正在通过 Windows WLAN API 读取周边热点与 RSSI；无预设户型，扫描完成后先用本机节点生成径向场。';
  } else if (snap.scan.status === 'error') {
    dom.emptyTitle.textContent = '未读取到 WiFi 热点';
    dom.emptyDesc.textContent = snap.scan.message;
  } else {
    dom.emptyTitle.textContent = '等待第一次 WiFi 扫描';
    dom.emptyDesc.textContent =
      '构建方式 ① 多 WiFi 信号判断：本机扫描周边多个 WiFi 源，走位到 ≥2 个站位后自动跨源融合并推断共享遮挡结构；构建方式 ② 多设备协同：手机扫码加入，多台设备一起采样。';
  }
  dom.emptyActions.innerHTML = `<button type="button" class="primary" data-act="scan">立即扫描附近 WiFi</button><button type="button" data-act="multi">方式 ① 多 WiFi 走位扫描</button><button type="button" data-act="mobile">方式 ② 手机协同二维码</button>`;
}

function renderViewButtons(snap: Snapshot) {
  const preset = snap.viewPreset === 'reset' ? 'iso' : snap.viewPreset;
  for (const b of dom.viewButtons) {
    b.classList.toggle('active', b.dataset.view === preset);
  }
  dom.btnOrbit.classList.toggle('on', snap.overlays.autoRotate);
  dom.btnMobile.classList.toggle('on', mobilePanelOpen);
}

function setMobilePanel(open: boolean) {
  mobilePanelOpen = open;
  dom.mobilePanel.classList.toggle('hidden', !open);
  dom.btnMobile.classList.toggle('on', open);
}

async function renderMobilePanel(snap: Snapshot) {
  const primary = snap.mobileUrls[0] ?? '';
  const mobiles = snap.nodes.filter((n) => n.kind === 'mobile');
  const online = mobiles.filter((n) => n.online).length;

  dom.mobileBadge.textContent = `${online}`;
  dom.mobileBadge.classList.toggle('hot', online > 0);

  dom.mobileUrl.textContent = primary || '等待本地服务分配局域网地址…';
  dom.mobileUrlAlt.textContent = snap.mobileUrls.length > 1 ? `备用地址：${snap.mobileUrls.slice(1).join(' · ')}` : '';
  dom.rosterCount.textContent = `${online} 台在线 / ${mobiles.length} 已加入`;
  dom.mobileRoster.innerHTML = mobiles
    .map((n) => {
      const col = n.dbm !== null ? rssiCss(n.dbm) : '#7e93b1';
      const val = n.dbm !== null ? `${n.dbm.toFixed(0)} 等效` : '等待采样';
      const metrics =
        n.rttMs !== null
          ? `RTT ${n.rttMs.toFixed(0)} ms · 下行 ${n.downMbps !== null ? n.downMbps.toFixed(1) : '—'} Mbps · (${n.x.toFixed(1)}, ${n.z.toFixed(1)}) m · ${n.sampleCount} 次`
          : '尚未上报采样';
      return `<div class="roster-row${n.online ? '' : ' offline'}" style="--c:${escapeHtml(n.color)}">
        <span class="roster-dot"></span>
        <div style="min-width:0;flex:1">
          <div class="roster-name">${escapeHtml(n.name)}</div>
          <div class="roster-meta">${metrics}</div>
        </div>
        <div class="roster-val" style="color:${col}">${val}</div>
      </div>`;
    })
    .join('');

  if (primary && primary !== lastQrUrl && !qrBusy) {
    qrBusy = true;
    try {
      const dataUrl = await QRCode.toDataURL(primary, {
        errorCorrectionLevel: 'M',
        margin: 1,
        width: 392,
        color: { dark: '#07131f', light: '#e9f6ff' },
      });
      lastQrUrl = primary;
      dom.qrImg.src = dataUrl;
      dom.qrImg.classList.remove('hidden');
      dom.qrFallback.classList.add('hidden');
    } catch {
      dom.qrImg.classList.add('hidden');
      dom.qrFallback.textContent = '二维码生成失败，请手动输入上方地址';
      dom.qrFallback.classList.remove('hidden');
    } finally {
      qrBusy = false;
    }
  } else if (!primary) {
    dom.qrImg.classList.add('hidden');
    dom.qrFallback.textContent = '等待局域网地址…';
    dom.qrFallback.classList.remove('hidden');
    lastQrUrl = '';
  }

  if (!mobileAutoOpened && primary && mobiles.length === 0 && !loaded && snap.buildMode === 'collab') {
    mobileAutoOpened = true;
    setMobilePanel(true);
  }
  dom.btnMobile.classList.toggle('on', mobilePanelOpen);
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

function bindEvents() {
  for (const btn of dom.viewButtons) {
    btn.addEventListener('click', () => {
      const preset = btn.dataset.view as 'iso' | 'top' | 'focus';
      void postAction({ type: 'view', preset });
    });
  }
  dom.btnOrbit.addEventListener('click', () => {
    if (!currentSnap) return;
    void postAction({ type: 'toggle', key: 'autoRotate', value: !currentSnap.overlays.autoRotate });
  });
  dom.btnMobile.addEventListener('click', () => {
    if (currentSnap && currentSnap.buildMode !== 'collab') {
      void postAction({ type: 'build_mode', mode: 'collab' }).then((s) => {
        if (s) setMobilePanel(true);
      });
    } else {
      setMobilePanel(!mobilePanelOpen);
    }
  });
  dom.btnCloseMobile.addEventListener('click', () => setMobilePanel(false));

  for (const btn of dom.modeButtons) {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as 'multi_ap' | 'collab';
      if (!currentSnap) return;
      if (currentSnap.buildMode === mode) {
        if (mode === 'collab') setMobilePanel(true);
        return;
      }
      void postAction({ type: 'build_mode', mode }).then((s) => {
        if (!s) return;
        if (mode === 'collab') {
          setMobilePanel(true);
          showToast('已切换：构建方式 ② · 多设备协同（手机扫码加入）', 2200);
        } else {
          setMobilePanel(false);
          showToast('已切换：构建方式 ① · 多 WiFi 信号判断（自动侦测 WiFi 源位置）', 2400);
          void postAction({ type: 'scan' });
        }
      });
    });
  }

  dom.mpList.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLButtonElement>('.mp-row[data-bssid]');
    if (!row || row.disabled || !currentSnap) return;
    const bssid = row.dataset.bssid;
    if (!bssid || bssid === currentSnap.selectedBssid) return;
    const name = row.querySelector('.mp-name')?.textContent || bssid;
    void postAction({ type: 'select', bssid }).then((s) => {
      if (s) showToast(`已高亮 WiFi：${name} · 径向场与源点已切换`, 1800);
    });
  });

  dom.nodesBar.addEventListener('click', (ev) => {
    const target = (ev.target as HTMLElement).closest<HTMLElement>('.node-chip');
    if (target?.dataset.id) selectNode(target.dataset.id);
  });

  dom.emptyActions.addEventListener('click', (ev) => {
    const target = (ev.target as HTMLElement).closest<HTMLElement>('button[data-act]');
    if (!target) return;
    if (target.dataset.act === 'scan') void postAction({ type: 'scan' });
    if (target.dataset.act === 'mobile') {
      void postAction({ type: 'build_mode', mode: 'collab' }).then((s) => {
        if (s) setMobilePanel(true);
      });
    }
    if (target.dataset.act === 'multi') {
      void postAction({ type: 'build_mode', mode: 'multi_ap' }).then((s) => {
        if (s) setMobilePanel(false);
      });
    }
  });

  window.addEventListener('keydown', (ev) => {
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return;
    if (ev.key === '1') void postAction({ type: 'view', preset: 'iso' });
    if (ev.key === '2') void postAction({ type: 'view', preset: 'top' });
    if (ev.key === '3') void postAction({ type: 'view', preset: 'focus' });
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

scene = new SignalScene(dom.canvas, handleGroundPick);
bindEvents();
void pollState(true);
window.setInterval(() => void pollState(false), 700);
