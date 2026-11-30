# 当前运行能力与降级

当前支持 DSH Web `0.2.2-rc.1`、`0.2.2-rc.5`，Node 最低 `24.9.0`。仓库 SDK 锁定 Web `rc.1`，当前完整检查使用 Node `24.22.1`。隔离 Web `rc.5` 及 macOS Desktop `rc.5` 原生 Host 分别在 Node `24.22.1` 和 Desktop 内置 `24.21.0` 上运行。当前提交的核心与适配测试结果可通过 `npm run check` 复验，宿主相关测试会报告本机跳过项。下表包含既有 files 与 Full Access 的分阶段验证记录。独立探针用确定性模型验证宿主契约，真实模型试用与个人验收状态见 [README](../README.md)。

| 能力 | 当前结果 | 产品行为与证据 |
| --- | --- | --- |
| 安装、启动、原生会话导航 | 已验证 | 官方插件安装；单独 Web profile；实际 tgz 全新安装、停机卸载/重装保留数据。独立 UI 多轮通过 |
| 准备新的任务会话 | 已验证 | 预分配 Session ID、持久创建意图；丢回执后只核对同一个会话。`probe:run` |
| 关联已有普通会话 | 已验证 API 与 UI | 双授权、有效目录检查、关联后暂停；已有归属拒绝。`smoke-attach.mjs` 包含并发竞争和普通 fork |
| Bot 配置与参考资料 | 已验证 API 与 UI | 配置版本、最多 4 个本地 UTF-8 文本快照；旧任务保持原配置，变更撤销旧 Manager。`smoke-bot-config.mjs` 含并发重复请求、源文件变化和启用前任务积压 |
| 部分会话历史授权 | 不提供 | 原生模型仍能读取既有上下文；仅支持明确授权整段历史，或另建全新会话 |
| 输入送达与消费 | 已验证；存在宿主限制 | accepted/enqueued/entered 分开。已 claim 后取消可能丢失 Inbox 项且无 user/message，转人工核对，不推断已消费。`probe:run` |
| Worker 续跑输入 | 按原生会话当前可见内容派发 | 同一任务版本和 Worker 保留完整说明时，回答、返工只发送本轮要求。缺失的说明及先前已入场的补充从账本恢复。用 `SUPER_BOT_TEST_WORKER_CONTEXT=1 node scripts/smoke-mirror.mjs` 核对模型实际收到的消息。 |
| Agent 自行核对失败预检 | 在原任务执行一次有证据的只读核对 | 核对原轮、输入、审批和后台活动后，Bot 可按原权限核实文件、Kubernetes 权限或具名资源。核对结论保留在详情与审计中，原失败记录保留。用 `SUPER_BOT_TEST_VERIFIED_RECOVERY=1 node scripts/smoke-mirror.mjs` 复验。 |
| 从聊天补充指示与续跑 | 原生对话和已绑定本人的飞书群 | Worker 执行时可在原任务继续补充。待处理指示默认按顺序累积，按用户明示撤回或替代。下一轮保留具体要求和收窄后的授权范围。详情显示已记下、排入下一轮、进入 Worker 或投递待核对。用 `npm run smoke:feishu -- --req005` 在隔离宿主复验。配置 README 中的浏览器参数后，可从真实聊天输入框验证。 |
| Git 工作区只读回执 | 已验证 macOS Full Access Worker | `super_bot_query` 在原任务目录内用系统只读沙箱和 Apple 工具链 Git 读取 HEAD 及暂存、未暂存和未跟踪状态。子模块仅报告已记录的提交变化。继续时匹配原轮、工具请求和持久结果。普通 Shell 的历史记录缺少此证明时仍按外部效果待核对处理。 |
| files 模式工具范围 | 已验证 | read/write/edit 与报告；绝对路径、实际目录、符号链接检查；额外 scoped 工具再由执行 guard 拒绝。`smoke-directory.mjs`、`smoke-scoped-tools.mjs` |
| Worker Full Access 的 Shell、子 Agent | 默认开放，显式 false 才使用 files | 普通 DSH Session 的原生工具已实际执行 Bash 和子 Agent；由现有宿主配置能力，不额外裁剪工具。不能因此推断任意外部进程可停止 |
| ready 与最终验收 | 已验证 | 执行收敛后，Bot 按新任务的验收条件和文件证据检查。通过后交付并完成。请求亲自验收时，由用户确认确切版本。两种决定分别审计。`smoke:chat`、`smoke-task-stages.mjs` |
| 长文件验收 | 限制明确且已验证 | 每项只预览前 12,000 字节；完整文件用于哈希核验。超出预览范围必须人工检查全文。`smoke-manager-rework.mjs` |
| 原生工具审批 | 已验证文件写入三路径 | 允许一次、拒绝、等待时停止；工作台只显示待办和跳转，决定来自原生 UI。独立 UI 第 13～14 轮、`smoke-approvals.mjs` |
| Worker 聊天补充与暂停 | 已验证原生输入、同会话接续及压缩后的恢复 | 在原生 Worker 发言、插话或排队，输入进入会话后自动记入原任务，保留当前成果、审批及管理方式。后续自动轮次沿用已有原生消息，缺失的文字从账本恢复。接手后续安排时，在原 Bot 对话明确暂停自动管理。停止当前尝试使用单独的停止动作。`SUPER_BOT_TEST_WORKER_CONTEXT=1 node scripts/smoke-mirror.mjs`、`test/adapter/intervention.test.ts` |
| 普通停止与未知停止 | 已验证 | cancel 回执不算结束；真实 10 秒不响应取消转恢复；迟到收敛不伪造成功。`smoke:execution`、`smoke-stop-timeout.mjs` |
| 执行结论 | 本地与只读镜像已验证 | 收尾回执和最终报告相符时，列表、详情和审计显示「任务受阻」或「执行失败」。明确登记了观察条件的阶段可以显示「等待外部条件」。旧账本可直接读取。 |
| Worker 预算 | Full Access 不附加预算；files 已验证 | 以下只适用于旧 files 模式：每 Run 最多 40 步或 10 分钟；实际 40 步和 600,026 ms 计时通过。预算后暂停并核对，不自动重试。`smoke-budget.mjs` |
| Manager 约束 | 已验证 | 每个 Bot 同时一个自动管理轮次，不同 Bot 默认可以独立唤醒。files 模式每轮最多 12 步，Full Access 模式每轮最多 24 步。`smoke-manager-budget.mjs` 验证 12 步、每小时 20 次唤醒及换会话保留额度。`smoke-manager-completion.mjs` 的 `isolation` 场景检查两个 Bot 等待时第三个仍可交付，`capacity` 场景检查显式设置两轮上限后，停止其中一轮即可让第三个 Bot 进入。[REQ-011 宿主验收](../specs/changes/2026-11-chat-task-continuity/req-011.md)记录了超过五分钟的原聊天交付和重启后的收尾。 |
| Manager 迟到命令 | 已验证 | 用户已修改目标时，旧派工不能启动 Worker。用户明确暂停自动管理后，迟到的派工或验收不能生效。`smoke-manager-stale.mjs` |
| Manager 更换回执 | 已验证 | 重试只对应原准备代数；配置变化后的新 Manager 不被旧请求选择模型。首次继承在原生解析后重新核对当前身份。`smoke-manager-lifecycle.mjs`、5 项适配层回归 |
| Worker 并发 | 按 Bot 独立计数，默认各 5 个 | 在 Bot 的「工作 → 设置与维护 → Worker 并发」修改上限。使用 `node scripts/smoke-bot-capacity.mjs` 验证两个 Bot 同时各占 5 个名额、排队和调额补位。浏览器参数与飞书烟测相同。 |
| Worker 同目录并行 | Bot 内按队列补位 | `smoke-capacity.mjs` 为测试 Bot 设置上限 2，验证两个 Worker 同时运行、第三项在其中一个结束后启动。可用 `SUPER_BOT_TEST_SHARED_WORKDIR` 指定同一隔离目录，用 `SUPER_BOT_TEST_LOG` 指定测试宿主日志。 |
| 后台作业收敛 | 已验证契约；产品能力有限 | Agent idle 不代表 job 停止，kill accepted 不代表 settled。合成 job 探针及 `smoke-background.mjs` 实际 ready→恢复门槛验证；Full Access 的真实 Shell 工作仍依赖原生作业收敛事实 |
| 重启与未知投递 | 已验证支持范围 | 报告/settle/验收事务回滚和提交回执重开、entered 失败、Fake 旧 Agent 存活重装 adapter 均通过。实际 SIGKILL、投递后丢回执、Manager 通知丢回执均不自动重放责任。`smoke-restart.mjs`、`probe:run` |
| 账本迁移和恢复 | 已验证主要窗口 | schema 2→7、实际 schema 6→7、失败回滚、未提交升级进程中断、一致性快照、新目录恢复、schema 6 旧版本实际回退。快照发布后清单中断的重试保留原快照；缺失/损坏文件拒绝成功。`npm test`、`smoke-restored.mjs`、实际安装包 `smoke-backup-retry.mjs` |
| 首次模型选择与错误提示 | 已验证 API 与 UI | 使用原生 modelSelection 投影区分已选模型与默认路由；未选 Worker 不创建 Run，Manager 保留通知/0 次唤醒。真实 turn/end 的缺凭证错误显示明确原因，不抄录提供方原始错误正文。`smoke-model-errors.mjs`、实际 tgz `smoke-package.mjs` |
| Dashboard 离线 | 已验证 | 仅保留快照并禁用变更；重连不重放操作，恢复筛选和位置。100 项分页通过；恢复旧备份时清除失效任务/Bot 选择并钳制页码，同页任务消失路径 UI 通过 |
| 运行中热卸载/热替换 | 空闲插件原生 HMR 已实测 | 独立宿主验证 link 源码监听及 tgz→link 配置重组：同 PID、同版本换成新模块。真实 Super Bot 后端重挂载、前端 rebuilt SSE 通过。`dev:reload` 用于日常空闲重载，`dev` 用于隔离自动监听；活动执行期间不热替换 |
| 同机 Web 与 macOS Desktop | 真实原生 Host 已验证，日常界面待验收 | Web rc.1、rc.5 与实际 Desktop rc.5 Host。各自原账本、原生聊天和验收可用，对端只读查阅。Desktop 动态端口、两端热载与断线重连通过。[启用说明](../README.md#同机-web-与-desktop-只读镜像) |
| 真实模型质量、Token/费用 | 已有真实模型试用记录 | 日常 Web 已用真实模型委派 Full Access Worker 执行 Shell、子 Agent、测试，且验证了补充需求、原对话交付和同任务返工。真正有歧义时的澄清、个人首版验收及精确费用归因待用户试用 |

Kubernetes 自动核对使用宿主已有的 `kubectl`，需要 HTTPS context、可固定的令牌或客户证书，以及 API 返回的身份。依赖交互式登录或外部认证插件的 context 会说明身份待核实。写入回执不明时，Bot 只能复查先前已记录的同一资源，详情分别保留资源现状和原操作仍待核对的事实。

Bot Full Access 的工具执行核对当前 Manager、轮次、已入场的输入与宿主步骤的执行证据。正常 DSH 宿主信任输入包含原生聊天 owner 与来源字段等同的可信本机 `sessionController.prompt` 输入。已绑定的飞书 owner 输入还须经入站收据核验。工具可能在执行授权前出现在模型的声明中，实际执行须通过 Super Bot 守卫和 DSH 原有策略及审批。PTC 虚拟运行器与嵌套调用继续受限。

自动、分享、混合和证据不足的普通轮保留 `skill`、`bash`、`read`、`read_image`、`job_output`、`job_list`、`job_kill` 和 `super_bot_manage` 的执行范围。会话恢复或取消会丢弃旧轮的扩大权限。显式 `fullAccess: false` 时，Bot 只开放管理工具，Worker 保留 files 模式。默认 Full Access 的 Worker 沿用 DSH 原生工具供给。

noWait 拒绝常见 sleep 调用；所有 preset 的 Bot bash 都须显式正数 `timeoutMs <= 30000` 或 `run_in_background: true`，同时指定超限 timeoutMs 仍拒绝。`job_output` 可用默认非等待快照，`wait: true` 需显式正数 `timeout_ms <= 5000`；拒绝其原生默认 30 秒等待。后台查询靠原生 job 事件通知，Bot 返回后不轮询，不用 job 工具代替账本控制 Worker。sleep 正则不是完整 Shell 解析器，不能防止刻意伪装的等待；时限约束是工具参数门槛，不是外部进程已停止的证明。仅补交付阶段与撤权后的原生工具仍被禁止。

复跑旧目录、scoped-tools、预算等 files 隔离 smoke 时，在专用测试 profile 显式设置 `fullAccess: false`。`smoke:chat` 核对 Bash 和管理工具声明、直接 Bash 查询零 Task、noWait 拒绝及 Worker Shell 文件任务。使用同 README 的浏览器路径环境变量运行 `node scripts/smoke-manager-native-tools.mjs`，或加 `--files` 复验 files 模式。

仅补交付通知每成果最多 3 次自动唤醒，后两次退避 30/60 秒；次数、结束输入与期限落在原 outbox payload，重启不重置。到限 unknown 并停止唤醒；未知发送、缺失结束记录及补交付轮次用户中断不自动重放。回执核对同宿主的精确链接、归属匹配的原生持久最终回复和正常 turn/end。已用隔离 Desktop HTTP 载体验证换端口后从原聊天打开精确成果，附件由当前创建端校验并返回。成果或链接无法打开时，可从当前「工作」查看任务详情。日常原生 Desktop 窗口待实机验收。

files 模式目录限制是应用层约束，不是操作系统沙箱。Full Access 不附加该目录限制，也不把不同 Bot 作为安全租户。既有原生会话的历史、插件和用户手动操作仍属于当前单用户宿主。

详细过程与版本见 [验收证据](../specs/changes/2026-11-super-bot-mvp/evidence.md)，各场景残余缺口见 [验收矩阵](../specs/changes/2026-11-super-bot-mvp/requirements.md)。本仓库测试数据保存在 `.runtime`，不随产品包发布；安装后的账本位置与外部成果范围见 [README](../README.md)。


## 聊天入口增量（2026-11-07）

创建/选择 Bot 直接导航到同一原生对话，任务面板收为“工作”（收件箱 / 看板 / 全部，设置在“⋯”）。Manager 的 create/respond/rework 需要本轮实际进入上下文的原生用户消息；来源与原文随账本事件保存，自动通知不能伪造。人类验收仍由原有确定性 UI/API 执行。

`/api/super-bot-file` 是宿主认证下的只读成果入口，仅按 resultId 与文件索引查询账本；无任意路径参数。返回前核对实际文件哈希与大小，单文件保持 10 MiB 上限。聊天交付链接可直接进入对应任务详情，下载文件不会接受成果。

`npm run smoke:chat` 在真实隔离宿主上使用无网络确定性模型验证完整链路；不是语言理解或成果质量评测。真实模型过程见[第三轮记录](dogfooding-2026-11-08.md)与[侧栏整理记录](dogfooding-sidebar-2026-11-09.md)。各端当前验证范围见上表。

### 持久 Run 恢复（schema 9）

新增原进程 Run↔turn/事件坐标、边界最终报告和 Job/子 Agent quiet 证明。只有完整连续持久日志匹配时才补结算并暂停，不重投、不自动接受、不新唤醒 Manager。缺结束/未知后台/legacy Run 保留资源与 recovery；schema 8→9 不回填猜测。隔离 files/Full Access 宿主含 6 个 SIGKILL 窗口、各重复恢复两次；详见 reliability-verification.md。生产更新须空闲且先备份；回退使用升级前备份与匹配旧插件，不能降级当前账本。

### Manager 通知预就绪与未知回执

未启用/未就绪通知持久保留；安全入队前错误最多 5 次指数退避，未知入队永不盲重发。普通 unknown 仅按稳定身份与持久最终回复/end 补 done，每条最多 3 次只读核对、每批 10 条；缺证据保留人工决定。仅补交付原 3 次上限不变。新增 owner-only handled / retry-unsent RPC，不给模型新权限、不自动验收。schema 9 的 outbox 元数据兼容扩展；详见 [通知可靠性](notification-reliability.md) 及 `npm run smoke:notifications`。
