# 测试体系规范 (Testing Specification — T1 / T2 / T3 / T4)

> 日常按改动选测，拿不准时用 `npm run check`。本地全量 `npm run test:full` 覆盖 T1–T3，不会访问线上 Hub。节点候选按[发版规范](RELEASE_SPEC.md)选门禁，只有 `full` 范围运行 Go 全量 race 和本地 T3。

## 本机环境（界面与端到端手测）

| 用途 | 命令 | 地址 / 凭据 |
|---|---|---|
| Full 节点 + 模拟上游 | `node scripts/e2e/local-harness.mjs up` / `down` | `http://127.0.0.1:19292/admin`，`E2Epass!2026`，预置 5 个模拟供应商、4 条路由 |
| 中枢（真实处理器 + 内存 KV） | `node scripts/e2e/hub-local.mjs` | `http://127.0.0.1:19091/admin`，`hub-admin-secret` |

- **在 Full 浏览器点验时**，服务应使用本次前端构建。Full 内嵌页面，本机环境会复用已有二进制。前端构建完成后，如服务已启动先执行 `down`，再从仓库根目录运行 `go build -o scripts/e2e/llmproxy ./cmd/llmproxy` 并执行 `up`。同一次构建可连续验证多个页面。
- `up` 报「already running」时先 `down`，再删 `scripts/e2e/state/pids.json`。
- 浏览器用 ego-browser。登录与否看 `#loginPassword` 是否可见；`#loginScreen`、`.dialog` 是全屏元素，`offsetParent` 恒为 null，判断显隐要用 `getComputedStyle(el).display`。
- 测试数据用 `zz_` 前缀，截图放 `scratch/`。

## 一、测试分层

| 层 | 入口 | 能回答的问题 |
|---|---|---|
| T1 契约与行为 | `npm run test:t1` | 设置、路由边界、控制台交互和目录工具是否遵守仓库契约？ |
| T2 单元与并发 | `npm run test:hub`、Go 包测试；全量用 `go test -race ./...` | Hub 和 Go 模块在正常、故障及并发场景下是否符合断言？ |
| T3 本地黑盒 | `npm run test:t3` | 当前源码编译出的 Full / Lite 能否通过真实 HTTP 入口和模拟服务协作？ |
| T4 已部署 Hub | 经授权手工点验，见第五节 | 指定线上部署能否返回预期健康信息和控制台？临时节点写操作需单独授权。 |

## 二、T1：契约与行为回归

以 [`package.json` 的 `test:t1`](../package.json) 为唯一用例入口。候选范围为 `admin` 或 `full` 时，G3/G4 合并运行完整 T1 一次；纯样式或静态页面的 `ui` 范围不额外跑 T1。

| 类别 | 当前检查 |
|---|---|
| 配置与预设 | Schema 与 Go 设置字段、角色默认值、废弃字段、预设索引及模型目录构建。 |
| 路由与角色边界 | 检查 API 路径在源码或处理文件中存在、Lite 白名单的代表项、Hub 运行环境限制与投影隔离。静态检查不是逐路由的 HTTP 方法验证。 |
| 控制台 | 检查布局、打包产物等约束；用合成数据回归模型启停与合并、节点签发与 Token 轮换、设置保存失败、弹窗焦点等交互。JS 用例不替代浏览器点验。 |
| 上游同步工具 | 离线回归 Magpie 同步流程。 |

## 三、 T2：单元测试与并发竞争检测层（目标耗时 `< 30s`）

日常按改动运行相关包测试；以下是完整验证的中枢单测与 Go 并发检查：
```bash
npm run test:hub           # 执行 edgeone-hub/test/hub.test.mjs
go test -race ./...        # 执行 Go 全量模块并发数据竞争检测
```

| 测试包 / 模块 | 核心测试覆盖点 |
|---|---|
| **`edgeone-hub/` (Node.js)** | 1. CAS 乐观锁版本递增与 409 冲突拦截；<br>2. 节点签发（`stk_node_<48hex>`）、Token 轮换与即刻吊销；<br>3. Scope 白名单投影（`origin="vault"` 下发 vs `origin="local"` 物理阻断）；<br>4. ETag 计算与 304 续租协商；<br>5. 兼容 Unix 秒级与毫秒级时间戳的租约宽限期解析。 |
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

## 四、T3：本地黑盒

`npm run test:t3` 运行 [三组用例](../tests/t3_e2e/e2e.test.mjs)：现场编译 Go 二进制，以临时目录、合成凭据和本机 HTTP 服务测试，不使用已发布制品或真实模型。

| 用例 | 实际断言 |
|---|---|
| Lite 首次激活与吊销 | 待机时无配置拉取；20 个并发非流式 Chat 请求均成功，期间只拉一次模拟 Hub，节点进入 ready。抽查两个受限接口返回 403，并检查 Lite 临时工作目录为空。模拟 Hub 改为 401 后，显式请求刷新，代理返回 503、健康状态变为 revoked。 |
| 入站双栈 | 同一 Lite 进程监听 `[::]`，从 `127.0.0.1` 和 `::1` 请求 `/healthz` 均返回 200 且角色为 Lite。不测上游 IPv6 黑洞或出站回退耗时。 |
| Full 本地路由 | 不连接真实 Hub。通过 HTTP 打开控制台、保存配置并验证版本冲突；用模拟上游检查 Chat、Messages、模型目录、小样本 OCR、向量和重排；验证用量计数和轨迹列表非空。 |

**不计入 T3 通过项：** 全盘或内存转储扫描、自然租约过期、千次混合流式请求、大图流式 OCR 和多跳重试轨迹回放。Linux 资源限制、吞吐与尾延迟等专项可使用 [VM 压测工具](../tests/cloud_bench/benchmark_runner.sh) 单独测，记录环境、负载和实测结果，不是每版自动门禁。

要验收正式制品，另在指定测试 VM 用固定版本；用 Ego 浏览器操作 Hub / Full 的供应商、模型、路由增删改查，并从节点发送请求核对结果。Lite 无管理界面，先检查待机 `/healthz`，再发请求验证激活。区分模拟上游与真实上游的结果，不能用本地 T3 代替浏览器或发布制品验收。

## 五、T4：已部署 Hub 的受控冒烟

线上目标仅在 `edgeone-hub/` 改动且用户要求时点验，不是 CI 或每次发版的默认步骤。先确认目标部署；一次只读点验不代表允许签发、停用或删除节点。

**默认只读，不需要管理员凭据。** 用无登录态的浏览器或 HTTP 客户端读取：

- `GET /healthz`：应为 200，JSON 中 `status=ok`、`role=hub`，核对目标版本；预期有 KV 的部署还须 `kv_bound=true`。该字段只表示是否有 KV 绑定，不证明读写正常。
- `GET /admin`：应为 200 的 HTML，存在登录界面 `#loginScreen` 与密码输入框 `#loginPassword`。不登录，不读取生产配置、节点列表或凭据，不使用会轮换令牌的“获取安装命令”。

**临时节点生命周期必须另行授权**（明确环境、测试范围和清理）。优先在隔离测试 Hub 执行；在生产环境仅操作本次签发的节点，不更改现有配置、供应商、模型、路由或其他节点。

1. 为本次运行选唯一的 `zz_e2e_…` **名称**。签发 Lite 临时节点时显式给出经批准的测试供应商/模型范围，不用通配符。若无测试数据，可显式传 `scope.providers=[]` 和 `scope.models=[]`，只验供应商和模型列表为空；不能据此判定正向投影通过，也不能假设其余设置不含凭据。
2. 从创建响应保存服务端返回的 `node.id` 用于本次操作，不按名称推算 ID 或批量清理。签发令牌仅在进程内传递。用该节点检查配置投影是否限于测试范围，复用 ETag 检查 304 空响应；仅对该 ID 停用，再次拉配置应为 401。
3. 成功或中途失败都要清理：删除本次返回的确切 ID，核对删除成功；若无法确认签发结果、ID 或清理状态，报告待核对，不盲目重签或删除同名前缀的节点。

**证据只留白名单。** 配置、投影、节点列表、签发响应都可能含明文凭据；即使获准写操作，也不抓取前后全量快照，不将原始响应、请求头、令牌、密码、Key 或安装命令写入文件、终端、浏览器录制或报告。只在内存里做必要比较；报告如需保存，放在仓库外，仅记录测试时间、版本、步骤、状态码、断言及清理结果。未执行的步骤标为未测，不用正常探活代替全功能验收。

---

## 六、 1 代 21 项测试向 2 代测试套件的迁移映射表

| 1 代测试文件 (`ocrprox/tests/`) | 2 代对应落点 (`llmproxy2`) | 演进方式 |
|---|---|---|
| `test_admin_contract.py` / `test_runtime_profiles.py` / `test_settings_schema.py` / `verify_presets_integrity.py` / `verify_ui_layout.py` | `tests/t1_contracts/` | 保留并扩展支持 `hub/lite/full` 三角色 + Magpie 极简 UI 零内联样式门禁 |
| `test_edgeone_export_guard.py` / `test_vault_sync.py` / `test_vault_key_isolation.py` | `edgeone-hub/test/hub.test.mjs`（`npm run test:hub`） | 升级为校验 `/api/node/config` Scope 隔离、`origin=local` 阻断与 304 续租 |
| `test_scheduler_p1_fixes.py` / `test_stream_turn_integrity.py` | `internal/scheduler/*_test.go` | 转化为 Go `-race` 单测 + 新增 `forbiddenAlike` 自愈单测 |
| `test_gemini_compat.py` / `test_agent_dual_engine.py` | `internal/adapters/*_test.go` | 转化为 Go 声明式规则 + Gemini 兼容层 Fixtures 单测 |
| `test_oauth_credentials.py` / `verify_security_redlines.py` | `internal/oauth/*_test.go` & `internal/auth/*_test.go` | 转化为 Go 单测 |
| `verify_gateway_e2e.py` / `test_all_endpoints.py` / `test_dual_stack.py` / `test_kb_queue_and_models.py` / `verify_fixes.py` | `tests/t3_e2e/` | 对临时编译的 Lite / Full 进程执行本地黑盒验证；覆盖边界见第四节 |
