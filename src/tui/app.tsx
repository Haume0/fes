import type { SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk";
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { flushSync, useKeyboard, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { homedir } from "node:os";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Chat } from "../chat.ts";
import type { ChatState } from "../chat.ts";
import { createConversation, listProfiles, listRecentConversations } from "../db.ts";
import type { Conversation } from "../db.ts";
import { Home, timeAgo } from "./home.tsx";
import { List } from "./list.tsx";
import type { ListItem } from "./list.tsx";
import { Permission, Question } from "./requests.tsx";
import { color } from "./theme.ts";
import { TranscriptPart } from "./transcript.tsx";

const FES_COMMANDS = [
  { name: "use", description: "continue with another agent or account" },
  { name: "model", description: "choose the model" },
  { name: "effort", description: "choose how long the model thinks" },
  { name: "mode", description: "choose what the agent may do without asking" },
  { name: "resume", description: "open an earlier conversation in this folder" },
  { name: "new", description: "start a new conversation" },
  { name: "exit", description: "leave Fes" },
];
// Fes commands that open a setting of the agent, by the category ACP gives it.
const SETTING_COMMANDS = { model: "model", effort: "thought_level", mode: "mode" };

type PickerKind = "use" | "resume" | keyof typeof SETTING_COMMANDS;
type PickerItem = ListItem & { pick: () => void };

const choicesOf = (option: SessionConfigOption | undefined): SessionConfigSelectOption[] =>
  option?.type === "select" ? option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])) : [];
const settingOf = (options: SessionConfigOption[], category: string) => options.find((option) => option.category === category);

function settingName(options: SessionConfigOption[], category: string) {
  const option = settingOf(options, category);
  const choice = choicesOf(option).find(({ value }) => value === option?.currentValue);
  // Claude Code names its default model and effort just "Default"; only the description says what that is.
  return choice?.value === "default" && category !== "mode" ? choice.description : choice?.name;
}

export function App({ initial, onExit }: { initial: Chat; onExit: (chat: Chat) => void }) {
  const renderer = useRenderer();
  const { height } = useTerminalDimensions();
  const [chat, setChat] = useState(initial);
  const state = useSyncExternalStore(chat.subscribe, chat.getState);
  const [picker, setPicker] = useState<{ kind: PickerKind; filter: string }>();
  const [draft, setDraft] = useState("");
  const [showDetails, setShowDetails] = useState(false);
  const input = useRef<TextareaRenderable>(null);
  const transcript = useRef<ScrollBoxRenderable>(null);

  const [profiles] = useState(listProfiles);
  const { cwd } = chat.conversation;
  const request = state.requests[0];
  const isWorking = state.turnStartedAt !== undefined;

  const commandFilter = !picker && !request ? draft.match(/^\/(\S*)$/)?.[1] : undefined;
  const commands =
    commandFilter === undefined
      ? []
      : [...FES_COMMANDS, ...state.commands.filter(({ name }) => !FES_COMMANDS.some((command) => command.name === name))].filter(({ name }) =>
          name.toLowerCase().startsWith(commandFilter.toLowerCase()),
        );
  // The shortest match comes first, or typing all of /mode would still pick /model.
  if (commandFilter) commands.sort((a, b) => a.name.length - b.name.length);

  function openConversation(conversation: Conversation) {
    void chat.close();
    setChat(new Chat(conversation));
  }

  function setInput(text: string) {
    input.current?.setText(text);
    if (input.current) input.current.cursorOffset = text.length;
    setDraft(text);
  }

  function submit(text: string) {
    if (!text.trim()) return;
    setInput("");
    transcript.current?.scrollTo(transcript.current.scrollHeight);

    const [, command, filter = ""] = text.trim().match(/^\/(\S+)\s*(.*)$/) ?? [];
    if (command === "exit") return onExit(chat);
    if (command === "new") return openConversation(createConversation(cwd, state.profile.name));
    if (command === "use" || command === "resume" || (command && command in SETTING_COMMANDS)) {
      return setPicker({ kind: command as PickerKind, filter });
    }
    chat.send(text.trim());
  }

  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      if (picker) setPicker(undefined);
      else if (isWorking) chat.stop();
      else if (draft) setInput("");
      else onExit(chat);
      return key.preventDefault();
    }
    if (key.ctrl && key.name === "r") {
      setShowDetails(!showDetails);
      return key.preventDefault();
    }
    if ((key.name === "pageup" || key.name === "pagedown") && request?.kind !== "permission") {
      transcript.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
      return key.preventDefault();
    }
    if (picker || request?.kind === "question") return;
    if (key.name === "escape" && isWorking) return chat.stop();
    if (request) return;

    if (key.name === "tab") {
      key.preventDefault();
      if (commandFilter !== undefined) {
        if (commands[0]) setInput(`/${commands[0].name} `);
        return;
      }
      const index = profiles.findIndex((profile) => profile.name === state.profile.name);
      const next = profiles[(index + (key.shift ? -1 : 1) + profiles.length) % profiles.length]!;
      if (next.name !== state.profile.name) chat.use(next);
    }
  });

  // Fes takes over the mouse for scrolling, so selecting text has to copy it here.
  useSelectionHandler((selection) => {
    const text = selection.getSelectedText();
    if (!text) return;
    if (process.platform === "darwin") Bun.spawn(["pbcopy"], { stdin: new Blob([text]) });
    else renderer.copyToClipboardOSC52(text);
  });

  return (
    <box flexDirection="column" width="100%" height="100%" paddingX={2} paddingTop={1} backgroundColor={color.background}>
      <scrollbox ref={transcript} flexGrow={1} stickyScroll stickyStart="bottom" scrollbarOptions={{ visible: false }} contentOptions={{ flexDirection: "column" }}>
        {state.parts.length === 0 && <Home cwd={cwd} profiles={profiles} current={state.profile.name} rows={Math.min(8, height - 18)} />}
        {state.parts.map((part, index) => (
          <TranscriptPart
            key={index}
            part={part}
            previous={state.parts[index - 1]}
            cwd={cwd}
            showDetails={showDetails}
            isStreaming={isWorking && index === state.parts.length - 1}
          />
        ))}
      </scrollbox>

      <Status state={state} />

      {request?.kind === "permission" && <Permission key={request.id} {...request} />}
      {request?.kind === "question" && <Question key={request.id} {...request} />}
      {!request && picker && (
        <Picker
          title={picker.kind}
          initialFilter={picker.filter}
          items={pickerItems(picker.kind)}
          onClose={() => setPicker(undefined)}
        />
      )}
      {!request && !picker && (
        <box border borderColor={color.muted} paddingX={1} flexDirection="row" flexShrink={0}>
          <text width={2} flexShrink={0} fg={color.accent}>
            →
          </text>
          <textarea
            ref={input}
            focused
            flexGrow={1}
            minHeight={1}
            maxHeight={8}
            initialValue={draft}
            placeholder={isWorking ? "Add a follow-up" : state.parts.length > 0 ? "Reply" : "What are we doing?"}
            placeholderColor={color.faint}
            textColor={color.text}
            keyBindings={[
              { name: "return", action: "submit" },
              { name: "return", shift: true, action: "newline" },
              { name: "return", meta: true, action: "newline" },
              { name: "j", ctrl: true, action: "newline" },
            ]}
            onContentChange={() => flushSync(() => setDraft(input.current?.plainText ?? ""))}
            onSubmit={() => submit(input.current?.plainText ?? "")}
          />
        </box>
      )}

      {commandFilter !== undefined && commands.length > 0 ? (
        <box paddingY={1} flexShrink={0}>
          <List
            key={commandFilter}
            maxRows={8}
            items={commands.map(({ name, description }) => ({ name: `/${name}`, description }))}
            onPick={(index) => submit(`/${commands[index]!.name}`)}
          />
        </box>
      ) : (
        <Footer state={state} profiles={profiles.map(({ name }) => name)} cwd={cwd} />
      )}
    </box>
  );

  function pickerItems(kind: PickerKind): PickerItem[] {
    if (kind === "use") {
      return profiles.map((profile) => ({
        name: profile.name,
        description: profile.name === profile.agent ? undefined : `another ${profile.agent} account`,
        isCurrent: profile.name === state.profile.name,
        pick: () => chat.use(profile),
      }));
    }
    if (kind === "resume") {
      return listRecentConversations(cwd).map((conversation) => ({
        name: conversation.title.replaceAll("\n", " "),
        description: `${timeAgo(conversation.updated_at)} · ${conversation.profile}`,
        isCurrent: conversation.id === chat.conversation.id,
        pick: () => openConversation(conversation),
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

function Picker({
  title,
  initialFilter,
  items,
  onClose,
}: {
  title: string;
  initialFilter: string;
  items: PickerItem[];
  onClose: () => void;
}) {
  const [filter, setFilter] = useState(initialFilter);
  const visible = items.filter((item) => item.name.toLowerCase().includes(filter.toLowerCase()));
  useKeyboard((key) => {
    if (key.name === "escape") onClose();
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} flexShrink={0}>
      <box flexDirection="row" height={1} marginBottom={1}>
        <text flexShrink={0}>
          <strong>{title} </strong>
        </text>
        <input focused flexGrow={1} value={initialFilter} placeholder="type to filter" placeholderColor={color.faint} onInput={setFilter} />
        <text flexShrink={0} fg={color.faint}>
          esc
        </text>
      </box>
      {items.length === 0 ? (
        <text fg={color.faint}>Nothing to choose here.</text>
      ) : (
        <List
          key={filter}
          items={visible}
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

function Status({ state }: { state: ChatState }) {
  const { plan, turnStartedAt, connection, profile, requests, queue } = state;
  const isBusy = turnStartedAt !== undefined || connection === "opening";
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!isBusy) return;
    const timer = setInterval(() => setTick((value) => value + 1), 500);
    return () => clearInterval(timer);
  }, [isBusy]);
  if (!isBusy) return <box height={1} flexShrink={0} />;

  const open = plan.filter((entry) => entry.status !== "completed").length;
  const seconds = turnStartedAt ? Math.floor((Date.now() - turnStartedAt) / 1000) : 0;
  const time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

  return (
    <box flexDirection="column" flexShrink={0} marginY={1}>
      {turnStartedAt && plan.length > 0 && (
        <box flexDirection="column" marginBottom={1}>
          <text>
            <span fg={color.muted}>⬢ </span>
            <strong>To-dos</strong> {open === 0 ? "all done" : `${open} left`}
          </text>
          {plan.map((entry, index) => (
            <text key={index} paddingLeft={2} wrapMode="none" truncate fg={entry.status === "in_progress" ? color.text : color.faint}>
              {entry.status === "completed" ? "☒" : entry.status === "in_progress" ? "▣" : "☐"} {entry.content}
            </text>
          ))}
        </box>
      )}
      {queue.map((text, index) => (
        <text key={index} fg={color.faint} wrapMode="none" truncate>
          → {text.replaceAll("\n", " ")} (next)
        </text>
      ))}
      <text>
        <span fg={tick % 2 === 0 ? color.accent : color.faint}>⬢ </span>
        <strong>{requests.length > 0 ? "Waiting for you" : turnStartedAt ? "Working" : `Opening ${profile.name}`}</strong>
        {turnStartedAt && (
          <span fg={color.faint}>
            {" "}
            {time}
            {requests.length === 0 && " · esc to stop"}
          </span>
        )}
      </text>
    </box>
  );
}

function Footer({ state, profiles, cwd }: { state: ChatState; profiles: string[]; cwd: string }) {
  const { options, usage, parts, profile } = state;
  const editedFiles = new Set(parts.flatMap((part) => (part.status === "done" ? (part.changes ?? []).map((change) => change.path) : []))).size;
  const status = [
    settingName(options, "model"),
    settingName(options, "thought_level"),
    settingName(options, "mode"),
    usage && usage.size > 0 && `${Math.round((usage.used / usage.size) * 100)}% context used`,
    editedFiles > 0 && `${editedFiles} ${editedFiles === 1 ? "file" : "files"} edited`,
  ].filter(Boolean);

  return (
    <box flexDirection="column" flexShrink={0} paddingBottom={1}>
      {/* The home screen already lists the agents. */}
      {parts.length > 0 && (
        <box flexDirection="row" height={1} columnGap={2}>
          {profiles.map((name) => (
            <text key={name} flexShrink={0} fg={name === profile.name ? color.text : color.faint}>
              <span fg={name === profile.name ? color.accent : color.faint}>⬢</span> {name}
            </text>
          ))}
          {profiles.length > 1 && (
            <text flexShrink={1} fg={color.faint} wrapMode="none" truncate>
              tab to switch
            </text>
          )}
        </box>
      )}
      <text fg={color.muted} wrapMode="none" truncate>
        {status.join(" · ") || " "}
      </text>
      <box flexDirection="row" height={1} justifyContent="space-between" columnGap={2}>
        <text fg={color.faint} flexShrink={0}>
          / for commands · ctrl+r for details
        </text>
        <text fg={color.faint} flexShrink={1} wrapMode="none" truncate>
          {cwd.replace(homedir(), "~")}
        </text>
      </box>
    </box>
  );
}
