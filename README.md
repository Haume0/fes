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
| `/` | commands, both those of Fes and the agent's own |
| `@` | file paths |
| `↑` | earlier messages in this folder, or the queued one to edit it |
| `tab` | choose the next agent or account; it opens when you start typing |
| `/use codex` | go straight to one, or click its name |
| `/model`, `/effort`, `/permissions` | the agent's own settings; `/model fable` picks directly |
| `shift+tab` | change the mode, without the ones that never ask |
| `/resume`, `/clear` | open an earlier conversation, start a new one |
| `ctrl+o` | show diffs and command output |
| `esc` | stop the reply |
| `shift+enter`, `alt+enter` or `ctrl+j` | new line |
| `ctrl+c` | stop or clear the input; twice to leave |
| `?` | show the shortcuts |

A message sent while the agent works is delivered when it finishes.

An agent that joins later gets the messages it has not seen as text. That includes which tools ran, but not their full output. A command sent right after a switch goes without them; they follow with the next message.

## More accounts

```bash
fes profile add claude-2    # opens Claude Code's own login
```

Then `/use claude-2` continues the same session on that account. An extra account shares the session files of the installed agent, but not its settings, skills and MCP servers. This works for Claude Code and Codex.

Conversations and extra accounts are stored in `~/.fes`.

## Development

`bun run typecheck` and `bun test`. The tests drive the TUI with the real agent binaries and a fake API; the OpenCode test is skipped when `opencode` is not installed.
