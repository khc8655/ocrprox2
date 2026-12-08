# 发版流程、静态构建与门禁规范 (Release Specification)

> **核心原则**：按完整版本差异选门禁，节点制品从同一候选提交构建、验证和发布。

---

## 一、 版本号与单一真源（Version SSOT）

1. **双轨版本号方案（Dual-Version Scheme）**：
   - **`version`（日期序号制）**：采用 `vYYYYMMDD-NN` 格式（如 `v20261114-01`）。用于 Git Tag、Go 二进制内嵌版本、发布归档以及三端握手诊断（`/healthz`、`POST /api/node/config`）；
   - **`semver`（语义化版本）**：采用标准 `MAJOR.MINOR.PATCH` 格式（如 `2.0.1`）。用于包管理器、生态版本对照与语义兼容性声明；
   - **原子同步更新铁律**：每次发版必须在同一 Git 提交中原子更新 [`version.json`](file:///Users/xk/Documents/llmproxy2/version.json) 与 [`CHANGELOG.md`](file:///Users/xk/Documents/llmproxy2/CHANGELOG.md)。`CHANGELOG.md` 顶层必须包含与 `version.json` 中 `version` 完全一致的条目标题，严禁版本号脱节或单边提交。
2. **唯一真源（Single Source of Truth）**：根目录 [`version.json`](file:///Users/xk/Documents/llmproxy2/version.json) 是全仓库唯一的版本定义源。
3. **自动注入点**：
   - **Go 二进制**：编译时通过 `-ldflags="-s -w -X main.version=$(jq -r .version version.json) -X main.commit=$(git rev-parse --short HEAD)"` 注入，支持 `llmproxy --version` 与 `/healthz` 读取；
   - **管理端 UI 与 EdgeOne Hub**：由 `npm run build:admin` 在构建时从 `version.json` 自动同步到构建产物。

---

## 二、 零 CGO 多架构静态编译规范

为确保在各类廉价 NAT VM（Alpine `musl`、老旧 Debian/Ubuntu `glibc`、x86_64 与 ARM64 架构）上实现**“单文件拷过去就能跑，零动态库依赖”**，构建脚本固定如下：

```bash
VERSION=$(jq -r .version version.json)
SEMVER=$(jq -r .semver version.json)
COMMIT=$(git rev-parse --short HEAD 2>/dev/null || echo "dev")
LDFLAGS="-s -w -X main.version=${VERSION} -X main.AppVersion=${SEMVER} -X main.commit=${COMMIT}"

# 1. Linux AMD64 (主流 x86_64 NAT VM / 标准云主机)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="${LDFLAGS}" -o dist/llmproxy-linux-amd64 ./cmd/llmproxy

# 2. Linux ARM64 (Oracle ARM / 树莓派 / ARM NAT 小鸡)
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="${LDFLAGS}" -o dist/llmproxy-linux-arm64 ./cmd/llmproxy
```

### 制品基线指标（硬门禁）
- **动态链接检查**：`ldd dist/llmproxy-linux-amd64` 必须输出 `not a dynamic executable`（100% 静态链接）。
- **二进制体积**：去除符号表后单文件体积控制在 **12MB ~ 18MB** 以内（已内嵌 `shared/presets`、`shared/config`、`shared/admin` 静态控制台与 `THIRD_PARTY_NOTICES`）。
- **内存占用基线**：
  - `--role=lite` 启动空载 RSS **≤ 15MB**，常规并发代理下 RSS **≤ 30MB**；
  - `--role=full` 启动空载 RSS **≤ 22MB**。
- **容器镜像**：基于 `scratch`，仅含静态二进制 + CA + tzdata + passwd/group，体积 **≤ 20MB**（当前约 12.8MB）；必须支持 `linux/amd64` 与 `linux/arm64`；`docker run <image> --version` 必须退出码 0（镜像内二进制需 `COPY --chmod=0755`，Release 资产不带执行位）。

---

> 日常检查按 [`AGENTS.md`](../AGENTS.md) 第 2、3 节执行。

## 三、 六道自动化发版门禁（G1 ~ G6）

完整检查用 `npm run verify:release`。候选任务按差异传入 `--scope=ui|admin|full`，所选门禁任一失败即阻断发布。

| 门禁编号 | 门禁名称 | 自动化检查内容 |
|---|---|---|
| **G1** | **版本与许可证一致性** | 校验 `version.json` 字段、Go 版本字面量、CHANGELOG 版本条目和 Magpie MIT 许可证声明。 |
| **G2** | **确定性构建与零漂移** | 构建控制台并核对生成物。完整门禁另生成预设目录并检查 Go 静态编译。 |
| **G3** | **前后端与节点契约守卫** | 执行 T1 契约守卫：`T1.admin_ui_contract`、`T1.readonly_route_guard`（Magpie `routeMux` 只读路由守卫）、`T1.ui_layout_and_zero_inline_style`（极简 UI 体积与样式守卫）与 `T1.hub_export_guard`（EdgeOne 纯 Web Standard 与 AST 显式 `export function onRequest*` 守卫）。 |
| **G4** | **Profile 与 Schema 双向对齐** | 执行 `T1.settings_contract` 与 `T1.presets_integrity`，确保 `settings.schema.json`、`runtime-profiles.json`、Go 结构体与前端表单 100% 同步且无已废弃字段。 |
| **G5** | **全量测试与 Race 检测** | 1. 执行 `npm run test:hub`（EdgeOne 中枢单测）；<br>2. 执行 `go test -race ./...`（Go 全模块并发数据竞争检测）；<br>3. 执行 `npm run test:t3`（本地多进程黑盒 E2E 测试，含 **Lite 节点中枢调用次数严格为 1** 与 **全盘零落盘扫描**）。 |
| **G6** | **工作区洁净度与敏感信息扫描** | 1. 报告 Git 工作区状态，CI 核对跟踪的构建产物无漂移；<br>2. 扫描工作区严禁残留任何线上测试快照或报告文件（`before_config.json`, `after_config.json`, `before_nodes.json`, `after_nodes.json`, `matrix_results.json`, `live_hub_test_report.md`）；<br>3. 扫描全仓代码确保无硬编码真实 `sk-*`、未脱敏私钥文件或真实节点令牌（`stk_node_*`）。 |

---

## 四、 独立部署与节点发布

### 4.1 Hub

EdgeOne Makers 从 `main` 构建和部署 Hub。Hub 可单独更新静态控制台与边缘函数，共享控制台改动也可先让 Hub 生效。Full 与 Lite 从正式节点版本获取新二进制，Full 的控制台继续内嵌在单文件中。

### 4.2 节点候选版本

1. 同步 `version.json`、`CHANGELOG.md`、`cmd/llmproxy/main.go`，运行 `npm run build:presets && npm run build:admin`，提交并推送生成产物到 `main`。
2. 运行 `gh workflow run ci-release.yml --ref main`。验证任务读取 GitHub 最新正式 Release 的标签，使用该提交到候选提交的完整 Git 差异。同批候选混合多种改动时采用最高级别。日常 CI 另按本次推送或 PR 差异检查，节点全量门禁集中在候选验证任务。

| 差异范围 | 节点候选检查 |
|---|---|
| CSS、静态页面及对应生成物 | G1、G2 的前端构建和无漂移检查、G6。受影响的交互按 UI 规范点验 |
| 控制台页面 JS | 再跑 G3–G4 契约检查 |
| Go 逻辑、Hub API、控制台共用鉴权与传输代码、预设、共享配置和契约、构建发布脚本及未知文件 | 全量 G1–G6 |

版本声明、生成的 Hub 版本元数据和 Go 版本字面量随候选提交更新。它们的常规变更不提高级别。基线需要处于候选的历史中，确保完整 diff 可核对。用 `node scripts/release-plan.mjs <上一正式标签> <候选提交>` 预览判定结果。

3. 所选门禁通过后，CI 用已验证的内嵌资源构建 Linux amd64、arm64，核对架构、SHA256 和 Linux amd64 `--version`。验证报告与二进制一起上传为工作流产物。

### 4.3 发布已验证的产物

1. 用 `gh workflow run ci-release.yml --ref main -f verified_run=<成功的验证运行ID>` 发布。发布任务接受同仓 `main` 上成功的候选运行，核对来源、提交、发布基线、版本及二进制校验和。
2. 镜像直接使用已验证的两个二进制。CI 为候选提交创建正式标签和 GitHub Release，随后更新 GHCR 的 `latest`。验证阶段生成的二进制是发布阶段唯一的二进制来源。
3. 发布后下载两份 Linux 二进制和 `SHA256SUMS`，运行 `shasum -a 256 -c SHA256SUMS`。如果 Release 已发布而 `latest` 更新中断，用同一个验证 Run ID 重试即可继续推进镜像标签。
