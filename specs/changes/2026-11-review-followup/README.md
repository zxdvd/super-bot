# 持续跟进 Gerrit CR 与 GitLab MR

一次“跟到合并”的交代保存为一项评审 Task。它可以独立存在，也可以是已有项目委托的一步。首次接手时从真人消息的确切评审链接创建；委托派生时也可引用已验收成果登记的链接。开 MR 后仍需跟进的委托先保存实际链接，再派这项跟进工作。一个评审对象同时只有一个跟进 Task。用户可以通过原有 Task 详情、暂停、恢复和关闭入口管理跟进。

宿主定时从被委托的精确实例读取评审。GitLab 读取 MR、discussions 和当前 head 的流水线；Gerrit 新跟进默认使用 SSH query 读取当前 revision、负分、提交记录、变更消息及各 patchset 的已发表意见。SSH 没有线程解决标记，保留其未知状态。既有 REST 快照继续使用 REST。保留讨论、作者、版本和位置；负分本身也是反馈。读取故障、分页不完整或采样中版本改变时沿用上次完整状态并退避。本人授权来自 Task 或委托，评审正文以外部资料身份传入。

一张 SQLite 表保存目标、最新完整快照、待处置变化和本轮已交给 Worker 的批次。观察版本与实际处理回执分开。首次处理已有意见；评论编辑、修改投票和新版本的失败 CI 均可唤醒。相同读回保持安静，Worker 忙时积累，阶段报告收敛才确认回执中逐项列出的已处置版本；运行期间到达的变化仍在下一批。复用现有派发、Task 阶段和同一 Worker；等待不占运行名额。宿主在投递前复读精确目标并核对原批次。Worker 可用本轮专属的 `super_bot_query(kind="review-state")` 在授权的写操作前确认目标和版本；若响应丢失，先向平台读回效果。Full Access Worker 使用原生工具执行，任意 Shell 操作与远端版本之间仍有竞态。发布评论、推送或更新 patchset 需要原工作范围允许，外部副作用按原生 Worker 回执核对。仅因轮询、负分或模型结束不视为已接受。

收到需取舍的问题走原 Task 的 waiting 和原聊天回答。合并后保存确切版本，由原 Task 最终报告并验收，再由所属委托决定下游；关闭或 abandoned 通过 blocked 报告实际终态。仍有本人问题时保留问题及平台终态，原聊天答复后基于最新版本接续。终态后停止观察。两份评审共用写目录时串行执行。详情显示对象、最近读回、待处理和最近处置。

首版使用轮询和已有宿主调度。飞书会话也可以用同样的“消息身份 → 待处理输入 → 处置回执”，但需单独确定群、话题、发言者与授权；本次沿用已有飞书本人对话入口。跨项目排序沿用上一轮决定。

验收使用本地合成接口、SQLite 重开和实际注册工具，覆盖两个平台、已有反馈、三轮意见、编辑、无正文 -1、旧 patchset 与旧 CI、分页/权限失败、重复轮询、运行中新增反馈、暂停/关闭、相同工作目录、终态后续与原聊天状态。平台实例实联情况单独记录。

平台 API 依据见 [GitLab discussions](https://docs.gitlab.com/api/discussions/)、[GitLab merge requests](https://docs.gitlab.com/api/merge_requests/)、[Gerrit changes](https://gerrit-review.googlesource.com/Documentation/rest-api-changes.html) 和 [Gerrit labels](https://gerrit-review.googlesource.com/Documentation/config-labels.html)。Gerrit 的已合入版本指已提交 patchset 的 revision；合入策略可能使目标分支顶端不同。轮询读取两次采样间持续存在的事实，两次采样间出现又撤回的动作可能不可见。

[本次验收记录](evidence.md)

默认从真人授权的评审链接取实例，GitLab 使用该主机已有的 glab 登录或匿名读取，Gerrit 使用本机 SSH。显式设置的 Gerrit 实例继续限制来源，专用别名和旧 HTTP 凭据仅用于绑定的实例。

全局 `reviewPollSeconds` 默认 300 秒（5 分钟），`reviewStaleDays` 默认 14 天，0 关闭停查。最后一次完整读回确认持续无变化且没有待处置工作后，开放评审进入闲置暂停。本人恢复后立即复读，重启保留期间与原 Task。平台字段见 [Gerrit SSH query](https://gerrit-review.googlesource.com/Documentation/cmd-query.html) 和 [Gerrit JSON 字段](https://gerrit-review.googlesource.com/Documentation/json.html)。
