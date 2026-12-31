//! CPUI 原生主界面：实时扫描、单 WiFi 节点锁定、手机浏览器协同入口、热点列表、显示图层与 3D 舞台状态。
//! v2：彻底移除预设户型/演示场景；右侧 3D 区域由独立 WebView2 子进程覆盖显示，二者共享 AppState。

use std::sync::Arc;
use std::time::Duration;

use cpui::{
    App, Color, ColorStop, GradientShape, IconName, Painter, Rect, Scrollbar, Theme, Ui,
};

use crate::model::{Action, ScanStatus, Snapshot, rssi_color, signal_grade};
use crate::stage::StageController;
use crate::state::AppState;

pub const BG: u32 = 0x070C15;
pub const SIDEBAR: u32 = 0x0A1220;
pub const TOPBAR: u32 = 0x0B1424;
pub const SURFACE: u32 = 0x0F1B2D;
pub const SURFACE_2: u32 = 0x13233A;
pub const LINE: u32 = 0x1B2C45;
pub const TEXT: u32 = 0xEAF3FF;
pub const TEXT_SOFT: u32 = 0xB9C9E0;
pub const MUTED: u32 = 0x7E93B1;
pub const ACCENT: u32 = 0x3EE6C4;
pub const ACCENT_HOVER: u32 = 0x66F0D2;
pub const ACCENT_ACTIVE: u32 = 0x2CC9A9;
pub const CYAN: u32 = 0x4FC3F7;
pub const AMBER: u32 = 0xFFC15A;
pub const RED: u32 = 0xFF5E72;
pub const VIOLET: u32 = 0xA993FF;
pub const INK: u32 = 0x04131A;

const SIDEBAR_W: i32 = 312;

pub fn c(hex: u32) -> Color {
    Color::hex(hex)
}

pub fn wifiscope_theme() -> Theme {
    let mut t = Theme::dark();
    t.background = c(BG);
    t.foreground = c(TEXT);
    t.surface = c(SURFACE);
    t.muted = c(SURFACE_2);
    t.muted_foreground = c(MUTED);
    t.border = c(LINE);
    t.border_strong = c(0x2B4567);
    t.accent = c(ACCENT);
    t.accent_hover = c(ACCENT_HOVER);
    t.accent_active = c(ACCENT_ACTIVE);
    t.accent_foreground = c(INK);
    t.secondary = c(0x152A44);
    t.secondary_foreground = c(0xDCEBFF);
    t.ring = c(ACCENT);
    t.selection = c(0x123A3C);
    t.danger = c(RED);
    t.success = c(ACCENT);
    t.warning = c(AMBER);
    t.font_size = 13.5;
    t.font_size_sm = 11.5;
    t.font_size_heading = 18.0;
    t.font_size_title = 22.0;
    t.radius_sm = 8.0;
    t.radius = 10.0;
    t.radius_lg = 14.0;
    t.spacing = 9.0;
    t
}

pub struct WifiScopeApp {
    state: AppState,
    stage: Arc<std::sync::Mutex<StageController>>,
    port: u16,
    last_snap_rev: u64,
    snap: Snapshot,
    last_pull: std::time::Instant,
}

impl WifiScopeApp {
    pub fn new(
        state: AppState,
        stage: Arc<std::sync::Mutex<StageController>>,
        port: u16,
    ) -> Self {
        let snap = state.snapshot();
        Self {
            state,
            stage,
            port,
            last_snap_rev: snap.revision,
            snap,
            last_pull: std::time::Instant::now(),
        }
    }

    fn refresh_snapshot(&mut self, force: bool) {
        if !force && self.last_pull.elapsed() < Duration::from_millis(120) {
            return;
        }
        self.last_pull = std::time::Instant::now();
        let rev = self.state.revision();
        if force || rev != self.last_snap_rev {
            self.snap = self.state.snapshot();
            self.last_snap_rev = self.snap.revision;
        }
    }

    fn apply(&mut self, action: Action) {
        self.snap = self.state.apply(action);
        self.last_snap_rev = self.snap.revision;
        self.last_pull = std::time::Instant::now();
    }

    fn render(&mut self, ui: &mut Ui<'_>) {
        ui.row().w_fill().h_fill().bg(c(BG)).gap(0).children(|ui| {
            self.render_sidebar(ui);
            ui.column().w_fill().h_fill().gap(0).children(|ui| {
                self.render_topbar(ui);
                self.render_stage_area(ui);
            });
        });
    }

    fn render_topbar(&mut self, ui: &mut Ui<'_>) {
        let (stage_text, stage_color) = self.stage_state();
        let (mode_text, mode_color) = if self.snap.single_node {
            ("单节点扫描", CYAN)
        } else if self.snap.build_mode == "collab" {
            ("构建方式 ② · 多设备协同", ACCENT)
        } else {
            ("构建方式 ① · 多 WiFi 信号判断", ACCENT)
        };
        ui.row()
            .w_fill()
            .h(62)
            .px(22)
            .bg(c(TOPBAR))
            .items_center()
            .gap(12)
            .children(|ui| {
                ui.column().w_fill().gap(2).children(|ui| {
                    ui.text("无线场境 · 3D 协同信号场")
                        .text_size(16.0)
                        .font_bold()
                        .text_color(c(TEXT));
                    ui.text("两种构建方式 · ① 本机走位多 WiFi 信号判断 ② 手机多设备协同")
                        .text_size(11.0)
                        .text_color(c(MUTED));
                });
                pill(ui, mode_text, mode_color);
                pill(ui, stage_text, stage_color);
                if ui
                    .button("独立 3D 视图")
                    .small()
                    .outline()
                    .icon(IconName::ExternalLink)
                    .clicked()
                {
                    crate::stage::open_in_browser(self.port);
                }
            });
        ui.column().w_fill().h(1).bg(c(LINE)).children(|_| {});
    }

    fn stage_state(&self) -> (&'static str, u32) {
        let st = self.stage.lock().unwrap_or_else(|p| p.into_inner());
        if st.is_ready() {
            ("3D 舞台在线", ACCENT)
        } else if st.last_error.is_some() {
            ("3D 舞台离线", RED)
        } else {
            ("3D 舞台启动中", AMBER)
        }
    }

    fn render_stage_area(&mut self, ui: &mut Ui<'_>) {
        let ready = self
            .stage
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_ready();
        if ready {
            ui.column().w_fill().h_fill().bg(c(BG)).children(|_| {});
            return;
        }
        let err = self
            .stage
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .last_error
            .clone();
        let mut relaunch = false;
        ui.column()
            .w_fill()
            .h_fill()
            .bg(c(BG))
            .items_center()
            .children(|ui| {
                ui.spacer();
                ui.canvas(260.0, 150.0).paint(paint_radar_art);
                ui.column().w(440.0).gap(8).items_center().children(|ui| {
                    ui.text(if err.is_some() {
                        "3D 舞台暂未就绪"
                    } else {
                        "正在搭建 3D 信号场"
                    })
                    .text_size(20.0)
                    .font_bold()
                    .text_color(c(TEXT));
                    let detail = err.clone().unwrap_or_else(|| {
                        "CPUI 正在拉起 WebView2 舞台并载入 Three.js 场景，通常只需几秒。".into()
                    });
                    ui.text(detail).text_size(12.5).text_color(c(MUTED));
                    ui.row().gap(8).children(|ui| {
                        if ui
                            .button("重新连接 3D 舞台")
                            .small()
                            .primary()
                            .icon(IconName::Refresh)
                            .clicked()
                        {
                            relaunch = true;
                        }
                        if ui
                            .button("在浏览器打开 3D 视图")
                            .small()
                            .outline()
                            .icon(IconName::ExternalLink)
                            .clicked()
                        {
                            crate::stage::open_in_browser(self.port);
                        }
                    });
                });
                ui.spacer();
            });
        if relaunch {
            self.stage
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .relaunch();
        }
    }

    fn render_sidebar(&mut self, ui: &mut Ui<'_>) {
        let snap = self.snap.clone();
        ui.column()
            .w(SIDEBAR_W)
            .h_fill()
            .bg(c(SIDEBAR))
            .gap(0)
            .children(|ui| {
                // 品牌头
                ui.row()
                    .w_fill()
                    .h(72)
                    .px(16)
                    .items_center()
                    .gap(11)
                    .children(|ui| {
                        ui.canvas(40.0, 40.0).paint(|p| paint_logo(p, 40.0));
                        ui.column().gap(1).children(|ui| {
                            ui.text("WiFiScope 3D").text_size(17.5).font_bold();
                            ui.text("无线信号场 · 三维探测").text_size(10.5).muted();
                        });
                    });
                ui.column().w_fill().h(1).bg(c(LINE)).children(|_| {});

                ui.scroll()
                    .w_fill()
                    .h_fill()
                    .scrollbar(Scrollbar::Auto)
                    .px(14)
                    .py(12)
                    .children(|ui| {
                        ui.column().w_fill().gap(12).pb(14).children(|ui| {
                            self.render_scan_controls(ui, &snap);
                            self.render_mobile_panel(ui, &snap);

                            // 当前连接卡片
                            if let Some(conn) = &snap.connected {
                                let col = rssi_color(conn.rssi);
                                ui.column()
                                    .w_fill()
                                    .p(11)
                                    .rounded(12)
                                    .bg(c(SURFACE))
                                    .gap(5)
                                    .children(|ui| {
                                        ui.row().w_fill().items_center().gap(6).children(|ui| {
                                            dot(ui, ACCENT, 7.0);
                                            ui.text("本机当前连接").text_size(11.0).muted();
                                            ui.spacer();
                                            ui.text(format!("{} dBm", conn.rssi))
                                                .text_size(13.0)
                                                .font_bold()
                                                .text_color(c(col));
                                        });
                                        ui.text(conn.ssid.clone())
                                            .text_size(14.5)
                                            .font_bold()
                                            .truncate();
                                        ui.text(format!(
                                            "协商速率 {} / {} Mbps · {}",
                                            conn.rx_rate_mbps, conn.tx_rate_mbps, conn.bssid
                                        ))
                                        .text_size(10.5)
                                        .muted()
                                        .truncate();
                                    });
                            }

                            // 热点列表
                            ui.column().w_fill().gap(7).children(|ui| {
                                ui.row().w_fill().items_center().gap(6).children(|ui| {
                                    section_label(
                                        ui,
                                        if snap.single_node {
                                            "热点列表 · 点击锁定单个节点"
                                        } else {
                                            "热点列表 · 点击选择建图目标"
                                        },
                                    );
                                    ui.spacer();
                                    ui.text(format!("{} 个", snap.networks.len()))
                                        .text_size(10.5)
                                        .muted();
                                });
                                if snap.networks.is_empty() {
                                    ui.column()
                                        .w_fill()
                                        .p(11)
                                        .rounded(12)
                                        .bg(c(SURFACE))
                                        .gap(4)
                                        .children(|ui| {
                                            ui.text(match snap.scan.status {
                                                ScanStatus::Scanning => "正在扫描附近 WiFi…",
                                                ScanStatus::Error => "扫描失败",
                                                ScanStatus::Empty => "未发现热点",
                                                _ => "等待扫描",
                                            })
                                            .text_size(12.5)
                                            .font_semibold()
                                            .text_color(c(
                                                if snap.scan.status == ScanStatus::Error {
                                                    RED
                                                } else {
                                                    TEXT
                                                },
                                            ));
                                            ui.text(snap.scan.message.clone())
                                                .text_size(10.5)
                                                .text_color(c(MUTED));
                                        });
                                } else {
                                    let shown = snap.networks.len().min(12);
                                    for n in snap.networks.iter().take(shown) {
                                        let selected = snap.selected_bssid.as_deref()
                                            == Some(n.bssid.as_str());
                                        let col = rssi_color(n.rssi);
                                        let (grade, _) = signal_grade(n.rssi);
                                        let base_bg = if selected { 0x11303C } else { SURFACE };
                                        let hover_bg = if selected { 0x164052 } else { 0x13243A };
                                        let bssid = n.bssid.clone();
                                        let (_, resp) = ui
                                            .column()
                                            .w_fill()
                                            .p(9)
                                            .rounded(11)
                                            .bg(c(base_bg))
                                            .gap(5)
                                            .hover(move |s| s.bg(c(hover_bg)))
                                            .children_with_response(|ui| {
                                                ui.row().w_fill().items_center().gap(8).children(|ui| {
                                                    dot(ui, col, 8.0);
                                                    ui.column().w_fill().gap(1).children(|ui| {
                                                        ui.row()
                                                            .w_fill()
                                                            .items_center()
                                                            .gap(5)
                                                            .children(|ui| {
                                                                ui.text(n.ssid.clone())
                                                                    .text_size(13.0)
                                                                    .font_semibold()
                                                                    .text_color(c(TEXT))
                                                                    .truncate();
                                                                if n.connected {
                                                                    ui.text("已连接")
                                                                        .text_size(9.5)
                                                                        .text_color(c(ACCENT));
                                                                }
                                                            });
                                                        ui.text(format!(
                                                            "{} · CH{} · {} · {}",
                                                            n.band, n.channel, n.phy, n.security
                                                        ))
                                                        .text_size(10.0)
                                                        .text_color(c(MUTED))
                                                        .truncate();
                                                    });
                                                    ui.column().items_end().gap(1).children(|ui| {
                                                        ui.text(format!("{} dBm", n.rssi))
                                                            .text_size(12.5)
                                                            .font_bold()
                                                            .text_color(c(col));
                                                        ui.text(grade)
                                                            .text_size(10.0)
                                                            .text_color(c(col));
                                                    });
                                                });
                                            });
                                        if resp.clicked() {
                                            self.apply(Action::Select { bssid });
                                            break;
                                        }
                                    }
                                    if snap.networks.len() > shown {
                                        ui.text(format!(
                                            "仅列出信号最强的 {} 个，共 {} 个热点",
                                            shown,
                                            snap.networks.len()
                                        ))
                                        .text_size(10.0)
                                        .muted();
                                    }
                                }
                            });

                            // 显示图层
                            ui.column().w_fill().gap(4).children(|ui| {
                                section_label(ui, "显示图层");
                                let o = snap.overlays.clone();
                                let mut floor_heat = o.floor_heat;
                                let mut slices = o.field_slices;
                                let mut link = o.link;
                                let mut barriers = o.barriers;
                                let mut labels = o.labels;
                                let mut auto_rotate = o.auto_rotate;
                                let mut changes: Vec<(&str, bool)> = Vec::new();
                                if ui.switch(&mut floor_heat, "地面热力图").changed() {
                                    changes.push(("floorHeat", floor_heat));
                                }
                                if ui.switch(&mut slices, "3D 场强切片").changed() {
                                    changes.push(("fieldSlices", slices));
                                }
                                if ui.switch(&mut link, "节点→源链路诊断").changed() {
                                    changes.push(("link", link));
                                }
                                if ui.switch(&mut barriers, "推断遮挡体（信号梯度）").changed() {
                                    changes.push(("barriers", barriers));
                                }
                                if ui.switch(&mut labels, "空间标注").changed() {
                                    changes.push(("labels", labels));
                                }
                                if ui.switch(&mut auto_rotate, "自动环绕").changed() {
                                    changes.push(("autoRotate", auto_rotate));
                                }
                                for (key, value) in changes {
                                    self.apply(Action::Toggle {
                                        key: key.to_string(),
                                        value,
                                    });
                                }
                            });

                            // 场景视角
                            ui.column().w_fill().gap(7).children(|ui| {
                                section_label(ui, "场景视角");
                                ui.row().w_fill().gap(6).children(|ui| {
                                    if ui.button("3D 透视").small().outline().w_fill().clicked() {
                                        self.apply(Action::View { preset: "iso".into() });
                                    }
                                    if ui.button("俯视").small().outline().w_fill().clicked() {
                                        self.apply(Action::View { preset: "top".into() });
                                    }
                                    if ui.button("聚焦链路").small().outline().w_fill().clicked() {
                                        self.apply(Action::View { preset: "focus".into() });
                                    }
                                });
                            });
                        });
                    });

                ui.column().w_fill().h(1).bg(c(LINE)).children(|_| {});
                self.render_footer(ui);
            });
    }

    fn render_scan_controls(&mut self, ui: &mut Ui<'_>, snap: &Snapshot) {
        let scanning = snap.scan.status == ScanStatus::Scanning;
        let mut trigger_scan = false;
        let mut want_mode: Option<&'static str> = None;
        ui.column().w_fill().gap(8).children(|ui| {
            section_label(ui, "扫描控制");
            ui.row().w_fill().gap(6).children(|ui| {
                for (mode, label) in [
                    ("multi_ap", "① 多 WiFi 信号判断"),
                    ("collab", "② 多设备协同"),
                ] {
                    let active = snap.build_mode == mode;
                    let b = ui.button(label).w_fill().small();
                    let b = if active { b.primary() } else { b.outline() };
                    if b.clicked() {
                        want_mode = Some(mode);
                    }
                }
            });
            if ui
                .button(if scanning {
                    "正在扫描…"
                } else if snap.single_node {
                    "扫描锁定的单个 WiFi 节点"
                } else if snap.build_mode == "multi_ap" {
                    "扫描多 WiFi 源（当前站位）"
                } else {
                    "立即扫描附近 WiFi"
                })
                .w_fill()
                .primary()
                .icon(IconName::Refresh)
                .loading(scanning)
                .clicked()
            {
                trigger_scan = true;
            }

            let mut single = snap.single_node;
            if ui
                .switch(&mut single, "单 WiFi 节点扫描（仅锁定一个）")
                .changed()
            {
                self.apply(Action::SingleNode {
                    enabled: single,
                    bssid: None,
                });
            }
            if snap.single_node {
                let locked = snap
                    .target_bssid
                    .as_ref()
                    .and_then(|b| snap.networks.iter().find(|n| &n.bssid == b));
                let (label, col) = match locked {
                    Some(n) => (
                        format!("已锁定：{}  {}（{} dBm）", n.ssid, n.bssid, n.rssi),
                        CYAN,
                    ),
                    None => ("等待在下方热点列表中点选一个节点".to_string(), AMBER),
                };
                ui.text(label).text_size(10.5).text_color(c(col)).truncate();
            }

            if !snap.single_node && snap.build_mode == "multi_ap" {
                if let Some(pc) = snap.nodes.iter().find(|n| n.id == "pc") {
                    ui.column()
                        .w_fill()
                        .p(9)
                        .rounded(10)
                        .bg(c(SURFACE))
                        .gap(3)
                        .children(|ui| {
                            ui.text(format!(
                                "方式 ① 走位测点 · 本机站位 ({:.1}, {:.1}) m",
                                pc.x, pc.z
                            ))
                            .text_size(11.0)
                            .font_semibold()
                            .text_color(c(CYAN));
                            ui.text("在 3D 地面点击或按方向键 ← ↑ ↓ → 走位并扫描；每个 AP 达到 ≥2 站位后自动跨源融合遮挡结构")
                                .text_size(10.0)
                                .text_color(c(MUTED));
                        });
                }
            }
            let msg_color = match snap.scan.status {
                ScanStatus::Error => RED,
                ScanStatus::Empty => AMBER,
                ScanStatus::Ok => TEXT_SOFT,
                _ => MUTED,
            };
            ui.column()
                .w_fill()
                .p(10)
                .rounded(11)
                .bg(c(SURFACE))
                .gap(4)
                .children(|ui| {
                    ui.row().w_fill().items_center().gap(6).children(|ui| {
                        let (col, label) = match snap.scan.status {
                            ScanStatus::Scanning => (AMBER, "扫描中"),
                            ScanStatus::Ok => (ACCENT, "扫描完成"),
                            ScanStatus::Empty => (AMBER, "未发现热点"),
                            ScanStatus::Error => (RED, "扫描失败"),
                            ScanStatus::Idle => (MUTED, "空闲"),
                        };
                        dot(ui, col, 6.0);
                        ui.text(label).text_size(11.5).font_semibold().text_color(c(col));
                        ui.spacer();
                        if !snap.scan.scanned_at_text.is_empty() {
                            ui.text(format!(
                                "{} · {}ms",
                                snap.scan.scanned_at_text, snap.scan.duration_ms
                            ))
                            .text_size(10.0)
                            .muted();
                        }
                    });
                    ui.text(snap.scan.message.clone())
                        .text_size(10.5)
                        .text_color(c(msg_color));
                    if !snap.scan.adapter.is_empty() {
                        ui.text(format!("网卡：{}", snap.scan.adapter))
                            .text_size(10.0)
                            .muted()
                            .truncate();
                    }
                });

            let mut auto = snap.auto_scan;
            if ui.switch(&mut auto, "自动周期扫描").changed() {
                self.apply(Action::AutoScan {
                    enabled: auto,
                    interval_sec: None,
                });
            }
            if snap.auto_scan {
                ui.row().w_fill().items_center().gap(6).children(|ui| {
                    ui.text("扫描间隔").text_size(11.0).muted().w(56.0);
                    if ui.button("−").small().outline().clicked() {
                        let sec = snap.scan_interval_sec.saturating_sub(5).max(5);
                        self.apply(Action::AutoScan {
                            enabled: snap.auto_scan,
                            interval_sec: Some(sec),
                        });
                    }
                    ui.text(format!("{} 秒", snap.scan_interval_sec))
                        .text_size(11.5)
                        .font_semibold()
                        .text_color(c(TEXT_SOFT));
                    if ui.button("+").small().outline().clicked() {
                        let sec = (snap.scan_interval_sec + 5).min(120);
                        self.apply(Action::AutoScan {
                            enabled: snap.auto_scan,
                            interval_sec: Some(sec),
                        });
                    }
                });
            }
        });
        if trigger_scan {
            self.apply(Action::Scan);
        }
        if let Some(mode) = want_mode {
            self.apply(Action::BuildMode {
                mode: mode.to_string(),
            });
        }
    }

    fn render_mobile_panel(&mut self, ui: &mut Ui<'_>, snap: &Snapshot) {
        ui.column().w_fill().gap(7).children(|ui| {
            ui.row().w_fill().items_center().gap(6).children(|ui| {
                section_label(ui, "手机浏览器协同建图");
                ui.spacer();
                let mobiles = snap.nodes.iter().filter(|n| n.kind == "mobile").count();
                ui.text(format!("{} 在线 / {} 已加入", snap.mobile_count, mobiles))
                    .text_size(10.5)
                    .text_color(c(if snap.mobile_count > 0 { ACCENT } else { MUTED }));
            });
            ui.column()
                .w_fill()
                .p(10)
                .rounded(11)
                .bg(c(SURFACE))
                .gap(5)
                .children(|ui| {
                    ui.text("同一 Wi-Fi 下用手机浏览器打开：")
                        .text_size(10.5)
                        .text_color(c(TEXT_SOFT));
                    if snap.mobile_urls.is_empty() {
                        ui.text("等待本地服务就绪…")
                            .text_size(11.5)
                            .text_color(c(MUTED));
                    } else {
                        for url in snap.mobile_urls.iter().take(2) {
                            ui.text(url.clone())
                                .text_size(11.5)
                                .font_semibold()
                                .text_color(c(CYAN))
                                .truncate();
                        }
                    }
                    ui.text("手机端仅持续采样、不可自行调整位置；手机位置由电脑端在 3D 地面统一分配（选中手机节点后点击地面）。浏览器无法读取 WiFi RSSI，改测到本机的 RTT/抖动/下行，换算成等效 dBm 参与 3D 建图（3D 视图中同时显示二维码）。")
                        .text_size(10.0)
                        .text_color(c(MUTED));
                });

            for n in snap.nodes.iter() {
                let online = n.online;
                let is_pc = n.kind == "pc";
                let dot_col = if is_pc {
                    ACCENT
                } else if online {
                    VIOLET
                } else {
                    0x44546B
                };
                let dbm_txt = match n.dbm {
                    Some(v) => format!("{:.0} dBm{}", v, if is_pc { "" } else { " 等效" }),
                    None => "—".to_string(),
                };
                let col = n
                    .dbm
                    .map(|v| rssi_color(v.round() as i32))
                    .unwrap_or(MUTED);
                ui.row()
                    .w_fill()
                    .px(9)
                    .py(7)
                    .rounded(10)
                    .bg(c(SURFACE))
                    .items_center()
                    .gap(7)
                    .children(|ui| {
                        dot(ui, dot_col, 7.0);
                        ui.column().w_fill().gap(1).children(|ui| {
                            ui.text(n.name.clone())
                                .text_size(11.5)
                                .font_semibold()
                                .text_color(c(if online { TEXT } else { MUTED }))
                                .truncate();
                            ui.text(format!(
                                "({:.1}, {:.1}) m · {} 次采样{}",
                                n.x,
                                n.z,
                                n.sample_count,
                                if is_pc {
                                    " · 原生 RSSI".to_string()
                                } else if online {
                                    String::new()
                                } else {
                                    " · 离线".to_string()
                                }
                            ))
                            .text_size(9.5)
                            .text_color(c(MUTED))
                            .truncate();
                        });
                        ui.text(dbm_txt).text_size(11.0).font_bold().text_color(c(col));
                    });
            }
        });
    }

    fn render_footer(&mut self, ui: &mut Ui<'_>) {
        let (text, color) = self.stage_state();
        ui.row()
            .w_fill()
            .h(44)
            .px(14)
            .items_center()
            .gap(7)
            .children(|ui| {
                dot(ui, color, 7.0);
                ui.text(text).text_size(11.0).text_color(c(color));
                ui.spacer();
                ui.text(format!("v{} · :{}", env!("CARGO_PKG_VERSION"), self.port))
                    .text_size(10.0)
                    .muted();
            });
    }
}

impl App for WifiScopeApp {
    fn ui(&mut self, ui: &mut Ui<'_>) {
        self.refresh_snapshot(false);
        {
            let mut st = self.stage.lock().unwrap_or_else(|p| p.into_inner());
            st.tick();
            st.set_visible(true);
        }
        self.render(ui);
        ui.request_repaint_after(Duration::from_millis(140));
    }
}

fn section_label(ui: &mut Ui<'_>, text: &str) {
    ui.text(text).text_size(10.5).font_bold().text_color(c(MUTED));
}

fn dot(ui: &mut Ui<'_>, color: u32, size: f32) {
    ui.row()
        .w(size)
        .h(size)
        .rounded(size * 0.5)
        .bg(c(color))
        .children(|_| {});
}

fn pill(ui: &mut Ui<'_>, text: &str, color: u32) {
    ui.row()
        .px(10)
        .py(4)
        .rounded(999)
        .bg(c(color).alpha(0.14))
        .items_center()
        .gap(5)
        .children(|ui| {
            dot(ui, color, 6.0);
            ui.text(text).text_size(11.0).font_semibold().text_color(c(color));
        });
}

fn paint_logo(p: &mut Painter<'_>, s: f32) {
    let stops = [
        ColorStop::new(c(0x123D4F), 0.0),
        ColorStop::new(c(0x0A1B2E), 1.0),
    ];
    p.fill_gradient(
        Rect::new(0.0, 0.0, s, s),
        s * 0.28,
        GradientShape::Linear(135.0),
        &stops,
    );
    let cx = s * 0.5;
    let cy = s * 0.62;
    p.circle((cx, cy), s * 0.34, s * 0.055, c(ACCENT).alpha(0.42));
    p.circle((cx, cy), s * 0.22, s * 0.06, c(ACCENT).alpha(0.82));
    let r = s * 0.065;
    p.rounded(Rect::new(cx - r, cy - r, r * 2.0, r * 2.0), r, c(0xE9FFFA));
    p.rounded(
        Rect::new(s * 0.2, s * 0.16, s * 0.34, s * 0.05),
        s * 0.025,
        c(CYAN).alpha(0.75),
    );
}

fn paint_radar_art(p: &mut Painter<'_>) {
    let (w, h) = p.size();
    let cx = w * 0.5;
    let cy = h * 0.56;
    for (i, alpha) in [0.10f32, 0.18, 0.30, 0.45].iter().enumerate() {
        let r = 18.0 + i as f32 * 16.0;
        p.circle((cx, cy), r, 1.5, c(ACCENT).alpha(*alpha));
    }
    for (i, alpha) in [0.9f32, 0.7, 0.45, 0.25].iter().enumerate() {
        let r = 14.0 + i as f32 * 16.0;
        p.rounded(
            Rect::new(cx - r, cy - r * 0.62, r * 2.0, 3.0),
            r * 0.6,
            c(ACCENT).alpha(*alpha),
        );
    }
    p.rounded(Rect::new(cx - 6.0, cy + 8.0, 12.0, 12.0), 6.0, c(CYAN));
    p.rounded(
        Rect::new(cx - 30.0, cy - 3.0, 60.0, 48.0),
        20.0,
        c(0x0C2033).alpha(0.55),
    );
}
