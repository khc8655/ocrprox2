# 测试体系规范 (Testing Specification — T1 / T2 / T3 / T4)

> **核心目标**：用自动化测试锁死架构契约、安全红线与性能基线，确保从 1 代 Python 迁移到 2 代 Go × Magpie 内核后 **100% 功能等价、零安全退化、零轮询计费泄露**。

---


> 日常改动不需要四层全跑：按改动挑测试，或直接 `npm run check`（构建 + T1 + 中枢单测 + `go vet` + `go test`）。全量 `-race` 与 T3 只在发版门禁里跑一次。规则见 [`AGENTS.md`](../AGENTS.md) 第 3 节。


## 本机环境（界面与端到端手测）

| 用途 | 命令 | 地址 / 凭据 |
|---|---|---|
| Full 节点 + 模拟上游 | `node scripts/e2e/local-harness.mjs up` / `down` | `http://127.0.0.1:19292/admin`，`E2Epass!2026`，预置 5 个模拟供应商、4 条路由 |
| 中枢（真实处理器 + 内存 KV） | `node scripts/e2e/hub-local.mjs` | `http://127.0.0.1:19091/admin`，`hub-admin-secret` |

- **在 Full 浏览器点验时**，服务应使用本次前端构建。Full 内嵌页面，本机环境会复用已有二进制。前端构建完成后，如服务已启动先执行 `down`，再从仓库根目录运行 `go build -o scripts/e2e/llmproxy ./cmd/llmproxy` 并执行 `up`。同一次构建可连续验证多个页面。
- `up` 报「already running」时先 `down`，再删 `scripts/e2e/state/pids.json`。
- 浏览器用 ego-browser。登录与否看 `#loginPassword` 是否可见；`#loginScreen`、`.dialog` 是全屏元素，`offsetParent` 恒为 null，判断显隐要用 `getComputedStyle(el).display`。
- 测试数据用 `zz_` 前缀，截图放 `scratch/`。

## 一、 四层测试金字塔总览

项目实行严格的四层分层测试架构，所有本地测试通过 `npm run test:full`（或分层命令）统一编排，线上部署接入 T4 外部冒烟隔离验证：

```text
                  ┌──────────────────────────────────────────┐
                  │   T4: 线上 EdgeOne 实机冒烟与集成验证       │
                  │  (Live Hub Smoke, scratch/ 隔离, 零污染)   │
                  └────────────────────┬─────────────────────┘
                                       │
                  ┌────────────────────┴─────────────────────┐
                  │       T3: 本地黑盒端到端测试 (Local E2E)   │
                  │  真实编译 Go 二进制 (lite & full) + 模拟中枢 │
                  │  127.0.0.1 临时端口、零落盘扫描、双栈、零轮询│
                  └────────────────────┬─────────────────────┘
                                       │
            ┌──────────────────────────┴───────────────────────────┐
            │         T2: 单元测试与并发竞争检测 (Unit & Race)        │
            │  Go: go test -race ./... (含 Magpie 搬运包与调度器)    │
            │  Hub: npm run test:hub (Node.js 契约、304、Scope 投影) │
            └──────────────────────────┬───────────────────────────┘
                                       │
     ┌─────────────────────────────────┴──────────────────────────────────┐
     │              T1: 静态契约与 AST 门禁层 (Contract & AST < 5s)        │
     │  settings.schema ↔ runtime-profiles ↔ admin UI ↔ Go/JS 1:1 对齐   │
     │  readonly.go routeMux 守卫 · UI 零内联样式 · EdgeOne AST 显式导出  │
     │  edge-functions 纯 Web Standard (零 node:*、零 Buffer、零逃逸)    │
     └────────────────────────────────────────────────────────────────────┘
```

---

## 二、 T1：静态契约与 AST 门禁层（目标耗时 `< 5s`，零网络）

| 测试项 ID | 校验内容 | 失败判定条件 |
|---|---|---|
| **`T1.settings_contract`** | 扫描 `shared/config/settings.schema.json`、`runtime-profiles.json`、`shared/admin/js/settings*.js` 与 Go `internal/types/types.go`、EdgeOne `edgeone-hub/` | 任何设置项未在 Schema 登记、默认值不一致、字段未 1:1 对齐、或复活了已删除字段（`request_total_budget_sec`、`max_retries` 等）立即变红 |
| **`T1.admin_ui_contract`** | 校验 `shared/contracts/admin-ui-backend.json` 中声明的所有 API 路径、请求方法、响应字段与 `shared/admin/js/host.js` 的 `HOST.capabilities` | `edgeone-hub` 或 Go `internal/admin` 缺失契约路由，或前端引用了未在当前角色声明的 `data-cap` 能力位 |
| **`T1.presets_integrity`** | 校验 `shared/presets/*.json` 16 家厂商预设与生成的 `catalog.json` 的 Schema 合法性及 `rule_hash` 一致性 | JSON 语法错误、未知 `adapter_rules` 键或构建产物发生漂移 |
| **`T1.readonly_route_guard`** | 执行 Magpie 搬运的 `internal/router/readonly_test.go` (`routeMux` 门禁) | 任何新注册到 HTTP `ServeMux` 的路由未显式在 `allowedLiteRoutes` 或 `fullOnlyRoutes` 白名单登记 |
| **`T1.ui_layout_and_zero_inline_style`** | 扫描 `shared/admin/` 全部 `.html`、`.css`、`.js` 文件（执行 [`docs/UI_DESIGN_SPEC.md`](file:///Users/xk/Documents/llmproxy2/docs/UI_DESIGN_SPEC.md) 五大硬门禁） | 出现任何 `style="` 或 `.style.display` 内联样式、出现 `.drawer` 组件、出现左边框彩条，或打包总大小 `> 384 KiB`（`393,216 bytes`） |
| **`T1.hub_export_guard`** | 扫描 `edgeone-hub/` 与 `edge-functions/` 的 AST 与纯 Web Standard 边界规范 | 1. 发现任何 `/v1/*` 推理代理路由；<br>2. 投影计算未对 `origin === "local"` 实施物理阻断；<br>3. `edge-functions/` 与 `edgeone-hub/` 引入 `node:*` 模块、`Buffer.from/alloc`、`process.cwd` 或 `../edgeone-hub` 逃逸；<br>4. `edge-functions/` 入口文件使用 `export * from` 或缺失显式 `export function onRequest*`。 |

---

## 三、 T2：单元测试与并发竞争检测层（目标耗时 `< 30s`）

执行 EdgeOne 中枢纯 JS 单元测试与 Go 全包单测，全部 Go 单测强制开启 **`-race`（并发数据竞争检测器）**：
```bash
npm run test:hub           # 执行 edgeone-hub/test/hub.test.mjs
go test -race ./...        # 执行 Go 全量模块并发数据竞争检测
```

| 测试包 / 模块 | 核心测试覆盖点 |
|---|---|
| **`edgeone-hub/` (Node.js)** | 1. CAS 乐观锁版本递增与 409 冲突拦截；<br>2. 节点签发（`stk_node_<48hex>`）、Token 轮换与即刻吊销；<br>3. Scope 白名单投影（`origin="vault"` 下发 vs `origin="local"` 物理阻断）；<br>4. ETag 计算与 304 续租协商；<br>5. 兼容 Unix 秒级与毫秒级时间戳的租约宽限期解析。 |
|---|---|
| **`internal/netguard` & `internal/upstream`** | 1. IPv4/IPv6 私网、Loopback、`::ffff:127.0.0.1`、云元数据 `169.254.169.254`/`100.100.100.200`、Clash Fake-IP `198.18.0.1`/`fc00::1` 拦截；<br>2. DNS Rebinding 模拟（第一次解析公网、第二次解析内网，验证 Pinning 生效）；<br>3. Go 标准库 Happy Eyeballs（300ms IPv6 黑洞自动切 IPv4）与 `sse.go` 裸 JSON 错误行扫描。 |
| **`internal/auth` & `internal/obs`** | 1. 四权分立凭据隔离（`ADMIN_PASSWORD`/`NODE_TOKEN`/`CLIENT_KEY` 互不可越权）与 Loopback 强制鉴权；<br>2. `applog.go` 的 `scrub()` 对 `sk-*`、`Bearer`、`?key=`、`AIza*`、`eyJ*` 100% 脱敏及 5MB 双文件自动轮转；<br>3. `usage.go` (`usage.jsonl` 追加写与按 `today/7d/30d` + 时区聚合) 与 `trace.go` (`traceKeep=60` 环形覆盖与 `Tries[]` 多跳故障转移记录)。 |
| **`internal/hubsync` (Lazy-Once + Lease)** | 1. **零轮询断言**：启动后静置，断言 Hub 收到 `0` 次配置拉取；<br>2. **并发首请求合并（Singleflight）**：50 个并发客户端请求同时到达未激活节点，断言 Hub 仅收到 **严格 1 次** `POST /api/node/config`；<br>3. **304 续租**：租约到期后携带 `ETag` 请求，收到 `304` 后零载荷延长 `lease_until`；<br>4. **401 即刻销毁**：收到 `401` 后 `RuntimeSnapshot` 立即为 `nil` 且原 Key 字节切片被清零；<br>5. **宽限期（Grace Period）**：Hub 502 时在 `grace_ttl` 内保留 `lastgood`，超期后自动清空停服。 |
| **节点用量日报** | Lite 跨日保留内存摘要，Full 重启后读取账本，Hub 校验日报日期与供应商范围并合并节点摘要，重复上报不重复计数。 |
| **`internal/adapters` (声明式规则 + Gemini 兼容)** | 使用 `shared/contracts/adapter_fixtures.json` 驱动：<br>1. 16 家厂商预设规则（`stream_only` SSE 聚合、`rescue_from_text`、`unwrap_root`、Anthropic `strict_signature`/`passback_required`、AMD `strip_reasoning_enabled`）逐一回归；<br>2. Gemini 2.5 `thinking_budget` 与 3.x `thinking_level`、`<thought>` 流式拆分、`{id}:::{thought_signature}` 往返保持、Magpie `gemini_schema.go` 递归清洗。 |
| **`internal/scheduler`** | 1. 300s 硬总超时、`sticky_failover`（含多路并发会话粘性隔离、前缀指纹与全局策略继承）vs `round_robin` vs `manual`；<br>2. 三级冷却（模型级 / Key 级 24h / 410 Gone）与 `key_bans.json` 持久化；<br>3. **Magpie `forbiddenAlike` 双账号同错免误伤自愈测试**（验证坏请求不会把所有 Key 打入冷却）；<br>4. 流式首包 Peek（拦截 200 OK 流内 `{"error":...}` 与空流 `[DONE]` 并无感换 Key）及 45s `: keep-alive` 预提交。 |
| **`internal/kb` & `oauth` & `config`** | 1. OCR 预读信号量（超出 `ocr_max_inflight` 在读 body 前即回 429）与零拷贝多 Key 重试重放；<br>2. OAuth PKCE Device Flow 轮询、提前 5m 刷新与 401 强制刷新重试；<br>3. 1 代 Fernet `proxy_config.enc` 自动解密并升级为 AES-256-GCM + Kernel Guard 防 `●` 覆盖。 |

---

### 供应商适配验收

新增或更新预设和适配规则时，通过节点正式入口验证每种声明的凭据模式、协议和代表模型。按能力选择用例，并说明不适用的项目。

| 检查项 | 通过条件 |
|---|---|
| 鉴权与选模 | 校验有效凭据和无效凭据。使用正确的上游协议、模型 ID 和请求头。目录、预设候选及实际推理可用性分别核对。可刷新的凭据另测过期、并发刷新和异常响应。 |
| Chat 与流式 | 非流式和流式均返回预期正文。检查首字和结束事件。用模拟上游验证空响应、出字前失败切换和出字后断流记失败。 |
| 工具调用 | 强制一次函数调用，核对函数名和 JSON 参数。把工具结果交回模型并核对第二轮正文。支持流式时验证增量工具调用的拼接、调用 ID 和结束原因。供应商要求思考签名时，验证签名原样往返。 |
| 思考能力 | 每种不同参数格式至少选一个代表模型，验证声明的档位如何映射到实际出站参数。覆盖关闭或降至最低、超出范围的处理，以及可见思考、正文和用量的区分。 |
| 多模态与结构化输出 | 声明支持的能力要有带预期答案的真实样例，例如图片 OCR、JSON Schema。按实际内容判定成功。 |
| 错误和调度 | 用模拟上游重现 401、429 和超时等相关错误，核对原因、计数及切换行为。有 RPM、并发或 Token 刷新规则时验证其边界。 |

用真实上游小样本核对端点行为，用模拟上游断言请求参数和故障分支。验收记录包括测试版本、模型、凭据模式、输入、预期、实测结果和耗时。所有适用项通过后才标记适配验收通过。缺少凭据或声明能力尚未验证时标为待验。测试资料的凭据处理遵守 [AGENTS.md](../AGENTS.md#6-几条不能碰的线)。

---

## 四、 T3：黑盒端到端与 Instabox 云端 Linux VM 对标压测层（1 代 Python vs 2 代 Go）

除本地进程测试外，本项目引入 **Instabox 云端 Linux VM（Debian 13 / Kernel 6.18 / Docker cgroup 内存限制）** 作为真实 Linux 黑盒验证与 1 代 (`ocrprox`) vs 2 代 (`llmproxy2`) 正面对标实验室：

### 4.1 云端 VM 对标验证目标（方向正确性实证）
在 Instabox 云端 Linux VM 中同时部署 **1 代 Python (`ocrprox`)** 与 **2 代 Go (`llmproxy2`)**，并在 `docker run -m 64m`（64MB 物理内存硬上限容器，1:1 模拟极限 NAT 小鸡）下进行残酷黑盒对比：
1. **内存占用硬对标（Memory Footprint）**：
   - 采集 Linux `/proc/<pid>/status` 的 `VmRSS` / `VmHWM` 与容器 `memory.current`：
   - 验证 **1 代 Python** 在空载（~95MB）与并发流式请求下触发 64MB 容器 OOM-Killed (Exit 137)；
   - 验证 **2 代 Go (`--role=lite`, `GOMEMLIMIT=48MiB`)** 在空载（`< 15MB`）、100 并发 SSE 流式长连接与 20MB 大载荷下 **全程零 OOM、RSS 稳定在 `12MB ~ 32MB`**。
2. **高并发与故障注入稳定性对标（Stability & Chaos）**：
   - **上游混沌故障注入**：模拟上游随机返回 `429 Rate Limit`、`502 Bad Gateway`、`200 OK` 但 SSE 流内夹带 `{"error":...}`、空流 `[DONE]`、慢首字超时、以及连续客户端坏请求（验证 `forbiddenAlike` 免误封自愈）；
   - **NAT 双栈与 IPv6 黑洞回退**：在云端 Linux 环境模拟 IPv6 路由黑洞，实测 300ms Happy Eyeballs 无感回退 IPv4；
   - **吞吐量与尾延迟（P50 / P95 / P99 Gateway Overhead）**：对比 1,000 次请求下 1 代 Python vs 2 代 Go 的网关自身转发开销、FD 句柄泄漏与 Goroutine 收敛情况。

### 4.2 T3 本地黑盒用例（`npm run test:t3`）

启动真实编译出的 `bin/llmproxy` 进程（分别以 `--role=lite` 和 `--role=full` 启动），**严格使用 `127.0.0.1` 临时端口与合成测试密钥（Synthetic Mock Keys）** + 本地 Mock EdgeOne Hub + Mock 上游 LLM Server：

1. **`T3.lite_zero_disk_and_budget`（NAT 极简节点专项验收）**：
   - 发送 1,000 次客户端 `/v1/chat/completions`（流式 + 非流式）与 `/v1/messages` 请求：
     - **断言 1（计费保护）**：Mock Hub 被调用的总次数 **严格等于 1**（首次激活）；
     - **断言 2（零落盘扫描）**：扫描测试进程工作目录、临时目录、日志输出与进程内存转储控制位（`RLIMIT_CORE == 0`），确保磁盘上 **0 字节**包含上游测试 Key（如 `sk-test-upstream-secret-999`），且未生成 `app.log` 或 `usage.jsonl`；
     - **断言 3（吊销生效）**：在 Mock Hub 将该节点设为 `enabled=false` 并令租约过期，发送第 1,001 次请求，断言节点立即返回 `503` 且内存 Key 已清零。
2. **`T3.dual_stack_and_happy_eyeballs`（NAT 双栈与出站回退验收）**：
   - 验证单进程 `::` 监听同时响应 `http://127.0.0.1:<port>/v1/models` 与 `http://[::1]:<port>/v1/models`；
   - 模拟上游 IPv6 地址连接黑洞，验证 `internal/upstream/transport.go` 在 300ms 内自动切 IPv4 成功返回推理结果。
3. **`T3.full_mode_matrix_e2e`（完整节点全矩阵验收）**：
   - 关闭 Mock Hub（模拟中枢彻底断网），验证 `full` 节点凭本地加密配置正常完成 Agent 聊天、模式切换至 KB、20MB 大图片流式 `/v1/ocr`、`/v1/embeddings`、`/v1/rerank`、`/api/admin/usage` 统计与 `/api/admin/traces` 多跳重试轨迹回放。

---

## 五、 T4：线上 EdgeOne Hub 实机冒烟与集成验证层（Live Hub Smoke & Verification）

当 `edgeone-hub/` 或 `edge-functions/` 发生改动并部署至腾讯云 EdgeOne Makers 后，必须执行 T4 实机冒烟与集成验证。

### 5.1 安全与外部隔离红线
- **在 `scratch/`（已 gitignore，不提交）执行**：所有 T4 测试脚本、快照文件（`before_*.json`、`after_*.json`、`matrix_results.json`）与测试报告（`live_hub_test_report.md`）**严禁保存在 Git 代码仓库目录内**，必须存放在外部临时目录（如 `../scratch/` 或系统临时目录）；
- **零生产污染（Zero Side-Effect）**：测试过程不得修改生产环境已有配置或删除已有节点；测试结束后必须达到 **100% 零残留（Zero-Diff）**。

### 5.2 T4 验证流程与断言规范

1. **Before 生产快照获取**：
   - 读取当前生产配置保存为 `before_config.json`；
   - 读取当前节点列表保存为 `before_nodes.json`。
2. **`zz_e2e_` 命名空间隔离**：
   - 测试临时签发的所有节点 ID 强制以 `zz_e2e_` 为前缀（如 `zz_e2e_hk_vm01`），与现有节点明确隔离。
3. **端到端生命周期闭环验证**：
   - **节点签发**：`POST /api/admin/nodes`，断言返回的 `node_token` 符合 `stk_node_<48hex>` 规范；
   - **配置投影**：`POST /api/node/config`，断言成功下发允许 Scope 内的 `origin="vault"` 供应商与 Key，且所有 `origin="local"` 供应商与 Key 100% 被阻断；
   - **租约协商与 304 续租**：使用返回的 `etag` 发送带 `If-None-Match` 的续租请求，断言响应为 `304 Not Modified` 且 Body 为空；
   - **即刻吊销生效**：调用 `PATCH /api/admin/nodes/:id` 将节点置为 `enabled: false`，再次请求配置投影，断言立即返回 `401 Unauthorized`；
   - **节点清理**：调用 `DELETE /api/admin/nodes/:id` 彻底删除临时节点。
4. **After 生产快照与 100% 零残留（Zero-Diff）断言**：
   - 抓取测试后的配置 `after_config.json` 与节点列表 `after_nodes.json`；
   - 比对 `before_config.json` 与 `after_config.json`，断言除 `_version` 或时间戳外生产配置 100% 一致；
   - 比对 `before_nodes.json` 与 `after_nodes.json`，断言所有 `zz_e2e_` 测试节点全部被清理，生产节点集合完全一致。
5. **管理端只读访问校验**：
   - 模拟只读浏览器请求线上 `https://<hub-domain>/admin` 与 `/healthz`，校验 HTTP 状态码为 200，HTML 包含 `#app` 根容器，且 `/healthz` 返回健康状态。

---

## 六、 1 代 21 项测试向 2 代测试套件的迁移映射表

| 1 代测试文件 (`ocrprox/tests/`) | 2 代对应落点 (`llmproxy2`) | 演进方式 |
|---|---|---|
| `test_admin_contract.py` / `test_runtime_profiles.py` / `test_settings_schema.py` / `verify_presets_integrity.py` / `verify_ui_layout.py` | `tests/t1_contracts/` | 保留并扩展支持 `hub/lite/full` 三角色 + Magpie 极简 UI 零内联样式门禁 |
| `test_edgeone_export_guard.py` / `test_vault_sync.py` / `test_vault_key_isolation.py` | `edgeone-hub/test/hub.test.mjs`（`npm run test:hub`） | 升级为校验 `/api/node/config` Scope 隔离、`origin=local` 阻断与 304 续租 |
| `test_scheduler_p1_fixes.py` / `test_stream_turn_integrity.py` | `internal/scheduler/*_test.go` | 转化为 Go `-race` 单测 + 新增 `forbiddenAlike` 自愈单测 |
| `test_gemini_compat.py` / `test_agent_dual_engine.py` | `internal/adapters/*_test.go` | 转化为 Go 声明式规则 + Gemini 兼容层 Fixtures 单测 |
| `test_oauth_credentials.py` / `verify_security_redlines.py` | `internal/oauth/*_test.go` & `internal/auth/*_test.go` | 转化为 Go 单测 |
| `verify_gateway_e2e.py` / `test_all_endpoints.py` / `test_dual_stack.py` / `test_kb_queue_and_models.py` / `verify_fixes.py` | `tests/t3_e2e/` | 对真实 `bin/llmproxy` (`lite` & `full`) 进程执行黑盒 E2E 验证 |
