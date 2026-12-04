# 路由高并发审查与修复清单

- 审查对象：main `06bf88e`（v20261204-01，3.6.6）`internal/scheduler/`
- 对照：magpie `107d2dd3` `internal/gateway/concurrency.go`、`internal/provider/concurrency.go`
- 方法：只读代码，未压测。行号以 `06bf88e` 为准。
- 说明：管理台「高并发」写入 `batch` 策略（`shared/admin/js/pages/models.js:96`），`least_busy` 归入同一用途。

本文件只给问题、改法和验收用例，实现由落地 agent 完成。每项单独提交，带测试。

---

## P0 必修

### 1. batch 的空位判断查错了车道

**现状**
- `batch` 下候选的车道是 `KeyTag|model:<TargetModel>`（`scheduler.go:384`，`laneTag()`）。
- `candidateLoad` 用 `s.lanes.BusyCount(c.KeyTag)` 读负载（`scheduler.go:602`），查的是另一条不存在的车道，恒为 0；`candidateHasRoom` 因此恒为 true。
- `scheduler.go:1044`：`strategy == "batch" && s.candidateHasRoom(next)` 决定是否给本次尝试套首字超时（`fallbackWait = durFirstByte`）。

**后果**
兄弟 Key 全满时，慢的 OCR 仍会按首字超时被掐断 → 走到满的兄弟被 `TryAcquireOne` 跳过 → 整条请求失败；首字超时还会让这把 Key 进冷却，后续请求继续受影响。

**改法**
- `candidateLoad` 改用 `s.lanes.BusyCount(c.laneTag())`。
- `scheduler.go:489` 的 `LaneChoice{Tag: c.KeyTag, ...}` 一并改为 `c.laneTag()`，避免以后车道再变时同类问题。
- 检查其余 `ActiveCount(...KeyTag)` / `BusyCount(...KeyTag)` 调用（`high_conc.go` `orderLeastBusy`、`orderFast`），统一用 `laneTag()`。

**验收**
- batch，两把 Key 各 `max_concurrency=1`，假上游首字延迟大于首字超时，并发 4 个请求：全部成功；无首字超时，无冷却。
- 单测：batch 候选占满后 `candidateHasRoom` 返回 false。

---

## P1 建议改（对齐 magpie）

### 2. 排队要先来先到，不能插队，不要惊群

**现状**（`lanes.go`）
- 每次释放调用 `signalLocked()`，唤醒**所有**车道的**所有**等待者去抢。
- 新请求走 `TryAcquireFirst` / `TryAcquireOne`，只看 `busy < cap`，不看是否有人在排队，可直接拿走空位。
- 高峰时尾延迟拉长，个别请求可能一直抢不到，直到 300 秒等待耗尽。

**magpie 做法**
- 每条车道一个 FIFO 队列（`lane.queue`），释放时 `grant()` 把空位直接交给队首。
- `tryTake` / `free`：有人排队时新请求不得直取（`busy < limit && len(queue) == 0`）。
- 排队者可以转去另一条有空位的车道（`waitMate`），转之前先替它占好位置，原队列里的位置让出（`errMoved`）。

**改法**
- `laneState` 增加 FIFO 等待队列；释放时优先交给本车道队首。
- 所有「直取」入口在本车道有人排队时返回失败。
- 保留现有「等任一候选」的能力：排队者被唤醒后可在其他候选有空时转过去，但需先在对方车道入队检查（对方有人排队则不能抢）。

**验收**
- 单 Key `max_concurrency=1`，按顺序发 20 个请求：完成顺序与到达顺序一致。
- 释放一个空位只唤醒必要的等待者（可用计数器断言唤醒次数）。

### 3. 排队要有上限，超出快速返回 429

**现状**
排队人数不限，`laneQueueWait = 300s`，耗尽后返回 503。入库突发时会堆住大量连接与图片内存。

**magpie 做法**
供应商级 `QueueLimit`（最多排队数，0 不限）、`QueueWait`（最长等待秒，0 不限）。队列满立即拒绝（`errQueueFull`），等超时离队（`errQueueWait`）；两者都不算上游失败、不触发冷却，最终以 429 + `Retry-After` 返回调用方。

**改法**
- 路由或供应商增加「最多排队」「最长等待」两个设置，默认保持现状（不限 / 300 秒）。
- 队列满或等待超时：返回 429，带 `Retry-After`，错误信息写明「N 个并发已满，排队 M 个」或「已等待 X 秒」。
- 不对 Key 施加冷却。
- 管理台：放在路由弹框「高级」里（与 UI 规范一致，只在弹框高级区折叠）。

**验收**
- `max_concurrency=1`、最多排队 2：第 4 个并发请求立即 429 且带 `Retry-After`；该 Key 无冷却记录。

### 4. 等待中要感知冷却结束与 RPM 恢复

**现状**
- `claimOpening`（`high_conc.go`）在开始等待前就把冷却中的候选剔除；全部冷却时直接失败。
- 等待只由「有空位释放」唤醒；冷却结束、RPM 窗口回来都不会唤醒。
- RPM 在拿到并发位之后才查，不够就跳过（仅 OCR 额外等最多 5 秒）。

**magpie 做法**
- 冷却解除也发唤醒信号；等待者另外每 `laneRecheck = 5s` 复查一次，并按最早解除时间设定下次复查。
- 「能接单」= 并发有空**且** RPM 有余（`ready()`），选转移目标时两者一起判断。

**改法**
- 冷却解除（自然到期或手动解除）时调用车道唤醒。
- 等待循环加定时复查（建议 5 秒，或取最早冷却结束时间与 RPM 窗口恢复时间中较早者）。
- 全部候选冷却时，在「最长等待」内等最早的冷却结束，而不是立即失败；超出则 429 + `Retry-After`（沿用现有 `exhaustedQuota` 的语义）。
- 选候选时把 RPM 余量纳入「有空」判断，避免先占并发位再因 RPM 放弃。

**验收**
- 两把 Key，一把冷却 3 秒、另一把占满：请求在冷却结束后被冷却恢复的 Key 接走，而不是等占满的那把或失败。

---

## P2 顺手改

### 5. least_busy 走 Chat 时上限是软的

**现状**
- `LaneTracker.TryAcquire` 全满时仍返回最空的一把并占位（`lanes.go`）。
- `Dispatch` 非 batch 分支用 `s.lanes.Acquire`（`scheduler.go:1031`），不检查上限。
- 结果：老的 `least_busy` 路由会超过设定的并发数（类型注释也写着「软并发阈值」）。

**建议**
统一为 magpie 语义：硬上限，满了排队；排队不算失败，也不因没空位切到其他厂商的候选。若要保留软阈值，需在管理台明确写出，且与「高并发」区分。

### 6. 排序先拍快照

`orderLeastBusy` 的比较函数里每次加锁读实时计数（且把排队数算进负载），排序过程中数值会变，结果不稳定。改为排序前一次性读出各候选的 `busy`/`waiting`/`cap`，再排序。

---

## 已与 magpie 对齐（不需改）

- 满了时等「任一候选」，不是只等首选（`WaitAcquireChoices` ≈ `waitMate`）。
- 排序阶段先占位，突发时上限准确（`claimOpening` / `orderCandidates` 第 6 步）。
- 未真正发出的尝试会退回 RPM 名额（`onWire`）。

## 提交顺序建议

1. P0（独立、改动小，可先发版）
2. P1-2 FIFO 队列
3. P1-3 排队上限 + 429
4. P1-4 冷却/RPM 唤醒
5. P2
