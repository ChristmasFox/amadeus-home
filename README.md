<h1 align="center">Amadeus Lab</h1>
<p align="center">把 Kurisu 接入自己的 WhatsApp，让队友在聊天里查战绩、复盘比赛。</p>
<p align="center">
  <a href="https://github.com/ChristmasFox/amadeus-lab/actions/workflows/lab-source.yml"><img alt="Lab CI" src="https://github.com/ChristmasFox/amadeus-lab/actions/workflows/lab-source.yml/badge.svg?branch=main"></a>
  <a href="https://github.com/ChristmasFox/amadeus-lab/releases"><img alt="最新版本" src="https://img.shields.io/github/v/release/ChristmasFox/amadeus-lab?display_name=release&amp;label=Lab"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-64748b"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="infra/community/README.md">Docker 部署</a> ·
  <a href="docs/COMMUNITY_PUBG_SETUP.md">小队绑定</a> ·
  <a href="https://github.com/ChristmasFox/amadeus-lab/releases">版本记录</a> ·
  <a href="https://github.com/ChristmasFox/amadeus-link">Amadeus Link</a>
</p>

## 打完一局，直接问 Kurisu

| 你可以这样问 | Kurisu 会查什么 |
| --- | --- |
| 昨晚我们打了几局，吃了几把鸡？ | 按时间筛选小队比赛，汇总场次和排名 |
| 这周谁的 KD 最高？换成伤害呢？ | 在同一时间范围内切换统计指标，比较队员表现 |
| 上一局谁打倒了队友，后来是谁救的？ | 从比赛事件里核对友伤、击倒和救援记录 |

Amadeus Lab 是基于 OpenClaw 的自托管助手。模型理解问题并组织回复，PUBG 插件从官方 API 和比赛事件记录中计算战绩。SQLite 保存已获取的数据，同一局可以接着问。上游暂时不可用时，已有结果会标注数据是否过期或不完整。

> [!NOTE]
> **社区预览版**提供 WhatsApp、9Router 和 PUBG 小队查询。默认只允许配对后的私聊，群聊需要单独配置白名单。全新 Linux 主机上的真实端到端部署仍待验证。

## 选择要用的功能

- **小队战绩**　从下面的社区配置开始。模型请求通过 9Router，游戏数据直接从 PUBG 获取。
- **更多助手能力**　Telegram 可作为备用渠道。[Lab 扩展](plugins/amadeus/)包含语音回复、图片生成、NAS 和[设备通知](docs/OWNER_NOTIFICATIONS.md)，需要另外配置服务与权限。
- **Windows 电脑**　[Amadeus Link](https://github.com/ChristmasFox/amadeus-link) 提供连接诊断、帧率监测和本人设备控制。远程操作需要独立的接收服务与身份绑定，社区镜像未预装这些服务。

## 快速开始

准备 Docker Compose v2、Node.js 24+、[PUBG API Key](https://developer.pubg.com/)、可用的模型账号或 API Key，以及用于扫码配对的 WhatsApp 账号。推荐使用单独的机器人号码。无需公网域名或 Meta Cloud API Webhook。

### 1. 初始化独立的社区配置

```bash
git clone https://github.com/ChristmasFox/amadeus-lab.git
cd amadeus-lab
node scripts/init-community.mjs --model YOUR_CHAT_MODEL
```

将 `YOUR_CHAT_MODEL` 改为你准备在 9Router 中配置的模型或 Combo ID。脚本在 Git 忽略的本地目录生成随机网关凭据和最小权限 OpenClaw 配置，不会复制作者的生产数据，不会覆盖已有文件。

### 2. 启动 9Router

```bash
docker compose --env-file infra/community/.env \
  -f infra/community/compose.yaml up -d --build nine-router
```

通过 **http://127.0.0.1:20128** 登录。初始密码位于你本机的 `infra/community/.env`。连接**你自己授权的**模型服务，创建第 1 步所用的模型 ID，并生成单独的 9Router API Key。

把这个 Key 写入本地 `infra/community/.env` 的 `OPENCLAW_9ROUTER_API_KEY` 字段。不要把模型 Token、OAuth 凭据或这个文件提交到仓库。

社区镜像**没有指定账号的生图邮箱白名单**，但这不代表绕过上游授权或允许匿名使用；建议为模型设置额度和速率限制。

### 3. 输入昵称，初始化自己的 PUBG 小队

用本地编辑器把 PUBG API Key 存入 `.local/pubg-api-key`，再将下面的示例昵称换成队友的游戏昵称。

```bash
node scripts/init-pubg-team.mjs \
  --players PlayerOne,PlayerTwo,PlayerThree,PlayerFour \
  --platform steam \
  --team-id my_squad \
  --label "我的开黑小队" \
  --api-key-file .local/pubg-api-key
```

程序会从官方 PUBG API 解析游戏昵称，并生成 Git 忽略的 `.local/pubg-team.json`。

这里的 **`team.id` 是本地自定义 ID**，不是 PUBG 官方分配的小队 ID；每位玩家的 `players[].id` 才是官方 Account ID。WhatsApp 发送者与 PUBG 账号是另一层身份关联，“我的战绩”等第一人称查询需要单独绑定身份。

### 4. 启动 OpenClaw 并连接 WhatsApp

```bash
docker compose --env-file infra/community/.env \
  -f infra/community/compose.yaml --profile pubg up -d --build

docker compose --env-file infra/community/.env \
  -f infra/community/compose.yaml --profile pubg \
  exec openclaw node dist/index.js channels login --channel whatsapp
```

手机扫描二维码即可开始配对。社区配置默认 **私聊 Pairing、群聊禁用、最小工具权限**。群聊需要你手动启用白名单、指定群组，并推荐要求 @机器人 后才触发。

配对后，先在私聊里问「昨天的小队战绩怎么样？」。如需排查连接或账号问题，请查看以下指南。

- [社区 Docker 部署指南](infra/community/README.md)
- [PUBG 小队初始化与身份绑定](docs/COMMUNITY_PUBG_SETUP.md)

## 数据从哪里来

```mermaid
flowchart TB
  WA["WhatsApp / Telegram"] --> LAB["Lab · OpenClaw Agent"]
  LAB --> LP["OpenClaw PUBG Tools"]
  LP --> DOMAIN["共享 PUBG Domain / Telemetry"]
  DOMAIN --> API["PUBG 官方 API"]
  LP --- LDB[("Lab · SQLite")]
  LAB --> LMODEL["Lab 独立模型路由"]
  LAB -.-> EXT["可选 HomeLab 扩展"]
```

9Router 负责模型路由。比赛详情和事件记录存储在本地 SQLite。社区配置支持按需刷新，定时预取和日报需自行启用。

<details>
<summary>查看缓存、增量同步与定时预取细节</summary>

查询时先检查本地是否已有比赛详情和事件记录。缺少哪一场，就补齐哪一场。

| 机制 | 实际工作方式 | 好处 |
| --- | --- | --- |
| **比赛增量同步** | 刷新玩家比赛列表后，对比 SQLite 已有的 `matchId`，只请求尚未缓存的 Match 详情 | 已看过的对局不反复下载 |
| **Telemetry 特征缓存** | 首次获取赛事事件后，解析并持久化到 SQLite；按 **Match ID + 解析器版本 + 特征版本** 区分缓存 | 友伤、踢人、战斗复盘等重复查询可直接复用 |
| **限量预取和失败重试** | 预取一次默认最多处理 **20 场**、**并发 2**；失败或待处理项记录到 SQLite，按退避时间重试（最长延迟 24 小时） | 避免一次请求过多，失败后能继续补齐 |
| **定时数据同步与日报** | 支持用 OpenClaw Cron 调用预取工具，汇总前一自然日新增/命中/失败情况 | 在有人提问前准备数据，同时保留同步记录 |
| **数据新鲜度与降级** | 查询默认先刷新比赛列表，再使用本地比赛与 Telemetry 缓存；上游失败时可返回带 **STALE / PARTIAL** 标识的已有数据 | 不把旧数据伪装成最新完整战绩 |

### 一次查询的数据路径

```text
定时预取 / 用户主动查询
        │
        ▼
  PUBG 玩家比赛列表
        │  比对 SQLite 已有 matchId
        ├── 已存在 ────────────────────────┐
        └── 新比赛 → 获取 Match 详情 ──────┤
                                          ▼
                                  SQLite 比赛缓存
                                          │
                         如需友伤、踢人或复盘事实
                                          ▼
                           查询 Telemetry 特征缓存
                         ├── HIT：直接读取解析结果
                         └── MISS：下载 → 解析 → 写入缓存
                                          │
                                          ▼
                               确定性统计 / 证据引用
                                          │
                                          ▼
                             OpenClaw 组织 WhatsApp 回复
```

### 定时任务如何运行？

项目已经提供 `pubg_prefetch_telemetry`（增量同步与预取）和 `pubg_telemetry_sync_report`（按日期生成同步报告）两个 OpenClaw 工具。在原有个人生产部署中，使用的调度配置为：

| 任务 | Cron 表达式 | 时区 | 用途 |
| --- | --- | --- | --- |
| 每小时预取 | `5 * * * *` | `Asia/Shanghai` | 整点后第 5 分钟发现新对局，补齐缺失 Telemetry |
| 每日汇总 | `0 0 * * *` | `Asia/Shanghai` | 统计前一自然日同步结果，并可交给通知流程 |

**社区版说明：** 当前 `infra/community/compose.yaml` **包含预取工具及 SQLite 持久化能力，但尚未自动注册 Cron 任务，也未内置作者的通知配置**。需要自行配置调度后，才会按小时自动执行。未配置定时任务时，用户查询仍可触发按需刷新与缓存写入。

默认查询仍会刷新官方比赛列表。只有明确选择缓存读取时，才会使用 `freshnessMs` 的 5 分钟有效期。

底层数据接口由 `@lab/pubg-domain` 提供。可在 [PUBG Skill](plugins/pubg/skills/pubg/SKILL.md) 查看各工具的调用范围。

</details>

## 安全和隐私

| 领域 | 社区发行默认值 |
| --- | --- |
| 管理端口 | 9Router 和 OpenClaw 均只暴露到 `127.0.0.1` |
| WhatsApp 私聊 | 首次配对授权 |
| WhatsApp 群聊 | 默认关闭，明确白名单后才启用 |
| OpenClaw | 最小权限，仅额外开放 PUBG 工具 |
| 模型与游戏密钥 | 用户自备，存储在被忽略的本地文件或独立 Docker 数据卷 |
| 原生产账号隔离 | 独立的私有文件，社区镜像不包含个人账号信息 |

**历史与安全边界：** 2026-10-12 已重写 8 个公开分支和 2 个 Tag，并对已知私人账号策略及标识进行脱敏。但旧 PR 引用（如 PR #1、#2）、直接 SHA 链接及 GitHub 缓存仍可能保留旧对象；已向 GitHub Support 申请审查，不能保证这些历史副本已消失。公开源码不等于安全审计认证。请勿在 Issues、日志或截图中公开 Token、私钥、手机号/JID、真实 PUBG Account ID 或其他仍有效的个人认证信息；是否公开自己的域名与主机名由部署者自行决定。

完整安全与发布清单：[Community Privacy & Release Gate](docs/COMMUNITY_PRIVACY_RELEASE_GATE.md)。

## 开发与扩展

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build:pubg
pnpm typecheck:pubg
pnpm test:pubg
node --test scripts/test-init-community.mjs
node --test scripts/test-init-pubg-team.mjs
node infra/docker/casaos/9router/test-runtime-policy.mjs
pnpm check:secrets
```

| 源码目录 | 用途 |
| --- | --- |
| [`plugins/pubg/`](plugins/pubg/) | OpenClaw PUBG 工具 |
| `@lab/pubg-domain` | Lab 使用的 PUBG API、统计、时间与 Telemetry |
| [`packages/identity/`](packages/identity/) | 身份与外部游戏账号绑定 |
| `@lab/presentation` | 多渠道结果展示 |
| `@lab/pubg-intelligence` | PUBG 数据分析 |
| `@lab/pubg-reply` | PUBG 回复与证据展示 |
| [`infra/community/`](infra/community/) | 社区 Docker / 9Router 模型路由 / 安全默认配置 |
| [`integrations/openclaw/`](integrations/openclaw/) | OpenClaw 集成 |
| [`plugins/amadeus/`](plugins/amadeus/) | Lab 可选的 HomeLab 扩展插件 |
| [`apps/pubg-saas/`](apps/pubg-saas/) | Gate 已冻结 · KOOK AI SDK Agent、多租户授权与数据访问 |
| [`infra/pubg-saas/`](infra/pubg-saas/) | Gate 已冻结 · 独立 Gateway、Worker、PostgreSQL 与 Compose 部署模板 |

**原生产环境维护者**请在更新前核对私有生图账号策略，缺少本地策略文件会导致部署被拒绝。请查看 [OpenClaw 运维文档](integrations/openclaw/README.md)、[9Router 维护文档](infra/9router/README.md) 和 [私有策略迁移指南](docs/PRODUCTION_9ROUTER_POLICY_MIGRATION.md)。社区用户不要执行个人生产的 `--apply` 部署脚本。

## 版本与许可

正式版使用 `lab/vX.Y.Z` 标签，见 [Releases](https://github.com/ChristmasFox/amadeus-lab/releases)。候选版通过提交 SHA 和镜像摘要识别。产品版本以 [VERSION](VERSION) 为准，发布流程见 [Lab CI/CD](docs/LAB_CICD.md)。[Gate 已冻结](docs/GATE_FREEZE.md)，相关目录仅供归档。

欢迎通过 [Issues](https://github.com/ChristmasFox/amadeus-lab/issues) 提交建议和脱敏后的错误信息。

**许可证：[MIT License](LICENSE)**（项目原创源码与文档）。允许按 MIT 条款使用、修改、再分发和商用；请保留原版权及许可声明。OpenClaw、9Router、PUBG API、依赖库及第三方模型/素材仍分别受其自身许可证、服务条款或商标权约束，本仓库的 MIT 许可证不授予其额外权利。

---

*El Psy Kongroo.*
