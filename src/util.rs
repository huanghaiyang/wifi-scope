//! 路径、时间与进程辅助。

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{Local, TimeZone};

/// 数据与运行目录：开发态落在项目 `.runtime`，发布态落在 exe 同级 `data`，
/// 确保临时文件、WebView2 缓存与日志永远不会写到 C 盘用户目录。
pub fn resolve_data_dir() -> PathBuf {
    if let Ok(v) = std::env::var("WIFISCOPE_DATA_DIR") {
        let p = PathBuf::from(v);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    if cfg!(debug_assertions) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(".runtime");
    }
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("data")))
        .unwrap_or_else(|| PathBuf::from("data"))
}

pub fn prepare_runtime_dirs(data_dir: &std::path::Path) {
    for sub in ["", "tmp", "logs", "stage"] {
        let _ = std::fs::create_dir_all(data_dir.join(sub));
    }
    // 遵守“禁止向 C 盘写临时文件”：进程级重定向 TEMP/TMP 到数据目录。
    let tmp = data_dir.join("tmp");
    unsafe {
        std::env::set_var("TEMP", &tmp);
        std::env::set_var("TMP", &tmp);
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn format_time(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%H:%M:%S").to_string(),
        None => "--:--:--".to_string(),
    }
}

pub fn format_datetime(ms: i64) -> String {
    match Local.timestamp_millis_opt(ms).single() {
        Some(dt) => dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        None => String::new(),
    }
}

pub fn append_log(data_dir: &std::path::Path, line: &str) {
    use std::io::Write;
    let logs = data_dir.join("logs");
    let _ = std::fs::create_dir_all(&logs);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(logs.join("app.log"))
    {
        let _ = writeln!(f, "[{}] {line}", format_datetime(now_ms()));
    }
}

pub fn pick_port(preferred: u16) -> u16 {
    if preferred != 0 && std::net::TcpListener::bind(("0.0.0.0", preferred)).is_ok() {
        return preferred;
    }
    std::net::TcpListener::bind("0.0.0.0:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(47821)
}

/// 本机局域网 IPv4 列表（供手机浏览器协同建图使用）。不实际发包。
pub fn local_ipv4s() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                let ip = addr.ip();
                if ip.is_ipv4() && !ip.is_loopback() && !ip.is_unspecified() {
                    out.push(ip.to_string());
                }
            }
        }
    }
    // 补充枚举常见私网地址（多网卡 / 虚拟网卡场景），并去重。
    if let Ok(addrs) = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect("10.255.255.255:9").map(|_| s))
        .and_then(|s| s.local_addr())
    {
        let ip = addrs.ip();
        if ip.is_ipv4() && !ip.is_loopback() && !ip.is_unspecified() {
            let s = ip.to_string();
            if !out.contains(&s) {
                out.push(s);
            }
        }
    }
    if out.is_empty() {
        out.push("127.0.0.1".into());
    }
    out
}

/// 在系统默认浏览器打开独立全屏网页版（CPUI 外壳之外的兜底入口）。
pub fn open_url(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", url])
            .creation_flags(0x0800_0000)
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}
