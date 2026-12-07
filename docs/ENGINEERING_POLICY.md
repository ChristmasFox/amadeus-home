# Engineering policy

Scripts, types, tests, and CLI help define technical checks and command behavior. This file keeps only the human authorization boundaries.

- A Goal or repository document defines acceptance and recorded facts; it does not grant permission to change a live system.
- Before a deployment, promotion, data-changing operation, destructive action, or security-sensitive host change, get explicit user authorization, verify the live target, and confirm a recovery path. External mutations use the operation's explicit apply option.
- Lab and Gate have independent runtimes, data, and release paths. A formal Lab release requires the user's 「正式部署」 instruction. Gate-Staging/Prod promotion requires explicit approval; Gate-Local candidate work keeps M2 paused.
- Use `pnpm workflow:plan` for changed-path verification guidance. Run `pnpm check:secrets` before committing.
