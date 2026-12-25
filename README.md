# Fes

Give your agent a fes. One conversation, any agent or account.

Fes is a terminal client for the coding agents you already have. Claude Code, Codex and OpenCode do the work; Fes keeps the conversation, so you can start it with one agent and continue with another.

Needs [Bun](https://bun.sh) and at least one of: Claude Code (2.1.327 or newer), Codex (0.166 or newer), OpenCode.

```bash
bun install
bun link    # makes the `fes` command available
fes         # start in the folder you want to work in
```

Fes uses the installed agents with their own login and settings. `fes --continue` reopens the last conversation in the folder.

## In the chat

| Key or command | |
|---|---|
| `tab`, `shift+tab` or `/use` | continue with another agent or account |
| `/model`, `/effort`, `/mode` | the agent's own settings |
| `/resume`, `/new` | open an earlier conversation, start a new one |
| `ctrl+r` | show diffs and command output |
| `esc` | stop the reply |
| `shift+enter`, `alt+enter` or `ctrl+j` | new line |
| `ctrl+c` | stop, clear the input, then leave |

A message sent while the agent works is delivered when it finishes. The agent's own slash commands work too.

An agent that joins later gets the messages it has not seen as text. That includes which tools ran, but not their full output.

## More accounts

```bash
fes profile add claude-2    # opens Claude Code's own login
```

Then `/use claude-2` continues the same session on that account. An extra account shares the session files of the installed agent, but not its settings, skills and MCP servers. This works for Claude Code and Codex.

Conversations and extra accounts are stored in `~/.fes`.

## Development

`bun run typecheck` and `bun test`. The tests drive the TUI with the real agent binaries and a fake API; the OpenCode test is skipped when `opencode` is not installed.
