# Fes

Give your agent a fes. One conversation, any agent or account.

This is a prototype: a plain terminal chat that checks whether a conversation survives switching between Claude Code and Codex accounts.

Needs [Bun](https://bun.sh).

```bash
bun install
bun link                    # makes the `fes` command available
fes profile add claude-1    # opens Claude Code's own login
fes profile add codex-1
fes                         # start in the folder you want to work in
```

In the chat, `/use codex-1` continues with another profile and `/help` lists the commands. `fes --continue` reopens the last conversation in the folder.

Everything is stored in `~/.fes`. Your own `~/.claude` and `~/.codex` are not touched, so their settings, skills and MCP servers are not used either.
