# Lab 自动部署

推送 main 后，GitHub 在云端运行 Lab source regression。较新的推送可以取消旧测试。Lab CD 只接受仓库所有者触发的 main push 结果，手动运行 CI 不能替代 push。

## 按影响范围验证

Lab 与 Amadeus Link 在用户委托范围内可按现有渠道直接发布，无需逐版请示。以当次限制为准。Lab 日常开发走候选，正式版沿用下方的 SHA 登记。仅当改动需要下发到 Windows 客户端时，按 Link 仓库的发布规则出包。仅改文档或发布工具不另发产品版本。

| 范围 | 推送前 | 上线后 |
| --- | --- | --- |
| L1 文档、版本与说明 | 差异、链接或版本契约 | 确认免部署或核对版本、标签和说明 |
| L2 一般开发 | 先用失败样本复现，再跑受影响的模块和边界用例 | 验一次对应行为，优先只读或隔离回放 |
| L3 发布链路、基建、迁移、跨模块、风险不明 | 扩大到受影响的调用链和失败恢复，范围不明或用户指定时全验 | 核对实际服务、回滚条件和关键路径 |

每项检查只在需要它的阶段执行。同一份代码、依赖、配置和环境已有通过记录时，沿用该记录。代码变动、同步主线或失败修复后复测受影响项。推送前保留关键回归，运行时和发布链路改动执行一次 `python3 scripts/lab-auto-release.py preflight`。通用套件由 CI 执行，不在本机预跑整套 CI。发布器只信任下文规定的 CI 和预检结果。

模型问题先重放脱敏失败样本，核对工具、顺序、授权与回执。覆盖同义、歧义和模型故障。只对变化的真实模型路径做有代表性的验证。通用聊天成功、模拟工具返回成功或测试数量都不能代替故障复现与修复核对。

## CI 检查范围

仅当推送前的 main 提交可追溯，且该提交的 push CI 已成功，才按差异缩减检查。检出最近 16 层历史，范围见 Select Lab checks 日志。

- 文档只跑共享策略、语义、架构和凭据检查。正式提交仅修改 VERSION 和 RELEASE_NOTES.md、标题对应版本、唯一父提交正是上次通过的 main 时，另验版本契约，复用父提交的源码结果。
- 单插件的 src、tests 或 skills 改动运行该插件及公共检查。IBM 控制端与 Amadeus 插件同组，增加离线控制回归。Node 测试进程保持隔离，编译缓存只在当前任务内共享。
- 跨插件、未知路径、历史缺失、上次运行未通过或手动触发执行全量检查。

### 语义与工具选取检查

每种 CI 范围都验证以下内容。PUBG 套件已包含最后一项，仅未运行该套件时单独执行。新增可选择对象的工具时，保留经过验证的对象引用，由模型根据上下文选取。禁止把示例对象固化成唯一目标或穷举问法。测试要改变目标、顺序和名次，验证实际查询对象、无效引用及证据缺失时的行为。

```sh
node scripts/test-lab-semantics.mjs
node scripts/check-lab-semantics.mjs
pnpm --filter @agent/pubg-plugin exec tsx --test tests/team-ranks.test.ts
```

静态检查扫描两个 Lab 插件 src 内受 Git 跟踪的 JS 和 TS 文件，识别常见文本字段及局部别名上的比较、正则、词表查询和分支。新文件先暂存再检查。检查不判断自然语言含义，跨函数传递、改名和业务对象选择仍需代码审查和行为测试。

[逐项审查记录](LAB_TEXT_AUDIT.md)列明非语义操作的输入、用途和整改结果。CI 用 `scripts/lab-text-contracts.mjs` 断言文件、函数、表达式、次数和具名正则定义。新增、删除、复制、迁移及更换正则均需重新核对。不要按扫描结果批量更新。协议或证据规则变更时检查实际调用方，更新用途和相应行为测试。业务语义交给模型，不添加放行项。

段位测试使用合成遥测和模拟 API，区分交火列表顺序与名次。单局 opponents 先返回各队 teamRef，再传 rankTeamRef 查询一队本赛季当前段位。缺失或跨局的引用不能触发默认查询。

## GitHub 跨仓库调度

公开仓库的 lab-dispatch.yml 只向私有仓库发送源码 SHA 和 CI 运行 ID。调度任务在 GitHub 云端执行。M204 暂时离线时，已创建的 Lab CD 任务在 GitHub 排队。旧的签名 Webhook、M204 接收器和网关路由均已停用。

在 amadeus-lab 的 Actions Secrets 设置 AMADEUS_OPS_DISPATCH。细粒度令牌只选 amadeus-ops，授予 Actions 读写和默认的 Metadata 读取。到期前轮换。凭据缺失或失效时，修复后重跑失败的 Dispatch Lab deployment，确认私有仓库收到相同 CI 运行 ID 的任务。不要同时开启 Webhook。

## 发布与恢复

GitHub Release 标题统一为 `Amadeus Lab X.Y.Z`，保留 `lab/vX.Y.Z` 标签。仓库中的 `RELEASE_NOTES.md` 首行保留版本校验标题。发布器使用 `bash scripts/amadeus-version.sh notes` 提取正文，发布后分别核对标题和正文。

私有仓库 ChristmasFox/amadeus-ops 的 Lab CD 使用 M204 专用 Runner。请求包含完整源码 SHA 和 Lab CI 运行 ID。Runner 独立查询 GitHub，校验来源、发起者、重跑人、分支、结果和最新 main。过期提交跳过。CI 失败或超时登记到 M204 故障队列，跳过部署。同一次运行按 run ID 和尝试序号去重。

成功任务调用固定提交的 lab-auto-release.py once。发布器在检出前加锁，预检后再次确认 main。候选和正式版仅复用本轮同一 SHA 已通过的 CI 和预检。正式版还须匹配 Runner 消费的版本登记。显式全验不复用。无运行时变化的候选记录 ignored_no_lab_changes。部署仍执行本机构建、环境校验、备份、镜像验证、容器健康检查、按需冒烟和失败回滚。耗尽重试时保留失败状态，后续新提交可替代它。

部署涉及语音时，只在新容器内离线校验语音路由、凭据可用性和自动朗读设置。部署不调用语音合成、不探测 Fish 服务。配置校验失败仍回滚，外部语音服务可用性由运行期监控判断。

在私有仓库 Actions 中重跑失败的 Lab CD，或手动运行 deploy.yml 并提供原始 push 的 sha 和 run_id。勾选 verify_only 只校验来源。禁止手动执行部署脚本的应用模式。

M204 使用用户级 launchd 管理 Runner，安装目录为 ~/.local/share/amadeus/ops-runner，使用该目录的 svc.sh status 检查服务。

### 正式发布

正式版与候选版共用调度、M204 Runner、发布锁和故障队列。需要正式版时，开发者按 lab-tag 准备单父提交 `chore(lab): release vX.Y.Z`，仅修改 VERSION 和 RELEASE_NOTES.md。待父提交 CD 完成，推送前由开发者在 M204 直接执行 `python3 -I ~/future-gadget-lab/amadeus-ops/deploy.py approve <完整SHA>`，无需向用户重复确认。未推送或改用其他提交时用 `revoke <原SHA>` 撤销。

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

AI 完成上述核验后，报告提交、线上版本或无需部署的依据、测试结果、用户可复验的步骤和预期效果。主树直改完成核验后结束，无需等待清理确认，后续反馈重新按工作树选择规则处理。

独立工作树按功能保留，标记「待用户验收」。追加优化、验收反馈和修复沿用原树，每次提交照常测试、发布和核验。只清理用户已确认的最终版本，旧版本的验收不覆盖新增提交。

仅当用户针对本任务当前版本明确表示验收通过或授权清理时，开发 AI 才执行以下步骤，无需再次询问。同意方案、推送成功、CI/CD 通过、会话结束或长时间未回复均不算验收。

1. 核对任务、Orca 工作树 ID、路径、分支和已验收的提交。确认 CI/CD 和功能核验完成。刷新远端，确认分支尖端未变化且已合入 origin/main，没有未推送提交。
2. 检查工作树干净，无未跟踪文件、需保留的本地资料或其他活跃会话、进程占用。退出目标工作树后，从主工作区通过 Orca CLI 执行 `worktree rm --worktree id:<完整工作树ID> --delete-branch`。禁止强删、批量清理或删除远端分支、主树、发布树及其他任务树。
3. 复查 Orca、`git worktree list` 和本地分支，确认实际移除后再报告清理结果。任一条件不满足或结果不明，停止清理并说明保留项和原因。

### 工作树选择

按以下顺序判断。验证级别仍按 AGENTS.md 取最高级。

1. 查日志、读代码、讨论方案和其他只读操作直接在现有工作区进行，不建分支。
2. 同一功能已有 Orca 工作树时，核对路径、分支、改动和归属。原会话或明确接手者复用原树，按需同步最新 origin/main。追加需求、提交和上线都可复用该树。每棵树同时只允许一个写入者。
3. 范围明确、能在一次短时持锁期间完成编辑和验证的低风险改动，可直接改 main。例如文档、提示词、小配置和局部修复。先按下节取得集成锁。主树忙、有其他写入者或无法确认归属时，短暂等待后复查，需并行则用独立树。
4. 其他工作从最新 origin/main 建独立树，包括并行开发、跨模块功能、大型重构、实验、迁移、依赖和发布流程变更。若服务直接读取主树中的目标文件，或改动涉及权限、生产数据，也要隔离。不同任务不得借用彼此的树。

需要新树时，从项目主仓库运行 `git fetch origin main`，用 Orca CLI 执行 `worktree create --name <功能名> --no-parent --base-branch origin/main`。核对返回的路径、分支和基线。创建失败先排查，不得绕过隔离要求。

### 多 AI 并发开发

- 主树直改和分支集成共用下述 `lab-integrate.lock`。直改在编辑前拿锁，独立树仅在集成时拿锁。锁内重新 fetch，确认当前分支是 main、无进行中的 Git 操作、暂存区和已跟踪文件干净、无未推送提交。只允许保留已核实与任务无关且不影响验证的未跟踪文件。落后时仅快进，确认 HEAD 等于 origin/main 后再写入。
- 直改期间持锁完成编辑、审查和验证，仅按明确路径暂存并核对完整暂存差异。禁止全量暂存。若范围扩大或验证需长时间占锁，先把自己的改动保存在独立树并核对，再撤出主树中仅属于自己的改动，释放锁。独立树集成前若基线前进，回原树同步、复测后再集成。
- 推送前复核远端和待推提交。被抢先或推送失败时先查远端是否已包含本次提交。未包含则保留本次工作，核对差异。仅当 main 上的未推送提交全部属于本次直改时，才可在锁内将它们变基到 origin/main，复测后再推。独立树回原树同步复测。出现冲突或归属不清时停止写入并报告，禁止强推、夹带、重置他人工作或自动清空工作区。核实 origin/main 包含本次提交并记录 SHA，随即释放锁。中止时说明遗留状态并释放自己的锁。
- A、B、C 连续推送时，各自跟进包含本任务的有效运行。用 `git merge-base --is-ancestor <集成SHA> <候选SHA>` 检查祖先关系，再核对实际差异，防止改动已被撤销。取消不等于失败，不重跑过期提交。共享一次部署时各自验收，测试前复核运行版本。
- 对照失败步骤和增量差异确定责任人。业务回归由引入者负责，公共部署故障或原因不明由失败运行对应的推送者牵头。其他 AI 继续监控。确认原负责人退出或明确移交后再接替。重跑或推送修复前复查最新运行及已有修复，避免重复。
- 主树写入、同一故障修复、WhatsApp 实测分别串行。各工作树共用 `git rev-parse --path-format=absolute --git-common-dir` 返回的目录。用原子 `mkdir` 分别占用 `lab-integrate.lock`、`lab-fix-<首次故障键>.lock`、`lab-whatsapp.lock`，记录会话和任务。锁被占用时，主树直改可转独立树，其他操作等待并复核结果。只释放自己的锁。遗留锁先确认持有者已退出。集成锁不跨 CI/CD 等待，WhatsApp 锁覆盖发送到核验回复，包含群聊和私聊。

### WhatsApp 实测

需要真实投递或对话才能验证时，开发 AI 按需直接实测。群聊行为用【测试群】，主人专属、私聊或权限相关行为用主 Kurisu 与主人已有的私聊。用 Gateway `sessions.list` 核对唯一会话及发送账号。群目标须匹配 `TEST_GROUP_IDS`，私聊须同时匹配当前主代理、WhatsApp 账号和配置中的主人标识。禁止凭昵称猜测、转发私人内容或向其他对象发送。无法唯一确认时停发并说明缺口。

使用最少的非敏感测试消息和唯一幂等键。检查投递回执及预期回复、工具调用或状态变化。投递成功只能证明发出。需要用户入站行为时不得冒充用户，缺少证据时明确说明未验证。不得为测试制造生产故障、改写真实业务数据或重复触发告警。

### 故障处理

开发 AI 直接检查失败步骤、日志、回滚和线上健康。确认与本任务相关且无人并发处理后，执行 `python3 -I ~/.local/share/amadeus/guardian/guardian.py ack <故障键>`。CI 键为 `ci-运行ID-尝试次数`，CD 键为 `cd-运行ID-尝试次数`。按 M204 的 `~/.local/state/amadeus/guardian/pending/` 核对记录和源码。调度失败或主机离线可能没有记录，直接排查，不等 Bot。

确认临时异常才重跑，源码问题最小修复、回归、推送并重新跟踪。功能验收失败也需处理。不得绕过 CI、削弱测试或无限重试。遇权限、数据风险、无法恢复或任务中断，报告阻塞、线上版本和待验项。

本地通知队列沿用 guardian 路径，不再派发 Orca 任务。登记后 5 分钟未接手、15 分钟未恢复分别提醒。上线核验后发送恢复通知，确认投递后归档。仅有待处理故障时检查队列。Grafana 的 `amadeus-lab-cicd` 面板按事件更新，Runner 闲置时间不代表离线。

## 防过度设计结构护栏

本地与 `Lab source regression` 同用 `node scripts/check-architecture.mjs` 和 `python3 scripts/test-lab-ci-scope.py`。

| 规则 | 禁止模式 | 自动检查与修复指引 |
| --- | --- | --- |
| 插件共享状态 | 在业务模块或宿主适配器另建全局注册表 | 在 `plugins/amadeus/src/runtime-state.ts` 声明类型化字段，WhatsApp 通过已有投递接口取用。架构检查在宿主适配器中也检查全局类型扩展、直接初始化和私有 Symbol，保留消息隔离标记 |
| Lab 路径 | 复制工作区文件或插件根目录清单 | 从 `scripts/lab_path_scope.py` 派生。部署差异和冒烟判定共用 `PUBG_SMOKE_DEPENDENCY_FILES`。架构检查覆盖既有消费者和同名清单，范围测试用 Python AST 查 `scripts/` 顶层生产脚本中列表、元组、集合内同组至少两个路径字面量 |
| 禁止纯转发壳文件 | 在 `plugins/{amadeus,pubg}/src/` 新增 ≤12 行仅做 `export ... from ...` 的转发文件 | `check-architecture.mjs` 拦截纯 re-export barrel，提示调用方直接导入目标模块 |
| 禁止原始大体积数据入库 | 在 `docs/reports/` 或 `audit/` 提交超过 1,000 行的 `.json`/`.tsv`/`.jsonl` 原始导出 | `check-architecture.mjs` 拦截超限原始数据，提示主线仅留 Markdown 摘要 |

### 历史反例

回看截至 `6574071f` 的 200 个非合并提交，在集中重构前的 `9f22c7ac` 按文件去重。Amadeus 有 15 个文件扩展全局状态，发布和开发脚本有 6 个文件重复列工作区路径（5 个 Python、1 个 Shell）。同一快照下两插件源码中只有 2 个顶层函数声明直接按原参数返回另一标识符调用，尚未限定调用方数量。`scripts/performance/` 有 5 个名称含 benchmark 的脚本。后两项仅统计上述形式的候选，仍需核对用途。

在临时副本保留当前检查，每次只以 `git show <提交>:<路径>` 覆盖目标文件。检查应非零退出且报出对应文件，恢复后应通过。

- `9f22c7ac:plugins/amadeus/src/capabilities/collector/register.ts` 在注册文件创建 Map。另用 `9f22c7ac:plugins/amadeus/src/delivery-boundary.ts` 验证宿主接口不能豁免内部状态。回放 `dd5c14fa` 的 `lab-chatter.ts` 和 `integrations/openclaw/delivery-boundary/whatsapp-plan.js` 也应报错。
- `91453313` 的 `scripts/lab_auto_release_contract.py` 和 `scripts/lab_release_smoke.py` 分别把同一组路径写进元组和 Git 参数。两处均应触发 `ScopeTests.test_no_parallel_path_lists`。
