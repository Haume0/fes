import { useEffect, useState } from "react";
import type { Chat, ChatState } from "../../chat.ts";
import { nameOf, readSettings } from "../../settings.ts";
import { durationSince, shorten } from "../transcript.tsx";
import { Queue } from "./queue.tsx";
import { Shimmer } from "./shimmer.tsx";
import { useTheme } from "../theme.tsx";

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

export function Status({ state, chat, cwd, showTodos }: { state: ChatState; chat: Chat; cwd: string; showTodos: boolean }) {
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
      <Queue queue={queue} chat={chat} />
    </box>
  );
}
