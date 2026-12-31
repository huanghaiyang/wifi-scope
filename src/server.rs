//! 本地 HTTP 服务：托管内嵌的 Vite/Three.js 前端与手机浏览器协作页，
//! 并提供 PC 状态 API、手机协同 API 与 RTT/下行探测端点。
//! 监听 0.0.0.0，仅用于本机与同一局域网内的手机浏览器协同建图。

use std::net::SocketAddr;

use axum::extract::{Query, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::model::Action;
use crate::state::AppState;
use crate::web;

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/state", get(get_state))
        .route("/api/action", post(post_action))
        .route("/api/health", get(health))
        .route("/api/mobile/join", post(mobile_join))
        .route("/api/mobile/sample", post(mobile_sample))
        .route("/api/ping", get(ping))
        .route("/api/blob", get(blob))
        .route("/mobile", get(mobile_page))
        .route("/mobile/", get(mobile_page))
        .fallback(asset_handler)
        .with_state(state)
}

async fn get_state(State(state): State<AppState>) -> Json<crate::model::Snapshot> {
    Json(state.snapshot())
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "app": "WiFiScope 3D", "version": env!("CARGO_PKG_VERSION") }))
}

async fn post_action(
    State(state): State<AppState>,
    Json(action): Json<Action>,
) -> Result<Json<crate::model::Snapshot>, (StatusCode, String)> {
    Ok(Json(state.apply(action)))
}

#[derive(Debug, Deserialize)]
struct JoinReq {
    name: Option<String>,
    /// 手机端持久化的唯一识别码（camelCase: deviceUid）
    #[serde(default, rename = "deviceUid", alias = "device_uid")]
    device_uid: Option<String>,
}

async fn mobile_join(
    State(state): State<AppState>,
    Json(req): Json<JoinReq>,
) -> Result<Json<serde_json::Value>, (StatusCode, String)> {
    let info = state
        .mobile_join(req.name, req.device_uid)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(json!({
        "deviceId": info.device_id,
        "token": info.token,
        "node": info.node,
        "deviceUid": info.device_uid,
        "rejoined": info.rejoined,
    })))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SampleReq {
    device_id: String,
    token: String,
    /// 兼容旧客户端保留；服务端忽略手机端上报的坐标，节点位置只能由 PC 端 MoveNode 调整
    #[serde(default)]
    x: f32,
    #[serde(default)]
    z: f32,
    rtt_ms: f32,
    #[serde(default)]
    jitter_ms: f32,
    #[serde(default)]
    down_mbps: f32,
    #[serde(default)]
    gateway_rtt_ms: Option<f32>,
}

async fn mobile_sample(
    State(state): State<AppState>,
    Json(req): Json<SampleReq>,
) -> Result<Json<crate::model::Snapshot>, (StatusCode, String)> {
    let snap = state
        .mobile_sample(
            &req.device_id,
            &req.token,
            req.x,
            req.z,
            req.rtt_ms,
            req.jitter_ms,
            req.down_mbps,
            req.gateway_rtt_ms,
        )
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    Ok(Json(snap))
}

async fn ping() -> Response {
    (
        [
            (header::CACHE_CONTROL, "no-store, no-cache, must-revalidate"),
            (header::PRAGMA, "no-cache"),
        ],
        StatusCode::NO_CONTENT,
    )
        .into_response()
}

#[derive(Debug, Deserialize)]
struct BlobQuery {
    bytes: Option<u32>,
    t: Option<u64>,
}

async fn blob(Query(q): Query<BlobQuery>) -> Response {
    let len = q.bytes.unwrap_or(262_144).clamp(1024, 1_048_576) as usize;
    let mut data = vec![0u8; len];
    let mut x = (q.t.unwrap_or(1) as u32) | 1;
    for chunk in data.chunks_mut(4) {
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        let b = x.to_le_bytes();
        for (i, v) in chunk.iter_mut().enumerate() {
            *v = b[i];
        }
    }
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        data,
    )
        .into_response()
}

async fn mobile_page() -> Response {
    if let Some((_, ctype, bytes)) = web::lookup("mobile.html") {
        return (
            [
                (header::CONTENT_TYPE, ctype),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            bytes,
        )
            .into_response();
    }
    (StatusCode::NOT_FOUND, "mobile page not embedded").into_response()
}

async fn asset_handler(State(_state): State<AppState>, uri: Uri) -> Response {
    let raw = uri.path().trim_start_matches('/');
    let path = if raw.is_empty() { "index.html" } else { raw };

    if let Some((name, ctype, bytes)) = web::lookup(path) {
        let cache = if name.starts_with("assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        return (
            [
                (header::CONTENT_TYPE, ctype),
                (header::CACHE_CONTROL, cache),
            ],
            bytes,
        )
            .into_response();
    }

    // SPA 回退：没有扩展名的路径交给 index.html
    if !path.contains('.') {
        if let Some((_, ctype, bytes)) = web::lookup("index.html") {
            return (
                [
                    (header::CONTENT_TYPE, ctype),
                    (header::CACHE_CONTROL, "no-cache"),
                ],
                bytes,
            )
                .into_response();
        }
    }

    (StatusCode::NOT_FOUND, "not found").into_response()
}

/// 启动本地服务并返回实际地址。
pub async fn serve(state: AppState, bind: &str) -> Result<SocketAddr, String> {
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .map_err(|e| format!("监听 {bind} 失败：{e}"))?;
    let addr = listener.local_addr().map_err(|e| e.to_string())?;
    state.set_server_addr(addr.port(), crate::util::local_ipv4s());
    let app = router(state);
    tokio::spawn(async move {
        if let Err(e) = axum::serve(listener, app).await {
            eprintln!("[server] 服务退出: {e}");
        }
    });
    Ok(addr)
}
