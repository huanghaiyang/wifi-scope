# 场重建与遮挡推断模型（v2.2.0 · 无预设户型 · 多源联合推断）

前端 `web/src/model.ts` **不包含任何预设墙、房间、家具或演示户型**。空间场完全由两种实时样本重建：

- PC 本机原生 RSSI（Windows WLAN API，普通模式下每次扫描同时记录最多 12 个 WiFi 源）；
- 手机浏览器通过局域网测得的链路质量代理（RTT / 抖动 / 下行 → 等效 dBm）。

目标是让用户直观感知「哪里强、哪里弱、哪里可能有遮挡」，并明确区分实测、估算与推断。

## 1. 坐标系

- 右手坐标系，地面 `y = 0`，单位米；平面坐标 `(x, z)`。
- PC 节点初始位于 `(0, 0)`，可在 3D 地面点击移动站位（`Action::MoveNode`，`x/z` 夹在 ±45 m，保留 0.1 m）；手机节点加入时由后端分配环形初始站位（半径约 4 m 起）。**手机端禁止自行调整位置**：手机页面无拖动/点击/方向键，`/api/mobile/sample` 中的 `x/z` 字段被服务端忽略，采样坐标始终取服务端节点坐标；需要改变手机位置时，由 PC 端选中手机节点后点击 3D 地面发送 `Action::MoveNode{node_id:"mN",x,z}` 统一调整。
- 坐标由用户（PC 点击地面 / 手机端拖动）决定，**没有房间边界假设**；场网格范围由样本点与节点的包围盒动态计算。

## 2. 采样与站点去重

- `Sample { id, tsMs, nodeId, bssid, kind: 'rssi' | 'proxy', dbm, x, z }`。
- 样本筛选：
  - `rssi`：主视图只取 `bssid === selectedBssid`；多源融合会读取全部 `kind='rssi'` 样本按 BSSID 分组；
  - `proxy`：非单节点模式（`bssid = null`）任意目标均参与；单节点模式下 `bssid === selectedBssid`。
- 后端原生采集（`Core::capture_pc_scan`）：
  - 单节点模式：只记录锁定的目标 AP（1 条 `rssi` 样本）；
  - 普通模式：记录 RSSI ∈ (−100, 0) 的最强最多 12 个 AP，每个 AP 各 1 条 `rssi` 样本（带各自 BSSID，坐标为 PC 当前站位），并保证选中 AP 在内；
  - 样本坐标 `x/z` 保留 0.1 m。
- 去重键：`nodeId | kind | bssid | round(x·2) | round(z·2)`（0.5 m 栅格），同键只保留最新；最多取 320 个站点（队列上限 900）。
- 空间站位（`positionCount`）由不重复的 `round(x·2)|round(z·2)` 计数。

## 3. 手机代理换算 `proxy_dbm`

浏览器无法读取真实 WiFi RSSI，因此测「到 PC（HTTP 服务，同一局域网/同一 AP）的链路质量」：

```text
rtt_score    = clamp((140 − rtt_ms) / 125, 0, 1)
jitter_score = clamp((45 − jitter_ms) / 40, 0, 1)
down_score   = clamp(log10(down_mbps + 1) / log10(90), 0, 1)
score        = 0.45·rtt_score + 0.20·jitter_score + 0.35·down_score
proxy_dbm    = round1(−95 + 65·score)          # −95 … −30 等效 dBm
```

- `rtt_ms`：手机连续 3 次 `GET /api/ping`（204）的平均往返时间；
- `jitter_ms`：相邻两次 RTT 差值绝对值的平均；
- `down_mbps`：`GET /api/blob?bytes=262144` 的下载字节数/耗时（首次及每 5 轮更新一次）。

### 3.1 与原生 RSSI 的刻度标定

手机代理几乎总落在 −30…−45 的高分区间，与 PC 原生 RSSI（常见 −50…−75）不在同一绝对刻度。若直接混入 IDW，会把 PC 原生采样反衬成强残差、误判为遮挡。因此 `buildField` 在**同时存在原生与代理站点**时做整体平移：

```text
shift = min(0, 最强原生 dBm + 10 − 最强代理 dBm)      # 只压低代理，不抬高
proxy_dbm' = clamp(proxy_dbm + shift, −95, −25)
```

即把最强代理标定到「最强原生 + 10 dB」，保留手机之间的相对强弱；纯代理或纯原生场景 `shift = 0`。标定值记录在 `field.proxyShiftDb`，诊断面板显示标定后的等效值与「已按本机 RSSI 标定」。

## 4. 场重建

### 4.1 单站位：单点径向合成（`mode = 'radial'`）

只有 1 个空间站位时无法推断空间分布，只能按自由空间衰减做径向合成：

```text
d0        = clamp(10^((−30 − anchor_dbm) / 30), 1.5, 28)   # 等效源点距锚点距离
θ         = fnv1a(bssid) 决定的方向角
source    = anchor + d0·(cosθ, sinθ)                       # 估算，非预设
dbm(x,z)  = anchor_dbm − 30·log10(max(d, 0.8) / d0)         # d = 到 source 的距离
范围      = 以 (0,0) 为中心 24 m × 24 m
```

- `anomaly = 0`，不推断遮挡；界面明确提示「单点 · 无法推断遮挡」。
- 源点 `estimated = true`。

### 4.2 多站位：平滑 IDW（`mode = 'idw'`）

```text
权重       w = 1 / (d² + 0.55)²                       # 平滑反距离，远站点快速衰减
dbm(x,z)   = clamp(Σ w·dbm / Σ w, −96, −22)
网格       72 × 72
包围盒     = 站点 + 节点坐标的 min/max，各边外扩 4 m
半宽       = clamp(extent/2 + 4, 10, 52) m
```

- 该核函数在 1 m 网格采样下能保留墙后的局部衰减（不会被远处高/低样本抹平），在 1–2 m 站位间隔下保持连续过渡。
- 输出 RGBA `DataTexture`：`R = 归一化 dBm`（−90→0，−40→1）、`G = anomaly/24`、`B = grad/12`、`A = 有效掩码`。

### 4.3 源点估算（无预设 AP 位置）

1. 取最强采样 `maxDbm`；
2. 只在 `dbm ≥ maxDbm − 8` 的窗口内取站点（最多 `max(2, ceil(N·25%))` 个）；
3. 按功率比加权：`w = max(0.06, 10^((dbm − maxDbm)/10))`；
4. 加权质心即估算源点 `(x, z)`，`estimated = true`。

> 仅取最强 8 dB 窗口 + 功率比加权，避免把较弱的远端站位（例如 PC 原生 −64 与标定后手机 −54 差 10 dB）拉向源点。

### 4.4 自由空间标定与残差

以估算源点为圆心、路径损耗指数 2.5（每 10 倍距离 25 dB）为自由空间基准：

```text
C          = median( dbm_i + 25·log10(max(d_i, 1)) )
expected(x,z) = C − 25·log10(max(d_source, 1))
anomaly(x,z)  = expected(x,z) − dbm(x,z)          # 正 = 比自由空间预期更弱（疑似被挡）
grad(x,z)     = |∇dbm|（中心差分，dB/m）
```

## 5. 推断遮挡体 `inferBarriers`

前提：`mode = 'idw'`、`sites ≥ 4`、`positionCount ≥ 3`；否则不推断。

```text
阈值 threshold = max(6.5 dB, median(anomaly) + 3.0 dB)
```

候选格条件（同时满足）：

1. `nearestDist ≤ 1.35 m` —— 必须有实测站位贴近支撑，站位稀疏时插值空档的低谷不算遮挡；
2. `anomaly ≥ threshold`；
3. `grad ≥ 1.1 dB/m` —— 有明确的空间衰减边界；
4. `dbm ≥ minDbm + 1.5 dB` —— 排除场最弱边缘的截断噪声；
5. 不在网格最外一圈。

后处理：

1. 4 邻域连通分量；丢弃 `<3` 格或 `> 30% 有效格` 的分量（后者通常是整片区域，而非遮挡带）；
2. 对分量内格点做 PCA：主轴方向 `(ax, az)`，特征值 `λ1 ≥ λ2`；
3. 定向包围盒：`length = clamp(3.4·√λ1, 1.4, 9.5)`、`thickness = clamp(3.4·√max(λ2, 0.015), 0.28, 1.6)`；
4. `lossDb = clamp(mean(anomaly), 3, 24)`、`gradient = mean(grad)`；
5. 按 `lossDb × cells` 降序最多保留 6 段。

3D 场景将其画成 2.9 m 高的半透明琥珀色竖板 + 地面投影条 + 标签「推断遮挡体 #i · −x dB · 梯度 g dB/m」。**这是由信号残差推断的衰减带，不是墙体成像。**

## 5.1 多 WiFi 源联合推断 `fuseMultiSource`

仅凭单个 AP 的残差只能得到一条遮挡带；当 PC 在不同站位多次扫描并采集到多个 AP 的原生 RSSI 时，**同一面墙/同一遮挡物会让所有位于它一侧的 AP 在相同区域同时出现残差升高**。利用这一共识可以把遮挡结构从单源推断升级为多源联合构建（仍然没有任何预设户型）：

1. **AP 分组**：收集全部 `kind='rssi'` 样本，按 `bssid` 分组，组内按 0.5 m 栅格去重（保留最新，每 AP 最多 90 站位）；`singleNode=true` 或 AP 数 <2 时不做融合。
2. **逐 AP 独立残差场**：对每个 ≥2 站位的 AP，在**主视图同一网格范围/分辨率**上独立计算：源点估计、自由空间标定 `C`、IDW 场、`anomaly`、`grad`、`nearestDist`（公式同 4.2–4.4）。
3. **逐 AP 候选**：`nearestDist ≤ 1.35`、`anomaly ≥ max(6.0, 中位残差+2.5)`、`grad ≥ 0.9 dB/m`、`dbm ≥ minDbm+1.0`。
4. **跨源共识**：每格累计 `support`（命中候选的 AP 数）、残差和、梯度和；共识条件：

```text
support ≥ 2
meanAnomaly = Σ anomaly / support ≥ 4.5 dB
meanGrad    = Σ grad / support    ≥ 0.85 dB/m
```

5. **连通域 + PCA**：与单源相同的 4 邻域连通分量（≥3 格且 ≤30% 有效格）与 PCA 定向包围盒；`lossDb = clamp(meanAnomaly, 3, 24)`、`gradient = meanGrad`、`sources = max(2, round(mean support))`。
6. **与单源结果合并**：若多源遮挡体与某条单源遮挡体中心距 ≤ `max(2.0, 0.45·min(len) + 0.5)` m 且主轴方向 `|dot| ≥ 0.5`，合并为一条：取较大 `lossDb`、`sources`、`cells`、`gradient`，中心取均值，方向/长度/厚度取格数更多者并保留较大长度；否则作为新遮挡体加入。
7. **排序与上限**：按 `lossDb × cells × (1 + 0.35·(sources − 1))` 降序保留最多 6 段并重新编号；`field.multi` 记录 `totalAp`、`fusedAp`、`names`、`consensusCells`、`barriers`。
8. **渲染与诊断**：`sources ≥ 2` 的遮挡体在 3D 中为亮青色竖板 + 标签「多源共识遮挡体 #i · N 个 WiFi 源」；诊断链路事件标注「N 个 WiFi 源共识」，右侧面板与顶部副标题显示「多源融合 k/N AP」及参与 AP 名称。单源遮挡体保持琥珀色。

> 典型用法：在 3D 地面点击移动到 ≥3 个站位，每移动一次点击「立即扫描」，确保目标区域附近每个 AP 都有 ≥2 个站位。若只有 1 个站位，每个 AP 只有 1 条样本，不会触发多源融合（界面不显示多源状态）。

## 6. 链路求交与诊断

- **射线求交** `computeRayHits(source, node, barriers)`：沿线段以 `max(0.12, min(0.3, 1.8/dist))` m 步进，每段遮挡体按定向包围盒 `|along| ≤ length/2 + 0.12` 且 `|across| ≤ thickness/2 + 0.12` 判定，只记录首次进入点，按 `t` 升序返回。
- **链路事件**：估算源点 → 每个命中的推断遮挡体（`−lossDb`）→ 节点（PC 显示原生 RSSI，手机显示标定后的等效 dBm）。总损耗 `totalLossDb = Σ lossDb`。
- **结论**：
  - 有命中 → 「存在推断遮挡」，等级 `warn`，给出命中数量与累计损耗；
  - 无命中且 `idw` → 「未见明显遮挡」，等级 `ok`；
  - `radial` → 「单点径向场」，等级 `dim`，说明需多站位才能推断遮挡；
  - 无样本 → 「等待采样」。
- **评级** `signalGrade(dbm)`：`≥ −50` 极佳、`≥ −60` 优秀、`≥ −70` 良好、`≥ −80` 一般、`≥ −88` 较弱、否则极弱。
- **速率**：PC 原生或纯代理用模型估算 `estimateThroughputMbps`；手机节点优先显示实测下行 Mbps 并注明「手机实测下行」。

## 7. 局限

- 手机端等效 dBm 是链路质量代理，不是物理 RSSI；同时存在原生采样时按 3.1 节整体标定。
- IDW 只做空间插值，未建模多径、反射、衍射、人体、天线方向图、同频干扰。
- 遮挡推断依赖站位密度与覆盖；站位稀疏时可能漏检（宁可不报也不误报），站位过密时可能因局部波动出现多个小残差带。
- 推断遮挡体的位置、长度、厚度由异常区 PCA 统计得到，不代表真实墙体边界；损耗为残差均值。
- 多源融合要求每个参与 AP 至少有 2 个原生站位，且至少 2 个 AP 在同一区域都出现高残差 + 高梯度；站位少、AP 少或某 AP 未在足够站位被记录时不会出现多源共识遮挡体（宁可不报）。
- 各 AP 的发射功率、天线方向图、频段（2.4/5 GHz）与接收灵敏度不同，单 AP 标定常数 `C` 只能吸收整体偏移，仍可能带来残差偏差；多源共识依赖 ≥2 个 AP 的空间一致性降低误报，但不等于真实墙体成像。
- 单点径向场的源点方向由 BSSID 哈希决定，仅为可视化合成，不是测向。
- 速率估算只用于相对比较，不是测速结果。
