# Lab 自动部署

推送 main 后，GitHub 在云端运行 Lab source regression。较新的推送可以取消旧测试。Lab CD 只接受仓库所有者触发的 main push 结果，手动运行 CI 不能替代 push。

## CI 检查范围

仅当推送前的 main 提交可追溯，且该提交的 push CI 已成功，才按差异缩减检查。只改根目录 README.md、AGENTS.md 或 docs 下的 Markdown 时，保留共享策略、架构和凭据检查，跳过插件构建、插件测试和部署测试。只改一个插件的 src、tests 或 skills 时，运行该插件及公共检查。跨插件依赖、未知路径、历史缺失、上次运行未通过或手动触发均执行全量检查。范围见 Select Lab checks 日志。

## GitHub 跨仓库调度

公开仓库的 lab-dispatch.yml 只向私有仓库发送源码 SHA 和 CI 运行 ID。调度任务在 GitHub 云端执行。M204 暂时离线时，已创建的 Lab CD 任务在 GitHub 排队。旧的签名 Webhook、M204 接收器和网关路由均已停用。

在 amadeus-home 的 Actions Secrets 设置 AMADEUS_OPS_DISPATCH。细粒度令牌只选 amadeus-ops，授予 Actions 读写和默认的 Metadata 读取。到期前轮换。凭据缺失或失效时，修复后重跑失败的 Dispatch Lab deployment，确认私有仓库收到相同 CI 运行 ID 的任务。不要同时开启 Webhook。

## 发布与恢复

私有仓库 ChristmasFox/amadeus-ops 的 Lab CD 使用 M204 专用 Runner。请求包含完整源码 SHA 和 Lab CI 运行 ID。Runner 独立查询 GitHub，校验来源、发起者、重跑人、分支、结果和最新 main。过期提交跳过。CI 失败或超时登记到 M204 故障队列，跳过部署。同一次运行按 run ID 和尝试序号去重。

成功任务调用固定提交的 lab-auto-release.py once。发布器在检出前加锁，预检后再次确认 main。候选预检复用同一 SHA 的 CI 内存核心测试。部署仅在本轮同一 SHA 预检成功后复用纯脚本测试，保留本机环境校验。无运行时变化时记录 ignored_no_lab_changes。部署仍执行备份、镜像验证、容器健康检查、按需冒烟和失败回滚。耗尽重试时保留失败状态，后续新提交可替代它。正式发版仍须单独授权。

在私有仓库 Actions 中重跑失败的 Lab CD，或手动运行 deploy.yml 并提供原始 push 的 sha 和 run_id。勾选 verify_only 只校验来源。禁止手动执行部署脚本的应用模式。

M204 使用用户级 launchd 管理 Runner，安装目录为 ~/.local/share/amadeus/ops-runner，使用该目录的 svc.sh status 检查服务。

### 正式发布

正式版与候选版共用调度、M204 Runner、发布锁和故障队列。只有用户明确要求发版时，按 lab-tag 准备单父提交 `chore(lab): release vX.Y.Z`，仅修改 VERSION 和 RELEASE_NOTES.md。待父提交 CD 完成，推送前在 M204 执行 `python3 -I ~/future-gadget-lab/amadeus-ops/deploy.py approve <完整SHA>`。未推送或改用其他提交时用 `revoke <原SHA>` 撤销。

授权与 SHA 和版本绑定，两小时内有效，Runner 启动发布前消费一次。工作流不接受授权参数。正式提交缺少授权或版本检查失败时停止，不能降级为候选。版本提交照常走 push CI、调度和私库 Lab CD。发布器校验主线后执行正式部署、通知、清单、标签和 GitHub Release，核对正文并更新 LAST_FORMAL_SHA。已发布的同一提交重复调度只核对状态。

发布中断时先查 pending、镜像、标签、Release 和通知记录。确认原发版授权仍适用、main 未变、无人处理后，按需为原 SHA 重新登记并重跑对应 Lab CD。已保存 deployed 的任务跳过部署。禁止本机直接发版或按最新主线替代原授权提交。

## 上线核验

L1、L2、L3 都由发起开发的 AI 在当前任务内跟完。分级只影响本地测试范围。推送前确定本次改动的预期行为、验证方式和成功标准。

1. 按完整 SHA 查 `Lab source regression` 的 main push 运行。跟踪对应 `Dispatch Lab deployment`，再按源码 SHA 和 CI 运行 ID 匹配 ChristmasFox/amadeus-ops 的 `Lab CD`。用 `gh run watch <运行ID> --exit-status` 跟进，私库加 `-R ChristmasFox/amadeus-ops`。未触发、跳过或取消须查原因。
2. 若被新提交替代，确认新提交包含本次改动且未撤销，跟踪新候选；仅看最新一次绿色运行不足以证明上线。任务期间按需运行 `python3 scripts/lab-auto-release.py status`。
3. 对 Lab 变更，按发布类型核对 `LAST_CANDIDATE_SHA` 或 `LAST_FORMAL_SHA`、实际运行镜像的 revision、容器健康、WhatsApp 连接及 `~/.local/state/amadeus/lab-auto-release/logs/deploy-<短SHA>.log` 的冒烟结果。仅 `LAST_PROCESSED_MAIN_SHA` 前进不算上线。
4. 无 Lab 变更时在 `~/Library/Logs/Amadeus/lab-auto-release.log` 核实对应 SHA 的 `ignored_no_lab_changes`。文档验证链接和规则即可。其他服务还要分别核实实际部署和功能，不能凭 Lab 跳过记录判定完成。
5. 线上版本确认后立即验收本次功能。优先用只读查询、隔离数据或无投递冒烟。通用聊天冒烟不能替代功能验收。报告版本、运行链接、验证结果和限制。

### 用户验收与清理

AI 完成上述核验后，报告提交、线上版本或无需部署的依据、测试结果、用户可复验的步骤和预期效果。标记「待用户验收」，保留本任务工作树和本地分支。若用户反馈问题，沿用原树继续修改，重新发布、核验并等待用户确认新版本。

仅当用户针对本任务当前版本明确表示验收通过或授权清理时，开发 AI 才执行以下步骤，无需再次询问。同意方案、推送成功、CI/CD 通过、会话结束或长时间未回复均不算验收。

1. 核对任务、Orca 工作树 ID、路径、分支和已验收的提交。确认 CI/CD 和功能核验完成。刷新远端，确认分支尖端未变化且已合入 origin/main，没有未推送提交。
2. 检查工作树干净，无未跟踪文件、需保留的本地资料或其他活跃会话、进程占用。退出目标工作树后，从主工作区通过 Orca CLI 执行 `worktree rm --worktree id:<完整工作树ID> --delete-branch`。禁止强删、批量清理或删除远端分支、主树、发布树及其他任务树。
3. 复查 Orca、`git worktree list` 和本地分支，确认实际移除后再报告清理结果。任一条件不满足或结果不明，停止清理并说明保留项和原因。

### 多 AI 并发开发

- 编辑前检查当前分支、工作树和已有改动。已有本任务专属的 Orca 工作树就复用。若在 main 或其他任务树，从项目主仓库运行 `git fetch origin main`，再用 Orca CLI 的 `worktree create --name <唯一任务名> --no-parent --base-branch origin/main`。确认返回路径、分支和基线，后续编辑、测试和提交都在新树完成。创建失败先排查，禁止回退到共享主树写代码。
- 仅集成阶段独占主树。进入后再 fetch，确认 main 干净且没有其他任务的未推送提交。基线前进时在自己的任务树同步最新 main，审查冲突并复测，回到集成步骤重新核对。正常推送后核实远端含本次提交，记录集成 SHA，立即释放主树。推送被拒绝时保留提交，核对远端后重试，不重置他人工作。
- A、B、C 连续推送时，各自跟进包含本任务的有效运行。用 `git merge-base --is-ancestor <集成SHA> <候选SHA>` 检查祖先关系，再核对实际差异，防止改动已被撤销。取消不等于失败，不重跑过期提交。共享一次部署时各自验收，测试前复核运行版本。
- 对照失败步骤和增量差异确定责任人。业务回归由引入者负责，公共部署故障或原因不明由失败运行对应的推送者牵头。其他 AI 继续监控。确认原负责人退出或明确移交后再接替。重跑或推送修复前复查最新运行及已有修复，避免重复。
- 集成、同一故障修复、WhatsApp 实测分别串行。各工作树共用 `git rev-parse --path-format=absolute --git-common-dir` 返回的目录。用原子 `mkdir` 分别占用 `lab-integrate.lock`、`lab-fix-<首次故障键>.lock`、`lab-whatsapp.lock`，记录会话和任务。已占用则等待并复核结果，只释放自己的锁。遗留锁先确认持有者已退出。集成锁不跨 CI/CD 等待，WhatsApp 锁覆盖发送到核验回复，包含群聊和私聊。

### WhatsApp 实测

需要真实投递或对话才能验证时，开发 AI 按需直接实测。群聊行为用【测试群】，主人专属、私聊或权限相关行为用主 Kurisu 与主人已有的私聊。用 Gateway `sessions.list` 核对唯一会话及发送账号。群目标须匹配 `TEST_GROUP_IDS`，私聊须同时匹配当前主代理、WhatsApp 账号和配置中的主人标识。禁止凭昵称猜测、转发私人内容或向其他对象发送。无法唯一确认时停发并说明缺口。

使用最少的非敏感测试消息和唯一幂等键。检查投递回执及预期回复、工具调用或状态变化。投递成功只能证明发出。需要用户入站行为时不得冒充用户，缺少证据时明确说明未验证。不得为测试制造生产故障、改写真实业务数据或重复触发告警。

### 故障处理

开发 AI 直接检查失败步骤、日志、回滚和线上健康。确认与本任务相关且无人并发处理后，执行 `python3 -I ~/.local/share/amadeus/guardian/guardian.py ack <故障键>`。CI 键为 `ci-运行ID-尝试次数`，CD 键为 `cd-运行ID-尝试次数`。按 M204 的 `~/.local/state/amadeus/guardian/pending/` 核对记录和源码。调度失败或主机离线可能没有记录，直接排查，不等 Bot。

确认临时异常才重跑，源码问题最小修复、回归、推送并重新跟踪。功能验收失败也需处理。不得绕过 CI、削弱测试或无限重试。遇权限、数据风险、无法恢复或任务中断，报告阻塞、线上版本和待验项。

本地通知队列沿用 guardian 路径，不再派发 Orca 任务。登记后 5 分钟未接手、15 分钟未恢复分别提醒。上线核验后发送恢复通知，确认投递后归档。仅有待处理故障时检查队列。Grafana 的 `amadeus-lab-cicd` 面板按事件更新，Runner 闲置时间不代表离线。
