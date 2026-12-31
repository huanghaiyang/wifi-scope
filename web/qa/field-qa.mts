// 离线 QA：用真实后端快照 + 合成遮挡场景校验 buildField / 推断遮挡 / 诊断。
// 运行：node --experimental-strip-types qa\field-qa.mts
import { buildField, buildDiagnostics } from '../src/model.ts';
import type { Sample, Snapshot } from '../src/types.ts';

function baseSnap(samples: Sample[], nodes: Snapshot['nodes'], bssid: string): Snapshot {
  return {
    revision: 1,
    scan: {
      status: 'ok',
      message: '',
      scannedAtMs: 0,
      scannedAtText: '',
      durationMs: 0,
      source: 'qa',
      interfaceName: '',
      adapter: '',
    },
    connected: null,
    networks: [
      {
        bssid,
        ssid: 'QA-5G',
        rssi: -58,
        channel: 36,
        band: '5 GHz',
        freqMhz: 5180,
        phy: '802.11ax',
        security: 'WPA2',
        quality: 84,
        connected: true,
      },
    ],
    selectedBssid: bssid,
    buildMode: 'multi_ap',
    singleNode: false,
    targetBssid: null,
    overlays: {
      floorHeat: true,
      fieldSlices: true,
      link: true,
      barriers: true,
      labels: true,
      autoRotate: false,
    },
    viewPreset: 'iso',
    viewToken: 0,
    autoScan: false,
    scanIntervalSec: 15,
    nodes,
    samples,
    mobileUrls: [],
    mobileCount: 0,
    serverPort: 0,
    gateway: { ip: null, pcRttMs: null },
  };
}

// 1) 单点径向场
{
  const snap = baseSnap(
    [{ id: 1, tsMs: 1, nodeId: 'pc', bssid: 'AA', kind: 'rssi', dbm: -58, x: 0, z: 0 }],
    [
      {
        id: 'pc',
        name: '本机',
        kind: 'pc',
        x: 0,
        z: 0,
        online: true,
        color: '#3ee6c4',
        lastSeenMs: 1,
        sampleCount: 1,
        dbm: -58,
        native: true,
        rttMs: null,
        jitterMs: null,
        downMbps: null,
      },
    ],
    'AA',
  );
  const f = buildField(snap);
  const d = buildDiagnostics(snap, f, 'pc');
  console.log('[radial]', f.mode, 'sites', f.siteCount, 'valid', f.validCount, 'source', f.source, 'verdict', d.verdictTitle);
  if (f.mode !== 'radial' || f.validCount !== 72 * 72 || !f.source) throw new Error('radial field failed');
  if (d.hits.length !== 0 || d.verdictLevel !== 'dim') throw new Error('radial diagnostics should be dim/no hits');
}

// 2) 合成遮挡场：源在 (1,1)，x≈5.5 处一道墙，墙后额外衰减 15 dB
{
  const nodes: Snapshot['nodes'] = [
    {
      id: 'pc',
      name: '本机',
      kind: 'pc',
      x: 0,
      z: 0,
      online: true,
      color: '#3ee6c4',
      lastSeenMs: 1,
      sampleCount: 1,
      dbm: -38,
      native: true,
      rttMs: null,
      jitterMs: null,
      downMbps: null,
    },
  ];
  const samples: Sample[] = [];
  let id = 1;
  const ids = ['m0', 'm1', 'm2'];
  for (const nid of ids) {
    nodes.push({
      id: nid,
      name: nid,
      kind: 'mobile',
      x: 0,
      z: 0,
      online: true,
      color: '#4fc3f7',
      lastSeenMs: 1,
      sampleCount: 1,
      dbm: -60,
      native: false,
      rttMs: 10,
      jitterMs: 1,
      downMbps: 50,
    });
  }
  let k = 0;
  for (let x = -2; x <= 12; x++) {
    for (let z = -4; z <= 8; z++) {
      const d = Math.max(0.8, Math.hypot(x - 1, z - 1));
      let dbm = -38 - 27 * Math.log10(d);
      if (x >= 4.6 && x <= 6.4 && z >= -3.5 && z <= 6.5) dbm -= 15;
      dbm = Math.max(-95, Math.min(-30, dbm));
      samples.push({
        id: id++,
        tsMs: id,
        nodeId: ids[k % ids.length],
        bssid: null,
        kind: 'proxy',
        dbm: Math.round(dbm * 10) / 10,
        x,
        z,
      });
      k++;
    }
  }
  const snap = baseSnap(samples, nodes, 'AA');
  const t0 = performance.now();
  const f = buildField(snap);
  const ms = performance.now() - t0;
  console.log(
    '[shadow] mode',
    f.mode,
    'sites',
    f.siteCount,
    'positions',
    f.positionCount,
    'bounds',
    [f.cx, f.cz, f.halfX, f.halfZ].map((v) => +v.toFixed(1)),
    'threshold',
    +f.anomalyThreshold.toFixed(2),
    'barriers',
    f.barriers.length,
    'fieldMs',
    ms.toFixed(1),
  );
  for (const b of f.barriers) {
    console.log(
      '  barrier',
      b.id,
      'center',
      [b.x, b.z].map((v) => +v.toFixed(2)),
      'dir',
      [b.ax, b.az].map((v) => +v.toFixed(2)),
      'len',
      +b.length.toFixed(2),
      'thick',
      +b.thickness.toFixed(2),
      'loss',
      +b.lossDb.toFixed(1),
      'grad',
      +b.gradient.toFixed(2),
    );
  }
  if (f.mode !== 'idw' || f.barriers.length === 0) throw new Error('expected inferred barriers in shadow scenario');
  // 找一个墙后的手机节点并检查诊断链路命中
  const behind = f.sites.filter((s) => s.x >= 8 && s.x <= 12).sort((a, b) => a.dbm - b.dbm)[0];
  if (!behind) throw new Error('no behind-wall site');
  const hitNode = nodes.find((n) => n.id === behind.nodeId)!;
  hitNode.x = behind.x;
  hitNode.z = behind.z;
  hitNode.dbm = behind.dbm;
  const diag = buildDiagnostics(snap, f, hitNode.id);
  console.log(
    '[diag] node',
    hitNode.id,
    'pos',
    [hitNode.x, hitNode.z],
    'hits',
    diag.hits.length,
    'loss',
    +diag.totalLossDb.toFixed(1),
    'verdict',
    diag.verdictTitle,
    'level',
    diag.verdictLevel,
  );
  console.log('events:', diag.events.map((e) => `${e.title}[${e.db}]`).join(' -> '));
}

// 2b) 多 WiFi 源联合推断：两个 AP 在墙两侧产生各自的原生 RSSI 样本，共享 x≈5.5 的墙
{
  const pcNode: Snapshot['nodes'][number] = {
    id: 'pc',
    name: '本机',
    kind: 'pc',
    x: 0,
    z: 0,
    online: true,
    color: '#3ee6c4',
    lastSeenMs: 1,
    sampleCount: 1,
    dbm: -40,
    native: true,
    rttMs: null,
    jitterMs: null,
    downMbps: null,
  };
  const aps = [
    { bssid: 'AA:11', ssid: 'AP-Left-Top', sx: 1.0, sz: 1.0, base: -38 },
    { bssid: 'AA:22', ssid: 'AP-Left-Bottom', sx: 1.4, sz: 8.2, base: -40 },
  ];
  const samples: Sample[] = [];
  let id = 1;
  for (const ap of aps) {
    for (let x = -2; x <= 12; x++) {
      for (let z = -4; z <= 8; z++) {
        const d = Math.max(0.8, Math.hypot(x - ap.sx, z - ap.sz));
        let dbm = ap.base - 27 * Math.log10(d);
        if (x >= 4.6 && x <= 6.4 && z >= -3.5 && z <= 6.5) dbm -= 15;
        dbm = Math.max(-95, Math.min(-30, dbm));
        samples.push({
          id: id++,
          tsMs: id,
          nodeId: 'pc',
          bssid: ap.bssid,
          kind: 'rssi',
          dbm: Math.round(dbm * 10) / 10,
          x,
          z,
        });
      }
    }
  }
  const snap = baseSnap(samples, [pcNode], 'AA:11');
  snap.networks = aps.map((ap) => ({
    bssid: ap.bssid,
    ssid: ap.ssid,
    rssi: ap.base,
    channel: 36,
    band: '5 GHz',
    freqMhz: 5180,
    phy: '802.11ax',
    security: 'WPA2',
    quality: 84,
    connected: ap.bssid === 'AA:11',
  }));
  const f = buildField(snap);
  console.log(
    '[multi-source] totalAp',
    f.multi.totalAp,
    'fusedAp',
    f.multi.fusedAp,
    'consensusCells',
    f.multi.consensusCells,
    'multiBarriers',
    f.multi.barriers,
    'barriers',
    f.barriers.length,
  );
  for (const b of f.barriers) {
    console.log(
      '  barrier',
      b.id,
      'sources',
      b.sources,
      'center',
      [b.x, b.z].map((v) => +v.toFixed(2)),
      'len',
      +b.length.toFixed(2),
      'loss',
      +b.lossDb.toFixed(1),
    );
  }
  const consensus = f.barriers.filter((b) => b.sources >= 2);
  if (f.multi.totalAp !== 2 || f.multi.fusedAp !== 2) throw new Error('multi-source AP bookkeeping failed');
  if (consensus.length === 0) throw new Error('expected multi-source consensus barrier');
  const hitWall = consensus.some((b) => Math.abs(b.x - 5.5) < 1.8 && b.length >= 2.5);
  if (!hitWall) throw new Error('multi-source consensus barrier not near synthetic wall x≈5.5');
  // 单节点模式关闭跨源融合
  const single = buildField({ ...snap, singleNode: true, targetBssid: 'AA:11' });
  if (single.multi.fusedAp !== 0 || single.multi.barriers !== 0) throw new Error('single-node mode must not fuse multi-source');
}

// 3) 真实后端快照（若本机 QA 服务在 47901 运行）
try {
  const res = await fetch('http://127.0.0.1:47901/api/state');
  const snap = (await res.json()) as Snapshot;
  const f = buildField(snap);
  const diag = buildDiagnostics(snap, f, snap.nodes.find((n) => n.kind === 'mobile')?.id ?? 'pc');
  console.log(
    '[live]',
    'samples',
    snap.samples.length,
    'sites',
    f.siteCount,
    'positions',
    f.positionCount,
    'mode',
    f.mode,
    'barriers',
    f.barriers.length,
    'source',
    f.source ? [f.source.x.toFixed(1), f.source.z.toFixed(1)] : null,
    'selectedNodeHits',
    diag.hits.length,
    'fieldMs',
    'n/a',
  );
} catch (e) {
  console.log('[live] skipped:', e instanceof Error ? e.message : String(e));
}

// 5) 自动定位 WiFi 信号源：4 站位三边最小二乘应还原已知 AP 坐标；单站位应自动给出全部 AP 估算位置
{
  const stations = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ];
  const truth = [
    { bssid: 'aa:aa:aa:aa:aa:01', ssid: 'AP-A', x: 2, z: 9 },
    { bssid: 'aa:aa:aa:aa:aa:03', ssid: 'AP-A', x: 2, z: 9 },
    { bssid: 'aa:aa:aa:aa:aa:02', ssid: 'AP-B', x: -7, z: -3 },
  ];
  const samples: Sample[] = [];
  let id = 1;
  for (const [sx, sz] of stations) {
    for (const ap of truth) {
      const d = Math.max(Math.hypot(ap.x - sx, ap.z - sz), 1);
      const dbm = Math.round(-32 - 25 * Math.log10(d));
      samples.push({ id: id++, tsMs: id, nodeId: 'pc', bssid: ap.bssid, kind: 'rssi', dbm, x: sx, z: sz });
    }
  }
  const snap = baseSnap(samples, [], truth[0].bssid);
  snap.networks = truth.map((ap) => ({
    bssid: ap.bssid,
    ssid: ap.ssid,
    rssi: -58,
    channel: 36,
    band: '5 GHz',
    freqMhz: 5180,
    phy: '802.11ax',
    security: 'WPA2',
    quality: 80,
    connected: ap.bssid === truth[0].bssid,
  }));
  const field = buildField(snap);
  const apa = field.apLocations.filter((l) => l.ssid === 'AP-A');
  if (apa.length !== 1 || apa[0].bssids.length !== 2) {
    throw new Error(`same-SSID APs must merge into one source, got ${apa.length}`);
  }
  console.log(`[auto-locate] merged AP-A bssids=${apa[0].bssids.length} -> one marker`);
  for (const ap of truth) {
    const loc = field.apLocations.find((l) => l.bssids.includes(ap.bssid));
    if (!loc) throw new Error(`auto-locate missing ${ap.ssid}`);
    const err = Math.hypot(loc.x - ap.x, loc.z - ap.z);
    console.log(
      `[auto-locate] ${ap.ssid} truth (${ap.x},${ap.z}) -> (${loc.x.toFixed(2)},${loc.z.toFixed(2)}) err ${err.toFixed(2)}m method ${loc.method} rms ${loc.residualDb?.toFixed(2)}dB`,
    );
    if (loc.method !== 'trilateration' || err > 1.2) {
      throw new Error(`auto-locate ${ap.ssid} failed: method=${loc.method} err=${err}`);
    }
  }
  // 单站位：周边两个 AP 应在一次扫描后都被自动定位出估算位置
  const oneSnap = baseSnap(
    [
      { id: 1, tsMs: 1, nodeId: 'pc', bssid: truth[0].bssid, kind: 'rssi', dbm: -52, x: 0, z: 0 },
      { id: 2, tsMs: 2, nodeId: 'pc', bssid: truth[2].bssid, kind: 'rssi', dbm: -71, x: 0, z: 0 },
    ],
    [],
    truth[0].bssid,
  );
  oneSnap.networks = snap.networks;
  const oneField = buildField(oneSnap);
  console.log(
    '[auto-locate] single-station:',
    oneField.apLocations.map((l) => `${l.ssid} (${l.x.toFixed(1)},${l.z.toFixed(1)}) ${l.distance.toFixed(1)}m ${l.method}`).join(' | '),
  );
  if (oneField.apLocations.length !== 2) throw new Error('single-station auto-locate should return all APs');
}

// 9) 手机 / 网关 / 电脑三角定位 + 3D 墙面体素扫描字段
{
  const triSnap = baseSnap(
    [{ id: 1, tsMs: 1, nodeId: 'pc', bssid: 'AA', kind: 'rssi', dbm: -58, x: 0, z: 0 }],
    [
      {
        id: 'pc', name: 'PC', kind: 'pc', x: 0, z: 0, online: true, color: '#ffd166',
        lastSeenMs: 1, sampleCount: 1, dbm: -58, native: true, rttMs: null, jitterMs: null, downMbps: null,
      },
      {
        id: 'm1', name: '手机', kind: 'mobile', x: 4, z: 3, online: true, color: '#4fc3f7',
        lastSeenMs: 2, sampleCount: 1, dbm: -63, native: false, rttMs: 12, jitterMs: 1, downMbps: 50,
        gatewayRttMs: 5.2,
      },
    ],
    'AA',
  );
  triSnap.gateway = { ip: '192.168.1.1', pcRttMs: 2.4 };
  const tf = buildField(triSnap);
  const okTri = tf.triangle.active && !!tf.triangle.phone && !!tf.triangle.gateway && tf.triangle.edges.length === 3;
  console.log(
    `[triangle] active=${tf.triangle.active} edges=${tf.triangle.edges.length} phone-gw=${tf.triangle.edges[2]?.rttMs} gw=(${tf.triangle.gateway?.x},${tf.triangle.gateway?.z})`,
  );
  console.log(`[wall-scan] active=${tf.wallScan.active} segments=${tf.wallScan.wallSegments.length} voxels=${tf.wallScan.voxelCount}`);
  if (!okTri) throw new Error('triangle QA failed');
}

// 10) 协同模式下 WiFi 源点不得被手机代理样本钉在手机节点位置
{
  const phoneX = 5;
  const phoneZ = 3;
  const samples: Sample[] = [
    { id: 1, tsMs: 1, nodeId: 'pc', bssid: 'AA', kind: 'rssi', dbm: -58, x: 0, z: 0 },
    { id: 2, tsMs: 2, nodeId: 'm1', bssid: null, kind: 'proxy', dbm: -30, x: phoneX, z: phoneZ },
    { id: 3, tsMs: 3, nodeId: 'm1', bssid: null, kind: 'proxy', dbm: -31, x: phoneX + 0.5, z: phoneZ },
  ];
  const nodes: Snapshot['nodes'] = [
    {
      id: 'pc', name: 'PC', kind: 'pc', x: 0, z: 0, online: true, color: '#ffd166',
      lastSeenMs: 1, sampleCount: 1, dbm: -58, native: true, rttMs: null, jitterMs: null, downMbps: null,
    },
    {
      id: 'm1', name: '手机', kind: 'mobile', x: phoneX, z: phoneZ, online: true, color: '#4fc3f7',
      lastSeenMs: 3, sampleCount: 2, dbm: -30, native: false, rttMs: 8, jitterMs: 1, downMbps: 80,
    },
  ];
  const snap = baseSnap(samples, nodes, 'AA');
  snap.buildMode = 'collab';
  const f = buildField(snap);
  const dist = Math.hypot(f.source!.x - phoneX, f.source!.z - phoneZ);
  console.log(
    `[source-separation] mode=${f.mode} source=(${f.source!.x.toFixed(2)},${f.source!.z.toFixed(2)}) distToPhone=${dist.toFixed(2)}m`,
  );
  if (dist < 1.0) throw new Error('WiFi source collapsed onto phone position');
}

console.log('FIELD QA OK');
