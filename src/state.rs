//! 共享应用状态：CPUI 原生界面、嵌入式 HTTP API、手机浏览器协作端与 Three.js 前端都读写同一份状态。
//! v2：无任何预设户型；范围、信号场与遮挡体全部由实时 WiFi 强弱与多设备采样动态构建。

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::model::{
    Action, Connected, DeviceNode, GatewayInfo, Network, Overlays, Sample, ScanInfo, ScanStatus,
    Snapshot, proxy_dbm,
};
use std::process::Command;
use crate::util::{append_log, format_time, now_ms};
use crate::wifi;

const MAX_SAMPLES: usize = 900;
const MAX_MOBILE_NODES: usize = 16;
const MOBILE_ONLINE_MS: i64 = 15_000;
const MOBILE_COLORS: [&str; 8] = [
    "#4fc3f7", "#a993ff", "#ffc15a", "#ff7c9c", "#6fe38f", "#f5a26f", "#7ab8ff", "#e58cff",
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StoredPrefs {
    auto_scan: Option<bool>,
    scan_interval_sec: Option<u32>,
    overlays: Option<Overlays>,
    single_node: Option<bool>,
    target_bssid: Option<String>,
    build_mode: Option<String>,
}

pub struct MobileJoinInfo {
    pub device_id: String,
    pub token: String,
    pub node: DeviceNode,
    pub device_uid: String,
    pub rejoined: bool,
}

struct Core {
    revision: u64,
    scan: ScanInfo,
    connected: Option<Connected>,
    networks: Vec<Network>,
    selected_bssid: Option<String>,
    build_mode: String,
    single_node: bool,
    target_bssid: Option<String>,
    overlays: Overlays,
    view_preset: String,
    view_token: u64,
    auto_scan: bool,
    scan_interval_sec: u32,
    last_scan_finished_ms: i64,
    nodes: Vec<DeviceNode>,
    tokens: HashMap<String, String>,
    samples: VecDeque<Sample>,
    next_sample_id: u64,
    next_mobile_idx: u32,
    server_port: u16,
    lan_ips: Vec<String>,
    gateway_ip: Option<String>,
    gateway_pc_rtt_ms: Option<f32>,
}

impl Core {
    fn snapshot(&self) -> Snapshot {
        let now = now_ms();
        let mut nodes = self.nodes.clone();
        for n in &mut nodes {
            if n.kind == "mobile" {
                n.online = now - n.last_seen_ms <= MOBILE_ONLINE_MS;
            } else {
                n.online = true;
            }
        }
        let mobile_count = nodes
            .iter()
            .filter(|n| n.kind == "mobile" && n.online)
            .count();
        let mobile_urls = if self.server_port > 0 {
            self.lan_ips
                .iter()
                .map(|ip| format!("http://{ip}:{}/mobile", self.server_port))
                .collect()
        } else {
            Vec::new()
        };
        Snapshot {
            revision: self.revision,
            scan: self.scan.clone(),
            connected: self.connected.clone(),
            networks: self.networks.clone(),
            selected_bssid: self.selected_bssid.clone(),
            build_mode: self.build_mode.clone(),
            single_node: self.single_node,
            target_bssid: self.target_bssid.clone(),
            overlays: self.overlays.clone(),
            view_preset: self.view_preset.clone(),
            view_token: self.view_token,
            auto_scan: self.auto_scan,
            scan_interval_sec: self.scan_interval_sec,
            nodes,
            samples: self.samples.iter().cloned().collect(),
            mobile_urls,
            mobile_count,
            server_port: self.server_port,
            gateway: GatewayInfo {
                ip: self.gateway_ip.clone(),
                pc_rtt_ms: self.gateway_pc_rtt_ms,
            },
        }
    }

    fn pick_default_selected(&self) -> Option<String> {
        self.connected
            .as_ref()
            .map(|c| c.bssid.clone())
            .filter(|b| self.networks.iter().any(|n| &n.bssid == b))
            .or_else(|| self.networks.first().map(|n| n.bssid.clone()))
    }

    fn ensure_selection(&mut self) {
        let valid = self
            .selected_bssid
            .as_ref()
            .map(|b| self.networks.iter().any(|n| &n.bssid == b))
            .unwrap_or(false);
        if !valid {
            self.selected_bssid = self.pick_default_selected();
        }
        if self.single_node {
            let tvalid = self
                .target_bssid
                .as_ref()
                .map(|b| self.networks.iter().any(|n| &n.bssid == b))
                .unwrap_or(false);
            if !tvalid {
                self.target_bssid = self.selected_bssid.clone();
            }
            if let Some(t) = &self.target_bssid {
                self.selected_bssid = Some(t.clone());
            }
        } else {
            self.target_bssid = None;
        }
        self.update_pc_node_dbm();
    }

    fn effective_bssid(&self) -> Option<String> {
        if self.single_node {
            self.target_bssid.clone().or_else(|| self.selected_bssid.clone())
        } else {
            self.selected_bssid.clone()
        }
    }

    fn update_pc_node_dbm(&mut self) {
        let target = self.effective_bssid();
        let rssi = target
            .as_ref()
            .and_then(|b| self.networks.iter().find(|n| &n.bssid == b))
            .map(|n| n.rssi);
        let now = now_ms();
        if let Some(pc) = self.nodes.iter_mut().find(|n| n.id == "pc") {
            pc.online = true;
            pc.last_seen_ms = now;
            pc.dbm = rssi.map(|v| v as f32);
            pc.native = true;
        }
    }

    fn push_sample(
        &mut self,
        node_id: &str,
        bssid: Option<String>,
        kind: &str,
        dbm: f32,
        x: f32,
        z: f32,
    ) {
        let id = self.next_sample_id;
        self.next_sample_id += 1;
        self.samples.push_back(Sample {
            id,
            ts_ms: now_ms(),
            node_id: node_id.to_string(),
            bssid,
            kind: kind.to_string(),
            dbm: (dbm * 10.0).round() / 10.0,
            x: (x * 10.0).round() / 10.0,
            z: (z * 10.0).round() / 10.0,
        });
        while self.samples.len() > MAX_SAMPLES {
            self.samples.pop_front();
        }
    }

    /// 在本机当前站位记录一次原生 RSSI 采样：
    /// - 单节点模式：只采集锁定的目标 AP，保持“只围绕一个 WiFi 节点建图”的语义；
    /// - 普通模式：同时采集当前扫描到的多个 WiFi 源（最多 12 个最强 AP，且保证选中 AP 在内），
    ///   供前端按 AP 独立计算衰减残差并在跨 AP 共识上联合推断共享遮挡结构。
    /// 返回 (选中 AP 的 bssid, ssid, rssi, 本次采集的 AP 数量)。
    fn capture_pc_scan(&mut self, finished_ms: i64) -> Option<(String, String, i32, usize)> {
        let (px, pz) = self
            .nodes
            .iter()
            .find(|n| n.id == "pc")
            .map(|n| (n.x, n.z))
            .unwrap_or((0.0, 0.0));
        let target = self.effective_bssid();
        let mut picks: Vec<(String, String, i32)> = Vec::new();
        if self.single_node {
            if let Some(b) = target.as_deref() {
                if let Some(n) = self.networks.iter().find(|n| n.bssid == b) {
                    picks.push((n.bssid.clone(), n.ssid.clone(), n.rssi));
                }
            }
        } else {
            for n in self.networks.iter().filter(|n| n.rssi < 0 && n.rssi > -100) {
                picks.push((n.bssid.clone(), n.ssid.clone(), n.rssi));
            }
            picks.sort_by(|a, b| b.2.cmp(&a.2));
            picks.truncate(12);
            if let Some(b) = target.as_deref() {
                if !picks.iter().any(|p| p.0 == b) {
                    if let Some(n) = self.networks.iter().find(|n| n.bssid == b && n.rssi < 0) {
                        picks.push((n.bssid.clone(), n.ssid.clone(), n.rssi));
                    }
                }
            }
        }
        if picks.is_empty() {
            return None;
        }
        let primary = target
            .as_ref()
            .and_then(|b| picks.iter().find(|p| &p.0 == b).cloned())
            .unwrap_or_else(|| picks[0].clone());
        for (bssid, _, rssi) in &picks {
            self.push_sample("pc", Some(bssid.clone()), "rssi", *rssi as f32, px, pz);
        }
        let recorded = picks.len();
        if let Some(pc) = self.nodes.iter_mut().find(|n| n.id == "pc") {
            pc.sample_count += 1;
            pc.dbm = Some(primary.2 as f32);
            pc.native = true;
            pc.last_seen_ms = finished_ms;
        }
        Some((primary.0, primary.1, primary.2, recorded))
    }

    /// 自动发现默认网关并探测 PC→网关 RTT（三角定位的 PC↔网关锚点）
    fn refresh_gateway(&mut self) {
        if self.gateway_ip.is_none() {
            self.gateway_ip = discover_gateway();
        }
        if let Some(ip) = self.gateway_ip.clone() {
            self.gateway_pc_rtt_ms = ping_gateway_ms(&ip);
        }
    }

    fn prefs(&self) -> StoredPrefs {
        StoredPrefs {
            auto_scan: Some(self.auto_scan),
            scan_interval_sec: Some(self.scan_interval_sec),
            overlays: Some(self.overlays.clone()),
            single_node: Some(self.single_node),
            target_bssid: self.target_bssid.clone(),
            build_mode: Some(self.build_mode.clone()),
        }
    }
}

struct Inner {
    core: Mutex<Core>,
    scan_requested: AtomicBool,
    data_dir: PathBuf,
}

#[derive(Clone)]
pub struct AppState {
    inner: Arc<Inner>,
}

impl AppState {
    pub fn new(data_dir: PathBuf) -> Self {
        let prefs = load_prefs(&data_dir);
        let overlays = prefs.overlays.unwrap_or_default();
        let auto_scan = prefs.auto_scan.unwrap_or(true);
        let interval = prefs.scan_interval_sec.unwrap_or(15).clamp(5, 120);
        let single_node = prefs.single_node.unwrap_or(false);
        let build_mode = normalize_build_mode(prefs.build_mode.as_deref());
        let now = now_ms();
        let pc = DeviceNode {
            id: "pc".into(),
            name: "本机 WiFi 节点".into(),
            kind: "pc".into(),
            x: 0.0,
            z: 0.0,
            online: true,
            color: "#3ee6c4".into(),
            last_seen_ms: now,
            sample_count: 0,
            dbm: None,
            native: true,
            rtt_ms: None,
            jitter_ms: None,
            down_mbps: None,
            gateway_rtt_ms: None,
            device_uid: None,
        };
        let gateway_ip = discover_gateway();
        let gateway_pc_rtt_ms = gateway_ip.as_deref().and_then(ping_gateway_ms);
        let core = Core {
            revision: 1,
            scan: ScanInfo {
                status: ScanStatus::Scanning,
                message: "正在扫描周边 WiFi 热点…".into(),
                ..ScanInfo::default()
            },
            connected: None,
            networks: Vec::new(),
            selected_bssid: None,
            build_mode,
            single_node,
            target_bssid: if single_node { prefs.target_bssid.clone() } else { None },
            overlays,
            view_preset: "iso".into(),
            view_token: 0,
            auto_scan,
            scan_interval_sec: interval,
            last_scan_finished_ms: 0,
            nodes: vec![pc],
            tokens: HashMap::new(),
            samples: VecDeque::new(),
            next_sample_id: 1,
            next_mobile_idx: 0,
            server_port: 0,
            lan_ips: Vec::new(),
            gateway_ip,
            gateway_pc_rtt_ms,
        };
        let inner = Arc::new(Inner {
            core: Mutex::new(core),
            scan_requested: AtomicBool::new(false),
            data_dir,
        });
        let state = Self { inner };
        state.spawn_scanner();
        state.trigger_scan();
        state
    }

    fn spawn_scanner(&self) {
        let weak: Weak<Inner> = Arc::downgrade(&self.inner);
        let _ = thread::Builder::new()
            .name("wifiscope-scan".into())
            .spawn(move || scanner_loop(weak));
    }

    /// 由 HTTP 服务在绑定端口后调用，用于拼接手机浏览器协作地址。
    pub fn set_server_addr(&self, port: u16, lan_ips: Vec<String>) {
        let mut core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        core.server_port = port;
        core.lan_ips = lan_ips;
        core.revision += 1;
    }

    /// 请求一次扫描：立即进入 scanning 状态并唤醒后台线程。
    pub fn trigger_scan(&self) -> bool {
        let mut core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if core.scan.status == ScanStatus::Scanning && core.last_scan_finished_ms > 0 {
            return false;
        }
        core.scan.status = ScanStatus::Scanning;
        core.scan.message = if core.single_node {
            "单节点扫描中：正在读取目标 WiFi 节点…".into()
        } else {
            "正在扫描附近 WiFi 热点…".into()
        };
        core.revision += 1;
        drop(core);
        self.inner.scan_requested.store(true, Ordering::SeqCst);
        true
    }

    pub fn snapshot(&self) -> Snapshot {
        let core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        core.snapshot()
    }

    pub fn revision(&self) -> u64 {
        let core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        core.revision
    }

    pub fn apply(&self, action: Action) -> Snapshot {
        let mut trigger = false;
        {
            let mut core = match self.inner.core.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            match action {
                Action::Scan => {
                    if core.scan.status != ScanStatus::Scanning || core.last_scan_finished_ms == 0 {
                        core.scan.status = ScanStatus::Scanning;
                        core.scan.message = if core.single_node {
                            "单节点扫描中：正在读取目标 WiFi 节点…".into()
                        } else {
                            "正在扫描附近 WiFi 热点…".into()
                        };
                        core.revision += 1;
                        trigger = true;
                    }
                }
                Action::Select { bssid } => {
                    let exists = core.networks.iter().any(|n| n.bssid == bssid);
                    if exists {
                        let mut changed = false;
                        if core.selected_bssid.as_deref() != Some(bssid.as_str()) {
                            core.selected_bssid = Some(bssid.clone());
                            changed = true;
                        }
                        if core.single_node && core.target_bssid.as_deref() != Some(bssid.as_str()) {
                            core.target_bssid = Some(bssid);
                            changed = true;
                        }
                        if changed {
                            core.update_pc_node_dbm();
                            core.revision += 1;
                        }
                    }
                }
                Action::Toggle { key, value } => {
                    let changed = match key.as_str() {
                        "floorHeat" => set_bool(&mut core.overlays.floor_heat, value),
                        "fieldSlices" => set_bool(&mut core.overlays.field_slices, value),
                        "link" => set_bool(&mut core.overlays.link, value),
                        "barriers" | "walls" => set_bool(&mut core.overlays.barriers, value),
                        "labels" => set_bool(&mut core.overlays.labels, value),
                        "autoRotate" => set_bool(&mut core.overlays.auto_rotate, value),
                        _ => false,
                    };
                    if changed {
                        core.revision += 1;
                    }
                }
                Action::AutoScan {
                    enabled,
                    interval_sec,
                } => {
                    let mut changed = false;
                    if core.auto_scan != enabled {
                        core.auto_scan = enabled;
                        changed = true;
                    }
                    if let Some(sec) = interval_sec {
                        let sec = sec.clamp(5, 120);
                        if core.scan_interval_sec != sec {
                            core.scan_interval_sec = sec;
                            changed = true;
                        }
                    }
                    if changed {
                        core.revision += 1;
                    }
                }
                Action::View { preset } => {
                    let preset = match preset.as_str() {
                        "iso" | "top" | "focus" | "reset" => preset,
                        _ => "iso".to_string(),
                    };
                    core.view_preset = preset;
                    core.view_token += 1;
                    core.revision += 1;
                }
                Action::BuildMode { mode } => {
                    let next = normalize_build_mode(Some(mode.as_str()));
                    if core.build_mode != next {
                        core.build_mode = next;
                        core.revision += 1;
                    }
                }
                Action::SingleNode { enabled, bssid } => {
                    let mut changed = false;
                    if core.single_node != enabled {
                        core.single_node = enabled;
                        changed = true;
                    }
                    if enabled {
                        let want = bssid
                            .filter(|b| core.networks.iter().any(|n| &n.bssid == b))
                            .or_else(|| core.selected_bssid.clone())
                            .or_else(|| core.target_bssid.clone())
                            .or_else(|| core.pick_default_selected());
                        if let Some(want) = want {
                            if core.target_bssid.as_deref() != Some(want.as_str()) {
                                core.target_bssid = Some(want.clone());
                                changed = true;
                            }
                            if core.selected_bssid.as_deref() != Some(want.as_str()) {
                                core.selected_bssid = Some(want);
                                changed = true;
                            }
                        }
                    } else if core.target_bssid.take().is_some() {
                        changed = true;
                    }
                    if changed {
                        core.update_pc_node_dbm();
                        core.revision += 1;
                    }
                    if core.single_node
                        && core.networks.is_empty()
                        && core.scan.status != ScanStatus::Scanning
                    {
                        trigger = true;
                    }
                }
                Action::RemoveNode { node_id } => {
                    if node_id != "pc" {
                        let before = core.nodes.len();
                        core.nodes.retain(|n| n.id != node_id);
                        core.tokens.remove(&node_id);
                        if core.nodes.len() != before {
                            core.revision += 1;
                        }
                    }
                }
                Action::MoveNode { node_id, x, z } => {
                    // 节点位置统一由 PC 端控制：PC 本机与手机协同节点都只能通过这里移动，
                    // 手机端上报的 x/z 会被服务端忽略。
                    if x.is_finite() && z.is_finite() {
                        let nx = (x.clamp(-45.0, 45.0) * 10.0).round() / 10.0;
                        let nz = (z.clamp(-45.0, 45.0) * 10.0).round() / 10.0;
                        if let Some(node) = core.nodes.iter_mut().find(|n| n.id == node_id) {
                            if (node.x - nx).abs() > 0.01 || (node.z - nz).abs() > 0.01 {
                                node.x = nx;
                                node.z = nz;
                                core.revision += 1;
                            }
                        }
                    }
                }
            }
        }
        if trigger {
            self.inner.scan_requested.store(true, Ordering::SeqCst);
        }
        let prefs = {
            let core = match self.inner.core.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            core.prefs()
        };
        save_prefs(&self.inner.data_dir, &prefs);
        self.snapshot()
    }

    /// 手机浏览器加入协同建图：分配节点 ID / token / 初始站位（环形分布在原点周围）。
    ///
    /// 手机端会持久化一个 `device_uid`（唯一识别码）并在每次加入时携带；
    /// 若已存在相同 `device_uid` 的在线/离线手机节点，则复用该节点（同一 `deviceId`、
    /// 保留历史采样、位置与颜色），仅刷新名称、在线时间与 token，避免刷新页面被识别成新手机。
    pub fn mobile_join(
        &self,
        name: Option<String>,
        device_uid: Option<String>,
    ) -> Result<MobileJoinInfo, String> {
        let mut core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let uid = clean_device_uid(device_uid.as_deref()).unwrap_or_else(|| {
            format!("srv-{:x}-{:x}", now_ms(), core.next_mobile_idx as u64 + core.revision)
        });
        let clean_name = clean_mobile_name(name.as_deref());

        // 1) 同一手机唯一识别码 → 复用既有节点（刷新页面不新增手机）
        if let Some(pos) = core
            .nodes
            .iter()
            .position(|n| n.kind == "mobile" && n.device_uid.as_deref() == Some(uid.as_str()))
        {
            let now = now_ms();
            let seq = core.next_sample_id + core.revision + 7919;
            let (device_id, token, node) = {
                let n = &mut core.nodes[pos];
                if let Some(c) = clean_name {
                    n.name = c;
                }
                n.online = true;
                n.last_seen_ms = now;
                let token = format!("{:x}-{:x}-{:x}", now, pos, seq);
                (n.id.clone(), token, n.clone())
            };
            core.tokens.insert(device_id.clone(), token.clone());
            core.revision += 1;
            return Ok(MobileJoinInfo {
                device_id,
                token,
                node,
                device_uid: uid,
                rejoined: true,
            });
        }

        // 2) 全新手机：检查上限后分配新节点
        let mobiles = core.nodes.iter().filter(|n| n.kind == "mobile").count();
        if mobiles >= MAX_MOBILE_NODES {
            return Err(format!("协同节点已达上限（{MAX_MOBILE_NODES} 台）"));
        }
        for i in 0..(MAX_MOBILE_NODES as u32) {
            let cand = format!("m{}", core.next_mobile_idx + i);
            if !core.nodes.iter().any(|n| n.id == cand) {
                core.next_mobile_idx += i + 1;
                let now = now_ms();
                let idx = core.nodes.iter().filter(|n| n.kind == "mobile").count() as u32;
                let color = MOBILE_COLORS[(idx as usize) % MOBILE_COLORS.len()].to_string();
                let ring = 4.0 + (idx % 3) as f32 * 1.6;
                let angle = idx as f32 * 2.399_963 + 0.7;
                let x = (ring * angle.cos() * 10.0).round() / 10.0;
                let z = (ring * angle.sin() * 10.0).round() / 10.0;
                let clean = clean_name.unwrap_or_else(|| format!("手机节点 {}", idx + 1));
                let node = DeviceNode {
                    id: cand.clone(),
                    name: clean,
                    kind: "mobile".into(),
                    x,
                    z,
                    online: true,
                    color,
                    last_seen_ms: now,
                    sample_count: 0,
                    dbm: None,
                    native: false,
                    rtt_ms: None,
                    jitter_ms: None,
                    down_mbps: None,
                    gateway_rtt_ms: None,
                    device_uid: Some(uid.clone()),
                };
                let token = format!("{:x}-{:x}-{:x}", now, idx, core.next_sample_id + 7919);
                core.tokens.insert(cand.clone(), token.clone());
                core.nodes.push(node.clone());
                core.revision += 1;
                return Ok(MobileJoinInfo {
                    device_id: cand,
                    token,
                    node,
                    device_uid: uid,
                    rejoined: false,
                });
            }
        }
        Err("无法分配协同节点 ID".into())
    }

    /// 手机浏览器上报一次采样：RTT / 抖动 / 下行 → 等效 dBm，并记录空间坐标。
    pub fn mobile_sample(
        &self,
        device_id: &str,
        token: &str,
        _x: f32,
        _z: f32,
        rtt_ms: f32,
        jitter_ms: f32,
        down_mbps: f32,
        gateway_rtt_ms: Option<f32>,
    ) -> Result<Snapshot, String> {
        let mut core = match self.inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        match core.tokens.get(device_id) {
            Some(t) if t == token => {}
            _ => return Err("节点未注册或 token 失效，请重新扫码加入".into()),
        }
        if !(rtt_ms.is_finite() && jitter_ms.is_finite() && down_mbps.is_finite()) {
            return Err("采样数据包含非法数值".into());
        }
        // 手机端禁止自行调整位置：采样坐标一律使用服务端节点坐标（仅 PC 端 MoveNode 可修改）
        let (x, z) = match core.nodes.iter().find(|n| n.id == device_id && n.kind == "mobile") {
            Some(n) => (n.x, n.z),
            None => return Err("节点不存在".into()),
        };
        let rtt = rtt_ms.clamp(0.0, 5000.0);
        let jitter = jitter_ms.clamp(0.0, 2000.0);
        let down = down_mbps.clamp(0.0, 1000.0);
        let dbm = proxy_dbm(rtt, jitter, down);
        let bssid = if core.single_node {
            core.effective_bssid()
        } else {
            None
        };
        let now = now_ms();
        let is_mobile = core
            .nodes
            .iter()
            .any(|n| n.id == device_id && n.kind == "mobile");
        if !is_mobile {
            return Err("节点不存在".into());
        }
        if let Some(node) = core.nodes.iter_mut().find(|n| n.id == device_id) {
            node.x = x;
            node.z = z;
            node.online = true;
            node.last_seen_ms = now;
            node.dbm = Some(dbm);
            node.native = false;
            node.rtt_ms = Some((rtt * 10.0).round() / 10.0);
            node.jitter_ms = Some((jitter * 10.0).round() / 10.0);
            node.down_mbps = Some((down * 10.0).round() / 10.0);
            node.gateway_rtt_ms = gateway_rtt_ms
                .filter(|v| v.is_finite() && *v >= 0.0)
                .map(|v| (v.clamp(0.0, 5000.0) * 10.0).round() / 10.0);
            node.sample_count += 1;
        }
        core.push_sample(device_id, bssid, "proxy", dbm, x, z);
        core.revision += 1;
        Ok(core.snapshot())
    }

    pub fn data_dir(&self) -> &Path {
        &self.inner.data_dir
    }

    #[cfg(test)]
    pub fn inject_scan_for_test(&self, nets: Vec<Network>, conn: Option<Connected>) {
        let mut core = self.inner.core.lock().unwrap();
        core.networks = nets;
        core.connected = conn;
        core.scan.status = if core.networks.is_empty() {
            ScanStatus::Empty
        } else {
            ScanStatus::Ok
        };
        core.last_scan_finished_ms = now_ms();
        core.ensure_selection();
        if core.capture_pc_scan(now_ms()).is_none() && core.single_node {
            core.update_pc_node_dbm();
        }
        core.revision += 1;
    }
}

fn normalize_build_mode(mode: Option<&str>) -> String {
    match mode {
        Some(m) if m == "collab" => "collab".to_string(),
        _ => "multi_ap".to_string(),
    }
}

/// 规范化手机唯一识别码：6–96 位 ASCII 字母数字及 `- _ .`，非法或缺失时返回 None（由服务端兜底生成）。
fn clean_device_uid(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim();
    if (6..=96).contains(&s.len())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        Some(s.to_string())
    } else {
        None
    }
}

fn clean_mobile_name(raw: Option<&str>) -> Option<String> {
    raw.map(|s| s.trim().chars().take(18).collect::<String>())
        .filter(|s| !s.is_empty())
}

fn set_bool(slot: &mut bool, value: bool) -> bool {
    if *slot != value {
        *slot = value;
        true
    } else {
        false
    }
}

fn scanner_loop(weak: Weak<Inner>) {
    loop {
        thread::sleep(Duration::from_millis(80));
        let Some(inner) = weak.upgrade() else {
            break;
        };
        let now = now_ms();
        let requested = inner.scan_requested.swap(false, Ordering::SeqCst);
        let auto_due = {
            let core = match inner.core.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            core.auto_scan
                && core.scan.status != ScanStatus::Scanning
                && core.last_scan_finished_ms > 0
                && now - core.last_scan_finished_ms >= core.scan_interval_sec as i64 * 1000
        };
        if !requested && !auto_due {
            continue;
        }

        // 标记 scanning（自动触发时也需要），并避免并发扫描
        {
            let mut core = match inner.core.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            if core.scan.status == ScanStatus::Scanning && !requested {
                continue;
            }
            core.scan.status = ScanStatus::Scanning;
            core.scan.message = if core.single_node {
                "单节点扫描中：正在读取目标 WiFi 节点…".into()
            } else {
                "正在扫描附近 WiFi 热点…".into()
            };
            core.revision += 1;
        }

        let started = Instant::now();
        let result = wifi::scan_wifi();
        let elapsed = started.elapsed().as_millis() as u64;
        let finished = now_ms();

        let mut core = match inner.core.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        core.last_scan_finished_ms = finished;
        core.scan.scanned_at_ms = finished;
        core.scan.scanned_at_text = format_time(finished);
        core.scan.duration_ms = elapsed;

        match result {
            Ok(res) => {
                let count = res.networks.len();
                core.scan.source = res.source.clone();
                core.scan.interface_name = res.interface_name.clone();
                core.scan.adapter = res.adapter.clone();
                core.networks = res.networks;
                core.connected = res.connected;
                core.ensure_selection();
                core.refresh_gateway();

                // 在本机当前站位记录原生 RSSI：单节点模式只记锁定 AP；普通模式多源采集（供多 AP 联合推断遮挡）
                let target = core.effective_bssid();
                let recorded = core.capture_pc_scan(finished);
                if let Some((_bssid, ssid, rssi, k)) = recorded {
                    append_log(
                        &inner.data_dir,
                        &format!(
                            "扫描完成：{count} 个热点，来源 {}，网卡 {}，耗时 {elapsed}ms·多源采集 {k} 个 WiFi 源（主 {ssid} {rssi}dBm）",
                            res.source, res.adapter
                        ),
                    );
                    core.scan.status = ScanStatus::Ok;
                    if core.single_node {
                        core.scan.message = format!(
                            "单节点扫描·锁定 {ssid}（{rssi} dBm）·共发现 {count} 个热点·{}",
                            source_label(&res.source)
                        );
                    } else {
                        core.scan.message = format!(
                            "发现 {count} 个热点·多源采集 {k} 个 WiFi 源（{ssid} {rssi} dBm）·{}",
                            source_label(&res.source)
                        );
                    }
                } else {
                    core.update_pc_node_dbm();
                    append_log(
                        &inner.data_dir,
                        &format!(
                            "扫描完成：{count} 个热点，来源 {}，网卡 {}，耗时 {elapsed}ms",
                            res.source, res.adapter
                        ),
                    );
                    if count == 0 {
                        core.scan.status = ScanStatus::Empty;
                        core.scan.message =
                            "未发现热点：请确认 WLAN 已开启并连接路由器，允许系统位置权限后重试"
                                .into();
                    } else if core.single_node && target.is_none() {
                        core.scan.status = ScanStatus::Ok;
                        core.scan.message = format!(
                            "发现 {count} 个热点·请在列表中选择要锁定的单个 WiFi 节点·{}",
                            source_label(&res.source)
                        );
                    } else if core.single_node {
                        core.scan.status = ScanStatus::Empty;
                        core.scan.message = format!(
                            "单节点扫描：当前未扫到锁定的目标节点（共发现 {count} 个其它热点），将沿用历史采样"
                        );
                    } else {
                        core.scan.status = ScanStatus::Empty;
                        core.scan.message = format!("发现 {count} 个热点，但没有可用的 RSSI 数据");
                    }
                }
            }
            Err(err) => {
                append_log(&inner.data_dir, &format!("扫描失败：{err}"));
                core.scan.status = ScanStatus::Error;
                core.scan.message = err;
                core.networks.clear();
                core.connected = None;
                core.selected_bssid = None;
                core.update_pc_node_dbm();
            }
        }
        core.revision += 1;
    }
}

fn source_label(source: &str) -> &'static str {
    match source {
        "wlanapi" => "Windows WLAN API",
        "netsh" => "netsh 回退",
        _ => "系统接口",
    }
}

fn load_prefs(data_dir: &Path) -> StoredPrefs {
    std::fs::read_to_string(data_dir.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<StoredPrefs>(&s).ok())
        .unwrap_or_default()
}

fn valid_ipv4(s: &str) -> bool {
    let parts: Vec<&str> = s.split('.').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u16>().map(|v| v <= 255).unwrap_or(false))
}

/// 发现默认网关 IPv4：Windows 解析 `route print -4 0.0.0.0`；其它平台解析 /proc/net/route。
#[cfg(windows)]
fn discover_gateway() -> Option<String> {
    let out = Command::new("route")
        .args(["print", "-4", "0.0.0.0"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && cols[0] == "0.0.0.0" && cols[1] == "0.0.0.0" && valid_ipv4(cols[2]) && cols[2] != "0.0.0.0" {
            return Some(cols[2].to_string());
        }
    }
    None
}

#[cfg(not(windows))]
fn discover_gateway() -> Option<String> {
    let text = std::fs::read_to_string("/proc/net/route").ok()?;
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 3 && cols[1] == "00000000" && cols[2] != "00000000" {
            let hex = cols[2];
            if hex.len() == 8 {
                let b = u32::from_str_radix(hex, 16).ok()?.to_le_bytes();
                return Some(format!("{}.{}.{}.{}", b[0], b[1], b[2], b[3]));
            }
        }
    }
    None
}

/// 探测 PC→网关 RTT（毫秒）：Windows 用 ping -n 1；其它平台 ping -c 1。失败返回 None。
fn ping_gateway_ms(ip: &str) -> Option<f32> {
    let mut cmd = Command::new("ping");
    #[cfg(windows)]
    cmd.args(["-n", "1", "-w", "350", ip]);
    #[cfg(not(windows))]
    cmd.args(["-c", "1", "-W", "1", ip]);
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let low = text.to_lowercase();
    if low.contains("<1ms") || low.contains("<1毫秒") || low.contains("<1 ms") {
        return Some(0.5);
    }
    for token in low.split_whitespace() {
        if !token.contains("ms") && !token.contains("毫秒") {
            continue;
        }
        let before = token
            .split('=')
            .nth(1)
            .or_else(|| token.split('=').last())
            .unwrap_or("");
        let digits: String = before.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        if let Ok(v) = digits.parse::<f32>() {
            if v.is_finite() && v >= 0.0 {
                return Some((v * 10.0).round() / 10.0);
            }
        }
    }
    None
}

fn save_prefs(data_dir: &Path, prefs: &StoredPrefs) {
    let _ = std::fs::create_dir_all(data_dir);
    if let Ok(text) = serde_json::to_string_pretty(prefs) {
        let tmp = data_dir.join("settings.json.tmp");
        let target = data_dir.join("settings.json");
        if std::fs::write(&tmp, text).is_ok() {
            let _ = std::fs::rename(tmp, target);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wifiscope-v2-test-{name}-{}", now_ms()));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    fn quiet_state(name: &str) -> AppState {
        let state = AppState::new(temp_dir(name));
        state.apply(Action::AutoScan {
            enabled: false,
            interval_sec: None,
        });
        state
    }

    fn net(bssid: &str, ssid: &str, rssi: i32, connected: bool) -> Network {
        Network {
            bssid: bssid.into(),
            ssid: ssid.into(),
            rssi,
            channel: 36,
            band: "5 GHz".into(),
            freq_mhz: 5180,
            phy: "802.11ax".into(),
            security: "WPA2-Personal".into(),
            quality: Network::quality_from_rssi(rssi),
            connected,
        }
    }

    #[test]
    fn initial_snapshot_has_only_pc_node_and_no_preset_house() {
        let state = quiet_state("init");
        let snap = state.snapshot();
        assert_eq!(snap.nodes.len(), 1);
        assert_eq!(snap.nodes[0].id, "pc");
        assert_eq!(snap.nodes[0].kind, "pc");
        assert!(snap.samples.is_empty());
        assert!(!snap.single_node);
        assert_eq!(snap.build_mode, "multi_ap");
        assert!(snap.target_bssid.is_none());
        state.set_server_addr(47821, vec!["192.168.1.5".into()]);
        let snap2 = state.snapshot();
        assert_eq!(snap2.mobile_urls, vec!["http://192.168.1.5:47821/mobile"]);
    }

    #[test]
    fn scan_records_pc_sample_and_single_node_locks_target() {
        let state = quiet_state("scan");
        let a = "AA:BB:CC:00:00:01";
        let b = "AA:BB:CC:00:00:02";
        state.inject_scan_for_test(
            vec![net(a, "Lab-5G", -58, true), net(b, "Lab-2G", -74, false)],
            Some(Connected {
                ssid: "Lab-5G".into(),
                bssid: a.into(),
                rssi: -58,
                rx_rate_mbps: 1200,
                tx_rate_mbps: 1200,
            }),
        );
        let snap = state.snapshot();
        assert_eq!(snap.selected_bssid.as_deref(), Some(a));
        // 非单节点：一次扫描同时记录两个 WiFi 源（供多源联合推断遮挡结构）
        assert_eq!(snap.samples.len(), 2);
        assert!(snap.samples.iter().all(|s| s.kind == "rssi" && s.node_id == "pc"));
        let mut ids: Vec<_> = snap.samples.iter().filter_map(|s| s.bssid.clone()).collect();
        ids.sort();
        assert_eq!(ids, vec![a.to_string(), b.to_string()]);
        assert_eq!(snap.nodes[0].dbm, Some(-58.0));

        let locked = state.apply(Action::SingleNode {
            enabled: true,
            bssid: Some(b.into()),
        });
        assert!(locked.single_node);
        assert_eq!(locked.target_bssid.as_deref(), Some(b));
        assert_eq!(locked.selected_bssid.as_deref(), Some(b));
        assert_eq!(locked.nodes[0].dbm, Some(-74.0));

        let off = state.apply(Action::SingleNode {
            enabled: false,
            bssid: None,
        });
        assert!(!off.single_node);
        assert!(off.target_bssid.is_none());
    }

    #[test]
    fn mobile_join_and_proxy_sample_builds_collaborative_field() {
        let state = quiet_state("mobile");
        state.set_server_addr(47821, vec!["192.168.1.5".into()]);
        let info = state.mobile_join(Some("Pixel 9".into()), None).unwrap();
        assert_eq!(info.device_id, "m0");
        assert_eq!(info.node.kind, "mobile");
        let snap = state.snapshot();
        assert_eq!(snap.nodes.len(), 2);
        assert_eq!(snap.mobile_count, 1);
        assert!(snap.nodes[1].online);

        // 节点位置只能由 PC 端 MoveNode 调整；手机采样上报的 x/z 被忽略
        state.apply(Action::MoveNode {
            node_id: "m0".into(),
            x: 5.0,
            z: 2.0,
        });
        let good = state
            .mobile_sample("m0", &info.token, 9.0, 9.0, 8.0, 1.0, 80.0, None)
            .unwrap();
        let bad_token = state.mobile_sample("m0", "bad", 5.0, 2.0, 8.0, 1.0, 80.0, None);
        assert!(bad_token.is_err());
        assert_eq!(good.samples.len(), 1);
        let s = &good.samples[0];
        assert_eq!(s.kind, "proxy");
        assert_eq!(s.node_id, "m0");
        assert!((s.x - 5.0).abs() < 0.01);
        assert!(s.dbm > -45.0, "近距低时延高分应映射到强等效值，实际 {}", s.dbm);
        let node = &good.nodes[1];
        assert_eq!(node.sample_count, 1);
        assert!(node.online);
        assert_eq!(node.x, 5.0);

        let weak = proxy_dbm(180.0, 40.0, 1.0);
        assert!(weak < s.dbm - 20.0);
    }

    #[test]
    fn mobile_refresh_with_same_uid_reuses_same_phone_node() {
        let state = quiet_state("mobile-uid");
        let a = state
            .mobile_join(Some("客厅手机".into()), Some("550e8400-e29b-41d4-a716-446655440000".into()))
            .unwrap();
        assert!(!a.rejoined);
        assert_eq!(a.device_id, "m0");
        assert_eq!(a.device_uid, "550e8400-e29b-41d4-a716-446655440000");
        state.apply(Action::MoveNode {
            node_id: "m0".into(),
            x: 5.0,
            z: 2.0,
        });
        let snap1 = state
            .mobile_sample(&a.device_id, &a.token, 12.0, 12.0, 8.0, 1.0, 80.0, None)
            .unwrap();
        assert_eq!(snap1.nodes.iter().filter(|n| n.kind == "mobile").count(), 1);

        // 刷新页面：同一个唯一识别码再次 join → 复用 m0，刷新 token，保留采样与位置
        let b = state
            .mobile_join(Some("客厅手机".into()), Some("550e8400-e29b-41d4-a716-446655440000".into()))
            .unwrap();
        assert!(b.rejoined);
        assert_eq!(b.device_id, "m0");
        assert_ne!(b.token, a.token);
        let snap2 = state.snapshot();
        assert_eq!(snap2.nodes.iter().filter(|n| n.kind == "mobile").count(), 1);
        assert_eq!(snap2.mobile_count, 1);
        let m0 = snap2.nodes.iter().find(|n| n.id == "m0").unwrap();
        assert_eq!(m0.sample_count, 1);
        assert_eq!(m0.x, 5.0);
        // 旧 token 失效，新 token 可继续采样
        assert!(state
            .mobile_sample(&a.device_id, &a.token, 5.0, 2.0, 8.0, 1.0, 80.0, None)
            .is_err());
        assert!(state
            .mobile_sample(&b.device_id, &b.token, 5.0, 2.0, 8.0, 1.0, 80.0, None)
            .is_ok());

        // 另一台手机携带不同唯一识别码 → 分配新节点 m1
        let c = state
            .mobile_join(Some("卧室手机".into()), Some("6ba7b810-9dad-11d1-80b4-00c04fd430c8".into()))
            .unwrap();
        assert!(!c.rejoined);
        assert_eq!(c.device_id, "m1");
        assert_eq!(state.snapshot().nodes.iter().filter(|n| n.kind == "mobile").count(), 2);
    }

    #[test]
    fn build_mode_switches_between_multi_ap_and_collab() {
        let state = quiet_state("mode");
        let switched = state.apply(Action::BuildMode {
            mode: "collab".into(),
        });
        assert_eq!(switched.build_mode, "collab");
        let other = state.apply(Action::BuildMode {
            mode: "collab".into(),
        });
        assert_eq!(other.revision, switched.revision);
        let back = state.apply(Action::BuildMode {
            mode: "multi_ap".into(),
        });
        assert_eq!(back.build_mode, "multi_ap");
        let fallback = state.apply(Action::BuildMode {
            mode: "unknown".into(),
        });
        assert_eq!(fallback.build_mode, "multi_ap");
    }

    #[test]
    fn move_pc_and_rescan_records_multi_source_samples_at_multiple_stations() {
        let state = quiet_state("multi-source");
        let a = "AA:BB:CC:00:00:11";
        let b = "AA:BB:CC:00:00:12";
        state.inject_scan_for_test(vec![net(a, "Lab-A", -52, true), net(b, "Lab-B", -66, false)], None);
        let moved = state.apply(Action::MoveNode {
            node_id: "pc".into(),
            x: 6.0,
            z: -2.5,
        });
        assert_eq!(moved.nodes[0].x, 6.0);
        assert_eq!(moved.nodes[0].z, -2.5);
        state.inject_scan_for_test(vec![net(a, "Lab-A", -61, true), net(b, "Lab-B", -78, false)], None);
        let snap = state.snapshot();
        // 两个站位 × 两个 AP = 4 条原生 RSSI 样本
        assert_eq!(snap.samples.len(), 4);
        let a_samples: Vec<_> = snap.samples.iter().filter(|s| s.bssid.as_deref() == Some(a)).collect();
        let b_samples: Vec<_> = snap.samples.iter().filter(|s| s.bssid.as_deref() == Some(b)).collect();
        assert_eq!(a_samples.len(), 2);
        assert_eq!(b_samples.len(), 2);
        assert!(
            a_samples.iter().any(|s| (s.x - 6.0).abs() < 0.01 && (s.z + 2.5).abs() < 0.01),
            "a_samples={:?} node={:?}",
            a_samples.iter().map(|s| (s.x, s.z)).collect::<Vec<_>>(),
            snap.nodes[0]
        );
        // 非法的手机节点不可从 PC 端移动
        let untouched = state.apply(Action::MoveNode {
            node_id: "m0".into(),
            x: 1.0,
            z: 1.0,
        });
        assert_eq!(untouched.nodes.len(), 1);
        // 单节点模式重新扫描时只采集锁定 AP 一条
        state.apply(Action::SingleNode { enabled: true, bssid: Some(a.into()) });
        state.inject_scan_for_test(vec![net(a, "Lab-A", -60, true), net(b, "Lab-B", -77, false)], None);
        let locked = state.snapshot();
        assert_eq!(locked.samples.len(), 5);
        assert_eq!(locked.samples.last().and_then(|s| s.bssid.as_deref()), Some(a));
    }

    #[test]
    fn view_action_increments_token_and_toggle_updates_overlays() {
        let state = quiet_state("view");
        let before = state.snapshot();
        let after = state.apply(Action::View {
            preset: "top".into(),
        });
        assert_eq!(after.view_token, before.view_token + 1);
        assert_eq!(after.view_preset, "top");
        let toggled = state.apply(Action::Toggle {
            key: "barriers".into(),
            value: false,
        });
        assert!(!toggled.overlays.barriers);
        assert!(toggled.revision > after.revision);
    }
}
