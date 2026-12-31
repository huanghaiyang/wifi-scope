# WiFiScope 3D · 无户型 3D 无线信号场

把 WiFi 信号强弱、链路遮挡与多设备协同采样画进三维空间的桌面软件：**Rust + CPUI + Vite + Three.js**（v2.5.3）。

界面提供两种明确的构建方式（3D 左上角与左侧栏均可切换）：

- **自动定位 WiFi 信号源（方式 ① 默认）**：自动扫描持续运行，无需任何手动走位、拖拽位置或输入坐标。扫描后软件自动为周边每个 WiFi 源计算 3D 位置并绘制菱形信标 + 标签：≥3 个采样位置用对数距离模型三边最小二乘定位（自动标定每个 AP 的参考功率，给出残差 dB）；2 个位置用双圆交会；单测点自动测距定向估算，并明确标注「自动估算」。面板实时显示每个 AP 的自动定位坐标 `(x, z)`、采样位置数与定位方式。
- **方式 ① 多 WiFi 信号判断（默认）**：本机单设备即可自动侦测。每次扫描同时记录周边最多 12 个 WiFi 源的原生 RSSI 并自动定位；多源融合在每个 AP 达到 ≥2 个采样位置后，各 AP 独立重建 IDW 场与衰减残差，在跨 AP 共识区域提取**多源共识遮挡体**（亮青色竖板并标注「N 个 WiFi 源」），单源推断的橙色遮挡体仍保留。
- **方式 ② 多设备协同**：手机扫 PC 上显示的二维码打开 `/mobile`，浏览器持续测量到 PC 的 RTT / 抖动 / 下行速率（换算成「等效 dBm」），多台手机 + PC 原生 RSSI 一起汇入 3D 信号场，并自动推断遮挡体。**手机端禁止自行调整位置**（无拖动/点击/方向键）；需要移动手机节点时，在电脑端节点条选中该手机，再点击 3D 地面即可统一摆放，手机点位图自动同步。
- **不预设任何房屋结构**：没有房间、墙体、家具或演示户型数据。3D 空间完全由实时 WiFi 强弱与多设备采样自动构建。
- **单 WiFi 节点扫描**：开启后只锁定一个目标 AP，PC 与手机的全部采样都只围绕它建图，且关闭跨源融合；关闭则按所选构建方式工作。
- **手机浏览器多设备协同**：手机扫 PC 上显示的二维码打开 `/mobile`，浏览器持续测量到 PC 的 RTT / 抖动 / 下行速率（换算成「等效 dBm」），多台手机 + PC 原生 RSSI 一起汇入 3D 信号场，并自动推断遮挡体。手机唯一识别码确保刷新/重开浏览器仍是同一节点；手机位置只读，统一由电脑端控制。

## 核心能力

| 能力 | 实现方式 |
| --- | --- |
| 自动定位 WiFi 信号源 | 每次扫描自动收集全部原生 AP 样本并把**相同 SSID 的双频 / Mesh 多 BSSID 合并为一个 WiFi 源**（隐藏网络按 BSSID 分别成源），求解每个源的位置：≥3 位置用 `rssi_i ≈ P0 - 25·log10(d_i)` 对未知位置做 0.9 m 粗搜 → 0.15 m 中搜 → **0.01 m（1 cm）精修**的最小二乘（同时求每 AP 的 P0，残差 RMS ≤ 9.5 dB 才接受）；2 位置用双圆交会；单测点用 RSSI 自动测距 + 自动方位估算（标注「自动估算」）。坐标以 cm 显示（`X… Z…cm`）；结果 `field.apLocations` 自动同步到 3D 菱形信标、径向等强圈、面板清单与顶部徽标。 |
| 全部 WiFi 径向场与点击高亮 | 每个探测到的 WiFi 源都在 3D 中绘制各自 −45/−60/−75 dBm 径向场等强圈；非单节点模式下左侧面板每一行可点击，高亮选中行并把主热力场/空中切片/源点光束切换到该 WiFi，同时源点标记放大高亮。 |
| 无预设结构 · 实时自动构建 | 采样点（PC 原生 RSSI + 手机代理采样）在 72×72 网格上做平滑 IDW 场重建；只有 1 个空间站位时退化为「单点径向合成」（自由空间衰减），≥2 个站位自动进入 IDW 多站位空间场。3D 场景只有地面、网格、极坐标环、方位与比例尺，没有任何预设墙/房间/家具。 |
| 三维感知信号强弱 | 地面热力场 + 3 层空中场强切片（y = 1.15 / 2.05 / 2.95 m）共用同一场强纹理，色带 `−90 dBm 红 → −40 dBm 蓝` + 等值线 + 源点扩散波；节点显示原生/等效 dBm、评级与速率；右上诊断面板给出到估算源点距离、遮挡损耗、链路事件与结论。 |
| 推断遮挡（是否被挡） | 以「估算源点 → 实测点」的自由空间衰减 `C − 25·log10(d)` 为基准，计算实测场与基准的残差（anomaly）。在实测站位附近（≤1.35 m）残差 ≥ max(6.5 dB, 中位残差+3 dB)、梯度 ≥ 1.1 dB/m 的连通区域 → PCA 拟合成长条「推断遮挡体」，渲染为半透明琥珀色竖板（2.9 m 高）。源点→节点的链路与遮挡体求交，命中即判「存在推断遮挡」并标注 `−x dB`。 |
| 多 WiFi 源联合遮挡结构 | 普通模式扫描记录最多 12 个最强 AP 的原生 RSSI；PC 在 3D 地面点击移动站位（`move_node`，±45 m）后再次扫描，每个 ≥2 站位的 AP 各自用同一套源点/标定/IDW 残差流程得到独立残差网格；同一网格单元若 ≥2 个 AP 的残差 ≥ 各自阈值且梯度达标，则计入「跨源共识」（残差均值 ≥ 4.5 dB、梯度均值 ≥ 0.85 dB/m），连通域 + PCA 成「多源共识遮挡体」并标注 `sources`（参与共识的 AP 数）。与单源遮挡体合并去重后最多保留 6 段，按 `lossDb × cells × 多源加权` 排序；单节点模式不融合。 |
| 多设备协同构建 scope | Rust 服务监听 `0.0.0.0`（同一局域网可访问），`/mobile` 为手机专属页面：加入 → 命名节点 → 只读点位图 + 自动采样（3 次 `/api/ping` 算 RTT/抖动 + `/api/blob` 测下行）→ `POST /api/mobile/sample`（不上报坐标）。PC 端 3D 视图与手机端 2D 点位图实时同步（节点、热力、源点、推断遮挡体、链路）。**手机端禁止自行调整位置**：手机页面无拖动/点击/方向键，接口忽略手机上报的 x/z，采样坐标始终取服务端节点坐标；仅电脑端选中节点后点击 3D 地面（`move_node`）可统一调整 PC/手机站位。**手机唯一识别码**：手机端生成并持久化 `deviceUid`（localStorage 主存 + Cookie 兜底），每次 `POST /api/mobile/join {name, deviceUid}` 携带；服务端按 `deviceUid` 复用同一手机节点（`rejoined=true`，保留节点 ID、位置、颜色与历史采样，仅刷新 token），因此**反复刷新页面或重开浏览器都不会被识别为新手机**，也不会重复占用 16 台名额；只有显式退出、PC 端移除后再加入，或换一台手机/清除站点存储才会生成新节点。节点卡片右下角显示唯一码后 6 位（`码 XXXXXX`）便于核对。 |
| 单 WiFi 节点扫描 | 左侧「单 WiFi 节点扫描」开关（或热点列表点选目标）：锁定 `targetBssid`，自动选中并只采集该 AP 的原生 RSSI；手机样本也绑定该目标，所有图层只画这一个节点，且禁用多 WiFi 源联合推断。 |

> 浏览器无法读取手机的真实 WiFi RSSI —— 手机端 `等效 dBm` 是由到 PC 的 RTT / 抖动 / 下行吞吐换算出的链路质量代理（`−95…−30`）。PC 端在同时存在原生 RSSI 时，会把手机代理整体平移到「最强代理 ≈ 最强原生 + 10 dB」的刻度（`proxyShiftDb`），只保留手机之间的相对强弱，避免两种量纲混用误判遮挡；界面标注「已按本机 RSSI 标定」。

## 能力边界：垂直方位 / 高度定位

当前版本**无法探测 WiFi 信号的垂直方位（俯仰角 / 高度 Y）**，这是硬件与数据采集层的边界，不是前端没画出来：

- 电脑 WiFi 网卡只向 Windows 提供**一个 RSSI 标量**（信号强度），不提供到达角（AoA）、相位或多天线测量数据；
- 普通笔记本内置天线为全向天线，信号从上方、下方或侧面来时的 RSSI 差别很小，无法据此区分俯仰方向；
- Windows WLAN API 不暴露天线阵列 / CSI 数据；因此软件当前显示的 `X… Z…cm` 是**水平面坐标 + cm 级求解/显示分辨率**，3D 中的三层高度切片只是场强可视化层，**不是测得的 AP 高度 Y**；单台电脑的水平方位同样只能靠自由空间模型估算。

要获得垂直方位，需要至少满足以下一种条件（当前版本尚未实现 Y 求解）：

1. **多高度协同采样（最实际）**：给协同模式里的 PC / 手机节点增加高度 Y 输入（桌面 0.8 m、手持 1.2 m、地面 0.1 m、柜顶 1.8 m 等），用 ≥4 个非共面采样点做三维 RSSI 三边最小二乘，同时解出 AP 的 `(X, Y, Z)`；
2. **多天线阵列 / CSI 测向**：需要支持 CSI 的网卡、驱动/固件以及多天线相位差来计算到达角（AoA），普通 Windows WLAN API 做不到；
3. **专用硬件**：WiFi 定位 AP、蓝牙 AoA 定位基站或 SDR 接收机，才能直接测量俯仰角。

> 单靠一台笔记本、一个位置扫描，从物理上无法得到垂直方位。

## 三角定位与 3D 墙面扫描（v2.5.0 近似方法）

浏览器不能发送 ICMP ping，也无法读取手机真实 WiFi RSSI；本版本用**应用层 HTTP RTT + RSSI 残差**做一套明确标注为「近似」的三点三角定位与三维遮挡/墙面体素扫描：

1. **发现网关并测量 PC↔网关**（Rust 后端）：Windows 读取 `route print -4 0.0.0.0` 取得默认网关（非 Windows 读 `/proc/net/route`），每次扫描后用系统 `ping` 测 1 次往返并记录 `gateway.pcRttMs`；失败保持 `null`。快照字段 `gateway: { ip, pcRttMs }`。
2. **手机↔网关 HTTP RTT**（手机页）：手机端每 4 秒对网关发起一次 `no-cors` HTTP 探测（`http://<gateway>/?ws_gw=…`，`AbortController` 650 ms 超时），用 `performance.now()` 得到近似 RTT，随采样 `POST /api/mobile/sample` 上报 `gatewayRttMs`，写入节点 `gatewayRttMs`。
3. **三角定位锚点**（`web/src/model.ts: computeTriangle`）：
   - 电脑 `PC` 固定在 `(0, 0)`；
   - 网关锚点优先取**已自动定位的当前连接 AP**（同 SSID 合并后的位置）；否则由电脑连接 RSSI 自由空间估距放在 PC 的 `+X` 方向；再退化用 `clamp(pcRttMs × 3 + 2, 3, 18)` 米经验伪距；
   - 手机点取最新在线协同节点的平面坐标；
   - 三条边分别显示：`PC↔手机 RTT`、`PC↔网关 RTT`、`手机↔网关 RTT` 与平面距离；3D 场景绘制金色网关锚点八面体 + 地面环 + 三角连线（手机→网关为虚线），面板同步显示文字摘要。
4. **3D 遮挡物 / 墙面结构扫描**（`computeWallScan` + `scene.ts: applyBarriers`）：不再把推断出的遮挡体画成单块薄板，而是把每段 PCA 遮挡体按长度 0.6 m 列宽、高度 2.8 m 分 7 层体素化，用 `InstancedMesh` 渲染为像素幕墙状的三维体素墙（外框线 + 地面投影 + 体素数/损耗标签）；多源共识仍为亮青色，单源为橙色。

**边界说明**：这是近似 RTT 测距与遮挡反演，不是飞行时间（ToF）或 CSI 测角；手机 HTTP 探测网关可能被路由器登录页、访客隔离、跨域/超时影响而返回 `null`，此时对应边只显示距离与「待探测」；三角定位不改变手机自身坐标来源（仍为协同节点平面位置），也不提供 AP 高度 Y。

## 快速开始

环境要求：Windows 10/11（自带 WebView2 Runtime）、Rust ≥ 1.89（edition 2024）、Node.js ≥ 20。

```powershell
# 1. 构建前端
cd D:\sgames\wifi-scope\web
npm install
npm run build

# 2. 运行桌面端（调试版数据目录为项目 .runtime）
cd D:\sgames\wifi-scope
$env:CARGO_INCREMENTAL = '0'   # 规避 rustc 1.99.1 增量编译 ICE
cargo run
```

一键构建 + 测试 + 打包：

```powershell
pwsh -File scripts\build.ps1
# 产物：dist\WiFiScope\wifi-scope.exe、README.md 与 dist\WiFiScope-2.5.3-win64.zip
```

也可以直接运行发布包：`dist\WiFiScope\wifi-scope.exe`（运行数据写入 exe 同级 `data\`，不写 C 盘）。

### 命令行

```text
wifi-scope                      启动桌面端（CPUI 原生壳 + WebView2 3D 舞台）
wifi-scope --web [--port N]     只启动本地服务并打印 WIFISCOPE_URL=http://127.0.0.1:<p>/?standalone=1
wifi-scope --scan-once          执行一次 WiFi 扫描并输出 JSON（便于脚本/排障）
wifi-scope --help               帮助
```

内部参数 `--stage-host --owner <hwnd> --port <p> --data-dir <dir> --title <t> [--devtools]` 由主进程自动拉起，无需手动调用。

## 使用说明

1. **选择构建方式**：3D 左上角（或左侧栏「扫描控制」）切换 **① 多 WiFi 信号判断** / **② 多设备协同**，默认方式 ①。
2. **方式 ① 多 WiFi 信号判断**：启动自动扫描后，左侧面板显示已采集的 WiFi 源（SSID、站位、dBm、是否可融合）。按方向键 `← ↑ ↓ →`、点面板方向键或直接点击 3D 地面，本机会移动到新站位并自动扫描（每步 1 m；点地面为任意站位）。每个 AP ≥2 站位后自动做跨 AP 残差融合；也可点「四点快测并扫描」一键走 4 个站位。共享遮挡结构以**亮青色「多源共识遮挡体」**显示并标注参与 AP 数；橙色为单源推断遮挡体。
3. **方式 ② 多设备协同**：点击 3D 右上角「手机协同」或左侧地址——同一 Wi-Fi 下手机浏览器扫码/输入 `http://<PC 局域网 IP>:<端口>/mobile`。在手机页输入名称点「加入协同建图」后即自动持续采样；**手机端不可自行调整位置**（页面无拖动/方向键，采样上报的坐标被服务端忽略）。需要摆放手机站位时，在电脑端顶部节点条点击选中该手机节点，再点击 3D 地面即可由电脑端统一移动，手机端 2D 点位图与 PC 端 3D 场同步更新。
4. **单节点扫描**：打开「单 WiFi 节点扫描」开关，或在热点列表点选某个 AP 作为锁定目标。之后所有采样只围绕这个 BSSID 建图，不做多源融合。
5. **多位置建图**：在不同位置（建议 1 m 左右步长，覆盖想测的区域）各停留几个采样周期；≥2 个站位后切换为 IDW 空间场，源点、遮挡体与链路诊断自动出现。
6. **读图**：3D 舞台顶部切换 **3D 透视 / 俯视 / 聚焦链路 / 自动环绕**，快捷键 `1 / 2 / 3`；点击节点 chip 切换右侧诊断对象；左侧/图例可开关地面热力、3D 切片、链路、推断遮挡体、标注。
7. **手机端**：显示等效 dBm、RTT、抖动、下行与采样次数；2D 点位图显示场强热力、推断遮挡体、估算源点、我的位置与到源点的链路。

### 手机连不上时排查

- 手机与 PC 必须连接同一 Wi-Fi/局域网（不能是访客隔离网络或 AP 隔离）。
- Windows 防火墙首次放行 `wifi-scope.exe` 的**专用/公用网络入站**（服务监听 `0.0.0.0`）。弹窗被关掉时可在「Windows Defender 防火墙 → 允许应用通过防火墙」里手动勾选。
- 左侧显示的 `http://<LAN IP>:<端口>/mobile` 就是可用地址；`127.0.0.1` 只在本机有效。

## 场重建与遮挡推断摘要

- **采样与去重**：PC 原生样本 `kind="rssi"`，手机代理样本 `kind="proxy"`；同一 `(节点, 类型, BSSID, 0.5 m 栅格)` 只保留最新一条，参与建图的站点上限 320、队列上限 900。
- **单点径向**：`dbm(x,z) = anchor − 30·log10(max(d, 0.8)/d0)`，`d0 = clamp(10^((−30 − anchor)/30), 1.5, 28)`；源点 = 锚点沿 BSSID 哈希角偏移 `d0` 的位置（明确标注为估算/非预设位置）。
- **多站位 IDW**：`w = 1 / (d² + 0.55)²`；网格 `72×72`，包围盒 = 站点 + 节点外扩 4 m、最小半宽 10 m、最大 52 m。
- **源点估算**：只使用 PC 原生 RSSI 样本（手机代理 dBm 只是链路质量且会被整体抬高，不参与 AP 定位）；原生站位 ≥2 个时取最强 8 dB 窗口内站点按功率比 `10^((dbm − max)/10)` 加权质心，只有 1 个原生站位时按 RSSI 测距 + 方位角估算放在站位外侧，不落在任何节点上，无任何预设 AP 位置。v2.5.2 修复协同模式下手机代理样本使 WiFi 源点与手机节点重合的问题。
- **自由空间标定**：`C = median(dbm + 25·log10(d))`，`expected = C − 25·log10(d)`，`anomaly = expected − dbm`；梯度为中心差分。
- **遮挡体识别**：候选需 `nearestDist ≤ 1.35 m`（有实测站位支撑）、`anomaly ≥ max(6.5, 中位残差 + 3)`、`grad ≥ 1.1 dB/m` 且不在场最弱边缘；4 邻域连通分量（≥3 格且 ≤有效格 30%）→ PCA 主轴：`length = clamp(3.4·√λ1, 1.4, 9.5)`、`thickness = clamp(3.4·√max(λ2, 0.015), 0.28, 1.6)`、`lossDb = clamp(meanAnomaly, 3, 24)`；最多保留 6 段（按 `lossDb × cells` 排序）。
- **多源联合遮挡**：原生样本按 BSSID 分组、按 0.5 m 栅格去重（每 AP 最多 90 站位）；每个 ≥2 站位的 AP 在共享网格上独立计算源点、`C`、IDW 场、残差与梯度；候选为 `nearestDist ≤ 1.35`、`anomaly ≥ max(6.0, 中位残差+2.5)`、`grad ≥ 0.9 dB/m`；同一格被 ≥2 个 AP 判为候选时累计，共识条件为 `support ≥ 2`、残差均值 ≥ 4.5 dB、梯度均值 ≥ 0.85 dB/m；连通域（≥3 格）PCA 成带 `sources` 计数的遮挡体；与单源结果中心距 + 方向相近时合并取较大损耗/来源数；最多 6 段，多源加权 `1 + 0.35·(sources−1)`。单节点模式不融合。详见 [docs/PROPAGATION.md](docs/PROPAGATION.md)。
- **诊断**：源点→所选节点射线与遮挡体（定向包围盒）求交；每个命中累计损耗；无命中给出「未见明显遮挡」。

## 项目结构

```text
wifi-scope/
├─ Cargo.toml / build.rs            Rust 包与资源嵌入（web/dist 整包 + assets/icon.ico）
├─ .cargo/config.toml               crates.io 稀疏镜像（rsproxy）
├─ src/
│  ├─ main.rs                      入口：GUI / --web / --scan-once / --stage-host
│  ├─ lib.rs                       模块导出
│  ├─ model.rs                     共享模型（Snapshot / DeviceNode / Sample / Action）+ proxy_dbm 换算
│  ├─ state.rs                     AppState：构建方式（multi_ap/collab）、多源原生 RSSI 采集、扫描、单节点锁定、PC 站位移动、手机节点 join/sample、样本队列、图层、持久化
│  ├─ wifi.rs                      Windows WLAN API 原生扫描（+ netsh 回退）、频段/信道/连接解析
│  ├─ server.rs                    axum 服务（0.0.0.0）：/api/state /api/action /api/mobile/* /api/ping /api/blob /mobile
│  ├─ web.rs                       内嵌资源表访问与 SPA 回退
│  ├─ stage.rs                     StageController：拉起/回收 --stage-host 子进程
│  ├─ stage_host.rs                wry WebView2 无边框舞台窗口（归属 CPUI 主窗口）
│  ├─ ui.rs                        CPUI 原生界面（扫描控制、单节点、手机协同、热点列表、图层、视角）
│  └─ util.rs                      数据目录、日志、端口、局域网 IPv4 探测、TEMP 重定向
├─ web/
│  ├─ index.html / mobile.html / vite.config.ts / tsconfig.json / package.json
│  ├─ qa/field-qa.mts              Node 离线场求解回归（径向/单源遮挡/多源共识遮挡/单节点禁用融合/实时服务）
│  └─ src/
│     ├─ types.ts                  API 类型
│     ├─ model.ts                  无预设场重建（径向/IDW）、源点估计、单源遮挡推断、多 WiFi 源残差融合、射线求交、诊断
│     ├─ scene.ts                  Three.js 场景、热力/切片着色器、源点/节点/单源与多源遮挡体/链路、标签、地面点击移动本机站位
│     ├─ main.ts                   PC 端轮询、诊断渲染、节点 chips、二维码手机面板
│     ├─ mobile.ts / mobile.css    手机端加入、采样、2D 协同点位图（拖拽/点击移动）
│     └─ style.css                 深色玻璃 HUD / 诊断面板 / 标签样式
├─ docs/ARCHITECTURE.md            架构与进程/数据流
├─ docs/PROPAGATION.md             场重建与遮挡推断模型
├─ scripts/build.ps1               一键构建前端 + 测试 + release + 打包
├─ scripts/dev.ps1                 开发构建并启动
├─ scripts/make-icon.ps1           绘制并生成 assets/icon.ico
└─ assets/icon.ico                 应用图标
```

## 本地 HTTP API（v2）

前端、CPUI 与手机浏览器读写同一份 `AppState`。服务绑定 `0.0.0.0`，默认端口 `47821`，被占用时自动换空闲端口。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/state` | 返回 `Snapshot`：`revision / scan / connected / networks / selectedBssid / singleNode / targetBssid / overlays / viewPreset / viewToken / autoScan / scanIntervalSec / nodes / samples / mobileUrls / mobileCount / serverPort` |
| `POST /api/action` | Action JSON：`{"type":"scan"}`、`{"type":"select","bssid":"…"}`、`{"type":"build_mode","mode":"multi_ap"\|"collab"}`、`{"type":"toggle","key":"floorHeat"\|"fieldSlices"\|"link"\|"barriers"\|"labels"\|"autoRotate","value":true}`、`{"type":"auto_scan","enabled":true,"intervalSec":15}`、`{"type":"view","preset":"iso"\|"top"\|"focus"}`、`{"type":"single_node","enabled":true,"bssid":"…"}`、`{"type":"remove_node","node_id":"m0"}`、`{"type":"move_node","node_id":"pc"\|"m0","x":6,"z":-2.5}`（电脑端唯一的位置调整入口，同时支持 PC 与手机节点，±45 m） |
| `POST /api/mobile/join` | `{"name":"客厅手机"}` → `{deviceId, token, node}`（节点 id `m0,m1…`，最多 16 台） |
| `POST /api/mobile/sample` | `{deviceId, token, rttMs, jitterMs, downMbps, gatewayRttMs?}` → 最新 `Snapshot`；服务端忽略旧字段 `x/z`，坐标只取节点当前值；token 失效/节点被移除返回 400 |
| `GET /api/ping` | `204 no-store`，供手机测 RTT |
| `GET /api/blob?bytes=262144` | 返回伪随机字节（默认 256 KB，上限 1 MB），供手机测下行吞吐 |
| `GET /mobile` | 手机协同页面（嵌入资源） |
| `GET /api/health` | 健康检查 |

## 数据目录与「不写 C 盘」

- 调试版：`<项目根>\.runtime\`；发布版：`<exe 所在目录>\data\`；可用环境变量 `WIFISCOPE_DATA_DIR` 覆盖。
- 进程启动时把 `TEMP/TMP` 重定向到数据目录下的 `tmp\`；WebView2 用户数据、舞台布局 `stage\layout.txt`、日志 `logs\app.log`、设置 `settings.json` 全部位于该目录。
- 构建脚本把 `TEMP/TMP`、`npm_config_cache` 指到项目 `.runtime\tmp` 与 `.npm-cache`。

## 测试与已知限制

```powershell
$env:CARGO_INCREMENTAL = '0'
cargo test --lib                                  # 6 个后端单元测试（无预设初始状态、单节点扫描、手机 join/sample、视角令牌、信道映射…）
cd web; npm run build                             # tsc 严格检查 + vite 多页构建
node --experimental-strip-types qa\field-qa.mts   # 离线场求解回归（径向 / 合成遮挡墙 / 实时服务）
```

- 仅支持 Windows（WLAN API 与 WebView2 依赖 Windows）；无无线网卡或 WLAN 服务被禁用时会给出错误态与重试入口。
- 手机浏览器无法读取真实 WiFi RSSI，手机端数值是 RTT / 抖动 / 下行换算的链路质量代理，不是物理 RSSI。
- 「推断遮挡体」是由场强残差与梯度自动识别的衰减带，不是墙体成像；站位越密越准，稀疏或仅 1 个站位时不会给出遮挡结论。
- 推断遮挡体由源点与节点之间的链路相交判定，命中损耗为残差均值，仅用于定位可疑遮挡位置。
- 发布包依赖系统已安装 Microsoft Edge WebView2 Runtime（Win10/11 默认自带）。

## 许可

MIT
