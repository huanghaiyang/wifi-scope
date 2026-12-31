use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn collect(dir: &Path, root: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect(&path, root, out);
        } else if path.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                let rel = rel.to_string_lossy().replace('\\', "/");
                out.push((rel, path));
            }
        }
    }
}

fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "map" => "application/json",
        _ => "application/octet-stream",
    }
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());

    println!("cargo:rerun-if-changed=web/dist");
    println!("cargo:rerun-if-changed=assets/icon.ico");
    println!("cargo:rerun-if-changed=build.rs");

    // Vite 构建产物整包嵌入二进制：发布版单个 exe 即可携带 3D 场景。
    let dist = manifest_dir.join("web").join("dist");
    let mut files = Vec::new();
    collect(&dist, &dist, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut code = String::new();
    code.push_str("// 由 build.rs 自动生成：web/dist 内嵌资源表\n");
    code.push_str("pub static EMBEDDED_ASSETS: &[(&str, &str, &[u8])] = &[\n");
    for (rel, path) in &files {
        let abs = path.to_string_lossy().replace('\\', "/");
        let escaped = abs.replace('\\', "\\\\");
        code.push_str(&format!(
            "    (\"{}\", \"{}\", include_bytes!(\"{}\")),\n",
            rel,
            content_type(rel),
            escaped
        ));
    }
    code.push_str("];\n");
    fs::write(out_dir.join("embedded_assets.rs"), code).unwrap();

    let icon = manifest_dir.join("assets").join("icon.ico");
    if icon.exists() {
        #[cfg(target_os = "windows")]
        {
            let mut res = winresource::WindowsResource::new();
            res.set_icon(icon.to_str().unwrap());
            res.set("ProductName", "WiFiScope 3D");
            res.set("FileDescription", "WiFiScope 3D 无线信号场探测仪");
            res.set("CompanyName", "WiFiScope");
            res.set("LegalCopyright", "MIT License");
            if let Err(e) = res.compile() {
                println!("cargo:warning=嵌入 Windows 图标失败: {e}");
            }
        }
    }
}
