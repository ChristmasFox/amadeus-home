# Engineering policy

Scripts, types and tests describe technical behavior. The user's instructions and [repository rules](../AGENTS.md) determine what is authorized.

- [Gate is frozen](GATE_FREEZE.md) across all environments. The previous Gate-Local standing approval and M2 resumption plan are revoked. Exclude Gate work from Lab, research, and shared dependency changes.
- For ordinary Lab work, follow the standing authorization to merge verified changes, push `main`, and monitor automatic deployment. Only the automatic runner may build, tag or deploy OpenClaw. Post-deployment WhatsApp tests are limited to the confirmed 测试群.
- A formal Lab release requires the user's 「正式部署」 instruction. Other deployments, promotions, external writes, data-changing, destructive or security-sensitive host operations require separate explicit authorization. Verify the live target and recovery path and use the operation's explicit apply option.
- Use `pnpm workflow:plan` for changed-path verification guidance. Run `pnpm check:secrets` before committing. A Goal, old approval record or runtime setting grants no additional permission.
