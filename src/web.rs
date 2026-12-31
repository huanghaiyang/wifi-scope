//! Vite 构建产物（web/dist）的内嵌资源表。

include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));

pub fn lookup(path: &str) -> Option<(&'static str, &'static str, &'static [u8])> {
    let path = path.trim_start_matches('/');
    if path.is_empty() {
        return EMBEDDED_ASSETS.iter().find(|a| a.0 == "index.html").copied();
    }
    EMBEDDED_ASSETS.iter().find(|a| a.0 == path).copied()
}

pub fn asset_count() -> usize {
    EMBEDDED_ASSETS.len()
}
