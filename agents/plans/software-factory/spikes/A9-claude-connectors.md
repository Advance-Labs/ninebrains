# A9: stop claude.ai connectors loading in a session

**Answer: yes.** Read 2026-12-24.

<https://code.claude.com/docs/en/mcp#disable-claude-ai-connectors>:

> To turn off the claude.ai connectors that Claude Code fetches itself, set the
> `disableClaudeAiConnectors` setting to `true` in any settings scope

> You can also set the `ENABLE_CLAUDEAI_MCP_SERVERS` environment variable to `false`

`true` is honored from any scope even against a managed `false`
(<https://code.claude.com/docs/en/settings>).

`--strict-mcp-config` (<https://code.claude.com/docs/en/cli-reference>) skips servers from
`.mcp.json`, `~/.claude.json` and plugins. Its row does not name claude.ai connectors, so **set
both**. It can still load the built-in `claude-artifacts` server.

## For H-05

- Lanes and the Brain already pass `--settings` and `--strict-mcp-config`
  (`core/features/brain/node/launch-config.ts`): add `"disableClaudeAiConnectors": true` to that
  settings file. No separate `CLAUDE_CONFIG_DIR` is needed.
- `ENABLE_CLAUDEAI_MCP_SERVERS` is not in `AGENT_ENV_VARS`; setting it in the app's env would not
  reach allowlisted spawns. Prefer the setting.
- Connectors delivered by a cloud host or the Claude desktop app are outside this setting. Lanes are
  terminal sessions. F1 should check `/mcp` in a launched lane.
