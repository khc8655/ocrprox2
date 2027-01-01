# Magpie 上游同步手册（Vendored Code & Upgrade Playbook）

> 只按固定 Git 提交择优同步，不跟随 Magpie 主干。区分可自动覆盖的副本、局部移植、参考行为的独立实现，以及仅作设计或数据参考的路径。
>
> **当前基线**：[`6a745479`（v0.1.6068）](https://github.com/yetone/magpie/releases/tag/v0.1.6068)，2026-12-10 核对。
> 机器可读映射与哈希：[`docs/magpie-baseline.json`](./magpie-baseline.json)；一键核对：`node scripts/magpie-sync.mjs check`。

---

## 0. 这份文档为什么必须存在

上游 `yetone/magpie` 的节奏是**天更**（实测见 §2）。这带来两个后果：

1. **不能靠记忆维护复用关系。** 谁在什么时候从哪个上游文件抄了哪一段，必须写在仓库里，而不是散落在提交信息和聊天记录里。
2. **不能靠"跟主干"升级。** 直接 `go.mod` 依赖上游，会被它每天几十次提交拖着走；整文件覆盖，又会把我们的本地改造冲掉。

因此本文只回答三个问题：

| 问题 | 答案在哪 |
|---|---|
| 哪些代码来自上游、来自哪个文件的哪一部分？ | §3 逐文件台账 + `docs/magpie-baseline.json` |
| 我们本地改了什么？升级时不能丢的是什么？ | §3.3 每个 B 类文件的「保留 / 去掉 / 新增」清单 |
| 上游改了，我要不要跟？怎么跟？ | §4 升级流程（按 A/B/C/D 四类分别处理） |

> **必须说清楚的一点**：本仓**核心调度器（lane 并发、RPM、200 错误体、冷却、SSE 首包）不是从 magpie 拷贝的代码**，而是我们自己写的实现，**行为契约对齐上游**。真正逐字节搬过来的只有 `steady` / `lastgood` / `filelock` 这类底层文件与进程锁微模块。早期文档把这两者混为一谈（"核心部分直接使用 magpie 代码"），本次已按代码事实拆开——**这个区分决定了升级动作完全不同**：逐字节的可以直接覆盖，语义同源的绝对不能整文件拷贝。

---

### 优先跟踪：Go 调度、多 Key 粘性与缓存

| 能力 | 本仓已实现 | 上游对照及同步边界 |
|---|---|---|
| 多 Key 调度 | 按并发槽选 Key，满时排队，唤醒再看可用候选；有输出后不跨 Key 重放 | `gateway/concurrency.go`、`routing.go`、`fallback.go`。优先检查排队、失败切换和首包语义，不移植计费/套餐决策。 |
| 会话粘性 | 显式会话 ID 优先；无 ID 时用稳定请求前缀生成会话指纹。按路由和会话对候选做 Rendezvous 哈希，同一候选集合下重启仍可选回原主 Key；区分主会话与子会话，旧会话优先等健康但忙的 Key，必要时短期切到备用 Key。 | `gateway/affinity.go`、`session_route.go`、`session_parent.go`。复核 [工具回合等原槽](https://github.com/yetone/magpie/commit/7bce3907e) 和 [单次 5xx 不立即换 Key](https://github.com/yetone/magpie/commit/f6c886471) 时，现有实现已有对应的有界等待与重试，不重复搬运。 [会话状态跨重启落盘](https://github.com/yetone/magpie/commit/a5b507b76) 与本仓稳定首选不同；备用绑定仍是内存态，不给 Lite 增加落盘。 |
| 缓存复用与验证 | 粘性把可复用前缀留给同一个上游 Key，提高命中机会；网关不缓存模型响应。Full 从上游真实 usage 读缓存 token，没上报不记为未命中。 | `gateway/claude_cache.go`、`cache_in_input.go`、`usage/usage.go`。 [Messages 输入可能已包含缓存](https://github.com/yetone/magpie/commit/4c044e498) 值得按适配文件与实测响应逐厂商核对，避免重复计数；统计口径修复不等于命中率提升。 |

以后先看上述 Go 路径的差异，再判断要不要移植。验收至少覆盖同会话多轮留在原 Key、并发会话分流、原 Key 忙或失败时的切换、缓存数据缺失与真实零值的区分。要验证命中率实际提升，用同模型、同前缀、同一上游的冷暖对照看上游返回值，不能只看网关选中了哪把 Key。

## 1. 四类关系（决定升级动作）

| 类别 | 定义 | 判定依据 | 规模 | 升级动作 |
|---|---|---|---:|---|
| **A · 逐字节** | 与上游对应文件内容完全一致（仅允许 module 路径改写） | `sha256` 相等 | 11 个文件 + 3 个手工维护 | **直接覆盖**，一条命令 |
| **B · 搬运后改造** | 以上游文件或局部函数为蓝本，按本项目约束改造 | 人工台账（§3.3） | 4 个文件 | **三路合并**，逐条看 delta |
| **C · 语义同源** | 独立实现，对照上游同名能力，或有意采用不同实现 | 代码注释 + 本文 §3.4 | 见表 | **读上游提交 → 改我们自己的实现**，禁止整文件拷贝 |
| **D · 明确不搬** | 上游存在、但我们永久拒绝 | 见 §3.5 | — | 只做「上游是否踩到我们已独立解决的坑」的观察 |

任何新代码若想引入上游内容，必须先落到 A/B/C 之一并登记到 `docs/magpie-baseline.json`，否则视为**来源不明代码**。

---

## 2. 上游变更频率（2026-11-21 历史样本）

镜像取 `yetone/magpie` 全量历史（`--filter=blob:none`，22 MiB）：

| 指标 | 数值 |
|---|---:|
| 提交总数 | 8,894 |
| 版本 tag 总数（`v0.1.*`） | 4,618 |
| **最近 7 天提交**（2026-11-14 → 11-21） | **721** |
| **最近 24 小时提交** | **65** |

按我们关心到的路径统计「最近 7 天改动次数」与「最后一次改动」：

| 上游路径 | 7 天改动 | 最后改动 | 我们的关系 |
|---|---:|---|---|
| `internal/steady` | **0** | 2026-11-05 | A 类 |
| `internal/lastgood` | **0** | 2026-10-15 | A 类 |
| `internal/filelock` | **0** | 2026-10-20 | A 类 |
| `internal/netguard` | **0** | 2026-11-08 | B 类 |
| `internal/applog` | **0** | 2026-11-10 | B 类 |
| `internal/gateway/sse.go` | **0** | 2026-11-05 | C 类（peek） |
| `internal/gateway/rpm.go` | **0** | 2026-11-03 | C 类（rpm） |
| `internal/gateway/readonly.go` | 2 | 2026-11-21 | B 类 |
| `internal/gateway/concurrency.go` | 2 | 2026-11-17 | C 类（lanes） |
| `internal/backup` | 2 | 2026-11-17 | C 类（crypto，无跟随义务） |
| `internal/gateway/trace.go` | 7 | 2026-11-20 | C 类（trace） |
| `internal/netproxy` | 7 | 2026-11-19 | **D 类，拒绝搬运** |
| `internal/gateway/fallback.go` | 10 | 2026-11-21 | C 类（errorbody/cooldown） |
| `internal/gateway/routing.go` | 15 | 2026-11-21 | C 类（errorbody/cooldown） |
| `internal/usage` | 21 | 2026-11-21 | C 类（usage） |
| `internal/gateway/gateway.go` | **59** | 2026-11-21 | **D 类，禁止搬运** |

结论与 2026-11-08 的审计一致，只是数据更新了：**在该样本中底层包变化远少于网关主文件**。它们并不永久冻结；本轮正有 `steady`、`lastgood`、`filelock` 的相关改动。所以「A/B 类可以跟、C 类只读提交、D 类永不碰」不是保守，是数据支持的。

---

## 3. 逐文件台账

### 3.1 A 类：逐字节副本（自动同步）

以下 11 个文件与上游对应内容一致（`lastgood.go` 仅改写模块 import），升级时可按白名单同步：

| 本仓路径 | 上游路径 | 行数 |
|---|---|---:|
| `internal/steady/steady.go` | `internal/steady/steady.go` | 236 |
| `internal/steady/steady_test.go` | 同 | 68 |
| `internal/steady/write_test.go` | 同 | 139 |
| `internal/steady/steady_windows_test.go` | 同 | 79 |
| `internal/lastgood/lastgood.go` | `internal/lastgood/lastgood.go` | 333 |
| `internal/lastgood/lastgood_test.go` | 同 | 242 |
| `internal/lastgood/edited_test.go` | 同 | 40 |
| `internal/filelock/filelock.go` | `internal/filelock/filelock.go` | 112 |
| `internal/filelock/lock_unix.go` | 同 | 22 |
| `internal/filelock/lock_windows.go` | 同 | 23 |
| `internal/filelock/filelock_test.go` | 同 | 153 |

**唯一例外**：`internal/lastgood/lastgood.go` 与上游差 **1 行**——import 路径 `github.com/yetone/magpie/internal/steady` 改成本仓路径。工具会自动做这个改写（`rewrite_module: true`）。

### 3.2 A 类里 3 个手工维护的文件

`internal/{steady,lastgood,filelock}/main_test.go` 与上游不同：上游用 `internal/testenv.Main(m)` 把 `HOME` 指向临时目录，本项目所有测试都已用 `t.TempDir()`，因此改成 `os.Exit(m.Run())`。

- 升级时**不需要**跟这 3 个文件，除非上游给 `TestMain` 加了实际逻辑（例如新增全局清理）。
- 它们**不纳入自动覆盖**，避免把 `testenv` 依赖带进来。

### 3.3 B 类：搬运后本地改造（三路合并）

#### `internal/obs/applog.go` ← `internal/applog/applog.go`（234 行 → 176 行）

| 保留（升级要跟） | 去掉 | 新增 |
|---|---|---|
| `secrets` 脱敏规则表（与上游逐条一致，仅把 `lazyre.RE` 换成标准库 `regexp`）<br>`Scrub()` 的替换逻辑<br>5 MiB 双文件轮转（`app.log` → `app.old.log`，移动失败则清空）<br>`Write` 前脱敏 | `Path()` / `Current()`（依赖上游 `appdir`，本仓有自己的目录策略）<br>`Start()` / `Stop()`（上游 GUI 生命周期）<br>`quiet` writer<br>`open()`（并入 `InitAppLog`） | `ScrubWriter` / `ScrubString` 导出<br>`InitAppLog(role, logDir, version)`：`full` 落盘 + `debug.SetCrashOutput`；`lite` 仅挂 `stderr`（零落盘） |

**合并规则**：上游改动落在「脱敏规则表 / 轮转逻辑」→ 必须合并（安全相关）；落在 `Start/Stop/Path/quiet` → 忽略。

#### `internal/netguard/netguard.go` ← `internal/netguard/netguard.go`(124) + `internal/gateway/image_fetch_guard.go`(365)（→ 277 行）

| 保留（升级要跟） | 去掉 | 新增（本项目） |
|---|---|---|
| `Public()`：回环 / RFC1918 / `fc00::/7` / 链路本地 / CGNAT / Fake-IP / 文档段 判定<br>云元数据地址（`169.254.169.254`、`fd00:ec2::254`、`100.100.100.200`）<br>特殊网段表 `specialNets` | `LoonPaired` / `FakePaired`（按 DNS 应答配对判定代理软件 Fake-IP）<br>`vendorClient` / `PublicClient` / `guardedClient`（上游供应商专用 client）<br>`publicTransport`（上游 fetch 守卫，本仓有自己的 transport） | `isAlwaysBlocked()`：即使 `allowPrivate=true` 也永不拨号（元数据 + 链路本地 + 组播 + 未指定）<br>`NewPinnedDialContext()`：解析一次、只拨公网地址，防 DNS Rebinding<br>`happyEyeballsDial()`：IPv6 300ms 黑洞回退（替代上游 `netproxy`） |

**合并规则**：上游新增/修改**地址段**（新的保留段、新的云元数据地址）→ 必须合并进 `specialNets` / `IsMetadataIP`；上游 `image_fetch_guard` 的供应商白名单 → 忽略。

#### `internal/router/readonly.go` ← `internal/gateway/readonly.go`（118 行 → 210 行）

| 保留（升级要跟） | 改造 |
|---|---|
| `routeMux` 思想：注册路由时记录 pattern，未登记路由在测试里直接报错<br>只读守卫：`lite` 模式下拒绝白名单外的写请求，返回结构化 403 | `routeMux` → 导出的 `RouteMux`（`ServeMux` 包装）<br>新增 `Patterns()` / `Validate()` / `ValidateRegisteredRoutes()`<br>`ReadOnlyGuard(role types.Role, next)` 取本仓 `types.Role`<br>白名单 `AllowedLiteRoutes` / `FullOnlyRoutes` 由本仓路由表决定（上游是 `v1/magpie/*` 那套） |

**合并规则**：白名单**永远以本仓为准**；上游 `readonly.go` 的改动只在「守卫机制本身有缺陷」时才值得看。

#### `shared/admin/js/pages/overview.js` ← `internal/gui/assets/pasteread.js`（局部）

供应商粘贴导入中的 `parseCurl` 继承了上游 `curlOf` 的 shell 分词和参数抽取逻辑。本仓由 `b28ed5c` 引入，`00c155e` 拆分页面时迁移到现在的位置；协议、端点、凭据与模型识别已按本仓需求改造。对照对应函数，不覆盖整页，也不自动引入上游桌面导入流程。

### 3.4 C 类：语义同源（只读上游提交，改我们自己的实现）

这些模块不作为上游副本维护；它们参考部分行为，或者刻意使用本仓替代实现。升级时**禁止**整文件拷贝（既违反铁律，也会把上游的桌面端假设带进来），只允许「读提交说明 → 判断是否适用于我们的场景 → 改我们的实现 → 补测试」。

| 本仓模块 | 行数 | 上游锚点 | 同源的部分 | 尚未对齐的部分 |
|---|---:|---|---|---|
| `internal/scheduler/lanes.go` | — | `gateway/concurrency.go` | 单节点共享有界队列，按到达顺序把空位给最早的兼容请求，也可接手其他来源的空位。 | 本仓队列深度由 `maxLaneQueueDepth`（当前 32）限制；队列满或超时返回 429 与 Retry-After。行为以[路由契约](ADMIN_UI_BACKEND_CONTRACT.md#路由选项)为准，不移植上游整套排队器。 |
| `internal/scheduler/rpm.go` | — | `gateway/rpm.go` | 滑动窗口 RPM，短时等待额度，超出预算返回 429 与 `Retry-After`。本仓 OCR 等待期间释放上游并发槽，本地 429 只计节点请求失败。 | 上游对通用请求也应用 RPM 排队 |
| `internal/scheduler/auth_rest.go` | — | `gateway/routing.go` `concurrentLimitWords`、`fallback.go` `scopeWords`（723028d85） | 并发超限按限流、缺权限范围不暂停；API Key 认证失败从 1 分钟起翻倍到上限（[#10949](https://github.com/yetone/magpie/commit/e4807b693)） | 没有按供应商的上限覆盖 |
| `internal/scheduler/errorbody.go` | 142 | `routing.go` `carriedStatus`、`fallback.go` `namedStatus`/`namedStatusOf` | HTTP 200 里裹错误体 → 按错误处理并换 key；命名状态码取自错误对象的数字 `code`/`status` | SSE 判定见 `stream_completion.go` |
| `internal/scheduler/reasoning.go` | — | [`decide.go` `withFixedEffort`](https://github.com/yetone/magpie/blob/d953890edf50550279d4305e5bce406d9514fb04/internal/gateway/decide.go#L1043)、[`classify.go` `classifyEffort`](https://github.com/yetone/magpie/blob/d953890edf50550279d4305e5bce406d9514fb04/internal/gateway/classify.go#L657) | 根据模型支持的能力与接口方言写入思考档位。厂商兼容开关由相应适配规则显式配置 | 对方分类器的最低档与参数被拒后的同模型重试 |
| `internal/scheduler/cooldown.go` | 555 | `gateway/routing.go` | `forbiddenAlike`：两把 key 同一客户端错误不误封（约 30 行思想） | 上游按状态码/retry-after/供应商窗口的细分冷却 |
| `internal/scheduler/peek.go`、`stream_completion.go`、`stream_reply.go` | — | `gateway/sse.go`、`fallback.go` `watch`/`keepQuiet`（[v0.1.5394](https://github.com/yetone/magpie/releases/tag/v0.1.5394)） | 首包预读、跨尝试 SSE 保活、输出前切换与输出后失败记录。超时语义见[路由契约](ADMIN_UI_BACKEND_CONTRACT.md#路由选项) | 更细的供应商专用事件解析 |
| `internal/upstream/vertex_request.go`、`vertex_models.go` | — | `provider/vertex.go`、`gateway/codeassist.go` `codeAssistInner`、`gateway/vertex.go`（0de610722） | 地址拼接、API Key 签项目地址、内置模型名单、请求修复与转换、思考参数 | Claude 与第三方模型、models.dev 自动补新模型、文本里写出的工具调用找回、gcloud 凭据与服务账号模拟、自定义 API 中转地址 |
| `internal/obs/trace.go` | 72 | `gateway/trace.go`（1,206） | 最近 60 条 `Tries` 环形回放的思想 | 上游 trace 含更完整的成本/缓存字段 |
| `internal/obs/usage.go` | 1,245 | `usage/usage.go`（1,322） | `usage.jsonl` 单句柄追加账本 + `today/7d/30d` 聚合 | 上游的 speed/advisor 等新指标 |
| `internal/crypto/crypto.go` | 254 | `backup/backup.go` + `backup/data.go` | PBKDF2-SHA256 + AES-256-GCM 信封**算法** | **格式不兼容**：我们是 `llmproxy-encrypted`，上游是 `magpie-data`/`magpie-backup`；另有 1 代 Fernet 兼容。**无跟随义务** |
| `internal/upstream/transport.go` | 114 | `internal/netproxy` | —（反向：这是对上游的**替代**） | 上游 `netproxy` 被明确拒绝（见 §3.5） |
| `shared/admin/js/pages/models.js` | — | [`provider/list_change.go`](https://github.com/yetone/magpie/commit/41b928a6d67ad77091d3d7319deeb69975714a7a) | Hub 和 Full 重拉模型时提示本会话同一供应商的新增、移除或未变；不更改已选模型 | 不跨会话保存上一次拉取结果。Hub 不执行推理测试 |
| `internal/adapters/gemini.go` | — | `gateway/gemini_schema.go` | 参考 Schema 清洗思路，使用本地兼容规则 | 不引入上游把任意工具参数编码成 JSON 文本后再解码的协议改写 |
| `internal/admin/auth_web.go`、`internal/auth/auth.go` | — | `gui/web.go` | Full 会话、Cookie/Bearer 双入口参考；角色和口令链路独立 | 不跟进桌面通行密钥和桌面代理会话 |

### 3.5 D 类：明确不搬运

| 上游路径 | 原因 |
|---|---|
| `internal/gateway/{gateway,fallback,routing,ir,chat,anthropic,claude_subscription}.go` | 1.7 万行巨型文件，一周 59~160 次改动，充斥订阅逆向与厂商特例硬编码 |
| `internal/netproxy` | 自定义 HTTP/2 Ping 曾引发 `GOAWAY too_many_pings` 断流；用 Go 标准库 `net.Dialer{FallbackDelay: 300ms}` + `netguard` Pinning 替代 |
| `internal/redact` | 捆绑本地 NER 模型，一周多次调词表；改用确定性正则/Header 脱敏 |
| `internal/access`、`internal/gui`、`internal/provider` | 桌面端 / 订阅账号体系，本项目无对应概念 |
| `internal/filememo` | 历史上曾引入，现已删除；不重新纳入同步（§7） |

> 注意 D 类不等于「不看」。对 `routing.go` / `fallback.go` 的观察是 C 类的输入源——`carriedStatus`、`forbiddenAlike`、`laneMate` 都是这样发现的。

---

### 3.6 仅观察：UI 与预设

- **UI**：本仓字体、密度和视觉取值参考 `internal/gui/assets/app.css`；样式按浏览器控制台实现。字体是已确认的设计规范，上游变更只提示，不自动覆盖。
- **预设**：可用专用脚本按需转换上游数据（§5.1），不导入供应商 Go 适配代码。历史上手工适配过 Ark、Alibaba、Qianfan 等部分模型与区域数据；自动导入项另由 `source` 字段追溯，不是整库同步。

## 4. 升级流程

### 4.1 从正式版本发现到 Go 专项审查

在含已审核基线的独立工作树演练，不覆盖开发中的改动。先发现正式 release，再把 tag 解析为本轮唯一目标；后续即使主干、tag 或 latest 更新也不换目标。

```bash
set -eu
TAG=$(gh api repos/yetone/magpie/releases/latest --jq .tag_name)
REPORT=$(mktemp)
rc=0; node scripts/magpie-sync.mjs check --ref "$TAG" --json >"$REPORT" || rc=$?
[ "$rc" -le 1 ] || exit "$rc"  # 1 = 有 A 类差异待审；2 = 检查失败
TARGET=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).ref)' "$REPORT")
U="$HOME/.cache/llmproxy2/magpie.git"
FROM=$(node -p 'require("./docs/magpie-baseline.json").go_review.reviewed_through')
node scripts/magpie-sync.mjs review-go --ref "$TARGET" --offline
git -C "$U" log --oneline "$FROM..$TARGET"  # 补看未命中路径的提交，不能只看关键词
node scripts/magpie-sync.mjs apply --ref "$TARGET" --offline --dry-run
```

- `check` 的退出码只描述 A 类，不能代替 B/C 审查。Go 专项按路由/排队、多 Key 粘性（含增量 Responses 的前序响应归属）、上游 prompt cache 三组路径收集完整 SHA，组内外分别计数，同一提交不重复算。命中先读 diff、上下游入口和测试；没有用户场景对应就跳过，不复制上游网关。
- **两个基线分开管**：`reference_commit` 锁定 A 类副本字节；`go_review.reviewed_through` 只表示人工筛查过的 Go 范围，**不表示功能已实现**。未移植项以完整提交或来源、验收条件记入[Go 功能待办](MAGPIE_GO_BACKLOG.md)；机器清单的 `pending` 额外提醒跨版本的计量风险，不是完整待办。不能用 A 没差异或执行 `rebaseline` 自动结清 C。
- 固定回放：`node scripts/magpie-sync.mjs review-go --from v0.1.6068 --ref 71f98b5815e12ae4aec03bebd38c636b7d240690 --offline`。6068 → 6084 共 21 笔，1 笔命中多 Key 路径，但 `7beadb5cd` 绑定的是 Claude Code 的本地帐号目录，和本仓 Key 调度无关；其余 20 笔通读变更清单，未发现应移植的路由或 prompt-cache 行为。11 个自动副本没有变化，保留 6068 的 A 基线。正例：旧提交 `4c044e498` 的父提交到本身，命中 prompt-cache 1/1；它是计量口径修正，不是提升命中率的补丁。
- Go 行为回归：`go test -race ./internal/scheduler ./internal/obs`。核对同会话/多 Key、满队列/取消、输出后不重放、缓存未知与零值等用例。真实命中率另用相同模型、来源、Key 和请求前缀冷暖对照；夹具只能证明选路和计数契约。

### 4.2 A 类：直接覆盖

```bash
node scripts/magpie-sync.mjs apply --ref "$TARGET" --dry-run
node scripts/magpie-sync.mjs apply --ref "$TARGET"    # 只写已登记的 A 类
go test ./internal/steady/ ./internal/lastgood/ ./internal/filelock/
```

规则：

- 本地文件既不匹配基线，也不匹配目标 → **整批停止并要求人工确认**（`--force` 才覆盖）。这是为了不冲掉本地修补。
- A 类目录有未登记文件时，整批预演和写入都停止，即使加 --force。审查新依赖、测试与用途；接受的新 A 文件先登记路径，尚未存在的本地文件以空字符串为旧哈希。所有写操作只接受审查过的完整 SHA，拒绝 tag、分支、缩写。
- A 类一旦出现「本地改动」，正确做法不是每次 `--force`，而是**把它降级成 B 类**（登记到 `magpie-baseline.json` 的 `adapted`，写清 delta），否则下次升级还会打架。

### 4.3 B 类：三路合并

以 `internal/obs/applog.go` 为例：

```bash
U=~/.cache/llmproxy2/magpie.git
git -C "$U" log --oneline <当前基线>..<已选提交> -- internal/applog/applog.go
git -C "$U" show <sha> -- internal/applog/applog.go                     # 逐条看
```

判定表（每个 B 类文件在 §3.3 都有对应清单）：

| 上游改动位置 | 动作 |
|---|---|
| 「保留」列里的逻辑（脱敏表、地址段、守卫机制） | 判断是否影响本仓角色与入口；兼容的修复择优移植，跑该包测试 |
| 「去掉」列里的逻辑（`Start/Stop`、供应商 client、白名单条目） | 忽略 |
| 新增的第三方依赖或桌面端概念 | 忽略，并确认没有耦合进「保留」逻辑 |

合并后更新映射的保留/舍弃说明；B 类不按 A 类哈希锁定。

### 4.4 C 类：语义对齐

1. `check` 列出上游提交 → **先读提交说明、再核对实际 diff 与本地入口**（上游 commit message 写得非常具体，例如 `gateway: a usage cap holds with sessions in parallel`）。
2. 判断是否命中我们的使用场景（本仓是**同构透传 + 声明式适配**，不做订阅逆向，绝大多数提交与我们无关）。
3. 命中则在自己的实现里加行为，**并在代码注释里写清上游出处**（文件名 + 函数名，优先用固定 SHA + 函数名）。
4. 必须先写能挂的测试（本仓惯例：先让测试红，再改实现）。
5. 不命中就在本次同步记录里写一句「已读，不适用」，避免下次重复阅读。

### 4.5 收尾

```bash
# 先完成受影响包测试，记录 B/C 类已采纳、已覆盖或暂缓的结论。
node scripts/magpie-sync.mjs rebaseline --ref <审核过的完整提交>
node scripts/magpie-sync.mjs check --ref <同一提交> --offline
node --test scripts/magpie-sync.test.mjs
```

`rebaseline` 只有在 A 类与目标内容一致、且没有未登记的包内文件时才写 JSON。与本手册的核对记录一起维护；暂缓事项保留上游提交号，不误记为已合并。

---

### 隔离回滚

把已验证的同步内容（含清单、测试与生成物）放在单独的本地提交，记录同步前的树哈希。需要撤销时在隔离工作树中 `git revert --no-edit <本仓同步提交>`，不对脏工作树执行 reset、restore 或强制覆盖。如果其后还有别的业务改动，复查还原范围，不能要求整棵树相同。

2026-12-10 用真实 4624 → 6068 的白名单文件在临时 Git 仓库重放：初检 5 个文件有变化、1 个新测试未登记；预检拒写且树干净。审核并登记后预演与实际同为 6 个，三个底层包 `go test -race -count=1` 通过，重新钉住后 `check` 返回 0。对该本地同步提交执行 revert 后，树哈希和同步前完全相同、清单回到 4624。没有改动工作中的仓库和线上部署。

## 5. 工具与数据

| 文件 | 作用 |
|---|---|
| `docs/magpie-baseline.json` | **唯一事实源**：基线 commit/tag、A/B/C 映射、每个 A 类文件的 `sha256`、仅观察路径 |
| `scripts/magpie-sync.mjs` | `check` / `review-go` / `apply` / `rebaseline` / `baseline` 五个命令，零依赖，首次运行会在 `~/.cache/llmproxy2/magpie.git` 建一个 bare 局部克隆（约 22 MiB，6 秒） |
| `npm run magpie:check` | 等价于 `node scripts/magpie-sync.mjs check` |
| `scripts/magpie-presets.mjs` | **预设表转换器**（与代码同步是两件事）：`check` 报告上游品牌缺口与端点漂移，`import --only=<ids>` / `--all` 把上游 `PresetDef` 表转成本仓 `shared/presets/*.json` + `internal/provider/presets_imported_generated.go` |
| `npm run magpie:presets:check` | 等价于 `node scripts/magpie-presets.mjs check` |

工具行为约定：

- **只读上游，不写上游**；`apply` 只写已登记的 A 类源码；`rebaseline` 只写清单。
- `check` 的比较基准是**文件内容哈希**，不是行数或 diff——所以它可以证明「逐字节一致」这件事，而不是靠人眼看。
- 上游历史用 `--filter=blob:none` 克隆：全量提交（8,894 个）都在，但只有被 `show` 到的文件才下载内容。

### 5.1 预设表（Provider Presets）怎么同步

上游 `internal/provider/presets.go` 里有一张 `var presets = []PresetDef{...}` 表（2026-11-23 核对：63 条），字段与我们 `internal/provider/presets.go` 的 `PresetDef` 几乎同构（`Chat/Anthropic/Responses/Website/KeysURL/NoList/KeyPlans/Regions/Models`）。因此只参考适配需要的数据，不移植供应商的业务逻辑。**适配文件是本仓的接入依据；不引入计费、套餐或商业额度逻辑。** 厂商现有产品名或端点可作为兼容标识，不代表项目支持其套餐。

```bash
node scripts/magpie-presets.mjs check                      # 缺口 + 端点漂移报告（只读）
node scripts/magpie-presets.mjs import --magpie <固定版本的上游检出目录> --only=<品牌ID> --dry-run
# 只核对端点、区域、模型和协议；把需要的适配数据写入适配文件。不直接导入套餐相关字段。
```

- **能转的**：id / name / 端点（Chat→`base_url`、Anthropic→`anthropic_base_url`）/ 官网 / note / 模型清单 / Regions / NoList。旧转换器可能还会输出 `KeyPlans`，只作比对，不用作本仓功能。转换后的候选 `shared/presets/<id>.json` 带 `source: {repo, preset_id, commit}` 便于回溯。
- **转不了的**：**协议改写**。上游把每家厂商的改写写在 `internal/provider/<vendor>.go` 的 Go 代码里，预设表里没有任何描述。所以导入的预设 `adapter_rules` 一律为 `{}`：端点是正确的，行为不等价，需要在本仓 `adapter_rules` 里补规则。
- **不能导的**：`Decide`-only 的 decision API（magpie 内部路由专用）、函数动态生成 region 的（bedrock / qwencloud / bedrock-mantle，需手工建）、endpoint 由用户自填的（Azure 类）。
- **版本号**：首次导入 `1.0.0`；再次导入时若上游端点未变则跳过，变了则 patch +1 并刷新 `updated_at`（`--force` 则直接覆盖上游值）。
- 导入后必须跑 `node shared/presets/build-catalog.mjs && go test ./internal/provider/`：`TestCatalog_PresetAdapterVersions` 强制 Go 目录与适配文件版本一致。

---

### 5.2 本轮筛选（v0.1.4624 → v0.1.6068）

| 上游改动 | 本仓结论 |
|---|---|
| [文件锁二次超时](https://github.com/yetone/magpie/commit/174b4ae19)、[批量清理临时文件](https://github.com/yetone/magpie/commit/2614cb5e4)、[手工编辑恢复助手](https://github.com/yetone/magpie/commit/bcb136c9e) | 同步三个底层包；加密配置不走明文恢复助手。 |
| [重拉模型差异提示](https://github.com/yetone/magpie/commit/41b928a6d67ad77091d3d7319deeb69975714a7a) | 独立移植到 Hub / Full 模型选择器；首次只报总数，失败不替换上次成功基线。 |
| cURL 粘贴、地址守卫、日志、只读路由 | cURL 函数未变；上游 OpenCode JSON 导入和 MCP JSONC 修复是其他入口。其余相关差异属于桌面生命周期、专用代理或上游专用路由，不覆盖本地实现。 |
| 预设 | 不从 Magpie 移植套餐相关清单；现有适配文件、模型、路由、端点和凭据不变。 |
| 字体、Gemini 工具适配、Web 登录 | 保留已确认的字体。上游 Gemini 变更依赖请求与响应的配套工具参数编解码，不能直接替换本仓 Schema 清洗。Full 已按安全请求设置 Secure Cookie；上游新增桌面通行密钥和桥接功能不引入。 |

### 5.3 定向筛选（v0.1.6084 → v0.1.7949，提交 723028d85）

只按标题筛了网关改动，细读了与 API Key 中转有关的几条。**没有逐条审完命中路径，`go_review.reviewed_through` 不前移。**

| 上游改动 | 本仓结论 |
|---|---|
| [并发超限的 403](https://github.com/yetone/magpie/commit/bc3482a99)、[缺权限范围](https://github.com/yetone/magpie/commit/07fdb7e48)、[401 逐次加长](https://github.com/yetone/magpie/commit/e4807b693) | 已移植（`auth_rest.go`） |
| [日志去控制字符](https://github.com/yetone/magpie/commit/fc461f708)、[后台协程单独兜住崩溃](https://github.com/yetone/magpie/commit/63bd33b3f) | 已移植 |
| [整段回复上限](https://github.com/yetone/magpie/commit/bd2bc04f6)、[单个事件上限](https://github.com/yetone/magpie/commit/b61e46fde)、[own_ms](https://github.com/yetone/magpie/commit/2c38d3a92) | 本仓已有对应实现 |
| [Google 用 400 拒绝无效 Key](https://github.com/yetone/magpie/commit/b92dbdc17)、[`response.reasoning.delta`](https://github.com/yetone/magpie/commit/db5227c77) | 暂缓：用到 Google 原生 Key 或该事件名时再补 |
| [冷却结束先放一个请求试探](https://github.com/yetone/magpie/commit/78fedaea2)、[大请求不共用 HTTP/2 连接](https://github.com/yetone/magpie/commit/0746b65a4) | 观察：现网没有对应现象 |
| `internal/steady` 两处改动 | 只影响 Windows，本轮不同步 |

## 6. 铁律与开源合规

1. **不动态依赖**：`go.mod` 里不出现 `yetone/magpie`。白名单模块一次性静态考入本仓，由本仓测试锁定。
2. **D 类永不搬运**；C 类永不整文件拷贝（只对齐行为）。
3. **任何复用都要可追溯**：A/B 类必须出现在 `docs/magpie-baseline.json`；C 类必须在代码注释里写上游文件 + 函数名。
4. **许可证**：`THIRD_PARTY_NOTICES` 保留 `Copyright (c) 2026 yetone` 与 MIT 全文。A 类文件**不额外加文件头**（保持逐字节一致，便于 `apply` 与 diff 证明），provenance 统一记录在本文 + `THIRD_PARTY_NOTICES`；B/C 类标注代码出处。新构建的 Full/Lite 二进制可用 `llmproxy --licenses` 查看内嵌声明；Hub/Full 管理 HTML 也随包携带同一声明。

---

## 7. 本次核对发现的文档偏差（已修正）

| 位置 | 旧说法 | 事实 |
|---|---|---|
| `MAGPIE_REUSE_MATRIX.md` §3.1 | 搬运了 `internal/filememo/`（317 行） | 曾引入，现已删除，不纳入同步 |
| 同上 | 精简提取了 `internal/access`（~250 行） | **本仓没有这个包**（常量时间 SHA256 比对为自研） |
| 同上 | `internal/upstream/sse.go` ← `gateway/sse.go` | **没有 sse.go**；SSE 语义在 `internal/scheduler/peek.go`（C 类） |
| 同上 | `internal/obs/usage.go` ~250 行 | 实际 1,245 行，独立实现，非搬运 |
| 同上 | `internal/crypto` ~100 行 | 实际 254 行，格式与上游不兼容 |
| 同上 | `internal/netguard` 458 行 | 实际 277 行（合并 image_fetch_guard 后又删了供应商逻辑） |
| `README.md` 文档索引 | "85 个包与 1 代 17 个模块的逐文件对照表" | 矩阵里没有 85 个包；实际台账见本文 §3（13 + 3 + 9） |
| `CLAUDE.md` 白名单 | 列了 `filememo` | 删除；改为指向本文与基线文件 |

> 经验教训：**「搬运矩阵」这类文档必须由可执行工具生成或校验**，否则半年后必然与代码脱节。这正是 `scripts/magpie-sync.mjs` 存在的原因。

---

## 8. 测试矩阵（改哪类跑哪些）

| 改动 | 必跑 |
|---|---|
| A 类覆盖 | `go test ./internal/steady/ ./internal/lastgood/ ./internal/filelock/` |
| B 类 applog | `go test ./internal/obs/` + `npm run verify:release`（G 系列含日志扫描） |
| B 类 netguard / transport | `go test ./internal/netguard/ ./internal/upstream/` |
| B 类 readonly | `go test ./internal/router/` |
| C 类 lanes / rpm / errorbody | `go test ./internal/scheduler/`（含 `-race`；并发用例必须开） |
| C 类 peek / usage / trace | `go test ./internal/scheduler/ ./internal/obs/` |
| 任意 A/B 类改动后 | `go test -race ./...`（发版前再加 `npm run verify:release`） |

---

## 9. 变更记录

| 日期 | 基线 | 动作 |
|---|---|---|
| 2026-11-08 | —（未记录 commit） | 首次静态迁入 steady / lastgood / filelock / netguard / applog 等模块 |
| 2026-11-21 | `18cfe278` (v0.1.4624) | 首次建立可核对基线：逐文件哈希验证 10 个文件逐字节一致；拆出 B/C/D 三类；新增本文与 `scripts/magpie-sync.mjs`；修正 8 处文档偏差 |
| 2026-11-21 | 同上 | 10 个 B/C 类文件的包注释补上「上游文件 + 函数名 + 本文小节」provenance，使 §6 第 3 条可从代码侧直接核对（A 类保持零注释以维持逐字节一致） |
| 2026-11-21 | 同上 | `lanes.go` 补齐 `laneMate`/`waitMate` 等价物：`WaitAcquireChoices` 在被唤醒时重走候选表（闭集 30 请求实测 1.815s → 121ms），并修掉唤醒时 `waiting` 只增不减的观测 bug；上游 633 行 `concurrency.go` 仍未经搬入——只对齐行为 |
| 2026-12-10 | `6a745479` (v0.1.6068) | 更新三个底层包，移植 Hub / Full 重拉模型差异提示；同步范围见 §5.2。 |
| 2026-12-29 | A 类基线不变 | 对照 v0.1.7949 移植错误分类、日志与协程保护；范围见 §5.3。 |

---

**相关文档**：[`MAGPIE_REUSE_MATRIX.md`](./MAGPIE_REUSE_MATRIX.md)（2026-11-08 的复用决策审计，历史背景）、[`SYSTEM_DESIGN_SPEC.md`](./SYSTEM_DESIGN_SPEC.md)（架构总览）、[`EXTERNAL_REFERENCES.md`](./EXTERNAL_REFERENCES.md)（外部链接与许可证）、[`THIRD_PARTY_NOTICES`](../THIRD_PARTY_NOTICES)（MIT 全文）。
