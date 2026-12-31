//! 本机 WiFi 扫描：优先调用 Windows 原生 WLAN API（WlanScan + WlanGetNetworkBssList，
//! 直接拿到每个 BSSID 的 RSSI / 信道 / 频段 / PHY），失败时退回解析 `netsh wlan`。
//! 只读取信号与网络元数据，不连接、不修改任何网络配置。

use crate::model::{Connected, Network};

#[derive(Debug, Clone)]
pub struct ScanResult {
    pub networks: Vec<Network>,
    pub connected: Option<Connected>,
    pub interface_name: String,
    pub adapter: String,
    pub source: String,
}

fn band_from_freq(freq_mhz: u32) -> &'static str {
    if freq_mhz < 3000 {
        "2.4 GHz"
    } else if freq_mhz < 5925 {
        "5 GHz"
    } else {
        "6 GHz"
    }
}

fn channel_from_freq(freq_mhz: u32) -> u32 {
    if freq_mhz == 2484 {
        14
    } else if (2412..=2472).contains(&freq_mhz) {
        (freq_mhz - 2407) / 5
    } else if (5000..=5895).contains(&freq_mhz) {
        (freq_mhz - 5000) / 5
    } else if (5955..=7115).contains(&freq_mhz) {
        (freq_mhz - 5950) / 5
    } else {
        0
    }
}

fn freq_from_channel(channel: u32) -> u32 {
    match channel {
        1..=13 => 2407 + channel * 5,
        14 => 2484,
        32..=177 => 5000 + channel * 5,
        _ => 2437,
    }
}

#[cfg(windows)]
fn phy_name(phy: i32) -> &'static str {
    use windows_sys::Win32::NetworkManagement::WiFi::*;
    match phy {
        x if x == dot11_phy_type_eht => "802.11be",
        x if x == dot11_phy_type_he => "802.11ax",
        x if x == dot11_phy_type_vht => "802.11ac",
        x if x == dot11_phy_type_ht => "802.11n",
        x if x == dot11_phy_type_erp || x == dot11_phy_type_ofdm => "802.11a/g",
        x if x == dot11_phy_type_hrdsss || x == dot11_phy_type_dsss => "802.11b",
        _ => "802.11",
    }
}

/// 扫描入口：原生 WLAN API 优先，无结果或失败时退回 netsh。
pub fn scan_wifi() -> Result<ScanResult, String> {
    #[cfg(windows)]
    {
        match scan_native() {
            Ok(res) if !res.networks.is_empty() => return Ok(res),
            Ok(res) => {
                // 原生接口可用但没有 BSS 条目（常见于自动配置被禁用），再试 netsh。
                if let Ok(fallback) = scan_netsh() {
                    if !fallback.networks.is_empty() {
                        return Ok(fallback);
                    }
                }
                return Ok(res);
            }
            Err(native_err) => match scan_netsh() {
                Ok(res) if !res.networks.is_empty() => return Ok(res),
                Ok(_) => return Err(native_err),
                Err(netsh_err) => {
                    return Err(format!(
                        "原生 WLAN 扫描失败（{native_err}）；netsh 回退也失败（{netsh_err}）"
                    ));
                }
            },
        }
    }
    #[cfg(not(windows))]
    {
        Err("当前平台不支持 Windows WLAN API；请使用演示场景".into())
    }
}

#[cfg(windows)]
fn scan_native() -> Result<ScanResult, String> {
    use std::ffi::c_void;
    use std::ptr::{addr_of, null, null_mut};
    use std::time::Duration;

    use windows_sys::Win32::NetworkManagement::WiFi::*;

    {
        let mut negotiated = 0u32;
        let mut handle = null_mut();
        let rc = unsafe { WlanOpenHandle(2, null(), &mut negotiated, &mut handle) };
        if rc != 0 || handle.is_null() {
            return Err(format!("WlanOpenHandle 错误码 {rc}"));
        }

        let result = (|| -> Result<ScanResult, String> {
            // 1) 枚举无线接口
            let mut iface_ptr: *mut WLAN_INTERFACE_INFO_LIST = null_mut();
            let rc = unsafe { WlanEnumInterfaces(handle, null(), &mut iface_ptr) };
            if rc != 0 || iface_ptr.is_null() {
                return Err(format!("WlanEnumInterfaces 错误码 {rc}"));
            }
            let mut ifaces: Vec<(windows_sys::core::GUID, String)> = Vec::new();
            unsafe {
                let list = &*iface_ptr;
                let base = addr_of!(list.InterfaceInfo[0]);
                for i in 0..list.dwNumberOfItems as usize {
                    let info = &*base.add(i);
                    let desc = utf16_to_string(&info.strInterfaceDescription);
                    ifaces.push((info.InterfaceGuid, desc));
                }
                WlanFreeMemory(iface_ptr as *const c_void);
            }
            if ifaces.is_empty() {
                return Err("未发现无线网卡".into());
            }

            // 2) 触发一次扫描（异步），等驱动刷新 BSS 缓存
            let mut scan_started = false;
            for (guid, _) in &ifaces {
                let rc = unsafe {
                    WlanScan(handle, guid, null(), null(), null())
                };
                if rc == 0 {
                    scan_started = true;
                }
            }
            std::thread::sleep(Duration::from_millis(if scan_started { 2800 } else { 500 }));

            let mut networks: Vec<Network> = Vec::new();
            let mut connected: Option<Connected> = None;
            let mut adapter = String::new();

            for (guid, desc) in &ifaces {
                if adapter.is_empty() {
                    adapter = desc.clone();
                }

                // 3) 可用网络列表：提供 SSID → (加密方式, 是否当前连接)
                let mut avail_map: Vec<(String, String, bool)> = Vec::new();
                let mut avail_ptr: *mut WLAN_AVAILABLE_NETWORK_LIST = null_mut();
                let rc = unsafe {
                    WlanGetAvailableNetworkList(
                        handle,
                        guid,
                        WLAN_AVAILABLE_NETWORK_INCLUDE_ALL_ADHOC_PROFILES,
                        null(),
                        &mut avail_ptr,
                    )
                };
                if rc == 0 && !avail_ptr.is_null() {
                    unsafe {
                        let list = &*avail_ptr;
                        let base = addr_of!(list.Network[0]);
                        for i in 0..list.dwNumberOfItems as usize {
                            let n = &*base.add(i);
                            let ssid = ssid_to_string(&n.dot11Ssid);
                            let security = security_name(
                                n.bSecurityEnabled != 0,
                                n.dot11DefaultAuthAlgorithm,
                                n.dot11DefaultCipherAlgorithm,
                            );
                            let is_conn = (n.dwFlags & WLAN_AVAILABLE_NETWORK_CONNECTED) != 0;
                            avail_map.push((ssid, security, is_conn));
                        }
                        WlanFreeMemory(avail_ptr as *const c_void);
                    }
                }

                // 4) 当前连接（SSID / BSSID / 协商速率）
                let mut cur_conn: Option<(String, String, u32, u32)> = None;
                {
                    let mut size = 0u32;
                    let mut data: *mut c_void = null_mut();
                    let mut opcode_type = 0;
                    let rc = unsafe {
                        WlanQueryInterface(
                            handle,
                            guid,
                            wlan_intf_opcode_current_connection,
                            null(),
                            &mut size,
                            &mut data,
                            &mut opcode_type,
                        )
                    };
                    if rc == 0 && !data.is_null() {
                        unsafe {
                            let attrs = &*(data as *const WLAN_CONNECTION_ATTRIBUTES);
                            let a = &attrs.wlanAssociationAttributes;
                            let ssid = ssid_to_string(&a.dot11Ssid);
                            let bssid = format_bssid(&a.dot11Bssid);
                            if !ssid.is_empty() {
                                cur_conn = Some((ssid, bssid, a.ulRxRate, a.ulTxRate));
                            }
                            WlanFreeMemory(data);
                        }
                    }
                }

                // 5) BSS 列表：每个 BSSID 的真实 RSSI / 频率 / PHY
                let mut bss_ptr: *mut WLAN_BSS_LIST = null_mut();
                let rc = unsafe {
                    WlanGetNetworkBssList(
                        handle,
                        guid,
                        null(),
                        dot11_BSS_type_any,
                        0,
                        null(),
                        &mut bss_ptr,
                    )
                };
                if rc != 0 || bss_ptr.is_null() {
                    continue;
                }
                unsafe {
                    let list = &*bss_ptr;
                    let base = addr_of!(list.wlanBssEntries[0]);
                    for i in 0..list.dwNumberOfItems as usize {
                        let e = &*base.add(i);
                        if e.lRssi > -5 || e.lRssi < -125 {
                            continue;
                        }
                        let ssid = ssid_to_string(&e.dot11Ssid);
                        let display_ssid = if ssid.is_empty() {
                            "(隐藏网络)".to_string()
                        } else {
                            ssid.clone()
                        };
                        let bssid = format_bssid(&e.dot11Bssid);
                        if networks.iter().any(|n| n.bssid == bssid) {
                            continue;
                        }
                        // WlanGetNetworkBssList 的 ulChCenterFrequency 单位是 kHz
                        let freq = (e.ulChCenterFrequency / 1000).max(1);
                        let channel = channel_from_freq(freq);
                        let band = band_from_freq(freq);
                        let info = avail_map
                            .iter()
                            .find(|(s, _, c)| (*c && s == &ssid) || s == &ssid);
                        let security = info
                            .map(|(_, sec, _)| sec.clone())
                            .unwrap_or_else(|| "未知".to_string());
                        // 只有与当前连接 BSSID 完全一致的条目才算“已连接”；
                        // 同一 SSID 的其它 BSSID（邻居 Mesh / 旧 BSS）不再误标。
                        let is_connected = cur_conn
                            .as_ref()
                            .map(|(_, cb, _, _)| cb == &bssid)
                            .unwrap_or(false);
                        networks.push(Network {
                            bssid,
                            ssid: display_ssid,
                            rssi: e.lRssi,
                            channel,
                            band: band.to_string(),
                            freq_mhz: freq,
                            phy: phy_name(e.dot11BssPhyType).to_string(),
                            security,
                            quality: Network::quality_from_rssi(e.lRssi),
                            connected: is_connected,
                        });
                    }
                    WlanFreeMemory(bss_ptr as *const c_void);
                }

                if let Some((ssid, bssid, rx_kbps, tx_kbps)) = cur_conn {
                    let rssi = networks
                        .iter()
                        .find(|n| n.bssid == bssid)
                        .map(|n| n.rssi)
                        .unwrap_or(-70);
                    if let Some(n) = networks.iter_mut().find(|n| n.bssid == bssid) {
                        n.connected = true;
                    }
                    connected = Some(Connected {
                        ssid,
                        bssid,
                        rssi,
                        rx_rate_mbps: (rx_kbps / 1000).max(0),
                        tx_rate_mbps: (tx_kbps / 1000).max(0),
                    });
                }
            }

            networks.sort_by(|a, b| b.rssi.cmp(&a.rssi));
            let interface_name = "WLAN".to_string();
            Ok(ScanResult {
                networks,
                connected,
                interface_name,
                adapter,
                source: "wlanapi".into(),
            })
        })();

        unsafe {
            WlanCloseHandle(handle, null());
        }
        result
    }
}

#[cfg(windows)]
unsafe fn utf16_to_string(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

#[cfg(windows)]
unsafe fn ssid_to_string(ssid: &windows_sys::Win32::NetworkManagement::WiFi::DOT11_SSID) -> String {
    let len = (ssid.uSSIDLength as usize).min(ssid.ucSSID.len());
    let bytes = &ssid.ucSSID[..len];
    let text = String::from_utf8_lossy(bytes).to_string();
    text.trim_matches('\0').trim().to_string()
}

#[cfg(windows)]
fn format_bssid(bytes: &[u8; 6]) -> String {
    bytes
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

#[cfg(windows)]
fn security_name(enabled: bool, auth: i32, cipher: i32) -> String {
    use windows_sys::Win32::NetworkManagement::WiFi::*;
    if !enabled {
        return "开放网络".into();
    }
    match auth {
        x if x == DOT11_AUTH_ALGO_WPA3_SAE => "WPA3-Personal".into(),
        x if x == DOT11_AUTH_ALGO_OWE => "OWE".into(),
        x if x == DOT11_AUTH_ALGO_WPA3_ENT || x == DOT11_AUTH_ALGO_WPA3_ENT_192 => {
            "WPA3-Enterprise".into()
        }
        x if x == DOT11_AUTH_ALGO_RSNA_PSK => "WPA2-Personal".into(),
        x if x == DOT11_AUTH_ALGO_RSNA => "WPA2-Enterprise".into(),
        x if x == DOT11_AUTH_ALGO_WPA_PSK => "WPA-Personal".into(),
        x if x == DOT11_AUTH_ALGO_WPA => "WPA-Enterprise".into(),
        _ => {
            if cipher == DOT11_CIPHER_ALGO_WEP || cipher == DOT11_CIPHER_ALGO_WEP40 || cipher == DOT11_CIPHER_ALGO_WEP104 {
                "WEP".into()
            } else {
                "WPA2-Personal".into()
            }
        }
    }
}

// ---------------------------------------------------------------------------
// netsh 回退：不依赖 WLAN API 自动配置服务，可覆盖关闭了 WLAN AutoConfig 的机器
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn run_netsh(args: &[&str]) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let out = Command::new("netsh")
        .args(args)
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| format!("无法执行 netsh：{e}"))?;
    if !out.status.success() {
        return Err(format!("netsh 退出码 {:?}", out.status.code()));
    }
    let bytes = if out.stdout.is_empty() { out.stderr } else { out.stdout };
    Ok(String::from_utf8_lossy(&bytes).replace('\r', ""))
}

#[cfg(windows)]
fn value_after_colon(line: &str) -> Option<&str> {
    line.split_once(':').map(|(_, v)| v.trim())
}

#[cfg(windows)]
fn is_ssid_header(trimmed: &str) -> bool {
    if !trimmed.starts_with("SSID") || trimmed.contains("BSSID") {
        return false;
    }
    let Some(rest) = trimmed.strip_prefix("SSID") else {
        return false;
    };
    let rest = rest.trim_start();
    rest.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
}

#[cfg(windows)]
fn scan_netsh() -> Result<ScanResult, String> {
    let text = run_netsh(&["wlan", "show", "networks", "mode=bssid"])?;

    let mut networks: Vec<Network> = Vec::new();
    let mut cur_ssid = String::new();
    let mut cur_auth = String::from("未知");
    let mut in_bss = false;
    let mut b_ssid = String::new();
    let mut b_signal = -70i32;
    let mut b_channel = 0u32;
    let mut b_radio = String::new();

    let flush = |networks: &mut Vec<Network>,
                 cur_ssid: &str,
                 cur_auth: &str,
                 b_ssid: &str,
                 b_signal: i32,
                 b_channel: u32,
                 b_radio: &str| {
        if b_ssid.is_empty() {
            return;
        }
        let freq = freq_from_channel(b_channel);
        let band = if b_channel <= 14 {
            "2.4 GHz"
        } else if b_channel <= 196 {
            "5 GHz"
        } else {
            "6 GHz"
        };
        let phy = match b_radio {
            r if r.contains("be") => "802.11be",
            r if r.contains("ax") => "802.11ax",
            r if r.contains("ac") => "802.11ac",
            r if r.contains("n") => "802.11n",
            _ => "802.11a/g",
        };
        let security = if cur_auth.contains("WPA3") {
            "WPA3-Personal"
        } else if cur_auth.contains("WPA2") {
            "WPA2-Personal"
        } else if cur_auth.contains("WPA") {
            "WPA-Personal"
        } else if cur_auth.contains("Open") || cur_auth.contains("开放") {
            "开放网络"
        } else {
            "未知"
        };
        let ssid = if cur_ssid.trim().is_empty() {
            "(隐藏网络)".to_string()
        } else {
            cur_ssid.trim().to_string()
        };
        networks.push(Network {
            bssid: b_ssid.to_ascii_uppercase(),
            ssid,
            rssi: b_signal,
            channel: b_channel,
            band: band.to_string(),
            freq_mhz: freq,
            phy: phy.to_string(),
            security: security.to_string(),
            quality: Network::quality_from_rssi(b_signal),
            connected: false,
        });
    };

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if is_ssid_header(line) {
            flush(
                &mut networks,
                &cur_ssid,
                &cur_auth,
                &b_ssid,
                b_signal,
                b_channel,
                &b_radio,
            );
            in_bss = false;
            b_ssid.clear();
            cur_ssid = value_after_colon(line).unwrap_or("").to_string();
            cur_auth = "未知".into();
            continue;
        }
        let lower = line.to_ascii_lowercase();
        if lower.starts_with("authentication") || line.starts_with("身份验证") {
            cur_auth = value_after_colon(line).unwrap_or("未知").to_string();
            continue;
        }
        if lower.starts_with("bssid") || lower.starts_with("ap bssid") {
            flush(
                &mut networks,
                &cur_ssid,
                &cur_auth,
                &b_ssid,
                b_signal,
                b_channel,
                &b_radio,
            );
            in_bss = true;
            b_ssid = value_after_colon(line).unwrap_or("").trim().to_string();
            b_signal = -70;
            b_channel = 0;
            b_radio.clear();
            continue;
        }
        if !in_bss {
            continue;
        }
        if lower.starts_with("signal") || line.starts_with("信号") {
            if let Some(v) = value_after_colon(line) {
                let pct: i32 = v
                    .trim_end_matches('%')
                    .trim()
                    .parse()
                    .unwrap_or(50);
                // Windows 的百分比—dBm 近似：0% ≈ -100 dBm，100% ≈ -50 dBm
                b_signal = (pct / 2 - 100).clamp(-100, -30);
            }
        } else if lower.starts_with("channel") || line.starts_with("信道") {
            if let Some(v) = value_after_colon(line) {
                b_channel = v.trim().parse().unwrap_or(0);
            }
        } else if lower.starts_with("radio type") || line.starts_with("无线电类型") {
            b_radio = value_after_colon(line).unwrap_or("").to_ascii_lowercase();
        }
    }
    flush(
        &mut networks,
        &cur_ssid,
        &cur_auth,
        &b_ssid,
        b_signal,
        b_channel,
        &b_radio,
    );

    if networks.is_empty() {
        return Err("netsh 未返回任何 BSSID 条目".into());
    }

    // 当前连接信息：优先用 netsh wlan show interfaces
    let mut connected = None;
    let mut interface_name = "WLAN".to_string();
    let mut adapter = String::new();
    if let Ok(iface_text) = run_netsh(&["wlan", "show", "interfaces"]) {
        let mut ssid = String::new();
        let mut bssid = String::new();
        let mut rssi = -70i32;
        let mut rx = 0u32;
        let mut tx = 0u32;
        let mut quality_pct = 0i32;
        for raw in iface_text.lines() {
            let line = raw.trim();
            let lower = line.to_ascii_lowercase();
            if lower.starts_with("name") {
                if let Some(v) = value_after_colon(line) {
                    interface_name = v.to_string();
                }
            } else if lower.starts_with("description") {
                if let Some(v) = value_after_colon(line) {
                    adapter = v.to_string();
                }
            } else if lower.starts_with("ssid") && !lower.starts_with("bssid") && ssid.is_empty() {
                ssid = value_after_colon(line).unwrap_or("").to_string();
            } else if (lower.starts_with("ap bssid") || lower.starts_with("bssid")) && bssid.is_empty() {
                bssid = value_after_colon(line).unwrap_or("").trim().to_ascii_uppercase();
            } else if lower.starts_with("rssi") || line.starts_with("Rssi") {
                if let Some(v) = value_after_colon(line) {
                    rssi = v.trim().parse().unwrap_or(-70);
                }
            } else if lower.starts_with("signal") || line.starts_with("信号") {
                if let Some(v) = value_after_colon(line) {
                    quality_pct = v.trim_end_matches('%').trim().parse().unwrap_or(0);
                }
            } else if lower.starts_with("receive rate") || line.starts_with("接收速率") {
                if let Some(v) = value_after_colon(line) {
                    rx = v.split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0);
                }
            } else if lower.starts_with("transmit rate") || line.starts_with("传输速率") {
                if let Some(v) = value_after_colon(line) {
                    tx = v.split_whitespace().next().and_then(|x| x.parse().ok()).unwrap_or(0);
                }
            }
        }
        if rssi == -70 && quality_pct > 0 {
            rssi = (quality_pct / 2 - 100).clamp(-100, -30);
        }
        if !ssid.is_empty() {
            if let Some(n) = networks.iter_mut().find(|n| n.bssid == bssid) {
                n.connected = true;
                rssi = n.rssi;
            } else if let Some(n) = networks.iter_mut().find(|n| n.ssid == ssid) {
                n.connected = true;
                bssid = n.bssid.clone();
                rssi = n.rssi;
            }
            connected = Some(Connected {
                ssid,
                bssid,
                rssi,
                rx_rate_mbps: rx,
                tx_rate_mbps: tx,
            });
        }
    }

    networks.sort_by(|a, b| b.rssi.cmp(&a.rssi));
    Ok(ScanResult {
        networks,
        connected,
        interface_name,
        adapter,
        source: "netsh".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_freq_roundtrip() {
        assert_eq!(channel_from_freq(2437), 6);
        assert_eq!(channel_from_freq(5220), 44);
        assert_eq!(channel_from_freq(5745), 149);
        assert_eq!(channel_from_freq(6135), 37);
        assert_eq!(freq_from_channel(44), 5220);
        assert_eq!(freq_from_channel(6), 2437);
    }

    #[test]
    fn band_detection() {
        assert_eq!(band_from_freq(2437), "2.4 GHz");
        assert_eq!(band_from_freq(5745), "5 GHz");
        assert_eq!(band_from_freq(6135), "6 GHz");
    }
}
