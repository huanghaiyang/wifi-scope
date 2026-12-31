//! 前后端共享的数据模型（serde 输出 camelCase，与 TypeScript 端一一对应）。
//! v2：不再有任何预设户型；范围由实时 WiFi 强弱与多设备采样自动构建。

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanStatus {
    Idle,
    Scanning,
    Ok,
    Empty,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    pub bssid: String,
    pub ssid: String,
    pub rssi: i32,
    pub channel: u32,
    pub band: String,
    pub freq_mhz: u32,
    pub phy: String,
    pub security: String,
    /// 0..100，由 RSSI 线性换算（-100 dBm → 0，-50 dBm → 100）。
    pub quality: u32,
    pub connected: bool,
}

impl Network {
    pub fn quality_from_rssi(rssi: i32) -> u32 {
        ((rssi + 100).clamp(0, 50) * 2) as u32
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connected {
    pub ssid: String,
    pub bssid: String,
    pub rssi: i32,
    pub rx_rate_mbps: u32,
    pub tx_rate_mbps: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanInfo {
    pub status: ScanStatus,
    pub message: String,
    pub scanned_at_ms: i64,
    pub scanned_at_text: String,
    pub duration_ms: u64,
    pub source: String,
    pub interface_name: String,
    pub adapter: String,
}

impl Default for ScanInfo {
    fn default() -> Self {
        Self {
            status: ScanStatus::Idle,
            message: "尚未扫描".into(),
            scanned_at_ms: 0,
            scanned_at_text: String::new(),
            duration_ms: 0,
            source: String::new(),
            interface_name: String::new(),
            adapter: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Overlays {
    pub floor_heat: bool,
    pub field_slices: bool,
    pub link: bool,
    /// 由信号梯度自动推断出的遮挡/衰减体（非预设墙体）
    pub barriers: bool,
    pub labels: bool,
    pub auto_rotate: bool,
}

impl Default for Overlays {
    fn default() -> Self {
        Self {
            floor_heat: true,
            field_slices: true,
            link: true,
            barriers: true,
            labels: true,
            auto_rotate: false,
        }
    }
}

/// 参与协同建图的设备节点：本机 PC（真实 WiFi RSSI）或手机浏览器（RTT/下行代理）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceNode {
    pub id: String,
    pub name: String,
    /// "pc" | "mobile"
    pub kind: String,
    pub x: f32,
    pub z: f32,
    pub online: bool,
    pub color: String,
    pub last_seen_ms: i64,
    pub sample_count: u32,
    /// 最新信号值：PC 为原生 RSSI(dBm)，手机为等效 dBm（RTT/下行代理）
    pub dbm: Option<f32>,
    pub native: bool,
    pub rtt_ms: Option<f32>,
    pub jitter_ms: Option<f32>,
    pub down_mbps: Option<f32>,
    /// 手机浏览器 HTTP 探测网关的 RTT（近似估算手机→AP 无线段用）
    pub gateway_rtt_ms: Option<f32>,
    /// 手机端持久化的唯一识别码（刷新页面 / 重开浏览器保持同一节点）
    #[serde(default)]
    pub device_uid: Option<String>,
}

/// 网关与 PC↔网关的近似时延探测（用于 手机/网关/电脑 三角定位）
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayInfo {
    pub ip: Option<String>,
    pub pc_rtt_ms: Option<f32>,
}

/// 一次采样：PC 原生 RSSI 或手机浏览器上报的代理采样。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub id: u64,
    pub ts_ms: i64,
    pub node_id: String,
    /// PC 原生采样关联的 BSSID；手机代理采样在单节点模式下也关联目标 BSSID
    pub bssid: Option<String>,
    /// "rssi" | "proxy"
    pub kind: String,
    pub dbm: f32,
    pub x: f32,
    pub z: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: u64,
    pub scan: ScanInfo,
    pub connected: Option<Connected>,
    pub networks: Vec<Network>,
    pub selected_bssid: Option<String>,
    /// 构建方式："multi_ap"（多 WiFi 信号判断，本机走位多源）| "collab"（手机浏览器多设备协同）
    pub build_mode: String,
    /// 单 WiFi 节点扫描：锁定一个目标 AP，只围绕它采样与建图
    pub single_node: bool,
    pub target_bssid: Option<String>,
    pub overlays: Overlays,
    pub view_preset: String,
    pub view_token: u64,
    pub auto_scan: bool,
    pub scan_interval_sec: u32,
    pub nodes: Vec<DeviceNode>,
    pub samples: Vec<Sample>,
    /// 手机浏览器协作地址（同局域网），可能包含多个网卡地址
    pub mobile_urls: Vec<String>,
    pub mobile_count: usize,
    pub server_port: u16,
    /// 网关地址与 PC↔网关 RTT（网格三角定位锚点）
    pub gateway: GatewayInfo,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    Scan,
    Select { bssid: String },
    Toggle { key: String, value: bool },
    AutoScan { enabled: bool, interval_sec: Option<u32> },
    View { preset: String },
    /// 切换构建方式："multi_ap"（方式 1：多 WiFi 信号判断）| "collab"（方式 2：多设备协同）
    BuildMode { mode: String },
    /// 单节点扫描；开启时可同时指定要锁定的 BSSID
    SingleNode { enabled: bool, bssid: Option<String> },
    /// 手机节点被移除/退出
    RemoveNode { node_id: String },
    /// 移动本机（PC/笔记本）测量站位，用于走位扫描多 WiFi 源并联合推断遮挡结构
    MoveNode { node_id: String, x: f32, z: f32 },
}

/// 手机浏览器 RTT/抖动/下行 → 等效 dBm（-95…-30），仅作为链路质量代理，不是真实 RSSI。
pub fn proxy_dbm(rtt_ms: f32, jitter_ms: f32, down_mbps: f32) -> f32 {
    let rtt_score = ((140.0 - rtt_ms.max(0.0)) / 125.0).clamp(0.0, 1.0);
    let jitter_score = ((45.0 - jitter_ms.max(0.0)) / 40.0).clamp(0.0, 1.0);
    let down_score = (((down_mbps.max(0.0) + 1.0).log10()) / 90f32.log10()).clamp(0.0, 1.0);
    let score = 0.45 * rtt_score + 0.20 * jitter_score + 0.35 * down_score;
    let v = -95.0 + 65.0 * score;
    (v * 10.0).round() / 10.0
}

/// 将 rssi 归一化到 0..1，与前端热力图色带保持一致（-96 dBm → 0，-30 dBm → 1）。
pub fn rssi_norm(rssi: f32) -> f32 {
    ((rssi + 96.0) / 66.0).clamp(0.0, 1.0)
}

pub fn rssi_color(rssi: i32) -> u32 {
    let v = rssi_norm(rssi as f32);
    const STOPS: [(f32, (u8, u8, u8)); 6] = [
        (0.00, (255, 45, 85)),
        (0.24, (255, 106, 61)),
        (0.44, (255, 181, 71)),
        (0.62, (215, 242, 93)),
        (0.80, (75, 234, 155)),
        (1.00, (57, 213, 255)),
    ];
    for w in STOPS.windows(2) {
        let (a, ca) = w[0];
        let (b, cb) = w[1];
        if v <= b {
            let t = ((v - a) / (b - a)).clamp(0.0, 1.0);
            let r = ca.0 as f32 + (cb.0 as f32 - ca.0 as f32) * t;
            let g = ca.1 as f32 + (cb.1 as f32 - ca.1 as f32) * t;
            let bl = ca.2 as f32 + (cb.2 as f32 - ca.2 as f32) * t;
            return ((r as u32) << 16) | ((g as u32) << 8) | (bl as u32);
        }
    }
    0x39D5FF
}

/// 信号分级（PC 原生 dBm 或手机等效 dBm 共用同一把尺子）。
pub fn signal_grade(rssi: i32) -> (&'static str, &'static str) {
    if rssi >= -50 {
        ("极佳", "信号很强，适合 4K / 低时延业务")
    } else if rssi >= -60 {
        ("优秀", "高速率可用，VR / 大文件传输无压力")
    } else if rssi >= -70 {
        ("良好", "日常上网与高清视频稳定")
    } else if rssi >= -80 {
        ("一般", "网页与标清视频可用，高速率下降")
    } else if rssi >= -88 {
        ("较弱", "易掉线，建议缩短距离或增加节点")
    } else {
        ("极弱", "接近盲区，连接可能失败")
    }
}
