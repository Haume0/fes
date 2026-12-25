import type { SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk/unstable";
import type { ScrollBoxRenderable, TextareaRenderable } from "@opentui/core";
import { useKeyboard, useRenderer, useSelectionHandler, useTerminalDimensions } from "@opentui/react";
import { homedir } from "node:os";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { login } from "../agents.ts";
import type { ExtraAccount } from "../agents.ts";
import { Chat } from "../chat.ts";
import type { ChatState } from "../chat.ts";
import { addProfile, createConversation, listProfiles, listRecentConversations } from "../db.ts";
import type { Conversation, Limits, Profile } from "../db.ts";
import { Header } from "./header.tsx";
import { Home, timeAgo } from "./home.tsx";
import { describeLimits, shownWindows } from "./limits.ts";
import { List } from "./list.tsx";
import type { ListItem } from "./list.tsx";
import { Prompt } from "./prompt.tsx";
import { LimitReached, Permission, Question } from "./requests.tsx";
import { Review } from "./review.tsx";
import { useTheme } from "./theme.tsx";
import { TranscriptPart } from "./transcript.tsx";

// Fes commands that open a setting of the agent, by the category ACP gives it.
const SETTING_COMMANDS = { model: "model", effort: "thought_level", permissions: "mode" };

type PickerKind = "use" | "account" | "resume" | keyof typeof SETTING_COMMANDS;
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
  const { color } = useTheme();
  const { height } = useTerminalDimensions();
  const [chat, setChat] = useState(initial);
  const state = useSyncExternalStore(chat.subscribe, chat.getState);
  const [picker, setPicker] = useState<{ kind: PickerKind; filter: string }>();
  const [isReviewing, setIsReviewing] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const input = useRef<TextareaRenderable>(null);
  const transcript = useRef<ScrollBoxRenderable>(null);

  const [profiles, setProfiles] = useState(listProfiles);
  const { cwd } = chat.conversation;
  const request = state.requests[0];
  const isWorking = state.turnStartedAt !== undefined;
  const isOpened = state.opened.name === state.profile.name;
  const mode = isOpened && settingName(state.options, "mode");
  const model = [settingName(state.options, "model"), settingName(state.options, "thought_level")].filter(Boolean).join(" · ");
  const session = !isOpened ? "opens when you type" : state.connection === "open" ? model : state.connection === "opening" ? "opening…" : "not connected";

  function openConversation(conversation: Conversation) {
    void chat.close();
    setChat(new Chat(conversation));
  }

  function submit(text: string) {
    transcript.current?.scrollTo(transcript.current.scrollHeight);

    const [, command, argument = ""] = text.match(/^\/(\S+)\s*(.*)$/) ?? [];
    if (command === "exit" || command === "quit") return onExit(chat);
    if (command === "diff") return setIsReviewing(true);
    if (command === "clear" || command === "new") return openConversation(createConversation(cwd, state.profile.name));
    if (command === "use" || command === "account" || command === "resume" || (command && command in SETTING_COMMANDS)) {
      const kind = command as PickerKind;
      const filter = argument.toLowerCase();
      const matches = pickerItems(kind).filter(({ name }) => name.toLowerCase().includes(filter));
      const match = matches.find(({ name }) => name.toLowerCase() === filter) ?? (matches.length === 1 ? matches[0] : undefined);
      // "/use codex" and "/model fable" say it all; the picker is for everything less clear.
      if (filter && match) return match.isCurrent ? undefined : match.pick();
      return setPicker({ kind, filter: argument });
    }
    chat.send(text);
  }

  async function addAccount(agent: ExtraAccount["agent"]) {
    let number = 2;
    while (profiles.some(({ name }) => name === `${agent}-${number}`)) number++;
    const account = { name: `${agent}-${number}`, agent };

    await renderer.suspend();
    console.log(`\nLog in with the account that becomes ${account.name}. ctrl+c goes back to Fes.\n`);
    const isLoggedIn = await login(account);
    await renderer.resume();
    if (!isLoggedIn) return chat.notice(`${account.name} was not added, because the login did not finish.`);

    addProfile(account);
    setProfiles(listProfiles());
    chat.use(account);
    chat.openChosen();
  }

  function changeMode() {
    const option = settingOf(state.options, "mode");
    // A mode that never asks can only be chosen on purpose, with /permissions.
    const modes = choicesOf(option).filter(({ value }) => !/bypass|full-access/i.test(value));
    const next = modes[(modes.findIndex(({ value }) => value === option?.currentValue) + 1) % modes.length];
    if (option && next) void chat.setOption(option.id, next.value);
  }

  useEffect(() => {
    if (!isLeaving) return;
    const timer = setTimeout(() => setIsLeaving(false), 2000);
    return () => clearTimeout(timer);
  }, [isLeaving]);

  useKeyboard((key) => {
    // The review has its own keys; esc there must not stop the agent behind it.
    if (isReviewing) {
      if (key.ctrl && key.name === "c") setIsReviewing(false);
      return;
    }
    if (key.ctrl && key.name === "c") {
      key.preventDefault();
      if (picker) setPicker(undefined);
      else if (isWorking) chat.stop();
      else if (input.current?.plainText) input.current.setText("");
      else if (isLeaving) onExit(chat);
      else setIsLeaving(true);
    } else if (key.ctrl && key.name === "o") {
      key.preventDefault();
      setShowDetails(!showDetails);
    } else if ((key.name === "pageup" || key.name === "pagedown") && request?.kind !== "permission") {
      key.preventDefault();
      transcript.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
    } else if (key.name === "tab" && key.shift && !picker && !request) {
      key.preventDefault();
      if (isOpened) changeMode();
      else chat.openChosen();
    } else if (key.name === "escape" && request?.kind === "permission") {
      chat.stop();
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
    <box flexDirection="column" width="100%" height="100%" paddingX={2} paddingTop={1}>
      {isReviewing && <Review cwd={cwd} parts={state.parts} waiting={request && state.opened.name} onClose={() => setIsReviewing(false)} />}
      <scrollbox ref={transcript} visible={!isReviewing} flexGrow={1} stickyScroll stickyStart="bottom" scrollbarOptions={{ visible: false }} contentOptions={{ flexDirection: "column" }}>
        <Header profile={state.profile} session={session} cwd={cwd} />
        {state.parts.length === 0 && <Home cwd={cwd} rows={Math.min(8, height - 22)} agents={<Agents chat={chat} profiles={profiles} current={state.profile} limits={state.limits} />} />}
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

      {!isReviewing && <Status state={state} />}

      {/* Not even hidden during a review, because their keys would still answer. */}
      {!isReviewing && request?.kind === "permission" && <Permission key={request.id} {...request} />}
      {!isReviewing && request?.kind === "question" && <Question key={request.id} {...request} />}
      {!isReviewing && request?.kind === "limit" && <LimitReached key={request.id} {...request} profiles={profiles} limits={state.limits} />}
      {!request && picker && (
        <Picker
          title={picker.kind}
          initialFilter={picker.filter}
          items={pickerItems(picker.kind)}
          isOpening={state.connection === "opening"}
          onClose={() => setPicker(undefined)}
        />
      )}
      <Prompt chat={chat} state={state} profiles={profiles} input={input} isActive={!request && !picker && !isReviewing} onSubmit={submit} onReview={() => setIsReviewing(true)}>
        <box visible={!isReviewing} flexDirection="column" flexShrink={0} paddingBottom={1}>
          {/* The home screen already lists the agents. */}
          {state.parts.length > 0 && (
            <box flexDirection="row" flexWrap="wrap" columnGap={3}>
              <Agents chat={chat} profiles={profiles} current={state.profile} limits={state.limits} />
            </box>
          )}
          <text fg={color.muted} wrapMode="none" truncate>
            {isOpened ? describeSession(state) : "opens when you type"}
          </text>
          <box flexDirection="row" height={1} justifyContent="space-between" columnGap={2}>
            <text fg={color.faint} flexShrink={0}>
              {isLeaving ? "Press ctrl+c again to leave" : `${mode ? `${mode} (shift+tab) · ` : ""}? for shortcuts`}
            </text>
            <text fg={color.faint} flexShrink={1} wrapMode="none" truncate>
              {cwd.replace(homedir(), "~")}
            </text>
          </box>
        </box>
      </Prompt>
    </box>
  );

  function pickerItems(kind: PickerKind): PickerItem[] {
    if (kind === "use") {
      return profiles.map((profile) => ({
        name: profile.name,
        description: describeLimits(state.limits[profile.name], profile.name === state.opened.name),
        isCurrent: profile.name === state.profile.name,
        pick: () => {
          chat.use(profile);
          chat.openChosen();
        },
      }));
    }
    if (kind === "account") {
      return (["claude", "codex"] as const)
        .filter((agent) => Bun.which(agent))
        .map((agent) => ({ name: agent, description: "opens its own login, then this conversation goes on there", pick: () => void addAccount(agent) }));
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
  isOpening,
  onClose,
}: {
  title: string;
  initialFilter: string;
  items: PickerItem[];
  isOpening: boolean;
  onClose: () => void;
}) {
  const { color } = useTheme();
  const [filter, setFilter] = useState(initialFilter);
  const visible = items.filter((item) => item.name.toLowerCase().includes(filter.toLowerCase()));
  useKeyboard((key) => {
    if (key.name === "escape") onClose();
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} flexShrink={0}>
      <box flexDirection="row" height={1} marginBottom={1}>
        <text flexShrink={0} fg={color.text}>
          <strong>{title} </strong>
        </text>
        <input focused flexGrow={1} textColor={color.text} cursorColor={color.text} value={initialFilter} placeholder="type to filter" placeholderColor={color.faint} onInput={setFilter} />
        <text flexShrink={0} fg={color.faint}>
          esc
        </text>
      </box>
      {items.length === 0 ? (
        <text fg={color.faint}>{isOpening ? "Waiting for the agent to open…" : "Nothing to choose here."}</text>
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
  const { color } = useTheme();
  const { plan, turnStartedAt, connection, opened, profile, requests, queue } = state;
  const isBusy = turnStartedAt !== undefined || (connection === "opening" && opened.name === profile.name);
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
          <text fg={color.text}>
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
      <text fg={color.text}>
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

function describeSession({ options, usage, parts }: ChatState) {
  const editedFiles = new Set(parts.flatMap((part) => (part.status === "done" ? (part.changes ?? []).map((change) => change.path) : []))).size;
  const facts = [
    settingName(options, "model"),
    settingName(options, "thought_level"),
    usage && usage.size > 0 && `${Math.round((usage.used / usage.size) * 100)}% context used`,
    editedFiles > 0 && `${editedFiles} ${editedFiles === 1 ? "file" : "files"} edited (↓ to review)`,
  ];
  return facts.filter(Boolean).join(" · ") || " ";
}

function Agents({ chat, profiles, current, limits }: { chat: Chat; profiles: Profile[]; current: Profile; limits: Record<string, Limits> }) {
  const { color } = useTheme();
  return (
    <>
      {profiles.map((profile) => {
        const isCurrent = profile.name === current.name;
        const windows = shownWindows(limits[profile.name]);
        // For the others one number is enough to choose: the limit that is closest to running out.
        const fullest = windows.toSorted((a, b) => b.usedPercent - a.usedPercent).slice(0, 1);
        return (
          <text key={profile.name} flexShrink={0} fg={isCurrent ? color.text : color.muted} onMouseDown={() => chat.use(profile)}>
            <span fg={isCurrent ? color.accent : color.faint}>⬢</span> {profile.name}
            {(isCurrent ? windows : fullest).map(({ name, usedPercent }, index) => (
              <span key={name} fg={color.faint}>
                {index > 0 ? " · " : " "}
                <span fg={usedPercent >= 90 ? color.accent : color.faint}>
                  {name} {Math.round(usedPercent)}%
                </span>
              </span>
            ))}
          </text>
        );
      })}
      {profiles.length > 1 && (
        <text flexShrink={1} fg={color.faint} wrapMode="none" truncate>
          tab to switch
        </text>
      )}
    </>
  );
}
