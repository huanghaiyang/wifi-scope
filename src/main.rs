#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! WiFiScope 3D 入口：
//! - 默认：CPUI 原生主界面 + 内嵌 WebView2 的 3D 舞台；
//! - `--web`：只启动本地服务，在浏览器访问完整 3D 网页版；
//! - `--scan-once`：命令行执行一次 WiFi 扫描，输出 JSON；
//! - `--stage-host ...`：内部使用，3D 舞台 WebView2 宿主子进程。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use wifi_scope::stage::{APP_TITLE, STAGE_TITLE, StageController};
use wifi_scope::stage_host::{StageConfig, run_stage_host};
use wifi_scope::state::AppState;
use wifi_scope::ui::{WifiScopeApp, wifiscope_theme};
use wifi_scope::{server, util, wifi};

fn main() {
    let args: Vec<String> = std::env::args().collect();

    if args.iter().any(|a| a == "--stage-host") {
        if let Err(e) = run_stage_host_from_args(&args) {
            eprintln!("[stage-host] 启动失败: {e:#}");
            let _ = util::append_log(&util::resolve_data_dir(), &format!("stage-host 启动失败: {e:#}"));
            std::process::exit(1);
        }
        return;
    }

    let data_dir = util::resolve_data_dir();
    util::prepare_runtime_dirs(&data_dir);

    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("WiFiScope 3D 无线信号场探测仪 —— Rust + CPUI + Vite + Three.js");
        println!("用法：");
        println!("  wifi-scope                  启动桌面端（CPUI 原生壳 + 3D 舞台）");
        println!("  wifi-scope --web [--port N] 只启动本地服务（浏览器访问 3D 视图）");
        println!("  wifi-scope --scan-once      执行一次 WiFi 扫描并输出 JSON");
        return;
    }

    if args.iter().any(|a| a == "--scan-once") {
        match wifi::scan_wifi() {
            Ok(res) => {
                let out = serde_json::json!({
                    "source": res.source,
                    "interface": res.interface_name,
                    "adapter": res.adapter,
                    "connected": res.connected,
                    "networks": res.networks,
                });
                match serde_json::to_string_pretty(&out) {
                    Ok(text) => println!("{text}"),
                    Err(e) => eprintln!("序列化失败：{e}"),
                }
            }
            Err(e) => {
                eprintln!("扫描失败：{e}");
                std::process::exit(2);
            }
        }
        return;
    }

    if args.iter().any(|a| a == "--web") {
        run_web_mode(&args, data_dir);
        return;
    }

    if let Err(e) = run_gui(data_dir, &args) {
        eprintln!("[wifi-scope] 启动失败: {e:#}");
        std::process::exit(1);
    }
}

fn run_gui(data_dir: PathBuf, args: &[String]) -> anyhow::Result<()> {
    let preferred = parse_port(args).unwrap_or(47821);
    let port = util::pick_port(preferred);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("wifiscope-http")
        .enable_all()
        .build()?;

    let state = AppState::new(data_dir.clone());
    let addr = rt.block_on(server::serve(
        state.clone(),
        &format!("0.0.0.0:{port}"),
    ));
    let actual_port = match addr {
        Ok(a) => a.port(),
        Err(e) => {
            util::append_log(&data_dir, &format!("本地服务启动失败：{e}"));
            anyhow::bail!(e);
        }
    };
    util::append_log(
        &data_dir,
        &format!(
            "启动 WiFiScope 3D v{}：端口 {actual_port}，数据目录 {}",
            env!("CARGO_PKG_VERSION"),
            data_dir.display()
        ),
    );

    let stage = Arc::new(Mutex::new(StageController::new(actual_port, data_dir.clone())));
    let app = WifiScopeApp::new(state, stage.clone(), actual_port);
    let options = cpui::Options::new(APP_TITLE)
        .size(1440.0, 900.0)
        .min_size(1120.0, 720.0)
        .theme(wifiscope_theme());
    let result = cpui::run(options, app).map_err(|e| anyhow::anyhow!("{e}"));
    // 关闭 CPUI 主窗口后结束 3D 舞台子进程并停止 HTTP 运行时
    drop(stage);
    rt.shutdown_timeout(Duration::from_millis(400));
    result
}

fn run_web_mode(args: &[String], data_dir: PathBuf) {
    let preferred = parse_port(args).unwrap_or(47821);
    let port = util::pick_port(preferred);
    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("创建运行时失败: {e}");
            std::process::exit(1);
        }
    };
    let state = AppState::new(data_dir.clone());
    rt.block_on(async {
        match server::serve(state.clone(), &format!("0.0.0.0:{port}")).await {
            Ok(addr) => {
                let p = addr.port();
                println!("WIFISCOPE_URL=http://127.0.0.1:{p}/?standalone=1");
                println!("WIFISCOPE_PORT={p}");
                // 简单阻塞，直到 Ctrl+C
                let _ = tokio::signal::ctrl_c().await;
            }
            Err(e) => {
                eprintln!("启动本地服务失败：{e}");
                std::process::exit(1);
            }
        }
    });
}

fn parse_port(args: &[String]) -> Option<u16> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--port" && i + 1 < args.len() {
            if let Ok(p) = args[i + 1].parse::<u16>() {
                if p != 0 {
                    return Some(p);
                }
            }
        }
        i += 1;
    }
    None
}

fn run_stage_host_from_args(args: &[String]) -> anyhow::Result<()> {
    let mut owner = 0isize;
    let mut port = 0u16;
    let mut data_dir: Option<PathBuf> = None;
    let mut title = STAGE_TITLE.to_string();
    let mut devtools = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--owner" if i + 1 < args.len() => {
                owner = args[i + 1].parse().unwrap_or(0);
                i += 1;
            }
            "--port" if i + 1 < args.len() => {
                port = args[i + 1].parse().unwrap_or(0);
                i += 1;
            }
            "--data-dir" if i + 1 < args.len() => {
                data_dir = Some(PathBuf::from(&args[i + 1]));
                i += 1;
            }
            "--title" if i + 1 < args.len() => {
                title = args[i + 1].clone();
                i += 1;
            }
            "--devtools" => devtools = true,
            _ => {}
        }
        i += 1;
    }
    if port == 0 {
        anyhow::bail!("缺少 --port");
    }
    let data_dir = data_dir.unwrap_or_else(|| util::resolve_data_dir().join("stage"));
    run_stage_host(StageConfig {
        owner,
        port,
        data_dir,
        title,
        devtools,
    })?;
    Ok(())
}
