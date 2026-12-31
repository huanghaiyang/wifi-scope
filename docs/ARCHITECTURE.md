# 架构说明（v2.2.0）

## 1. 总体结构

WiFiScope 3D 采用「**CPUI 原生主窗口 + 独立 WebView2 3D 舞台子进程 + 本地 HTTP 状态总线（0.0.0.0）**」三层结构，并额外暴露 `/mobile` 给局域网内的手机浏览器：

```text
┌──────────────────────── wifi-scope.exe (主进程) ─────────────────────────┐
│  CPUI 0.4.3 原生窗口  WiFiScope 3D · 无户型 3D 信号场 (1440×900)           │
│  ┌──────────────────────┐  右侧区域留给 3D 舞台（子窗口按 layout 贴合）    │
│  │ 左侧 312 逻辑像素侧栏 │                                                │
│  │ 扫描/单节点/手机 URL  │         ┌── wifi-scope.exe --stage-host ─────┐ │
│  │ 节点/热点/图层/视角   │         │ wry 0.58 + WebView2 无边框窗口       │ │
│  └──────────────────────┘         │ 加载 http://127.0.0.1:<port>/?embed=1│ │
│                                   │ Three.js 0.188 场景 SignalScene      │ │
│  winit 0.30 事件循环               └───────────────┬──────────────────────┘ │
│                                                   │ 轮询 /api/state          │
│  tokio 运行时 ── axum 0.8 服务 0.0.0.0:47821       │ POST /api/action         │
│      AppState (Arc<Mutex<…>>) ◄───────────────────┘                        │
│      ├─ PC 原生扫描（WLAN API / netsh 回退 + 自动扫描）                     │
│      ├─ 手机节点 join / sample（最多 16 台，0.5m 栅格去重在前端）            │
│      ├─ 样本队列（≤900，PC 原生 RSSI + 手机代理等效 dBm）                   │
│      └─ settings.json 持久化                                               │
│                         ▲ 局域网手机浏览器 ◄── http://<LAN IP>:<port>/mobile│
└────────────────────────────────────────────────────────────────────────────┘
```

- **主进程** `src/main.rs`：解析参数（默认 GUI / `--web` / `--scan-once` / `--stage-host`），构建 tokio 运行时并启动 axum（GUI 与 `--web` 均 bind `0.0.0.0`），创建 `AppState` 与 `StageController`，最后进入 `cpui::run`。
- **舞台子进程** `src/stage_host.rs`：由 `StageController` 拉起；wry 无边框、归属主窗口的 WebView2 窗口，位置来自 `data-dir\stage\layout.txt`（主进程写 `312, 62, 0, 0`，让出侧栏与 62 逻辑像素顶栏）。WebView2 用户数据在数据目录下。
- **CPUI 原生壳** `src/ui.rs`：侧栏宽 312。分区：扫描控制（立即扫描、单 WiFi 节点扫描开关、扫描状态卡、自动周期扫描与间隔）、手机浏览器协同建图（LAN URL、在线/已加入、节点列表）、本机节点/当前连接、热点列表（点击选择/锁定目标）、显示图层（地面热力图、3D 场强切片、节点→源链路诊断、推断遮挡体、空间标注、自动环绕）、场景视角（3D 透视/俯视/聚焦链路）。所有操作构造 `Action` 交给 `AppState::apply`。
- **3D 前端** `web/`：Vite 多页构建（`index.html` + `mobile.html`）为 `web/dist`，由 `build.rs` 整包 `include_bytes!` 嵌入二进制；axum 托管并对未知路径回退 `index.html`。PC 端每 700ms 轮询 `/api/state`，`revision` 或 `viewToken` 变化时重建场与场景；手机端每 1600ms 轮询刷新 2D 点位图与目标卡。

## 2. 状态与数据流

`Snapshot`（serde `camelCase`）是唯一真相源：

```text
revision / scan / connected / networks / selectedBssid / buildMode ("multi_ap" | "collab") /
singleNode / targetBssid /
overlays { floorHeat, fieldSlices, link, barriers, labels, autoRotate } /
viewPreset / viewToken / autoScan / scanIntervalSec /
nodes [DeviceNode] / samples [Sample] / mobileUrls / mobileCount / serverPort
```

- `DeviceNode`：`id`（`pc` / `m0`…）、`name`、`kind`（`pc` | `mobile`）、`x/z`、`online`、`color`、`lastSeenMs`、`sampleCount`、`dbm`、`native`、`rttMs`、`jitterMs`、`downMbps`。
- `Sample`：`id`、`tsMs`、`nodeId`、`bssid`、`kind`（`rssi` 原生 | `proxy` 代理）、`dbm`、`x`、`z`。
- **没有任何预设户型/墙体/房间字段**：默认状态只有 PC 节点 `pc` 位于 `(0, 0)`，`samples` 为空。空间范围由样本与节点坐标动态决定。
- `revision` 在扫描、采样、节点加入/移除、选择、图层、视角等任何变更时递增。
- `viewToken` 每次 `view` 动作递增，前端只据此触发相机补间。
- 单节点不变量：`singleNode=true` 时 `targetBssid` 非空且 `selectedBssid = targetBssid`；`select` 会同时改锁定目标；关闭时清除 `targetBssid`。`ensure_selection` 在扫描结果刷新后维护该不变量。
- 持久化（`settings.json`）：`autoScan`、`scanIntervalSec`、`overlays`、`singleNode`、`targetBssid`、`buildMode`。
- 两种构建方式：`Action::BuildMode{mode}` 切换 `multi_ap`（方式 ① 多 WiFi 信号判断，默认）与 `collab`（方式 ② 多设备协同）；3D 顶栏模式按钮、左侧 CPUI 扫描控制按钮、空态入口均可切换。方式 ① 在 3D 左侧显示 `multiPanel`（WiFi 源清单、站位进度、方向键/四点快测走位扫描），点击 3D 地面也会移动本机并自动扫描（`move_node` → `scan`）；方式 ② 隐藏 `multiPanel` 并打开手机协同面板。

### 后端采样与扫描（`src/state.rs`）

1. **PC 扫描（多 WiFi 源）**：`wifi::scan()`（Windows WLAN API，失败回退 netsh）在后台线程执行；`Core::capture_pc_scan` 在 PC 当前站位 `(x, z)`（初始 `(0,0)`，可通过 `Action::MoveNode{node_id:"pc",x,z}` 在 3D 地面点击移动，±45 m）记录原生 `rssi` 样本：普通模式取 RSSI 有效的最强最多 12 个 AP，并保证选中 AP 在内；单节点模式只记录锁定 AP。同步更新 `nodes[pc].dbm/sampleCount` 与扫描消息「多源采集 k 个 WiFi 源」。样本 `x/z` 保留 0.1 m。
2. **手机 join**：`POST /api/mobile/join {name, deviceUid}` → 分配 `m0,m1…`（最多 16 台，环形初始站位半径约 4 m 起，8 色循环），返回 `deviceId`、`token`、`deviceUid`、`rejoined`；`mobileUrls` 由 `set_server_addr(port, lan_ips)` 生成（`util::local_ipv4s()` 通过 UDP connect 8.8.8.8:80 取本机 LAN IP）。手机端在 `localStorage`（Cookie 兜底）持久化唯一识别码 `deviceUid`；同一 `deviceUid` 再次 join 时复用既有手机节点（同一 `deviceId`、保留位置/颜色/历史采样），刷新名称与在线时间并轮换 `token`，不占用新节点名额。
3. **手机 sample**：`POST /api/mobile/sample {deviceId, token, rttMs, jitterMs, downMbps}`：校验 token；**忽略手机端上报的 x/z**（兼容字段），采样坐标固定使用服务端节点坐标（手机端禁止自行调整位置，只有电脑端 `Action::MoveNode{node_id:"mN",x,z}` 能移动手机节点）；用 `model::proxy_dbm` 把链路质量换算成等效 dBm；追加 `kind="proxy"` 样本（单节点模式下 `bssid = target_bssid`，否则 `null`），更新节点为在线并返回最新 `Snapshot`。错误 token 返回 400 文本。
4. **样本队列**：上限 900 条；前端 `dedupeSites` 再按 `节点|类型|BSSID|0.5 m 栅格` 去重并最多取 320 个站点；多源融合另按 BSSID 分组、每 AP 最多 90 个站位。

`proxy_dbm(rtt_ms, jitter_ms, down_mbps)`（`src/model.rs`）：

```text
rtt_score   = clamp((140 − rtt) / 125, 0, 1)
jitter_score= clamp((45 − jitter) / 40, 0, 1)
down_score  = clamp(log10(down + 1) / log10(90), 0, 1)
score       = 0.45·rtt_score + 0.20·jitter_score + 0.35·down_score
proxy_dbm   = round1(−95 + 65·score)        # −95…−30 等效 dBm
```

## 3. 前端场求解（`web/src/model.ts`）

没有任何预设墙/房间/DEMO_LAYOUT/探测点常量。`buildField(snap)` 输出 `FieldGrid`：`n=72` 的 `data`（dBm）、`anomaly`（残差）、`grad`（dB/m）、`nearestDist`、`tex`（RGBA DataTexture：R=归一化 dBm，G=anomaly/24，B=grad/12，A=有效掩码）、`mode`（`none` | `radial` | `idw`）、`source`、`barriers`、统计字段。

- **样本筛选**：`rssi` 只取与 `selectedBssid` 相同；`proxy` 在非单节点（`bssid=null`）均参与，单节点时只取同 `bssid`。
- **代理刻度标定**：若同时存在原生与代理站点，`shift = min(0, 最强原生 + 10 − 最强代理)`，把代理整体平移后裁到 `[−95, −25]`（`field.proxyShiftDb`）。
- **单站位（`positionCount < 2`）→ 径向合成**：锚点取最新原生样本（否则最新样本）；`d0 = clamp(10^((−30 − dbm)/30), 1.5, 28)`；源点 = 锚点 + `d0·(cosθ, sinθ)`（θ 由 BSSID 哈希）；`dbm(x,z) = anchor − 30·log10(max(d,0.8)/d0)`；范围 24×24 m。此模式 `anomaly=0`、不推断遮挡。
- **多站位 → IDW**：范围由站点+节点包围盒外扩 4 m、半宽夹在 `[10, 52] m`；权重 `w = 1/(d² + 0.55)²`。
- **源点估计**：最强 8 dB 窗口内的站点（最多 `max(2, 25%)` 个）按功率比 `max(0.06, 10^((dbm−max)/10))` 加权质心；`estimated: true`。
- **自由空间标定**：`C = median(dbm + 25·log10(max(d,1)))`；`expected = C − 25·log10(max(d,1))`；`anomaly = expected − dbm`；梯度为中心差分。
- **遮挡推断 `inferBarriers`**：要求 `sites ≥ 4`、`positionCount ≥ 3`；阈值 `max(6.5, median(anomaly)+3.0)`；候选需 `nearestDist ≤ 1.35`、`anomaly ≥ 阈值`、`grad ≥ 1.1`、`dbm ≥ minDbm+1.5` 且不在边界一圈；4 邻域连通分量（3 ≤ cells ≤ 30% valid）；PCA 主轴 → 长/宽/损耗（`lossDb = clamp(meanAnomaly, 3, 24)`）与定向包围盒参数；按 `lossDb·cells` 保留最多 6 段；每段带 `sources`（单源=1）。
- **多 WiFi 源联合推断 `fuseMultiSource`**：`collectNativeAps` 将所有 `kind='rssi'` 样本按 `bssid` 分组并在 0.5 m 栅格去重（每 AP 最多 90 站位）；`singleNode` 或 AP 数 <2 时直接跳过。对每个 ≥2 站位的 AP 在共享网格上独立计算源点、`C`、IDW 场、残差、梯度；候选条件 `nearestDist ≤ 1.35`、`anomaly ≥ max(6.0, 中位残差+2.5)`、`grad ≥ 0.9`、`dbm ≥ minDbm+1.0`；累计 `support/anomaly/grad`，共识条件 `support ≥ 2`、残差均值 ≥ 4.5 dB、梯度均值 ≥ 0.85 dB/m；4 邻域连通分量 + PCA 成 `sources = round(mean support)` 的遮挡体，与单源遮挡体中心距/方向相近时合并取较大损耗/来源数，再按 `lossDb·cells·(1+0.35·(sources−1))` 取前 6。结果写入 `field.multi { totalAp, fusedAp, names, consensusCells, barriers }`。
- **射线求交 `computeRayHits`**：源点→节点沿线步进 0.12–0.3 m，对每个遮挡体做定向包围盒求交（每段只记首次进入），输出命中点、`lossDb`、`barrierId`、`t`、`sources` 并升序排列。
- **诊断 `buildDiagnostics`**：节点 dBm（代理节点显示标定后的值）、评级、到源点距离、命中列表与总损耗、速率/下行、链路事件（源点 → 推断遮挡体 `−x dB`（多源时标注「N 个 WiFi 源共识」）→ 节点）、结论（等待/单点径向/未见明显遮挡/存在推断遮挡）。

## 4. 3D 场景（`web/src/scene.ts`）

`SignalScene` 负责全部 Three.js 渲染，对 `main.ts` 暴露 `setData(snap, field, diag)`、`applyView(preset)` 与内部动画循环；构造函数接收 `onGroundPick(x,z)` 回调，在 `pointerdown/up` 位移 ≤5 px 且 ≤450 ms 时把屏幕点射线投影到 `y=0` 地面并交给 `main.ts` 发送 `move_node`。

- **渲染管线**：`WebGLRenderer`（ACESFilmic、`toneMappingExposure=0.98`、sRGB）+ `EffectComposer`（`RenderPass` → `UnrealBloomPass(0.22, 0.45, 0.92)` → `OutputPass`）。
- **环境**：只有深色地面、1 m / 5 m 网格、半径 10 m 极坐标环、N/E/S/W 与比例尺标签——**没有任何预设墙、房间或家具**。
- **场强层**：地面热力网格 `heatMesh` + 3 层空中切片（y = 1.15 / 2.05 / 2.95）共用同一 `DataTexture` 的 `ShaderMaterial`：6 段色带（−90 红 → 橙 → 琥珀 → 绿 → 青 → −40 蓝）、等值线、以源点为中心的扩散波；切片更透明（`uSlice=1`）。
- **源点**：`sourceGroup`：八面体核心 + 两圈旋转环 + 渐变光束 + 地面环 + 扩散环 + CSS2D 标签（「单点径向合成源点」或「强信号采样反推源点 · 非预设位置」）。
- **节点**：`nodeRoot` 按 `snap.nodes` 动态增删改：PC 笔记本造型、手机竖屏造型；地面环、选中光环、竖直定位柱与 CSS 标签（PC 显示原生 dBm，手机显示等效 dBm）。
- **推断遮挡体**：`barrierGroup` 把每段画成半透明竖板（高 2.9 m）+ 边线 + 地面投影条 + 标签「推断遮挡体 #i · −x dB · 梯度 g dB/m」；`sources ≥ 2` 的多源共识遮挡体用亮青色并标注「多源共识遮挡体 #i · N 个 WiFi 源」。
- **链路**：`linkGroup` 源点→所选节点的二次贝塞尔发光管 + 流动脉冲 + 命中位置圆环与标签。
- **视角**：`applyView('iso' | 'top' | 'focus')` 按 field bounds / 源点-节点中点计算相机位置，0.85 s 补间；`applyOverlays` 控制各层显隐/标签/自动环绕。
- **自适应**：`ResizeObserver` 更新相机与渲染尺寸；CSS2D 标签层覆盖在 canvas 上。

## 5. 前端控制层（`web/src/main.ts` + `mobile.ts`）

- **PC 端**：每 700ms 轮询 `/api/state`；`revision` 变化时 `buildField` → `buildDiagnostics` → `scene.setData`，`viewToken` 变化时应用视角。渲染 source-card、节点 chips、`nodesBar`、诊断 inspector、QR 码手机面板（`qrcode.toDataURL`）、空态/加载态/提示 toast。点击节点 chip 切换诊断对象并本地重建诊断；键盘 `1/2/3` 切视角；手机面板按钮带在线数量 badge。
- **手机端 `mobile.ts`**：加入页（输入名称 → `POST /api/mobile/join`，localStorage 记住名称与唯一识别码 `deviceUid`，Cookie 兜底）→ 采样页。刷新页面时自动携带同一 `deviceUid` 重新 join 恢复同一节点（`rejoined=true`），不会新增手机；显式退出或节点被 PC 端移除后不再自动加入。**手机端位置只读**：点位图无拖动/点击/方向键事件，采样请求不携带坐标，节点坐标变化全部来自 PC 端 `MoveNode` 并经轮询/采样响应同步回手机点位图。
  - 每轮采样：3 次 `GET /api/ping` 求平均 RTT 与相邻差均值抖动；首次及每 5 次 `GET /api/blob?bytes=262144` 测下行；`POST /api/mobile/sample`；间隔约 1.25 s；位置移动或 `visibilitychange` 时立即补采一次。
  - 2D 协同点位图（canvas）：复用 `buildField` / `computeRayHits` / `rssiRgb` 画场强热力、5/10 m 网格、推断遮挡体矩形与标签、估算源点菱形与脉冲、源→我的链路（被遮挡时变琥珀色实线）、其它节点与我的脉冲标记；支持 pointer 拖动/点击移动位置与 ±1 m 方向键。
  - 轮询 `/api/state` 1600ms 刷新目标卡与协同节点列表；token 失效或节点被移除时自动回到加入页。

## 6. 持久化与目录

`util::resolve_data_dir()`：

| 场景 | 数据目录 |
| --- | --- |
| 调试构建 | `<CARGO_MANIFEST_DIR>\.runtime` |
| 发布构建 | `<exe 目录>\data` |
| 环境变量 `WIFISCOPE_DATA_DIR` | 指定目录（优先） |

子目录/文件：`tmp\`（进程级 `TEMP/TMP`）、`logs\app.log`、`stage\layout.txt`、`stage\webview2\`、`settings.json`。

## 7. 后端模块职责

| 文件 | 职责 |
| --- | --- |
| `model.rs` | `ScanStatus`/`Network`/`Connected`/`Overlays`/`DeviceNode`/`Sample`/`Snapshot`/`Action`；`proxy_dbm` 换算 |
| `state.rs` | `AppState`/`Core`：多源原生 RSSI 采集、PC 站位移动（`MoveNode`）、手机 join/sample、单节点锁定、样本队列、图层、视角令牌、节点在线判定、持久化；单测覆盖初始无预设、单节点扫描、多源采集与站位移动、手机加入与代理采样、视角令牌 |
| `wifi.rs` | WLAN 原生扫描、`netsh` 回退、信道↔频率映射与频段识别；单测覆盖映射与频段 |
| `server.rs` | axum 路由与内嵌静态资源：`/api/state`、`/api/action`、`/api/mobile/join`、`/api/mobile/sample`、`/api/ping`、`/api/blob`、`/mobile`、`/api/health`；`serve()` 绑定 `0.0.0.0` 并把端口与 LAN IP 写入状态 |
| `stage.rs` | 写 `layout.txt`（侧栏 312）、拉起舞台子进程、窗口归属、退出清理 |
| `stage_host.rs` | wry WebView2 窗口、无边框与贴边布局（left=312）、可选 devtools |
| `ui.rs` | CPUI 主题、侧栏组件与事件→Action 映射 |
| `util.rs` | 数据目录、日志、端口选择（0.0.0.0）、`local_ipv4s()`、浏览器打开兜底 |

## 8. 构建与发布

`build.rs` 在 `web/dist` 或 `assets/icon.ico` 变化时重新生成嵌入资源表（含 `mobile.html` 与全部 assets），并通过 `winresource` 写入图标与产品信息。`scripts\build.ps1`：前端 typecheck/build → `cargo test --lib` → `cargo build --release` → 复制到 `dist\WiFiScope\`（exe + README + data）→ 压缩为 `dist\WiFiScope-2.2.0-win64.zip`。
