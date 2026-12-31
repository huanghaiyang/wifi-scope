//! 3D 舞台宿主（独立子进程）：创建一个无边框、由 CPUI 主窗口拥有的 winit 窗口，
//! 内嵌 wry/WebView2 加载 Vite + Three.js 场景，并持续对齐到 CPUI 主窗口的 3D 区域。

use std::path::PathBuf;
use std::time::{Duration, Instant};

use winit::application::ApplicationHandler;
use winit::dpi::{PhysicalPosition, PhysicalSize};
use winit::event::WindowEvent;
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop};
use winit::window::{Window, WindowId};
use wry::dpi::{PhysicalPosition as WryPos, PhysicalSize as WrySize};
use wry::{Rect, WebContext, WebView, WebViewBuilder};

#[derive(Debug, Clone)]
pub struct StageConfig {
    pub owner: isize,
    pub port: u16,
    pub data_dir: PathBuf,
    pub title: String,
    pub devtools: bool,
}

/// 3D 舞台相对 CPUI 主窗口客户区的逻辑边距：左（CPUI 侧栏）、上（顶栏）、右、下。
#[derive(Debug, Clone, Copy, PartialEq)]
struct Insets {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

impl Default for Insets {
    fn default() -> Self {
        Self {
            left: 312,
            top: 62,
            right: 0,
            bottom: 0,
        }
    }
}

struct StageState {
    cfg: StageConfig,
    window: Option<Window>,
    webview: Option<WebView>,
    last_geom: Option<(i32, i32, u32, u32)>,
    last_insets: Insets,
    url: String,
}

fn read_insets(path: &PathBuf) -> Insets {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Insets::default();
    };
    let parts: Vec<i32> = text
        .trim()
        .split(',')
        .filter_map(|s| s.trim().parse().ok())
        .collect();
    if parts.len() == 4 {
        Insets {
            left: parts[0].max(0),
            top: parts[1].max(0),
            right: parts[2].max(0),
            bottom: parts[3].max(0),
        }
    } else {
        Insets::default()
    }
}

impl StageState {
    fn compute_geometry(&self) -> Option<(i32, i32, u32, u32, Insets)> {
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
            use windows_sys::Win32::Graphics::Gdi::ClientToScreen;
            use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
            use windows_sys::Win32::UI::WindowsAndMessaging::{GetClientRect, IsWindow};
            let owner = self.cfg.owner as HWND;
            if IsWindow(owner) == 0 {
                return None;
            }
            let mut rect = RECT {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            if GetClientRect(owner, &mut rect) == 0 {
                return None;
            }
            let mut origin = POINT { x: 0, y: 0 };
            let _ = ClientToScreen(owner, &mut origin);
            let dpi = GetDpiForWindow(owner);
            let scale = if dpi == 0 { 1.0 } else { dpi as f32 / 96.0 };
            let insets = read_insets(&self.cfg.data_dir.join("layout.txt"));
            let cw = rect.right - rect.left;
            let ch = rect.bottom - rect.top;
            let left = (insets.left as f32 * scale).round() as i32;
            let top = (insets.top as f32 * scale).round() as i32;
            let right = (insets.right as f32 * scale).round() as i32;
            let bottom = (insets.bottom as f32 * scale).round() as i32;
            let x = origin.x + left;
            let y = origin.y + top;
            let w = (cw - left - right).max(1) as u32;
            let h = (ch - top - bottom).max(1) as u32;
            Some((x, y, w, h, insets))
        }
        #[cfg(not(windows))]
        {
            None
        }
    }

    fn sync_geometry(&mut self) {
        let Some((x, y, w, h, insets)) = self.compute_geometry() else {
            return;
        };
        let geom = (x, y, w, h);
        if self.last_geom == Some(geom) && self.last_insets == insets {
            return;
        }
        self.last_geom = Some(geom);
        self.last_insets = insets;
        if let Some(window) = &self.window {
            let _ = window.request_inner_size(PhysicalSize::new(w, h));
            window.set_outer_position(PhysicalPosition::new(x, y));
            if let Some(wv) = &self.webview {
                let _ = wv.set_bounds(Rect {
                    position: WryPos::new(0, 0).into(),
                    size: WrySize::new(w, h).into(),
                });
            }
        }
    }
}

impl ApplicationHandler for StageState {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let (x, y, w, h) = self
            .compute_geometry()
            .map(|(x, y, w, h, _)| (x, y, w, h))
            .unwrap_or((380, 110, 1100, 780));
        let mut attrs = Window::default_attributes()
            .with_title(&self.cfg.title)
            .with_decorations(false)
            .with_resizable(true)
            .with_visible(true)
            .with_inner_size(PhysicalSize::new(w, h))
            .with_position(PhysicalPosition::new(x, y));
        #[cfg(windows)]
        {
            use winit::platform::windows::WindowAttributesExtWindows;
            attrs = attrs
                .with_owner_window(self.cfg.owner)
                .with_skip_taskbar(true)
                .with_no_redirection_bitmap(true);
        }
        let window = match event_loop.create_window(attrs) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("[stage-host] 创建舞台窗口失败: {e}");
                event_loop.exit();
                return;
            }
        };

        let mut context = WebContext::new(Some(self.cfg.data_dir.join("webview2")));
        let bounds = Rect {
            position: WryPos::new(0, 0).into(),
            size: WrySize::new(w, h).into(),
        };
        let builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_url(&self.url)
            .with_background_color((6, 10, 18, 255))
            .with_bounds(bounds)
            .with_devtools(self.cfg.devtools);
        match builder.build_as_child(&window) {
            Ok(wv) => {
                self.webview = Some(wv);
            }
            Err(e) => {
                eprintln!("[stage-host] 创建 WebView2 失败: {e}");
                event_loop.exit();
                return;
            }
        }
        self.window = Some(window);
        self.last_geom = Some((x, y, w, h));
        self.last_insets = read_insets(&self.cfg.data_dir.join("layout.txt"));
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => event_loop.exit(),
            WindowEvent::Resized(size) => {
                if let Some(wv) = &self.webview {
                    let _ = wv.set_bounds(Rect {
                        position: WryPos::new(0, 0).into(),
                        size: WrySize::new(size.width, size.height).into(),
                    });
                }
            }
            WindowEvent::Destroyed => event_loop.exit(),
            _ => {}
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        self.sync_geometry();
        event_loop.set_control_flow(ControlFlow::WaitUntil(
            Instant::now() + Duration::from_millis(16),
        ));
    }
}

/// 在子进程入口调用：启动 WebView2 舞台事件循环。
pub fn run_stage_host(cfg: StageConfig) -> anyhow::Result<()> {
    let runtime_dir = cfg.data_dir.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| cfg.data_dir.clone());
    let tmp = runtime_dir.join("tmp");
    let _ = std::fs::create_dir_all(&tmp);
    let _ = std::fs::create_dir_all(&cfg.data_dir);
    // 避免 WebView2 / Chromium 把临时与缓存文件写到 C 盘用户目录
    unsafe {
        std::env::set_var("TEMP", &tmp);
        std::env::set_var("TMP", &tmp);
    }

    let url = format!("http://127.0.0.1:{}/?embed=1&host=webview2", cfg.port);
    let event_loop = EventLoop::new()?;
    let mut state = StageState {
        cfg,
        window: None,
        webview: None,
        last_geom: None,
        last_insets: Insets::default(),
        url,
    };
    event_loop.run_app(&mut state)?;
    Ok(())
}
