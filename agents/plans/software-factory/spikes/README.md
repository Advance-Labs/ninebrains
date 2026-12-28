# S0-a results: docs and code read

Read on 2026-12-24 at `origin/main` `63323e647`. Vendor docs and repo code only. Nothing was run
against GitHub or Slack, so every "yes" from docs is untested live.

| Row                                             | Answer           | Result                                                                                                                       | Changes                                      |
| ----------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| [A4](A4-slack-bot-read.md)                      | yes              | An internal app's bot token reads its DMs and channels at Tier 3. Plain Web API polling                                      | No Socket Mode; `slack-app-token` not needed |
| [Monitor reads](monitor-reads.md) (replaces A5) | partial          | Repo events: yes. GraphQL `involves:` with an installation token is not documented                                           | P tests it first; GraphQL has no free 304s   |
| [A6](A6-rulesets-and-tokens.md)                 | partial          | Narrowed tokens: yes. Own-PR merge blocked: yes. **Update branch dismisses approval.** 0 approvals + Code Owners: not stated | U-1 step 7: leave "up to date" off           |
| [A7](A7-ruleset-reads.md)                       | partial          | `rules/branches`: yes (Metadata read). Bypass actors: needs ruleset **write**                                                | K-04 stays held                              |
| [A8](A8-per-project-pat.md)                     | yes, with limits | A PAT gets in only through `gh` CLI import. ACP and factory sessions get no helper at all                                    | No H-05a. U-1 step 4 wording                 |
| [A9](A9-claude-connectors.md)                   | yes              | `disableClaudeAiConnectors` / `ENABLE_CLAUDEAI_MCP_SERVERS=false`                                                            | No separate `CLAUDE_CONFIG_DIR`              |
| [A13](A13-collaborator-permission.md)           | yes              | Metadata read is enough                                                                                                      | None                                         |
| [A14](A14-delegated-bypass.md)                  | **no**           | Delegated bypass needs GitHub Secret Protection. **The builder PAT can also bypass through the REST API**                    | U-1 step 9 and design C21                    |
| [Release secrets](release-secret-jobs.md)       | done             | `jobs.build` and `jobs.release` in `release.yml`                                                                             | U-1 step 9b; `release/**` conflict           |
