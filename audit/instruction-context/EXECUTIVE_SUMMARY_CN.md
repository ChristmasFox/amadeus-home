# Agent 指令审计：一页摘要

**结论：这次编码任务没有证明长指令值得占用上下文。** 预注册规则要求较大的文本集同时满足“中位数至少高 2 分”和“3 次中至少赢 2 次”；领域规则和完整规则都未达标，因此根指令只保留自动化无法判断的任务范围、授权和安全边界。

## 实测

| 条件 | 加载文本 | 探针结果 | 总分中位数 |
|---|---:|---:|---:|
| C：最小根规则 | 98 B | 7/8、7/8、7/8 | 4 |
| B：领域规则 | 13,144 B | 6/8、7/8、8/8 | 4 |
| A：完整规则及 25 个技能 | 129,317 B | 7/8、7/8、7/8 | 4 |

B 有一次满探针得 10 分，但另两次各 4 分，故中位数仍是 4；B 对 C 只赢 1/3 次。A 对 B 的中位数也没提高，赢 0/3 次。A 组还有 5 次读取工程政策、2 次读取工作流文档，并尝试查询不存在的 Goal 状态，却没有提升中位数。编码模型为 `gpt-6-luna`；盲评由独立的 `gpt-5.6-luna` 完成。A 的前三次因 32 KiB 限制被截断，只作诊断，不计入 A-full 评分。

## 例子：什么删了，怎么防止复发

- **错误事实被代码取代：** Gate Memory 文档曾写 `GATE_MEMORY_READ_ENABLED` 缺省即关闭；实际默认由 `gate-memory-feature-flags.ts` 和测试定义。文档现改为源码指针；架构检查和回归夹具会拒绝旧说法。
- **可执行的上下文上限：** 根 `AGENTS.md` 从 21,359 B 缩至 564 B；架构检查限制在 2,048 B，超限夹具已通过验证。
- **重复流程变成源码入口：** 开发工作流和验证矩阵不再手抄路径/命令，改指向 `developer-workflow.sh`、`devctl.py` 及其测试。

基线库存为 210 个文件、1,143,541 B（25 个技能、50 个规格文档、65 条历史记录、14 个运行时提示种子；无 Cursor 规则）。逐文件清单和逐次成绩见[完整报告](/Users/nyannyan/orca/workspaces/amadeus-home/instruction-context-audit/audit/instruction-context/REPORT.md)、[成绩表](/Users/nyannyan/orca/workspaces/amadeus-home/instruction-context-audit/audit/instruction-context/experiment/scorecard.tsv)和[未单独打开文件清单](/Users/nyannyan/orca/workspaces/amadeus-home/instruction-context-audit/audit/instruction-context/NEVER_OPENED.tsv)。

**限制：** 这是一个共享 HomeLab/NAS 单位格式编码任务；它否定的是把大包文本整体塞进此类编码任务的上下文，并未证明某个能力技能在对应产品任务中无用。技能仍作为独立运行时能力说明保留。

验证：`pnpm test:architecture`、`pnpm check:architecture`、`pnpm check:secrets`、`git diff --check` 均通过。
