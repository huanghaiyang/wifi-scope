//! 3D 舞台子进程管理（父进程侧）：查找 CPUI 主窗口句柄、拉起 `--stage-host`、
//! 同步窗口显隐与 3D 区域边距。

use std::fs::OpenOptions;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub const SIDEBAR_W: f32 = 312.0;
pub const TOPBAR_H: f32 = 62.0;
pub const STAGE_TITLE: &str = "WiFiScope 3D Stage Host";
pub const APP_TITLE: &str = "WiFiScope 3D · 无户型 3D 信号场";

pub struct StageController {
    owner: Option<isize>,
    child: Option<Child>,
    pid: Option<u32>,
    hwnd: Option<isize>,
    desired_visible: bool,
    applied_visible: Option<bool>,
    launched_at: Option<Instant>,
    next_launch_at: Instant,
    failures: u32,
    pub last_error: Option<String>,
    port: u16,
    stage_dir: PathBuf,
    log_path: PathBuf,
}

impl StageController {
    pub fn new(port: u16, data_dir: PathBuf) -> Self {
        let stage_dir = data_dir.join("stage");
        let log_dir = data_dir.join("logs");
        let _ = std::fs::create_dir_all(&stage_dir);
        let _ = std::fs::create_dir_all(&log_dir);
        let ctrl = Self {
            owner: None,
            child: None,
            pid: None,
            hwnd: None,
            desired_visible: false,
            applied_visible: None,
            launched_at: None,
            next_launch_at: Instant::now(),
            failures: 0,
            last_error: None,
            port,
            stage_dir,
            log_path: log_dir.join("stage-host.log"),
        };
        ctrl.write_layout();
        ctrl
    }

    fn write_layout(&self) {
        let text = format!("{}, {}, 0, 0", SIDEBAR_W as i32, TOPBAR_H as i32);
        let _ = std::fs::write(self.stage_dir.join("layout.txt"), text);
    }

    pub fn hwnd(&self) -> Option<isize> {
        self.hwnd
    }

    pub fn is_ready(&self) -> bool {
        self.hwnd.is_some()
    }

    /// 由 CPUI 每帧调用：非阻塞地维护舞台子进程生命周期与窗口显隐。
    pub fn tick(&mut self) {
        if self.owner.is_none() {
            self.owner = find_owner_window();
            if self.owner.is_none() {
                return;
            }
        }

        if let Some(child) = self.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    self.last_error = Some(format!("3D 舞台进程已退出（{status}）"));
                    self.child = None;
                    self.pid = None;
                    self.hwnd = None;
                    self.applied_visible = None;
                    self.failures += 1;
                    self.next_launch_at = Instant::now() + Duration::from_millis(1200);
                }
                Ok(None) => {}
                Err(e) => {
                    self.last_error = Some(format!("等待舞台进程失败：{e}"));
                }
            }
        }

        if self.child.is_none() && Instant::now() >= self.next_launch_at && self.failures <= 4 {
            self.launch();
        }

        if self.hwnd.is_none() {
            if let Some(pid) = self.pid {
                if self
                    .launched_at
                    .map(|t| t.elapsed() > Duration::from_millis(80))
                    .unwrap_or(true)
                {
                    self.hwnd = find_window_by_pid(pid, STAGE_TITLE);
                    if self.hwnd.is_some() {
                        self.failures = 0;
                        self.applied_visible = None;
                    }
                }
            }
        }

        if let Some(h) = self.hwnd {
            if !window_exists(h) {
                self.hwnd = None;
                self.applied_visible = None;
            }
        }
        self.apply_visibility();
    }

    fn launch(&mut self) {
        let Some(owner) = self.owner else {
            return;
        };
        let Ok(exe) = std::env::current_exe() else {
            self.last_error = Some("无法定位当前可执行文件".into());
            self.next_launch_at = Instant::now() + Duration::from_secs(3);
            return;
        };
        let log = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.log_path)
            .ok();
        let mut cmd = Command::new(&exe);
        cmd.arg("--stage-host")
            .arg("--owner")
            .arg(owner.to_string())
            .arg("--port")
            .arg(self.port.to_string())
            .arg("--data-dir")
            .arg(&self.stage_dir)
            .arg("--title")
            .arg(STAGE_TITLE)
            .stdin(Stdio::null());
        if let Some(file) = log {
            let file2 = file.try_clone().ok();
            cmd.stdout(Stdio::from(file));
            if let Some(f2) = file2 {
                cmd.stderr(Stdio::from(f2));
            } else {
                cmd.stderr(Stdio::null());
            }
        } else {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        match cmd.spawn() {
            Ok(child) => {
                self.pid = Some(child.id());
                self.child = Some(child);
                self.hwnd = None;
                self.applied_visible = None;
                self.launched_at = Some(Instant::now());
                self.next_launch_at = Instant::now() + Duration::from_secs(6);
                self.last_error = None;
            }
            Err(e) => {
                self.last_error = Some(format!("无法启动 3D 舞台子进程：{e}"));
                self.failures += 1;
                self.next_launch_at = Instant::now() + Duration::from_secs(2);
            }
        }
    }

    pub fn set_visible(&mut self, visible: bool) {
        self.desired_visible = visible;
        self.apply_visibility();
    }

    fn apply_visibility(&mut self) {
        let (Some(h), desired) = (self.hwnd, self.desired_visible) else {
            return;
        };
        if self.applied_visible == Some(desired) {
            return;
        }
        if window_exists(h) {
            #[cfg(windows)]
            unsafe {
                use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, SW_SHOWNOACTIVATE, ShowWindow};
                let cmd = if desired { SW_SHOWNOACTIVATE } else { SW_HIDE };
                ShowWindow(h as _, cmd);
            }
            self.applied_visible = Some(desired);
        }
    }

    pub fn relaunch(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.pid = None;
        self.hwnd = None;
        self.applied_visible = None;
        self.failures = 0;
        self.launched_at = None;
        self.next_launch_at = Instant::now();
        self.last_error = None;
    }
}

impl Drop for StageController {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// 在默认浏览器中打开独立的 3D 网页版（完整壳）。
pub fn open_in_browser(port: u16) {
    let url = format!("http://127.0.0.1:{port}/?standalone=1");
    crate::util::open_url(&url);
}

// ---------------------------------------------------------------------------
// Win32 窗口枚举辅助
// ---------------------------------------------------------------------------

#[cfg(windows)]
unsafe fn window_title(hwnd: windows_sys::Win32::Foundation::HWND) -> String {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowTextLengthW, GetWindowTextW};
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return String::new();
    }
    let mut buf = vec![0u16; (len + 1) as usize];
    let n = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

#[cfg(windows)]
unsafe fn window_pid(hwnd: windows_sys::Win32::Foundation::HWND) -> u32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

#[cfg(windows)]
struct EnumCtx {
    want_pid: u32,
    title_eq: Option<String>,
    title_contains: Option<String>,
    require_visible: bool,
    require_unowned: bool,
    found: Option<isize>,
}

#[cfg(windows)]
unsafe extern "system" fn enum_proc(
    hwnd: windows_sys::Win32::Foundation::HWND,
    lparam: windows_sys::Win32::Foundation::LPARAM,
) -> windows_sys::core::BOOL {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindow, GW_OWNER, IsWindowVisible};
    let ctx = unsafe { &mut *(lparam as *mut EnumCtx) };
    if unsafe { window_pid(hwnd) } != ctx.want_pid {
        return 1;
    }
    if ctx.require_visible && unsafe { IsWindowVisible(hwnd) } == 0 {
        return 1;
    }
    if ctx.require_unowned && !unsafe { GetWindow(hwnd, GW_OWNER) }.is_null() {
        return 1;
    }
    let title = unsafe { window_title(hwnd) };
    if let Some(eq) = &ctx.title_eq {
        if title != *eq {
            return 1;
        }
    }
    if let Some(part) = &ctx.title_contains {
        if !title.contains(part.as_str()) {
            return 1;
        }
    }
    ctx.found = Some(hwnd as isize);
    0
}

#[cfg(windows)]
fn enumerate(ctx: &mut EnumCtx) {
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;
    unsafe {
        EnumWindows(Some(enum_proc), ctx as *mut EnumCtx as isize);
    }
}

#[cfg(windows)]
fn find_owner_window() -> Option<isize> {
    let mut ctx = EnumCtx {
        want_pid: std::process::id(),
        title_eq: None,
        title_contains: Some("WiFiScope".into()),
        require_visible: true,
        require_unowned: true,
        found: None,
    };
    enumerate(&mut ctx);
    ctx.found
}

#[cfg(windows)]
fn find_window_by_pid(pid: u32, title: &str) -> Option<isize> {
    let mut ctx = EnumCtx {
        want_pid: pid,
        title_eq: Some(title.to_string()),
        title_contains: None,
        require_visible: false,
        require_unowned: false,
        found: None,
    };
    enumerate(&mut ctx);
    ctx.found
}

#[cfg(windows)]
fn window_exists(hwnd: isize) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::IsWindow;
    unsafe { IsWindow(hwnd as _) != 0 }
}

#[cfg(not(windows))]
fn find_owner_window() -> Option<isize> {
    None
}

#[cfg(not(windows))]
fn find_window_by_pid(_pid: u32, _title: &str) -> Option<isize> {
    None
}

#[cfg(not(windows))]
fn window_exists(_hwnd: isize) -> bool {
    false
}
