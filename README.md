<p align="center">
  <img src="docs/fes.png" width="200" alt="A red fez, tilted, that dissolves into dither pixels">
</p>

<h1 align="center">Fes</h1>

<p align="center">
  <strong>Give your agent a fes.</strong><br>
  One conversation in your terminal, with any coding agent or account.
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#switching">Switching</a> ·
  <a href="#more-accounts">More accounts</a> ·
  <a href="#keys-and-commands">Keys and commands</a>
</p>

Every coding agent keeps its conversations to itself. Start something in Claude Code, move to Codex, and you explain it all again.

In Fes the conversation belongs to you, not to the agent. Claude Code, Codex, OpenCode and Antigravity do the work, and you change between them in the middle of a conversation. **Heads change, the fes stays.**

![Claude fixes a bug, then Codex writes the test for it in the same conversation](docs/switch.png)

Fes is not another agent or model. It is a client for the agents you already have, and it uses their own login and settings. There is no server; everything Fes stores is in `~/.fes` on your computer.

## Install

You need at least one of these agents, installed and logged in:

- Claude Code 2.1.327 or newer
- Codex 0.166 or newer
- OpenCode
- Antigravity CLI (`agy`)

Install Fes with [Bun](https://bun.sh):

```bash
bun add -g fes-agent
```

<details>
<summary>Without Bun</summary>

Every [release](https://github.com/Haume0/fes/releases/latest) has Fes as a single file for Windows, Linux and Macs with Apple silicon. On macOS and Linux this puts it in `~/.local/bin`, which has to be on your `PATH`:

```bash
mkdir -p ~/.local/bin && curl -fsSL "https://github.com/Haume0/fes/releases/latest/download/fes-$(uname -s | sed 's/Darwin/macos/;s/Linux/linux/')-$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/').tar.gz" | tar -xz -C ~/.local/bin
```

On Windows, unpack `fes-windows-x64.zip` into a folder on your `PATH`. The files are not signed, so Windows can warn you the first time, and macOS too when you download with a browser.

</details>

Then start it in the folder you want to work in:

```bash
fes
```

`fes --continue` opens the last conversation in that folder again.

The list of agents in Fes shows the missing ones too, with how to install them. If one is already installed in an unusual place, paste its path there, or run:

```bash
fes path codex ~/tools/codex
```

When a new version is out, Fes shows it at the top. `fes update` installs it.

The first start downloads the adapters that connect Fes to Claude Code and Codex, about 100 MB, into `~/.fes`.

> [!NOTE]
> Fes is at an early stage. The tests pass on Windows, macOS and Linux, but only Windows sees daily use so far.

## Switching

Press `tab` twice and choose who continues, or type `/use codex`.

![The list of agents and accounts, with how much of each limit is used](docs/agents.png)

The list shows how much of each limit is used and when it resets for Claude Code, Codex, and Antigravity. OpenCode quota is unknown. When you reach a limit, Fes asks whether to continue with another agent or account. It never switches on its own.

| From | To | What happens |
|---|---|---|
| `claude` | `claude-2` | The same session continues on the other account. |
| `codex` | `codex-2` | The same, unless Codex cannot read the other account's session. Then it continues from the messages. |
| `claude` | `codex` | Codex gets the messages it has not seen, then your new one. |

A different agent gets the original messages, not a summary. It sees which tools ran but not their full output, and nothing of the other agent's thinking. In a very long conversation the oldest messages are left out.

## A second opinion

`/ask codex is this right?` asks another agent or account without switching to it. It reads the conversation and the project and answers once. Your agent sees the answer with your next message, so you can go on with "fix that".

- It cannot change your files, whatever you allow in its own settings. Claude Code and Codex can still run commands that only read, such as `git diff`. OpenCode can only read and search files.
- Every question starts a new session with the whole conversation and counts towards the limit of that account.
- `/ask` alone shows the list. Antigravity is not in it yet.

For `/ask` and `/btw`, choose **Use defaults** or pick a model and its effort level. **Set as default** remembers the selection for both commands on that account. Reset it under `/config` to choose again. These choices leave the main session unchanged.

## A quick question

`/btw what does this function do?` asks the agent you are working with, also while it works. Close the answer to discard it, or press `m` or click `[Move to chat]` to keep the question and answer. Fes adds them after any active reply and includes them with your next message without starting a new turn.

It answers in a second session that gets the messages of the conversation. It can read a file but not change one, and counts towards the same limit. Antigravity cannot do this yet.

## Handing over a task

`/delegate antigravity write the tests for the cart` lets your agent hand a task to another one, like a subagent from another company. Your agent writes down what the other one has to know, and you go on talking while it works in the background. When it is done, its work and its report appear in the conversation, and your agent checks them.

- Choose a model and effort after entering the task, or use the agent’s defaults. An explicit model such as `/delegate codex (GPT-5.5) write the tests` skips the picker and uses that model’s default effort.
- Plain words work too, such as "let codex do this". Your agent only does it when you ask, because it uses the limits of the other account.
- The other agent has the permissions of its own settings. What it wants to ask shows up in Fes with its name.
- With an empty input, `↓` selects the first delegated agent. Use `↑`/`↓` to move, `enter` or a click to open, and `x` to stop the selected task. `↑` above the first task returns to the input.
- The list stays visible in a task conversation. Select `main` or press `esc` to return. Use `pageup`/`pagedown` to scroll and `ctrl+o` for transcript details. `!` marks a task waiting for an answer, and completed tasks stay until you open and leave them.
- `/tasks` opens the task list. Select an agent to watch its conversation or a command to see its output. Leaving Fes stops everything.
- Going back also takes back what the other agent changed since that message.

Press `ctrl+g` or click the background task count to list commands in the input area. Press `enter` to see output, `x` to stop the command, and `esc` to go back to the list or your draft.

A command that Claude Code leaves running in the background, such as a server, appears in the task list. Claude Code goes on by itself when the command ends, including when it is working on a delegated task.

## Sharing skills

Your agents can use each other's skills, also those that Claude Code syncs from claude.ai. When Codex needs one that only Claude Code has, it asks Fes, and Fes asks you: this time, always in this folder, or not. If you answer late, the agent does not wait for it. It gets the skill as soon as you allow it.

- Name them in a message yourself, as many as you want: `use claude@low-poly and codex@imagegen for a chest`. The agent gets them right away, without a question. This also works while it is working, and with `/delegate`, `/ask` and `/btw`.
- `/` and a part of the name finds a skill anywhere in a message, and `claude@` lists the ones of Claude Code. `/skill` lists all of them.
- Outside Fes, `fes skill` lists them and `fes skill claude@low-poly` prints one. Tell any agent that can run commands to use it, or write it in the `AGENTS.md` of your project: "When a skill is missing, find it with `fes skill` and read it with `fes skill <name>`." Fes asks nothing there.
- An agent that was handed a task with `/delegate` can ask for skills too.
- Nothing is copied. Fes reads the skill where it is, so a change to it counts at once.
- A skill that needs a tool only its own agent has may not work completely in another one.
- What you always allow is in `~/.fes/settings.json`, under `allowedSkills`.

## Image previews

When an agent reads an image, takes a screenshot or generates an image, Fes shows a preview below the tool or reply if the agent shares the image or a local image path. Click the preview or **Expand** to fill the terminal. Click again or press `esc` to return to your draft.

Fes uses Kitty graphics or SIXEL when the terminal supports it, and colored blocks otherwise. It does not download remote images. On resume, a local file shows its current contents. Images sent as bytes stay in the local conversation and are not forwarded when you switch agents.

## Reviewing changes

Press `ctrl+x` to go through everything that is not committed, file by file, with the agent that changed it.

![The review screen with the diff of one file](docs/review.png)

## Going back

Press `esc` twice (or type `/rewind`), choose one of your messages and what to take back: the conversation and the code, only the conversation, or only the code. The message returns to the input, so you can change it and send it again.

- Only what the agents changed is taken back, also when a command of theirs did it. Your own edits stay, except those you make while an agent works. If you changed the same lines, Fes leaves that file as it is and says so before you choose.
- Claude Code and Codex remember everything up to that point. OpenCode and Antigravity start again from the messages that are left.
- Took back too much? `/rewind` also has **Bring back the code**.
- The code part needs a git project. Fes keeps its copies in `~/.fes/snapshots` for 30 days and leaves your repository alone. Ignored files, and new files over 2 MB, are not part of it.

## More accounts

Press `tab` twice and choose `+ claude account` or `+ codex account`. The login page opens in your browser, and the conversation continues on the new account. The agent's own CLI does the login; Fes never reads or stores a token.

An extra account has its own login and shares the rest with the installed agent: sessions, instructions, settings, skills, plugins and MCP servers.

<details>
<summary>Exceptions and custom names</summary>

- An MCP server that needs a login asks for it once per account.
- A Claude Code `settings.json` with an API key in it is not shared, because the key would win over the account's login.
- On Windows, files such as `CLAUDE.md` are copied to the account when the original changes, because linking them needs administrator rights.
- `ctrl+r` in the list of agents (`tab` twice) gives one a name of your choice, such as `bob`, which `/use`, `/ask` and `/delegate` take too. It is only what Fes shows, so the login and the conversations stay.
- `ctrl+d` twice deletes one from the list. Its conversations stay. Fes does not log it out, so the login of an extra account stays in `~/.fes/profiles`.

</details>

> [!IMPORTANT]
> Fes is not affiliated with Anthropic, OpenAI, OpenCode or Google. Check your provider's terms before you use a subscription or several accounts through another client.

## Run an agent without opening the TUI

```sh
fes run claude "Summarize this project" --read-only
fes run "Work Claude" "Review this patch" --model sonnet --cwd ./project --json --timeout 90
git diff | fes run opencode "Summarize these changes"
```

Use an agent name, an extra account such as `claude-2`, or its display name. Piped text is appended to the prompt or used on its own. Plain stdout contains the final answer, and `--json` returns one object even on failure. Diagnostics go to stderr.

Mention a skill as `claude@low-poly` in the prompt or piped text to include it immediately. The Fes skill tool can read skills you have always allowed in that folder. Use `--allow-skills` to let it read any skill offered by the tool. If access is denied, Fes prints a hint on stderr and the run continues. Skill access also works with `--read-only` when the agent supports MCP tools in that mode.

To call Fes from another agent, give it a shell command such as `fes run codex "Give a second opinion on this change" --read-only --timeout 60`. Claude Desktop needs shell access to run Fes. Each call opens a fresh session. Fes handles its own skill tool permission automatically. Other permission requests and questions cancel the turn with exit code 4. Timeout exits with 124 and Ctrl+C exits with 130.

## Keys and commands

| Key or command | What it does |
|---|---|
| `tab` `tab` | choose the agent or account, or add an account |
| `/` | commands of Fes and of the agent |
| `@` | file paths |
| `!git status` | run a shell command; the agent sees the output with your next message |
| `/model`, `/effort`, `/permissions` | settings of the agent; `/model fable` picks directly |
| `shift+tab` | change the mode, without the ones that never ask |
| `ctrl+x` | review the changes |
| `ctrl+r` | search the earlier messages in this folder |
| `↓` | focus delegated agents from an empty input |
| `ctrl+g` | list background commands in the input area |
| `esc` | stop the reply |
| `esc` `esc` | clear the input, or go back to an earlier message, with or without the code |
| `?` | show the shortcuts |

<details>
<summary>All the others</summary>

| Key or command | What it does |
|---|---|
| `↑` | take pending messages back into the input, or recall earlier messages in this folder |
| `ctrl+enter` | queue this message until the reply ends, even when **Preferred follow-up** is set to `steer` |
| `ctrl+v` | paste an image; dragging an image file into the terminal works too. A long text is shown as `[Pasted text #1 +20 lines]` and sent in full |
| `ctrl+o` | show diffs and command output in the conversation, or click one to show only that |
| `ctrl+t` | hide or show the to-dos |
| `ctrl+b` | move the running command of Claude Code to the background, so that it goes on by itself |
| `ctrl+s` | put the draft aside; it comes back after the next message |
| `alt+p` | choose the model |
| `shift+enter`, `alt+enter`, `ctrl+j` or `\` and `enter` | new line |
| `ctrl+c` | stop or clear the input; twice to leave, like `ctrl+d` |
| `/ask codex is this right?` | ask another agent without switching to it |
| `/btw what does this do?` | ask a quick question and optionally move it to chat |
| `/use codex` | go straight to an agent or account |
| `/resume`, `/clear` | open an earlier conversation or start a new one. The newest conversation is at the bottom. Press `↑` for older ones, `ctrl+a` for all projects or `ctrl+d` twice to delete one |
| `/delegate codex fix the build` | hand a task to another agent, which works in the background |
| `/limits` | see each account’s last known quota and reset times, most remaining first, without asking an agent |
| `/tasks` | see or stop what runs in the background |
| `/skill` | choose a skill of any agent for your message, where it becomes `claude@low-poly` |
| `/copy` | copy the last reply, or one of the code blocks in it |
| `/config` | the settings of Fes: what a message does while an agent works, notifications, and the agent Fes starts with |
| `/cd ../website` | move the conversation and the agent to another folder; changes from before cannot be taken back after that |
| `/rename checkout bug` | give the conversation a name for the `/resume` list |
| `/account`, `/login` | add an account, log in to the current one again |
| `/path` | see or change where an agent is installed |
| `/diff` | review the changes |

</details>

You can keep typing while the agent works. With **Preferred follow-up** set to `steer`, your message waits above the input until the agent finishes its running tools. Fes then sends it to Claude Code, Codex or OpenCode. If there is no tool call, the message goes out when the reply ends. Antigravity, shell commands and most slash commands wait for the end of the reply.

To wait for the end of every reply, choose `queue` in `/config`. For just one message, use `ctrl+enter` if your terminal distinguishes it from `enter`.

- Press `↑` on the first line to bring pending messages back above your draft. Shell commands stay in the queue unless there is only one and the input is empty.
- Press `esc` to stop the current reply and send what is waiting. Your draft stays in the input.
- Click **Send now** below a message to stop the reply and send that message first. Click **×** to remove a message.

When you are in another window, Fes sends a notification as soon as the agent is done or waits for your answer. In a terminal without notifications it rings the bell. You can turn this off in `/config`.

## Development

```bash
git clone https://github.com/Haume0/fes.git
cd fes
bun install
bun link            # makes `fes` run this folder
bun run typecheck
bun test
```

Fes is written in TypeScript with [OpenTUI](https://github.com/anomalyco/opentui) and talks to the agents over the [Agent Client Protocol](https://agentclientprotocol.com). The tests drive the interface with the real agents and a fake API, so they do not use your accounts. The OpenCode and Antigravity tests are skipped when `opencode` or `agy` is not installed.

## Why "Fes"?

If the model is the head, Fes is what you put on it. *Fes* is Turkish for the hat.
