import type { PasteEvent, TextareaRenderable } from "@opentui/core";
import { flushSync, useKeyboard, useRenderer } from "@opentui/react";
import { basename } from "node:path";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { Chat, ChatState } from "../chat.ts";
import { listPrompts } from "../db.ts";
import { listFiles } from "../files.ts";
import { clipboardImage, imagePaths, saveImage } from "../images.ts";
import { listSkills, MENTION } from "../skills.ts";
import { List } from "./components/list.tsx";
import type { ListItem } from "./components/list.tsx";
import { useTheme } from "./theme.tsx";

const FES_COMMANDS = [
  { name: "use", description: "Continue with another agent or account" },
  { name: "ask", description: "Ask another agent a question; it reads the project but changes nothing" },
  { name: "btw", description: "Ask a quick question, then close it or move it to chat" },
  { name: "account", description: "Add another Claude Code or Codex account" },
  { name: "path", description: "Set where an agent is installed" },
  { name: "login", description: "Log in to this agent again" },
  { name: "model", description: "Choose the model" },
  { name: "effort", description: "Choose how long the model thinks" },
  { name: "permissions", description: "Choose what the agent may do without asking" },
  { name: "config", alias: "settings", description: "Change the settings of Fes" },
  { name: "diff", description: "Review the changes that are not committed" },
  { name: "copy", description: "Copy the last reply, or the code in it" },
  { name: "delegate", description: "Hand a task to another agent, which works on it in the background" },
  { name: "skill", description: "Give the agent a skill, also one of another agent" },
  { name: "limits", description: "Show the last known quota left on each account" },
  { name: "tasks", description: "See or stop what runs in the background" },
  { name: "rewind", alias: "undo", description: "Go back to an earlier message, with or without the code" },
  { name: "resume", alias: "continue", description: "Open or delete an earlier conversation in this folder" },
  { name: "cd", description: "Move this conversation to another folder, like /cd ../website" },
  { name: "rename", description: "Give this conversation a name" },
  { name: "clear", alias: "new", description: "Start a new conversation" },
  { name: "help", description: "Show the shortcuts" },
  { name: "exit", alias: "quit", description: "Leave Fes" },
];

const SHORTCUTS = [
  ["/", "commands, and skills anywhere in a message"],
  ["@", "file paths"],
  ["!", "run a shell command"],
  ["ctrl+v", "paste an image"],
  ["↑", "take back queued messages or recall history"],
  ["↓", "focus delegated agents from an empty input"],
  ["ctrl+g", "list background commands"],
  ["↑/↓, enter, x", "select, open or stop a delegated agent"],
  ["ctrl+r", "search earlier messages"],
  ["ctrl+x", "review the changes"],
  ["tab twice", "choose, add, rename or delete an agent or account"],
  ["/limits", "see the last known quota left on each account"],
  ["shift+tab", "change the mode"],
  ["alt+p", "choose the model"],
  ["ctrl+o", "show diffs and output"],
  ["ctrl+t", "hide or show the to-dos"],
  ["ctrl+b", "move the running command of Claude to the background"],
  ["ctrl+s", "put the draft aside until the next message is sent"],
  ["\\ enter, shift+enter", "new line, also with ctrl+j"],
  ["ctrl+enter", "queue a follow-up until the reply ends"],
  ["esc", "leave a task or stop the reply and send pending messages"],
  ["esc twice", "clear the input, or go back to an earlier message"],
  ["ctrl+c, ctrl+d twice", "leave"],
];

const PASTED = /\[Pasted text #(\d+)(?: \+\d+ lines)?\]/g;

type MenuItem = ListItem & { pick: () => void; complete: () => void };

export function Prompt({
  chat,
  state,
  input,
  isActive,
  onSubmit,
  onTasks,
  onEscape,
  onSwitch,
  children,
}: {
  chat: Chat;
  state: ChatState;
  input: RefObject<TextareaRenderable | null>;
  isActive: boolean;
  onSubmit: (text: string, queueOnly?: boolean, agentCommand?: boolean) => void;
  onTasks: () => void;
  onEscape: (isTwice: boolean) => void;
  onSwitch: () => void;
  children: ReactNode;
}) {
  const renderer = useRenderer();
  const { color, syntaxStyle } = useTheme();
  const { cwd } = chat.conversation;
  const isWorking = state.turnStartedAt !== undefined;
  const [draft, setDraft] = useState("");
  const [beforeCursor, setBeforeCursor] = useState("");
  const [dismissedAt, setDismissedAt] = useState("");
  const [showHelp, setShowHelp] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  // A draft that waits until another message is sent.
  const [stashed, setStashed] = useState("");
  // Long pasted texts, which the input only names. The number in the name is the place in here, from 1.
  const pasted = useRef<string[]>([]);
  const recalled = useRef<{ prompts: string[]; index: number; draft: string }>(undefined);
  const selectedAgentCommand = useRef<string | undefined>(undefined);

  const command = draft.match(/^\/(\S*)$/)?.[1]?.toLowerCase();
  const mention = beforeCursor.match(/(?:^|\s)@(\S*)$/)?.[1]?.toLowerCase();
  const isMentioning = mention !== undefined;
  useEffect(() => {
    if (isMentioning) void listFiles(cwd).then(setFiles);
  }, [isMentioning, cwd]);

  // "/low" anywhere in the message, or "claude@low" for the skills of one agent.
  const [, typed = "", from, skillFilter = ""] = beforeCursor.match(/(?:^|\s)((?:\/|(claude|codex|opencode|antigravity|\.agents)@)([^\s/]*))$/) ?? [];
  const isNaming = typed !== "";
  // Read once for a whole message, not with every key.
  const needsSkills = isNaming || draft.search(MENTION) >= 0;
  const skills = useMemo(() => (needsSkills ? listSkills(cwd) : []), [needsSkills, cwd]);

  // Only a skill that exists gets the color, so a typo shows before sending.
  useEffect(() => {
    input.current!.clearAllHighlights();
    draft.split("\n").forEach((line, row) => {
      for (const { 0: mention, index } of line.matchAll(MENTION)) {
        if (!skills.some((skill) => skill.mention === mention)) continue;
        const start = Bun.stringWidth(line.slice(0, index));
        input.current!.addHighlight(row, { start, end: start + Bun.stringWidth(mention), styleId: syntaxStyle.getStyleId("skill")! });
      }
    });
  }, [draft, skills, syntaxStyle]);

  const menu =
    !isActive || (draft && draft === dismissedAt) ? [] : command !== undefined ? [...commandMenu(command), ...skillMenu()] : isMentioning ? fileMenu(mention) : isNaming ? skillMenu() : [];
  const pendingCommand = state.commands.find(({ name, input }) => input && draft === `/${name} `);

  function commandMenu(filter: string): MenuItem[] {
    const local = [...FES_COMMANDS];
    // Sign-out always goes through the account confirmation, even when advertised by the agent.
    const confirmLogout = state.profile.agent === "claude" || state.profile.agent === "codex";
    if (confirmLogout) local.push({ name: "logout", description: "Sign out of the active account" });
    const known = [
      ...local.map((command) => ({ ...command, agent: false })),
      ...state.commands.filter(({ name }) => !confirmLogout || name !== "logout").map((command) => ({ ...command, agent: true })),
    ];
    const rank = ({ name, alias }: { name: string; alias?: string }) =>
      name === filter ? 0 : name.startsWith(filter) ? 1 : alias?.startsWith(filter) ? 2 : name.includes(filter) ? 3 : 4;
    return known
      .filter((command) => rank(command) < 4)
      .sort((a, b) => rank(a) - rank(b))
      .map((command) => ({
        name: `/${command.name}${rank(command) === 2 && "alias" in command ? ` (${command.alias})` : ""}`,
        description: `${command.agent ? state.opened.agent : "Fes"} · ${command.description}`,
        pick: () => submit(`/${command.name}`, false, command.agent),
        complete: () => {
          selectedAgentCommand.current = command.agent ? command.name : undefined;
          setInput(`/${command.name} `);
        },
      }));
  }

  function skillMenu(): MenuItem[] {
    // Written out in full, so the enter sends the message.
    if (skills.some(({ mention }) => mention === typed)) return [];
    // "lowpoly" finds low-poly.
    const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const position = ({ name }: { name: string }) => plain(name).indexOf(plain(skillFilter));
    return skills
      .filter((skill) => (!from || skill.from === from) && position(skill) >= 0)
      .sort((a, b) => Math.sign(position(a)) - Math.sign(position(b)))
      .map(({ mention, description }) => {
        const insert = () => {
          for (const _ of typed) input.current!.deleteCharBackward();
          input.current!.insertText(`${mention} `);
        };
        return { name: mention, description, pick: insert, complete: insert };
      });
  }

  function fileMenu(filter: string): MenuItem[] {
    const rank = (file: string) => {
      const name = basename(file).toLowerCase();
      return name.startsWith(filter) ? 0 : name.includes(filter) ? 1 : file.toLowerCase().includes(filter) ? 2 : 3;
    };
    return files
      .map((file) => ({ file, rank: rank(file) }))
      .filter(({ rank }) => rank < 3)
      .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
      .slice(0, 50)
      .map(({ file }) => {
        const insert = () => {
          for (const _ of filter) input.current!.deleteCharBackward();
          input.current!.insertText(`${file} `);
        };
        return { name: file, pick: insert, complete: insert };
      });
  }

  function setInput(text: string) {
    input.current!.setText(text);
    input.current!.cursorOffset = Bun.stringWidth(text) + text.split("\n").length - 1;
  }

  function submit(text: string, queueOnly = false, agentCommand = selectedAgentCommand.current !== undefined) {
    if (!text.trim()) return;
    selectedAgentCommand.current = undefined;
    recalled.current = undefined;
    setInput(stashed);
    setStashed("");
    if (!agentCommand && text.trim() === "/help") return setShowHelp(true);
    onSubmit(text.trim().replace(PASTED, (name, number) => pasted.current[number - 1] ?? name), queueOnly, agentCommand);
  }

  // The images are part of the text, so they are sent where the user put them.
  async function attach(images: Bun.Image[]) {
    try {
      for (const image of images) input.current!.insertText(`${await saveImage(image)} `);
    } catch {
      chat.notice("This image cannot be read.");
    }
  }

  async function pasteFromClipboard() {
    const image = await clipboardImage();
    if (image) await attach([image]);
    else chat.notice("There is no image in the clipboard.");
  }

  function handlePaste(event: PasteEvent) {
    const text = new TextDecoder().decode(event.bytes);
    const paths = imagePaths(text);
    // Some terminals answer cmd+v with an empty paste when the clipboard only has an image.
    if (text && paths.length === 0) {
      const lines = text.split(/\r\n|\r|\n/);
      if (lines.length <= 3 && text.length <= 800) return;
      event.preventDefault();
      pasted.current.push(lines.join("\n"));
      return input.current!.insertText(`[Pasted text #${pasted.current.length}${lines.length > 1 ? ` +${lines.length} lines` : ""}]`);
    }
    event.preventDefault();
    if (text) void attach(paths.map((path) => new Bun.Image(path)));
    else void pasteFromClipboard();
  }

  function handleChange() {
    const { plainText: text, cursorOffset } = input.current!;
    if (selectedAgentCommand.current && text.match(/^\/(\S+)/)?.[1] !== selectedAgentCommand.current) selectedAgentCommand.current = undefined;
    if (text === "?" && draft === "") {
      input.current!.setText("");
      return flushSync(() => setShowHelp(!showHelp));
    }
    // Drawn at once, because the next key has to see the menu this one opened.
    flushSync(() => {
      setDraft(text);
      setBeforeCursor(input.current!.getTextRange(0, cursorOffset));
      if (text) setShowHelp(false);
    });
  }

  function recall(text: string) {
    // An earlier message can start with a slash, and its menu would take over the arrow keys.
    setDismissedAt(text);
    setInput(text);
  }

  useKeyboard((key) => {
    if (!isActive) return;
    // Keys pressed quickly arrive together, and the text field reports its change only after the last of them.
    // An enter would then miss the menu and send "/mod" to the agent, so the menu is opened first and gets the key again.
    if (input.current!.plainText !== draft) {
      handleChange();
      key.stopPropagation();
      renderer.keyInput.processParsedKey(key);
      return;
    }
    if (key.name === "escape") {
      if (menu.length > 0) setDismissedAt(draft);
      else if (showHelp) setShowHelp(false);
      else if (isWorking) chat.stop();
      // Many terminals send escape as the start of other keys, so two quick ones arrive as one key with alt.
      else onEscape(key.meta);
      return;
    }
    if (key.name === "v" && key.ctrl) {
      key.preventDefault();
      return void pasteFromClipboard();
    }
    // Half a name would no longer stand for the text.
    const name = key.name === "backspace" && !input.current!.hasSelection() && beforeCursor.match(PASTED)?.at(-1);
    if (name && beforeCursor.endsWith(name)) {
      key.preventDefault();
      for (const _ of name) input.current!.deleteCharBackward();
      return;
    }
    if (key.name === "s" && key.ctrl) {
      key.preventDefault();
      if (!draft && !stashed) return;
      // Pressed with an empty input it brings the draft back.
      setInput(draft ? "" : stashed);
      return setStashed(draft);
    }
    if (menu.length > 0) return;

    if (key.name === "return" && key.ctrl && !key.shift && !key.meta) {
      key.preventDefault();
      return submit(draft, true);
    }
    if (key.name === "tab" && !key.shift) {
      key.preventDefault();
      return onSwitch();
    }
    const { row } = input.current!.logicalCursor;
    if (key.name === "up" && row === 0 && input.current!.visualCursor.visualRow === 0) {
      key.preventDefault();
      if (state.queue.length) {
        const pending = chat.recallQueued(draft);
        if (pending) {
          recalled.current = undefined;
          selectedAgentCommand.current = pending.agentCommand ? pending.text.match(/^\/(\S+)/)?.[1] : undefined;
          return recall(pending.text);
        }
      }
      const history = recalled.current ?? { prompts: listPrompts(cwd), index: -1, draft };
      if (history.index + 1 === history.prompts.length) return;
      history.index++;
      recalled.current = history;
      recall(history.prompts[history.index]!);
    }
    if (key.name === "down" && recalled.current && row === input.current!.lineCount - 1) {
      key.preventDefault();
      const { prompts, draft } = recalled.current;
      const index = --recalled.current.index;
      if (index < 0) recalled.current = undefined;
      recall(prompts[index] ?? draft);
    } else if (key.name === "down" && !draft) {
      key.preventDefault();
      onTasks();
    }
  });

  return (
    // Hidden and not removed while something else is open, so that a half-written message stays.
    <box flexDirection="column" flexShrink={0}>
      <box visible={isActive} border borderColor={color.muted} paddingX={1} flexDirection="row" flexShrink={0}>
        <text width={2} flexShrink={0} fg={color.accent}>
          →
        </text>
        <textarea
          ref={input}
          focused={isActive}
          flexGrow={1}
          minHeight={1}
          maxHeight={8}
          placeholder={stashed ? "Your draft comes back after this message, or with ctrl+s" : isWorking ? "Add a follow-up" : state.parts.length > 0 ? "Reply" : "What are we doing?"}
          placeholderColor={color.faint}
          textColor={color.text}
          syntaxStyle={syntaxStyle}
          cursorColor={color.text}
          keyBindings={[
            { name: "return", action: "submit" },
            { name: "return", shift: true, action: "newline" },
            { name: "return", meta: true, action: "newline" },
            { name: "j", ctrl: true, action: "newline" },
          ]}
          onContentChange={handleChange}
          onPaste={handlePaste}
          onSubmit={() => {
            const { plainText, cursorOffset } = input.current!;
            // For a terminal that does not tell shift+enter from enter.
            if (!input.current!.getTextRange(0, cursorOffset).endsWith("\\")) return submit(plainText);
            input.current!.deleteCharBackward();
            input.current!.insertText("\n");
          }}
        />
      </box>
      {menu.length > 0 ? (
        <box paddingBottom={1} flexShrink={0}>
          <List key={command ?? mention ?? typed} maxRows={8} items={menu} onPick={(index) => menu[index]!.pick()} onComplete={(index) => menu[index]!.complete()} />
        </box>
      ) : draft.startsWith("!") ? (
        <text fg={color.faint} height={2} wrapMode="none" truncate>
          runs in your shell; the agent sees the output with your next message
        </text>
      ) : pendingCommand ? (
        <text fg={color.faint} height={2} wrapMode="none" truncate>
          /{pendingCommand.name} {pendingCommand.input!.hint}
        </text>
      ) : showHelp ? (
        <box flexDirection="column" paddingBottom={1} flexShrink={0}>
          {SHORTCUTS.map(([keys, action]) => (
            <text key={keys} fg={color.faint}>
              <span fg={color.muted}>{keys!.padEnd(21)}</span>
              {action}
            </text>
          ))}
        </box>
      ) : (
        children
      )}
    </box>
  );
}
