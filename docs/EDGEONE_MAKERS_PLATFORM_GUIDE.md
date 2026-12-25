# 腾讯云 EdgeOne Makers 平台规范与运行时适配指南

> **文档目的**：沉淀腾讯云 EdgeOne Makers 官方文档的核心机制、运行时限制与本项目采纳的适配规范，避免后续开发或排障时重复查阅或踩坑。  
> **最后更新**：2026-11-14  
> **官方参考来源**：
> - Edge Functions：<https://makers.edgeone.link/document/edge-functions>
> - KV 存储：<https://makers.edgeone.link/document/kv-storage>
> - 日志分析：<https://makers.edgeone.link/document/log-analysis>
> - Agent 应用鉴权：<https://makers.edgeone.link/document/agents-authentication>

---

## 一、 Edge Functions 运行时红线与限制

Edge Functions 运行在 EdgeOne 全球 3200+ 边缘节点的 **V8 Isolate Serverless 环境**中，**不是完整的 Node.js 环境**。

### 1.1 运行时 API 支持边界

| 类别 | 支持情况 | 说明与本项目规范 |
|---|---|---|
| **Web Standard APIs** | ✅ 原生支持 | 支持 ES2023+、`Request`、`Response`、`Headers`、`Fetch`、`ReadableStream`、`TextEncoder`/`TextDecoder`、`Web Crypto API` (`crypto.getRandomValues` / `crypto.subtle`)、`Cache API` (`caches`)、`Cookies`。 |
| **Node.js 内置模块** | ❌ **不支持** | **严禁在 Edge Functions 及其依赖链中使用 `node:crypto`、`node:fs`、`node:path`、`node:url` 或全局 `Buffer`**。若代码中包含这些模块，边缘函数在平台部署编译阶段会失败，线上访问将静默返回 `404: NOT_FOUND`。 |
| **事件监听** | ❌ 不支持 `addEventListener` | 必须使用标准 Function Handlers 导出：`onRequest`、`onRequestGet`、`onRequestPost`、`onRequestPatch`、`onRequestPut`、`onRequestDelete`、`onRequestHead`、`onRequestOptions`。 |
| **路由 AST 扫描** | ⚠️ **必须显式导出** | 平台构建期静态扫描文件顶层的 `export [async] function onRequest*` 来注册路由；**严禁使用 `export * from '...'` 间接重导出**，否则平台会跳过该路由注册并在线上返回 `404`。 |
| **地理信息** | ✅ `context.request.eo` | 可读取客户端 GEO 信息与 EdgeOne 扩展字段。 |

### 1.2 硬性配额限制

| 指标 | 官方上限 | 对本项目的约束 |
|---|---|---|
| **单个函数代码包大小** | **5 MB** | 控制台是静态资产（`admin/index.html`），不占边缘脚本体积；构建只保留 1.5 MiB 的「异常内联」兜底，不是平台限制。 |
| **客户端请求 Body 大小** | **1 MB** | `/api/config` 与节点配置请求体控制在 1 MB 以内。 |
| **单次执行 CPU 时间片** | **200 ms**（不含 I/O 等待） | 投影计算、JSON 序列化、Hash 计算必须轻量，严禁高迭代 PBKDF2 等重 CPU 操作阻塞。 |
| **开发语言** | JavaScript (ES2023+) | 使用标准 ESM 导出。 |

> ⚠️ **边缘脚本的体积判据至今没有定论，不要拿一个数字当红线。**
>
> 已知事实：
>
> 1. 本仓库两次全站 545（`XX-Script-Debug: query bu_script_<id>.js failed: file too big`）分别出现在
>    边缘 JS 总量 131,897 与 131,808 字节，而 125,811 字节可正常服务。**但这是相关性，不是判据。**
> 2. **一代 `ocrprox` 在同一个平台（Makers，ProjectId `makers-ufcejvwptjx9`）上长期跑 648,051 字节
>    边缘 JS，其中单个 `admin.js` 就有 364,234 字节**，还同时承载 `/v1` 中转，从未出现这个错误。
> 3. 因此「单文件 ~128 KB」和「所有函数总字节」都不是解释一代的事实；真正的量纲可能是
>    **部署时打包输出的那一个脚本**（与源码总量非线性相关，取决于打包器怎么合并模块），
>    也可能**平台在这两个时间点之间调整过限制**（一代末次部署 2026-11-07，本仓库事故 2026-11-26）。
>
> 工程上的处置：
>
> - `npm run build:admin` 的 Gate 5 仍按 **125,811 字节**报警（当前实测 ~106 KB，余量 19 KB），
>   因为在这个数字以下从未出过事——**它是保守的报警线，不是平台上限**。
> - 结构上的真正解法是**不要往 `/edge-functions` 加东西**：能放控制台的放控制台（预设绑定）、
>   能放节点的放节点（`preset-status` 兜底），已经无人调用的端点直接删（2026-11-29 删掉
>   `test-key`/`verify-key`，边缘 124,313 → 105,393）。
> - 要给出定论，需要一次受控实验：把一代那 648 KB 原样重新部署，或往 `/edge-functions` 放一个
>   不被任何路由 import 的大文件看是否仍 545。在拿到结果前，不要再把「125 KB 是上限」写成结论。
>
### 1.3 文件路由与静态资源优先级

1. **静态资源优先**：**如果 Edge Functions 路由与静态资源路由冲突，客户端请求将优先被路由到静态资源。**
   - 本项目的 `outputDirectory` 是 `hub-static/`：构建脚本把 `index.html`、`admin/index.html`、`install.sh`、`deploy/install.sh` 放进去。目录里的所有文件都会公开发布，所以不要指向仓库根目录。`hub-static/index.html` 让访问 `/` 直接跳到 `/admin`。
2. **目录映射规则**：基于项目根目录 `/edge-functions` 生成路由（**大小写敏感**）：
   - `/edge-functions/index.js` → `/`
   - `/edge-functions/admin.js` → `/admin`
   - `/edge-functions/api/config.js` → `/api/config`
   - `/edge-functions/api/admin/nodes/[id].js` → `/api/admin/nodes/:id`（一级动态路径，`context.params.id`）
   - `/edge-functions/api/admin/nodes/[[default]].js` → 多级动态路径（如 `/api/admin/nodes/:id` 与 `/api/admin/nodes/:id/rotate`）
3. **函数目录自包含原则**：
   - 部署到 EdgeOne Makers 时，`/edge-functions/` 目录下的函数应保持自包含（不依赖外部目录中的 `node:*` 模块，构建产物由 `npm run build:admin` 自动同步至 `edge-functions/_lib/` 或内联打包）。

4. **`/edge-functions` 下任何导出 `onRequest*` 的文件都会成为公开路由**，包括 `_hub/` 里的镜像模块。
   构建脚本（`hideRoutes`）把镜像模块的入口改名为 `handleRoute`，只有 `api/` 下的桩导出 `onRequest*`，
   并经 `lib/guard.js` 把未捕获异常转成 503。

### 1.4 两代架构差异（为什么不该用体积给自己设限）

| | 一代 `ocrprox` | 二代 `llmproxy2` |
|---|---|---|
| `/edge-functions` 总 JS | **648,051 B**（跑得好好） | 105,393 B |
| 最大单文件 | `admin.js` **364,234 B**（控制台 HTML 全内联，用函数返回） | `_hub/lib/model-catalog.js` 12,679 B |
| 控制台交付方式 | 边缘函数返回 HTML | **静态资产**（`admin/index.html`，345 KB）＋ Full 二进制的内嵌页 |
| 代码组织 | 每个路由**自包含**：`v1/chat/completions.js` 自带 normalize/cooldowns，`admin.js` 一坨 364 KB，互不共享 | **共享 lib**：`edgeone-hub/lib/*` 被 14 个生成的路由桩共同 `import`，构建时镜像到 `edge-functions/_hub/` |
| 边缘是否跑推理 | **是**（`/v1/*` 中转 + 冷却 + 首字 peek） | 否（推理搬到 Go 节点，边缘只做配置面与管理 API） |
| 预设资产 | `lib/presets/index.js` 49 KB，仅少数路由引用 | 32 厂商预设编译进包（`generated-presets.js`），多个 handler 引用 |

结论：

1. **一代更大却没事，所以体积不是判据**。一代 648 KB 里 364 KB 是控制台 HTML（一次性、不参与路由合并），
   二代把控制台挪成静态资产后边缘只有 105 KB —— 如果体积是判据，二代根本不该出事。
2. **两代真正的差别是「代码怎么被合并」**：一代每个路由自包含（复制一份 normalize/cooldowns，路由间零共享），
   打包器不需要跨路由合并；二代所有 handler 共享 `edgeone-hub/lib/*`，打包器要做跨路由的模块合并。
   如果平台的判据是「打包输出的那一个脚本」，二代天然更容易撞上——**但这一点还没有被实验证实**。
3. **所以工程策略是「不往边缘加东西」，而不是「抠边缘的字节」**：能放控制台的放控制台，
   能放节点的放节点，没人调的端点直接删。这条策略在两种解释下都成立，因此不依赖判据的结论。
4. **不要为了一个未证实的上限牺牲代码质量**。2026-11-29 之前为了守 384 KiB，删注释、压 CSS，
   全是在给一个被一代证伪的数字让路。构建里只留 1.5 MiB 的「异常内联」兜底。

---

## 二、 KV 存储架构与一致性格局

### 2.1 核心特性与约束

- **适用范围**：**当前仅支持在 Edge Functions 中使用**（Cloud Functions 无法直接使用边缘 KV 全局变量）。
- **容量限制**：单账户 1 GB，最多 10 个命名空间；单 Key ≤ 512 B（仅支持数字、字母及下划线），单 Value ≤ 25 MB；`list()` 单次分页 `limit` 上限为 `256`。
- **最终一致性模型（关键！）**：
  - **写入（`put`）**：并行写入当前最近边缘节点与中心存储，写入完成后**同一边缘节点立即可读到最新值**。
  - **更新 / 删除（`put` / `delete`）**：当前节点立即生效；**其他边缘节点的旧缓存最长 60 秒内自然过期**（若跨节点需要强一致，官方建议使用 Blob 存储）。
  - **对本项目的影响**：
    - `POST /api/config` 的 CAS 乐观锁与 `POST /api/node/config` 的 ETag 304 机制能天然容忍 60s 最终一致性；
    - 节点吊销（`enabled: false`）在同节点立即返回 401，跨全球其他边缘节点最长在 60s 内全部同步生效。

### 2.2 绑定注入与 API 用法

- 在 Makers 控制台绑定命名空间时定义的「变量名」（本项目约定为 **`agent_kv`**），在运行时会作为**V8 全局变量**直接注入（如 `await agent_kv.get(...)`），而非只挂在 `context.env` 上。
- 本项目 [`edgeone-hub/lib/config.js`](file:///Users/xk/Documents/llmproxy2/edgeone-hub/lib/config.js) 的 `resolveKvBinding()` 按以下优先级探测：
  1. 显式传入的 `explicitKv`；
  2. `context` / `context.env` / `context.bindings` / `globalThis` 上的候选名（`agent_kv`, `KV`, `EDGE_KV`, `ocrproxy_kv`, `my_kv` 等）；
  3. V8 顶层全局作用域变量（`typeof agent_kv !== 'undefined'`）；
  4. Duck-typing 扫描（同时具备 `get` 和 `put` 方法的对象）。

---

## 三、 可观测性与日志分析限制

- 根据官方《日志分析》文档，控制台「日志分析」目前支持 **SSR**、**Cloud Functions**（`cloud-functions/`）和 **Agents**（`agents/`），**Edge Functions 来源（`edge-functions/` 文件夹）的日志目前仍在平台规划中**。
- **排障策略**：
  - 由于线上 Edge Functions 报错时控制台暂无函数日志回显，必须依赖：
    1. 本地全真测试（`npm run test:hub` + 纯 Web Standard 兼容静态扫描门禁）；
    2. `/health` 与 `/healthz` 接口直接返回 `kv_bound`、`role`、`timestamp` 等诊断状态；
    3. 严禁在 Edge Functions 中引入任何未捕获异常或 Node.js 专有 API。

---

## 四、 鉴权架构参考（Web Crypto 边缘中间件模式）

- 本项目 Hub 角色采用 `ADMIN_PASSWORD`（管理端 `Authorization: Bearer` 常量时间比对）+ `NODE_TOKEN`（`stk_node_<48hex>`，KV 仅存 `SHA-256` 哈希）。
- 按照官方《Agent 应用鉴权》文档，边缘 V8 环境下的加密/哈希/签名校验一律使用 **Web Crypto API**（`crypto.getRandomValues` / `crypto.subtle`）或零外部依赖的纯 JS 实现，不引入 `node:crypto` 或 `bcrypt` 等原生 C++/Node 模块。
