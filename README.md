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
| `!git status` | run a shell command; the agent sees the output with your next message |
| `ctrl+v` | paste an image; dragging an image file into the terminal works too |
| `↑` | earlier messages in this folder, or the last queued one to edit it |
| `↓` | review the changes that are not committed, file by file |
| `tab` `tab` | choose the agent or account, or add an account |
| `/use codex` | go straight to one |
| `/model`, `/effort`, `/permissions` | the agent's own settings; `/model fable` picks directly |
| `shift+tab` | change the mode, without the ones that never ask |
| `/resume`, `/clear` | open an earlier conversation, start a new one |
| `ctrl+o` | show diffs and command output |
| `esc` | stop the reply |
| `shift+enter`, `alt+enter` or `ctrl+j` | new line |
| `ctrl+c` | stop or clear the input; twice to leave |
| `?` | show the shortcuts |

A message or `!` command sent while the agent works waits until it finishes.

Next to the input is how much of the limit is used, such as `5h 71% · 7d 9%`. The list of agents shows it for all of them, and when it resets. Only a running agent reports this, so for the others Fes shows the last known state. When a limit is reached, Fes asks whether to continue with another agent or account; it never switches on its own.

An agent that joins later gets the messages it has not seen as text. That includes which tools ran, but not their full output. A command sent right after a switch goes without them; they follow with the next message.

## More accounts

Press `tab` twice and choose `+ claude account` or `+ codex account` (or `/account`). The login page opens in the browser, and the conversation continues on the new account. `/login` logs in to the current one again. For a name of your choice there is `fes profile add claude-work` outside the chat.

An extra account has its own login and shares everything else with the installed agent: sessions, instructions, settings, skills, plugins and MCP servers. Two exceptions: MCP servers that need a login ask for it once per account, and a Claude Code `settings.json` that contains an API key is not shared, because the key would win over the account's login. On Windows, files such as `CLAUDE.md` are copied to the account when the original changes, because linking them needs administrator rights.

Conversations, pasted images and extra accounts are stored in `~/.fes`.

## Development

`bun run typecheck` and `bun test`. The tests drive the TUI with the real agent binaries and a fake API; the OpenCode test is skipped when `opencode` is not installed.
