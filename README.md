# Fes

Give your agent a fes. One conversation, any agent or account.

This is a prototype: a plain terminal chat that checks whether a conversation survives switching between Claude Code and Codex accounts.

Needs [Bun](https://bun.sh) and an installed Claude Code (2.1.327 or newer) or Codex (0.166 or newer).

```bash
bun install
bun link    # makes the `fes` command available
fes         # start in the folder you want to work in
```

Fes uses the `claude` and `codex` you already have, with their login and settings. In the chat, `/use codex` continues with the other agent and `/help` lists the commands. `fes --continue` reopens the last conversation in the folder.

## More accounts

```bash
fes profile add claude-2    # opens Claude Code's own login
```

Then `/use claude-2` continues the same session on that account. An extra account shares the session files of the installed agent, but not its settings, skills and MCP servers.

Conversations and extra accounts are stored in `~/.fes`.
