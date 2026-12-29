import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { flushSync, useKeyboard, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { AGENTS, findProgram, installAdapter, loginCommand, READ_ONLY_MODES, typedPath } from "../agents.ts";
import type { Account } from "../agents.ts";
import { Chat, DELEGATE } from "../chat.ts";
import type { ChatState, Part, Task } from "../chat.ts";
import { addProfile, createConversation, deleteConversation, listProfiles, listPrompts, listRecentConversations, moveConversation, renameConversation } from "../db.ts";
import type { Conversation, Profile } from "../db.ts";
import { nameOf, profileNamed, readSettings, saveSettings, setRemoved } from "../settings.ts";
import type { Settings } from "../settings.ts";
import { findSkill, listSkills } from "../skills.ts";
import { deleteSnapshots, nameFiles } from "../snapshots.ts";
import { Aside } from "./aside.tsx";
import { onClick } from "./click.ts";
import { Header } from "./header.tsx";
import { Home, timeAgo } from "./home.tsx";
import { describeLimits, shownWindows } from "./limits.ts";
import { List } from "./list.tsx";
import type { ListItem } from "./list.tsx";
import { Login } from "./login.tsx";
import { Prompt } from "./prompt.tsx";
import { LimitReached, Permission, Question } from "./requests.tsx";
import { Rename } from "./rename.tsx";
import { Review } from "./review.tsx";
import { Rewind } from "./rewind.tsx";
import { Setup } from "./setup.tsx";
import { choicesOf, modelSettings, settingName, settingOf, TaskDetails, TaskHeader, TaskList } from "./task.tsx";
import { useTheme } from "./theme.tsx";
import { durationSince, foldedLine, shorten, TranscriptPart } from "./transcript.tsx";

// Fes commands that open a setting of the agent, by the category ACP gives it.
const SETTING_COMMANDS = { model: "model", effort: "thought_level", permissions: "mode" };

type PickerKind = "use" | "account" | "logout" | "resume" | "path" | "rewind" | "config" | "ask" | "delegate" | "skill" | "tasks" | "folder" | "copy" | "history" | keyof typeof SETTING_COMMANDS;
type PickerItem = ListItem & { pick: () => void };

const lastReply = (parts: Part[]) => parts.findLast(({ author, kind }) => kind === "text" && author !== "user")?.text.trim();
// In a list the code is indented, which is not part of it.
const codeBlocksOf = (reply: string) =>
  [...reply.matchAll(/^([ \t]*)(`{3,}|~{3,})([^\n]*)\n([^]*?)\n[ \t]*\2[ \t]*$/gm)].map(([, indent, , language, code]) => ({
    language: language!.trim(),
    code: `\n${code}`.replaceAll(`\n${indent}`, "\n").slice(1),
  }));

export function App({ initial, onExit }: { initial: Chat; onExit: (chat: Chat) => void }) {
  const renderer = useRenderer();
  const { color } = useTheme();
  const { height, width } = useTerminalDimensions();
  const [chat, setChat] = useState(initial);
  const state = useSyncExternalStore(chat.subscribe, chat.getState);
  const [picker, setPicker] = useState<{ kind: PickerKind; filter: string; question?: string; isEverywhere?: boolean; conversation?: Conversation; tasks?: Task[] } | { kind: "models"; profile: Profile; task: string; models?: PickerItem[] } | { kind: "setup"; agent: Profile["agent"] } | { kind: "name"; profile: Profile } | { kind: "message"; message: Part } | { kind: "task-list"; selected: string } | { kind: "task"; task: Task; tasks?: Task[]; selected?: string }>();
  const [isReviewing, setIsReviewing] = useState(false);
  const [expanded, setExpanded] = useState<string | Uint8Array>();
  const inChat = !isReviewing && !expanded;
  const [showDetails, setShowDetails] = useState(false);
  // The parts that were opened with a click, by the task that is watched and their place in it. Another conversation starts with none.
  const [opened, toggle] = useReducer((opened: Set<string>, start: string | undefined) => (start === undefined ? new Set<string>() : opened.symmetricDifference(new Set([start]))), new Set<string>());
  let start = "";
  const [showTodos, setShowTodos] = useState(true);
  const [login, setLogin] = useState<Account>();
  // The key that does something when it is pressed again.
  const [pressed, setPressed] = useState<"ctrl+c" | "ctrl+d" | "tab" | "esc" | "esc to clear">();
  const input = useRef<TextareaRenderable>(null);
  const transcript = useRef<ScrollBoxRenderable>(null);

  const [profiles, setProfiles] = useState(listProfiles);
  const showingAgents = picker?.kind === "use";
  useEffect(() => {
    if (showingAgents) void chat.refreshAntigravityLimits();
  }, [chat, showingAgents]);
  const { cwd } = chat.conversation;
  const [branch, setBranch] = useState("");
  const request = state.requests[0];
  const watching = picker?.kind === "task" && picker.task.live ? state.tasks.find(({ id }) => id === picker.task.id) ?? picker.task : undefined;
  const commands = state.tasks.filter((task) => !task.isDelegated);
  const tasks = [...state.delegatedTasks, ...commands];
  const onTaskList = picker?.kind === "task-list" || !!watching;
  // A task that was just opened has no selection yet, and x must not stop another one.
  const selectedId = picker?.kind === "task-list" || picker?.kind === "task" ? picker.selected ?? watching?.id : undefined;
  const selectedIndex = selectedId === "" ? -1 : Math.max(0, tasks.findIndex(({ id }) => id === selectedId));
  const selectedTask = tasks[selectedIndex];

  function openTask(task?: Task) {
    if (watching && watching.id !== task?.id && watching.live?.endedAt) chat.dismissTask(watching.id);
    setPicker(task ? { kind: "task", task } : undefined);
  }

  useEffect(() => {
    if (picker?.kind === "task-list" && tasks.length === 0) setPicker(undefined);
  }, [picker?.kind, tasks.length]);

  const parts = watching?.live?.parts ?? state.parts;
  useEffect(() => {
    if (watching && request) setExpanded(undefined);
  }, [watching, request]);
  const isWorking = state.turnStartedAt !== undefined;
  const isBusy = isWorking || state.queue.length > 0;
  const asker = request && "task" in request && request.task ? request.task.author : state.opened.name;
  const isDelegating = state.tasks.some((task) => task.isDelegated);
  const mode = settingName(state.options, "mode");
  const hints = [mode && `${mode} (shift+tab)`, "agents (tab×2)", "help (?)"].filter(Boolean).join(" · ");
  const taskCount = state.tasks.length > 0 ? `${state.tasks.length} background ${state.tasks.length === 1 ? "task" : "tasks"} (↓)` : "";
  // In a narrow terminal the running tasks matter more than the hints.
  const showHints = !taskCount || Bun.stringWidth(hints + taskCount) + 2 <= width - 4;
  const model = modelSettings(state.options);
  const { usage } = state;
  const details = [model, usage && usage.size > 0 && `${Math.round((usage.used / usage.size) * 100)}% context`].filter(Boolean).join(" · ");
  const editedFiles = new Set(state.parts.flatMap((part) => (part.status === "done" ? (part.changes ?? []).map((change) => change.path) : []))).size;
  const session = state.connection === "open" ? model : state.connection === "opening" ? "opening…" : "not connected";

  function openConversation(conversation: Conversation) {
    void chat.close();
    setChat(new Chat(conversation));
    toggle(undefined);
  }

  function moveTo(folder: string, conversation: Conversation) {
    moveConversation(conversation.id, conversation.cwd, folder);
    deleteSnapshots(conversation.id);
    openConversation({ ...conversation, cwd: folder });
  }

  function submit(text: string, queueOnly = false, agentCommand = false) {
    transcript.current?.scrollTo(transcript.current.scrollHeight);

    const [, command, argument = ""] = text.match(/^\/(\S+)\s*([\s\S]*)$/) ?? [];
    if (agentCommand && command !== "logout") return chat.send(text, queueOnly, true);
    if (command === "exit" || command === "quit") return onExit(chat);
    if (command === "diff") return setIsReviewing(true);
    if (command === "logout" && (state.profile.agent === "codex" || state.profile.agent === "claude")) {
      if (argument) return chat.notice("Use /logout without arguments to sign out of the active account.");
      return setPicker({ kind: "logout", filter: "" });
    }
    if (command === "login") {
      const login = loginCommand(state.profile.agent);
      if (login) return chat.notice(`Log in with \`${login}\` in another terminal.`);
      return setLogin(state.profile as Account);
    }
    if (command === "rename") {
      if (!argument.trim()) return chat.notice("Write the name after the command, like /rename checkout bug");
      renameConversation(chat.conversation.id, argument.trim());
      return chat.notice(`This conversation is now called "${argument.trim()}"`);
    }
    if (command === "cd") {
      if (isBusy) return chat.notice("Stop the reply with esc before moving the conversation.");
      if (isDelegating) return chat.notice("Stop the delegated tasks with /tasks before moving the conversation.");
      if (!argument.trim()) return chat.notice("Write the folder after the command, like /cd ../website");
      const path = typedPath(argument, cwd);
      if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return chat.notice(`There is no folder ${path}`);
      // The same form as the folder Fes starts in, so that the list of this folder finds it.
      const folder = realpathSync(path);
      return folder === cwd ? chat.notice("This conversation is already there.") : moveTo(folder, { ...chat.conversation, profile: state.profile.name });
    }
    if (command === "clear" || command === "new") return openConversation(createConversation(cwd, state.profile.name));
    if (command === "copy") {
      const reply = lastReply(state.parts);
      if (!reply) return chat.notice("There is no reply to copy yet.");
      return codeBlocksOf(reply).length > 0 ? setPicker({ kind: "copy", filter: "" }) : copyReply(reply, "the last reply");
    }
    if (command === "tasks") return tasks.length > 0 ? setPicker({ kind: "tasks", filter: "", tasks }) : chat.notice("Nothing runs in the background.");
    if (command === "config" || command === "settings") return setPicker({ kind: "config", filter: "" });
    if (/^\/ask(\s|$)/.test(text)) {
      const [, name, question] = text.match(/^\/ask\s*(\S*)\s*([\s\S]*)$/)!;
      const other = profiles.find((profile) => profile.name === profileNamed(name!));
      if (!other) return setPicker({ kind: "ask", filter: "", question: text.slice(4).trim() });
      if (!READ_ONLY_MODES[other.agent]) return chat.notice(`${name} cannot be asked yet, because Fes cannot make sure that it only reads.`);
      if (question) return chat.send(text);
      return writeInput(`/ask ${name} `);
    }
    if (command === "delegate") {
      const [, name, , task] = text.match(DELEGATE) ?? [];
      if (name && profiles.some((profile) => profile.name === profileNamed(name))) return chat.send(text);
      // Without a task or with an agent that does not exist, the pickers ask for the rest.
      const [, other, rest = ""] = text.match(/^\/delegate\s*(\S*)\s*([\s\S]*)$/)!;
      const profile = profiles.find((profile) => profile.name === profileNamed(other!));
      if (profile) return void chooseModel(profile, rest);
      return setPicker({ kind: "delegate", filter: "", question: text.slice(9).trim() });
    }
    if (command === "skill") {
      const [, name = "", request = ""] = text.match(/^\/skill\s+(\S+)\s*([\s\S]*)$/) ?? [];
      const skill = findSkill(cwd, name);
      return skill ? chat.send(`${skill.mention} ${request}`.trim(), queueOnly) : setPicker({ kind: "skill", filter: name, question: request });
    }
    if (command === "btw") {
      const question = text.slice(4).trim();
      if (!question) return chat.notice("Write the question after the command, like /btw what does this function do?");
      if (!READ_ONLY_MODES[state.profile.agent]) return chat.notice(`${nameOf(state.profile.name)} cannot answer /btw yet, because Fes cannot make sure that it only reads.`);
      return chat.askAside(question);
    }
    if (command === "rewind" || command === "undo") return openRewind();
    if (command === "use" || command === "account" || command === "resume" || command === "path" || (command && command in SETTING_COMMANDS)) {
      const kind = command as PickerKind;
      const filter = (kind === "use" ? nameOf(argument) : argument).toLowerCase();
      const matches = pickerItems(kind).filter(({ name }) => name.toLowerCase().includes(filter));
      const match = matches.find(({ name }) => name.toLowerCase() === filter) ?? (matches.length === 1 ? matches[0] : undefined);
      // "/use codex" and "/model fable" say it all; the picker is for everything less clear.
      if (filter && match) return match.isCurrent ? undefined : match.pick();
      return setPicker({ kind, filter: argument });
    }
    chat.send(text, queueOnly);
  }

  async function chooseModel(profile: Profile, task: string) {
    const opened = { kind: "models" as const, profile, task };
    setPicker(opened);
    const start = (model: string) => {
      const command = `/delegate ${nameOf(profile.name)} ${model}${task}`;
      if (task) chat.send(command);
      else writeInput(command);
    };
    const models = await chat.modelsOf(profile).catch((error: Error) => {
      chat.notice(`${nameOf(profile.name)} did not open: ${error.message}`);
      return [];
    });
    const items = [
      { name: "Its own choice", description: `the model ${nameOf(profile.name)} starts with`, pick: () => start("") },
      ...models.map(({ name, description }) => ({ name, description: description ?? undefined, pick: () => start(`(${name.replace(/[()]/g, "")}) `) })),
    ];
    // The user can have closed it while the agent opened, or opened it for another task.
    setPicker((picker) => (picker === opened ? { ...picker, models: items } : picker));
  }

  function openRewind() {
    if (chat.canGoBack()) setPicker({ kind: "rewind", filter: "" });
  }

  async function rewind(message: Part, what: { code: boolean; conversation: boolean }) {
    setPicker(undefined);
    if ((await chat.rewind(message, what)) && what.conversation) writeInput(message.text);
  }

  function writeInput(text: string) {
    input.current!.setText(text);
    input.current!.gotoBufferEnd();
  }

  function changeMode() {
    const option = settingOf(state.options, "mode");
    // A mode that never asks can only be chosen on purpose, with /permissions.
    const modes = choicesOf(option).filter(({ value }) => !/bypass|full-access/i.test(value));
    const next = modes[(modes.findIndex(({ value }) => value === option?.currentValue) + 1) % modes.length];
    if (option && next) void chat.setOption(option.id, next.value);
  }

  function finishLogin(account: Account) {
    setLogin(undefined);
    addProfile(account);
    setRemoved(account.name, false);
    setProfiles(listProfiles());
    chat.use(account, true);
  }

  function removeProfile({ name }: Profile) {
    if (name === state.profile.name || name === state.opened.name) return chat.notice(`${nameOf(name)} is open. Switch to another agent before you delete it.`);
    if (name === state.asked || state.tasks.some(({ author }) => author === name)) return chat.notice(`${nameOf(name)} is still working. Stop it before you delete it.`);
    setRemoved(name, true);
    setProfiles(listProfiles());
  }

  async function useProgram(agent: Profile["agent"], program: string) {
    const isNew = !profiles.some(({ name }) => name === agent);
    setPicker(undefined);
    try {
      if (agent === "claude" || agent === "codex") await installAdapter(agent, (text) => chat.notice(text));
    } catch (error) {
      return chat.notice((error as Error).message);
    }
    addProfile({ name: agent, agent });
    setRemoved(agent, false);
    setProfiles(listProfiles());
    chat.notice(`${AGENTS[agent].title} now runs from ${program.replace(homedir(), "~")}`);
    // A running agent keeps the program it started with.
    if (isNew) chat.use({ name: agent, agent });
    else if (state.profile.agent === agent) chat.use(state.profile, true);
  }

  useEffect(() => {
    if (!pressed) return;
    const timer = setTimeout(() => setPressed(undefined), 2000);
    return () => clearTimeout(timer);
  }, [pressed]);

  // A command in chat or another terminal may have switched branches.
  useEffect(() => {
    let current = true;
    const refresh = () => {
      execFile("git", ["branch", "--show-current"], { cwd, windowsHide: true }, (error, output) => {
        if (current) setBranch(error ? "" : output.trim());
      });
    };
    refresh();
    renderer.on("focus", refresh);
    return () => {
      current = false;
      renderer.off("focus", refresh);
    };
  }, [cwd, isBusy, renderer]);

  // Stays false in a terminal that does not report its focus, and then there are no notifications.
  const isAway = useRef(false);
  useEffect(() => {
    const leave = () => void (isAway.current = true);
    const comeBack = () => void (isAway.current = false);
    renderer.on("blur", leave);
    renderer.on("focus", comeBack);
    return () => {
      renderer.off("blur", leave);
      renderer.off("focus", comeBack);
    };
  }, [renderer]);

  useEffect(() => {
    if (!isAway.current || (isBusy && !request) || !readSettings().notifications) return;
    const news = request ? "is waiting for you" : state.connection === "failed" ? "stopped with an error" : "is done";
    // Other terminals at least get the bell, which most show on the tab or in the dock.
    if (!renderer.triggerNotification(`${nameOf(state.asked ?? asker)} ${news}`, `Fes · ${basename(cwd)}`)) writeSync(1, "\x07");
  }, [isBusy, request?.id]);

  useKeyboard((key) => {
    if (expanded) {
      if (key.name === "escape" || (key.ctrl && key.name === "c")) {
        key.preventDefault();
        setExpanded(undefined);
      }
      return;
    }
    // The review has its own keys; esc there must not stop the agent behind it.
    if (isReviewing) {
      if (key.ctrl && key.name === "c") setIsReviewing(false);
      return;
    }
    const canOpen = !picker && !request && !login && !state.aside;
    if (onTaskList && !request && !key.ctrl && ["up", "down", "return", "escape", "x"].includes(key.name)) {
      key.preventDefault();
      if (key.name === "escape") openTask();
      else if (key.name === "return") openTask(selectedTask);
      else if (key.name === "x") {
        if (selectedTask && !selectedTask.live?.endedAt) chat.stopTask(selectedTask.id);
      } else {
        const next = selectedIndex + (key.name === "up" ? -1 : 1);
        if (!watching && next < 0) openTask();
        else if (next >= -1 && next < tasks.length) {
          const selected = tasks[next]?.id ?? "";
          if (picker?.kind === "task") setPicker({ ...picker, selected });
          else setPicker({ kind: "task-list", selected });
        }
      }
    } else if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (login) setLogin(undefined);
      else if (onTaskList) openTask();
      else if (picker) setPicker(undefined);
      else if (state.aside && !request) chat.closeAside();
      else if (isWorking) chat.stop();
      else if (input.current?.plainText) input.current.setText("");
      else if (pressed === "ctrl+c") onExit(chat);
      else setPressed("ctrl+c");
    } else if (key.ctrl && key.name === "o") {
      key.preventDefault();
      setShowDetails(!showDetails);
    } else if (key.ctrl && key.name === "t") {
      key.preventDefault();
      setShowTodos(!showTodos);
    } else if (canOpen && key.ctrl && key.name === "b" && state.parts.some(({ status, isCommand }) => status === "running" && isCommand)) {
      // Without a command it moves the cursor, like in a shell.
      key.preventDefault();
      chat.moveToBackground();
    } else if (canOpen && key.ctrl && key.name === "x") {
      key.preventDefault();
      setIsReviewing(true);
    } else if (canOpen && key.ctrl && key.name === "r") {
      key.preventDefault();
      setPicker({ kind: "history", filter: input.current!.plainText });
    } else if (canOpen && key.meta && key.name === "p") {
      key.preventDefault();
      setPicker({ kind: "model", filter: "" });
    } else if (canOpen && key.ctrl && key.name === "d" && !input.current!.plainText) {
      // With text it deletes the next letter, like in a shell.
      key.preventDefault();
      if (pressed === "ctrl+d") onExit(chat);
      else flushSync(() => setPressed("ctrl+d"));
    } else if ((key.name === "pageup" || key.name === "pagedown") && request?.kind !== "permission" && !state.aside) {
      key.preventDefault();
      transcript.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
    } else if (key.name === "tab" && key.shift && !picker && !request && !login && !state.aside) {
      key.preventDefault();
      changeMode();
    } else if (key.name === "escape" && request?.kind === "permission" && !login) {
      if (request.task) chat.stopTask(request.task.id);
      else chat.stop();
    }
  });

  function copy(text: string) {
    if (process.platform !== "darwin") return renderer.copyToClipboardOSC52(text);
    Bun.spawn(["pbcopy"], { stdin: new Blob([text]) });
    return true;
  }
  const copyReply = (text: string, what: string) => chat.notice(copy(text) ? `Copied ${what}` : "This terminal does not let Fes copy.");
  // Fes takes over the mouse for scrolling, so selecting text has to copy it here.
  useSelectionHandler((selection) => {
    const text = selection.getSelectedText();
    if (text) copy(text);
  });

  return (
    <box flexDirection="column" width="100%" height="100%" paddingX={2} paddingTop={1}>
      {isReviewing && <Review cwd={cwd} parts={state.parts} waiting={request && asker} onClose={() => setIsReviewing(false)} />}
      {expanded && (
        <box flexGrow={1} flexDirection="column" {...onClick(() => setExpanded(undefined))}>
          <image source={expanded} fit="fit" width="100%" height={Math.max(1, height - 3)} />
          <text fg={color.muted} wrapMode="none" truncate>
            <span fg={color.accent}>esc or click to close</span> · {typeof expanded === "string" ? basename(expanded) : "Image"}
          </text>
        </box>
      )}
      {inChat && watching && <TaskHeader task={watching} />}
      <scrollbox key={watching?.id ?? "main"} ref={transcript} visible={inChat} flexGrow={1} stickyScroll stickyStart="bottom" scrollbarOptions={{ visible: false }} contentOptions={{ flexDirection: "column" }}>
        {!watching && <Header profile={state.profile} session={session} cwd={cwd} />}
        {parts.length === 0 && <Home cwd={cwd} rows={Math.min(8, height - 19)} />}
        {parts.map((part, index) => {
          const folded = foldedLine(parts, index);
          if (folded !== "") start = `${watching?.id ?? "main"}:${index}`;
          const isOpen = opened.has(start);
          return (
            <TranscriptPart
              key={index}
              part={part}
              author={nameOf(part.author)}
              previous={parts[index - 1]}
              cwd={cwd}
              showDetails={showDetails || isOpen}
              folded={showDetails || (isOpen && folded === "") ? undefined : folded}
              start={start}
              onToggle={toggle}
              isStreaming={(watching ? !watching.live?.endedAt : isWorking) && index === parts.length - 1}
              onExpand={!request && (!picker || watching) && !login && !state.aside ? setExpanded : undefined}
            />
          );
        })}
      </scrollbox>

      {inChat && watching && !request && (
        <box flexDirection="row" height={1} columnGap={2}>
          <text fg={color.muted} {...onClick(() => openTask())}>esc back</text>
          {selectedTask && !selectedTask.live?.endedAt && <text fg={color.muted} selectable={false} {...onClick(() => chat.stopTask(selectedTask.id))}>x stop{selectedTask.id !== watching.id && ` ${selectedTask.isDelegated ? nameOf(selectedTask.author) : "command"}`}</text>}
          <text fg={color.faint} wrapMode="none" truncate>ctrl+o details</text>
        </box>
      )}
      {inChat && !watching && <Status state={state} chat={chat} cwd={cwd} showTodos={showTodos} />}

      {/* Not even hidden during a review or a login, because their keys would still answer. */}
      {inChat && !login && request?.kind === "permission" && <Permission key={request.id} {...request} />}
      {inChat && !login && request?.kind === "question" && <Question key={request.id} {...request} />}
      {inChat && !login && request?.kind === "limit" && <LimitReached key={request.id} {...request} profiles={profiles} limits={state.limits} />}
      {login && <Login key={login.name} account={login} onCopy={copy} onDone={() => finishLogin(login)} onClose={() => setLogin(undefined)} />}
      {!request && !login && picker?.kind === "setup" && (
        <Setup
          agent={picker.agent}
          hasMessages={state.parts.some(({ author }) => author === "user")}
          onCopy={copy}
          onFound={(program) => void useProgram(picker.agent, program)}
          onClose={() => setPicker(undefined)}
        />
      )}
      {!request && !login && picker?.kind === "name" && <Rename profile={picker.profile} profiles={profiles} onClose={() => setPicker({ kind: "use", filter: "" })} />}
      {!request && !login && picker?.kind === "message" && (
        <Rewind chat={chat} message={picker.message} onPick={(what) => void rewind(picker.message, what)} onClose={() => setPicker(undefined)} />
      )}
      {!request && !login && !watching && picker?.kind === "task" && (
        <TaskDetails
          task={picker.task}
          running={state.tasks.find(({ id }) => id === picker.task.id)}
          received={state.parts.findLast(({ toolCallId }) => toolCallId === picker.task.id)?.output}
          onStop={() => chat.stopTask(picker.task.id)}
          onBack={() => setPicker(picker.tasks ? { kind: "tasks", filter: "", tasks: picker.tasks } : undefined)}
        />
      )}
      {!request && !login && picker?.kind === "models" && (
        <Picker
          title={`model of ${nameOf(picker.profile.name)}`}
          initialFilter=""
          items={picker.models ?? []}
          isOpening
          onClose={() => setPicker(undefined)}
        />
      )}
      {!request && !login && picker && picker.kind !== "task-list" && picker.kind !== "setup" && picker.kind !== "message" && picker.kind !== "task" && picker.kind !== "models" && picker.kind !== "name" && (
        <Picker
          key={picker.kind}
          // The newest is at the bottom, next to the input, and up goes back in time.
          startAtEnd={picker.kind === "resume" || picker.kind === "history" || picker.kind === "rewind"}
          title={picker.kind === "use" ? "agent" : picker.kind === "rewind" ? "go back to before" : picker.kind === "folder" ? "it belongs to another folder" : picker.isEverywhere ? "resume in any project" : picker.kind}
          initialFilter={picker.filter}
          items={pickerItems(picker.kind)}
          isOpening={state.connection === "opening"}
          onClose={() => setPicker(undefined)}
          isEverywhere={picker.isEverywhere}
          onEverywhere={picker.kind === "resume" ? () => setPicker({ ...picker, isEverywhere: !picker.isEverywhere }) : undefined}
        />
      )}
      {inChat && !request && !login && !picker && state.aside && <Aside {...state.aside} onClose={() => chat.closeAside()} />}
      <Prompt
        chat={chat}
        state={state}
        input={input}
        isActive={!request && !picker && !login && inChat && !state.aside}
        onSubmit={submit}
        onTasks={() => tasks[0] && setPicker({ kind: "task-list", selected: tasks[0].id })}
        onEscape={(isTwice) => {
          if (input.current!.plainText) {
            const clears = isTwice || pressed === "esc to clear";
            if (clears) input.current!.setText("");
            return flushSync(() => setPressed(clears ? undefined : "esc to clear"));
          }
          const opens = isTwice || pressed === "esc";
          if (opens) openRewind();
          flushSync(() => setPressed(opens || state.parts.length === 0 ? undefined : "esc"));
        }}
        onSwitch={() => {
          if (pressed === "tab") setPicker({ kind: "use", filter: "" });
          // Drawn at once, because two quick tabs can arrive together.
          flushSync(() => setPressed(pressed === "tab" ? undefined : "tab"));
        }}
      >
        <box visible={inChat && !watching} flexDirection="column" flexShrink={0}>
          <box flexDirection="row" height={1} justifyContent="space-between" columnGap={1}>
            <text fg={color.agent(state.profile.name)} flexShrink={0}>
              ⬢
            </text>
            <text fg={color.muted} flexGrow={1} flexShrink={1} wrapMode="none" truncate>
              {details}
              {shownWindows(state.limits[state.profile.name]).map(({ name, usedPercent }, index) => (
                <span key={name} fg={color.faint}>
                  {(details || index > 0) && " · "}
                  <span fg={usedPercent >= 90 ? color.accent : color.faint}>
                    {name} {Math.round(usedPercent)}%
                  </span>
                </span>
              ))}
            </text>
            {editedFiles > 0 && (
              <text fg={color.muted} flexShrink={0}>
                {editedFiles} {editedFiles === 1 ? "file" : "files"} edited (ctrl+x)
              </text>
            )}
          </box>
          <box flexDirection="row" height={1} justifyContent="space-between" columnGap={2}>
            <text fg={color.faint} flexShrink={0}>
              {pressed === "ctrl+c"
                ? "Press ctrl+c again to leave"
                : pressed === "ctrl+d"
                ? "Press ctrl+d again to leave"
                : pressed === "esc to clear"
                ? "Press esc again to clear the input"
                : pressed === "tab"
                  ? "Press tab again to choose the agent"
                  : pressed === "esc"
                    ? "Press esc again to go back to an earlier message"
                    : showHints ? hints : ""}
            </text>
            {taskCount && (showHints || !pressed) && (
              <text fg={color.muted} flexGrow={1} flexShrink={0}>
                {taskCount}
              </text>
            )}
            <text fg={color.faint} flexShrink={1} wrapMode="none" truncate>
              {basename(cwd) || cwd}{branch && ` · ${branch}`}
            </text>
          </box>
        </box>
      </Prompt>
      {inChat && tasks.length > 0 && (
        <TaskList author={state.profile.name} tasks={tasks} selected={onTaskList ? selectedIndex : undefined} watching={watching} requests={state.requests} width={width - 4}
          onSelect={(task) => !request && !login && !state.aside && (!picker || onTaskList) && openTask(task)} />
      )}
    </box>
  );

  // Another name does not tell which agent it is.
  function describeProfile(name: string) {
    return [nameOf(name) !== name && name, describeLimits(state.limits[name], name === state.opened.name)].filter(Boolean).join(" · ") || undefined;
  }

  function pickerItems(kind: PickerKind): PickerItem[] {
    const newAccounts = (["claude", "codex"] as const)
      .filter(findProgram)
      .map((agent) => {
        let number = 2;
        while (profiles.some(({ name }) => name === `${agent}-${number}`)) number++;
        return { name: `+ ${agent} account`, description: `logs in to another account as ${agent}-${number}`, pick: () => setLogin({ name: `${agent}-${number}`, agent }) };
      });
    if (kind === "logout") {
      const { name, agent } = state.profile;
      return [
        { name: "Cancel", pick: () => setPicker(undefined) },
        { name: `Sign out of ${nameOf(name)}`, description: name === agent ? `Also signs out of the ${agent} CLI` : "Keep the profile and conversations", pick: () => chat.logout() },
      ];
    }
    if (kind === "account") return newAccounts;
    if (kind === "use") {
      const agents = profiles.map((profile) => ({
        name: nameOf(profile.name),
        description: describeProfile(profile.name),
        isCurrent: profile.name === state.profile.name,
        markColor: color.agent(profile.name, profile.name === state.profile.name),
        pick: () => chat.use(profile),
        rename: () => setPicker({ kind: "name", profile }),
        remove: () => removeProfile(profile),
      }));
      const removed = readSettings()
        .removed.filter((name) => name in AGENTS && findProgram(name as Profile["agent"]))
        .map((name) => ({ name: `+ ${name}`, description: "deleted from this list · enter to add it again", pick: () => { setRemoved(name, false); setProfiles(listProfiles()); } }));
      const missing = (Object.keys(AGENTS) as Profile["agent"][])
        .filter((agent) => !findProgram(agent))
        .map((agent) => ({ name: agent, description: "not found · enter to install it or set its path", pick: () => setPicker({ kind: "setup", agent }) }));
      return [...agents, ...missing, ...removed, ...newAccounts];
    }
    if (kind === "ask") {
      const question = picker && "question" in picker ? picker.question : "";
      return profiles
        .filter(({ agent }) => READ_ONLY_MODES[agent])
        .map(({ name }) => ({
          name: nameOf(name),
          description: describeProfile(name),
          markColor: color.agent(name),
          pick: () => (question ? chat.send(`/ask ${nameOf(name)} ${question}`) : writeInput(`/ask ${nameOf(name)} `)),
        }));
    }
    if (kind === "delegate") {
      const task = picker && "question" in picker ? (picker.question ?? "") : "";
      return profiles.map((profile) => ({
        name: nameOf(profile.name),
        description: describeProfile(profile.name),
        markColor: color.agent(profile.name),
        pick: () => void chooseModel(profile, task),
      }));
    }
    if (kind === "skill") {
      const request = picker && "question" in picker ? (picker.question ?? "") : "";
      return listSkills(cwd).map(({ mention, description }) => ({
        name: mention,
        description: description.replaceAll("\n", " "),
        pick: () => writeInput(`${mention} ${request}`),
      }));
    }
    if (kind === "tasks") {
      // A task that ends stays in the list, so that no other one moves under the cursor just before the enter.
      const tasks = (picker && "tasks" in picker && picker.tasks) || [];
      return tasks.map((listed) => {
        const { id, author, name } = listed;
        const task = state.tasks.find((other) => other.id === id);
        return {
          name: `${nameOf(author)} · ${name}`,
          description: task ? [modelSettings(task.live?.options), durationSince(task.startedAt), task.activity].filter(Boolean).join(" · ") : "done",
          pick: () => setPicker({ kind: "task", task: task ?? listed, tasks }),
        };
      });
    }
    if (kind === "path") {
      return (Object.keys(AGENTS) as Profile["agent"][]).map((agent) => ({
        name: agent,
        description: findProgram(agent)?.replace(homedir(), "~") ?? "not found",
        pick: () => setPicker({ kind: "setup", agent }),
      }));
    }
    if (kind === "folder") {
      const { conversation } = picker as { conversation: Conversation };
      return [
        ...(existsSync(conversation.cwd) ? [{ name: "Go to its folder", description: conversation.cwd.replace(homedir(), "~"), pick: () => openConversation(conversation) }] : []),
        { name: "Move it here", description: cwd.replace(homedir(), "~"), pick: () => moveTo(cwd, conversation) },
      ];
    }
    if (kind === "copy") {
      const reply = lastReply(state.parts)!;
      return [
        { name: "Whole reply", description: reply.split("\n")[0], pick: () => copyReply(reply, "the last reply") },
        ...codeBlocksOf(reply).map(({ language, code }) => {
          const lines = code.split("\n").length;
          return { name: code.trim().split("\n")[0]!, description: [language, `${lines} ${lines === 1 ? "line" : "lines"}`].filter(Boolean).join(" · "), pick: () => copyReply(code, "the code") };
        }),
      ];
    }
    if (kind === "history") {
      return listPrompts(cwd).reverse().map((text) => ({
        name: text.replaceAll("\n", " "),
        pick: () => {
          input.current!.setText(text);
          input.current!.gotoBufferEnd();
        },
      }));
    }
    if (kind === "config") {
      const settings = readSettings();
      const isSteer = settings.followUp === "steer";
      const change = (next: Partial<Settings>) => {
        saveSettings({ ...settings, ...next });
        setPicker({ kind: "config", filter: "" });
      };
      return [
        {
          name: "Preferred follow-up",
          description: `${settings.followUp} · ${isSteer ? "a message reaches the agent while it works" : "a message waits until the reply is done"}`,
          pick: () => change({ followUp: isSteer ? "queue" : "steer" }),
        },
        {
          name: "Notifications",
          description: settings.notifications ? "on · when the agent is done or waits for you in another window" : "off",
          pick: () => change({ notifications: !settings.notifications }),
        },
        {
          name: "Start Fes with",
          description: settings.startWith ? nameOf(settings.startWith) : "the agent you used last",
          // Goes through the agents and then back to the last used.
          pick: () => change({ startWith: profiles[profiles.findIndex(({ name }) => name === settings.startWith) + 1]?.name }),
        },
      ];
    }
    if (kind === "rewind") {
      const messages = state.parts.filter(({ author, kind }) => author === "user" && kind === "text");
      const undo = chat.undos.at(-1);
      return [
        ...(undo ? [{ name: "↺ Bring back the code", description: nameFiles(undo.undone), pick: () => void chat.bringBack() }] : []),
        ...messages.map((message) => ({ name: message.text.replaceAll("\n", " "), pick: () => setPicker({ kind: "message", message }) })),
      ];
    }
    if (kind === "resume") {
      const isEverywhere = picker && "isEverywhere" in picker && picker.isEverywhere;
      // Only the picker reads from the bottom. --continue still needs the newest conversation first.
      return listRecentConversations(isEverywhere ? undefined : cwd).reverse().map((conversation) => ({
        name: conversation.title.replaceAll("\n", " "),
        description: [isEverywhere && conversation.cwd.replace(homedir(), "~"), timeAgo(conversation.updated_at), conversation.profile].filter(Boolean).join(" · "),
        isCurrent: conversation.id === chat.conversation.id,
        markColor: color.agent(conversation.profile, conversation.id === chat.conversation.id),
        // The agent must not work in another project just because of a wrong row.
        pick: () => (conversation.cwd === cwd ? openConversation(conversation) : setPicker({ kind: "folder", filter: "", conversation })),
        remove: () => {
          const isOpen = conversation.id === chat.conversation.id;
          // The rest of the reply would be saved after the delete.
          if (isOpen && isWorking) return chat.notice("Stop the reply with esc before deleting this conversation.");
          if (isOpen && isDelegating) return chat.notice("Stop the delegated tasks with /tasks before deleting this conversation.");
          deleteConversation(conversation.id);
          deleteSnapshots(conversation.id);
          if (isOpen) openConversation(createConversation(cwd, state.profile.name));
          // A new object draws the list again without the deleted row.
          setPicker({ ...picker! });
        },
      }));
    }
    const option = settingOf(state.options, SETTING_COMMANDS[kind]);
    return choicesOf(option).map((choice) => ({
      name: choice.name,
      description: choice.description ?? undefined,
      isCurrent: choice.value === option!.currentValue,
      pick: () => void chat.setOption(option!.id, choice.value),
    }));
  }
}

function EffortSlider({ items, onClose }: { items: PickerItem[]; onClose: () => void }) {
  const { color } = useTheme();
  const { width } = useTerminalDimensions();
  const [selected, setSelected] = useState(() => Math.max(0, items.findIndex((item) => item.isCurrent)));
  const index = Math.min(selected, items.length - 1);
  const gap = Math.max(0, Math.min(6, Math.floor((width - 10 - items.length) / Math.max(1, items.length - 1))));
  const item = items[index]!;

  useKeyboard((key) => {
    // Flush before a fast Enter so it confirms the new level.
    if (key.name === "left") flushSync(() => setSelected(Math.max(0, index - 1)));
    else if (key.name === "right") flushSync(() => setSelected(Math.min(items.length - 1, index + 1)));
    else if (key.name === "return" && !key.shift && !key.meta) {
      onClose();
      if (!item.isCurrent) item.pick();
    } else return;
    key.preventDefault();
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} flexShrink={0}>
      <text fg={color.text}>
        <strong>effort · {item.name}</strong>
        <span fg={color.faint}>  ← → · enter · esc</span>
      </text>
      <box flexDirection="row">
        {items.map((level, i) => (
          <text key={level.name} fg={i <= index ? color.accent : color.faint} {...onClick(() => setSelected(i))}>
            {i > 0 ? "─".repeat(gap) : ""}{i === index ? "●" : "○"}
          </text>
        ))}
      </box>
      {item.description && <text fg={color.muted}>{item.description}</text>}
    </box>
  );
}

function Picker({
  title,
  initialFilter,
  items,
  isOpening,
  onClose,
  isEverywhere,
  onEverywhere,
  startAtEnd,
}: {
  title: string;
  initialFilter: string;
  items: PickerItem[];
  isOpening: boolean;
  onClose: () => void;
  isEverywhere?: boolean;
  onEverywhere?: () => void;
  startAtEnd?: boolean;
}) {
  const { color } = useTheme();
  const [filter, setFilter] = useState(initialFilter);
  // Among all projects the name of the folder finds a conversation too.
  const visible = items.filter(({ name, description }) => (isEverywhere ? `${name} ${description}` : name).toLowerCase().includes(filter.toLowerCase()));
  useKeyboard((key) => {
    if (key.name === "escape") onClose();
    if (key.ctrl && key.name === "a" && onEverywhere) {
      key.preventDefault();
      onEverywhere();
    }
  });

  if (title === "effort" && items.length > 0 && !initialFilter) return <EffortSlider items={items} onClose={onClose} />;

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} flexShrink={0}>
      <box flexDirection="row" height={1} marginBottom={1}>
        <text flexShrink={0} fg={color.text}>
          <strong>{title} </strong>
        </text>
        <input focused flexGrow={1} textColor={color.text} cursorColor={color.text} value={initialFilter} placeholder="type to filter" placeholderColor={color.faint} onInput={setFilter} />
        <text flexShrink={0} fg={color.faint}>
          {[onEverywhere && (isEverywhere ? "ctrl+a this folder" : "ctrl+a all projects"), items[0]?.rename && "ctrl+r to rename", items[0]?.remove && "ctrl+d to delete", title === "config" && "enter to change", title === "tasks" && "enter to see or stop", "esc"].filter(Boolean).join(" · ")}
        </text>
      </box>
      {items.length === 0 ? (
        <text fg={color.faint}>{isOpening ? "Waiting for the agent to open…" : "Nothing to choose here."}</text>
      ) : (
        <List
          key={`${title} ${filter}`}
          items={visible}
          startAtEnd={startAtEnd}
          onPick={(index) => {
            onClose();
            // Reopening what is already open would run two agents on the same session.
            if (!visible[index]!.isCurrent) visible[index]!.pick();
          }}
        />
      )}
    </box>
  );
}

// The agents report their tokens in steps, such as 50 at a time, so the number runs up to the last one.
function Tokens({ total }: { total: number }) {
  const [shown, setShown] = useState(0);
  const isBehind = shown < total;
  useEffect(() => {
    if (!isBehind) return;
    // A part of what is left, so that a large step does not take longer than a small one.
    const timer = setInterval(() => setShown((value) => Math.min(total, value + Math.max(3, Math.ceil((total - value) * 0.15)))), 50);
    return () => clearInterval(timer);
  }, [isBehind, total]);
  // The real count can be lower than the estimate before it.
  return <span>{` · ↓ ${Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(Math.min(shown, total)).toLowerCase()} tokens`}</span>;
}

// A light that moves over the text while the agent works.
function Shimmer({ text }: { text: string }) {
  const { color } = useTheme();
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setStep((value) => value + 1), 80);
    return () => clearInterval(timer);
  }, []);
  // It starts before the text and rests a moment after it.
  const start = (step % (text.length + 12)) - 3;
  const [from, to] = [Math.max(0, start), Math.max(0, start + 3)];
  return (
    <>
      <span fg={color.muted}>{text.slice(0, from)}</span>
      <span fg={color.text}>{text.slice(from, to)}</span>
      <span fg={color.muted}>{text.slice(to)}</span>
    </>
  );
}

function Status({ state, chat, cwd, showTodos }: { state: ChatState; chat: Chat; cwd: string; showTodos: boolean }) {
  const { color } = useTheme();
  const { plan, turnStartedAt, connection, opened, profile, requests, queue, canSteer, asked, aside, parts, isPrompting, isThinking, thought, outputTokens } = state;
  const isBusy = turnStartedAt !== undefined || (connection === "opening" && opened.name === profile.name);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!isBusy) return;
    const timer = setInterval(() => setTick((value) => value + 1), 500);
    return () => clearInterval(timer);
  }, [isBusy]);
  if (!isBusy) return <box height={1} flexShrink={0} />;

  const running = parts.findLast(({ status }) => status === "running");
  const last = parts.findLast(({ kind }) => kind !== "notice");
  const activity = running
    ? (running.isCommand && running.description) || `${running.changes ? "Editing " : running.isCommand ? "Running " : ""}${shorten(running.changes?.[0]?.path ?? running.text, cwd).replaceAll("\n", " ")}`
    : !isPrompting && !asked
      ? "Working" // Fes itself is busy, such as with a snapshot or a "!" command.
      : last?.kind === "text" && last.author !== "user" && !isThinking
        ? "Writing"
        : (isThinking && thought) || "Thinking";
  const open = plan.filter((entry) => entry.status !== "completed").length;

  return (
    <box flexDirection="column" flexShrink={0} marginY={1}>
      {turnStartedAt && plan.length > 0 && (
        <box flexDirection="column" marginBottom={1}>
          <text fg={color.text}>
            <span fg={color.muted}>⬢ </span>
            <strong>To-dos</strong> {open === 0 ? "all done" : `${open} left`}
            <span fg={color.faint}> · ctrl+t to {showTodos ? "hide" : "show"}</span>
          </text>
          {showTodos && plan.map((entry, index) => (
            <text key={index} paddingLeft={2} wrapMode="none" truncate fg={entry.status === "in_progress" ? color.text : color.faint}>
              {entry.status === "completed" ? "☒" : entry.status === "in_progress" ? "▣" : "☐"} {entry.content}
            </text>
          ))}
        </box>
      )}
      {turnStartedAt && !asked && !canSteer && queue.some(({ text }) => !/^[!/]/.test(text)) && readSettings().followUp === "steer" && (
        <text fg={color.accent}>{nameOf(opened.name)} cannot be steered, so this waits until the reply is done.</text>
      )}
      {isBusy && (
        <box flexDirection="row" height={1}>
          <text fg={color.text} wrapMode="none" truncate flexShrink={1}>
            <span fg={color.agent((turnStartedAt && asked) || profile.name, tick % 2 === 0)}>⬢ </span>
            <strong>
              {requests.length > 0 ? "Waiting for you" : <Shimmer text={turnStartedAt ? (asked ? `${nameOf(asked)} is answering · ${activity}` : activity) : `Opening ${nameOf(profile.name)}`} />}
            </strong>
          </text>
          {turnStartedAt && (
            <text fg={color.faint} flexShrink={0}>
              {" "}
              {durationSince(turnStartedAt)}
              {outputTokens > 0 && <Tokens total={outputTokens} />}
              {requests.length === 0 && !aside && (queue.length ? " · esc to stop and send · ↑ to edit" : " · esc to stop")}
            </text>
          )}
        </box>
      )}
      {queue.map(({ text, delivery }, index) => (
        <box key={index} flexDirection="column" flexShrink={0}>
          <box flexDirection="row" height={1} columnGap={1}>
            <text fg={color.muted} wrapMode="none" truncate flexShrink={1} flexGrow={1}>
              → {text.replaceAll("\n", " ")} ({delivery})
            </text>
            <text fg={color.muted} flexShrink={0} {...onClick(() => chat.removeQueued(index))}>
              [×]
            </text>
          </box>
          {chat.canSendNow(text) && (
            <text fg={color.muted} marginLeft={2} alignSelf="flex-start" {...onClick(() => chat.sendNow(index))}>
              [Send now]
            </text>
          )}
        </box>
      ))}
    </box>
  );
}
