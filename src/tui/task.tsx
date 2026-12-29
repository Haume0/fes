import type { SessionConfigOption, SessionConfigSelectOption } from "@agentclientprotocol/sdk/unstable";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useState } from "react";
import type { AgentRequest, Task } from "../chat.ts";
import { nameOf } from "../settings.ts";
import { onClick } from "./click.ts";
import { useTheme } from "./theme.tsx";
import { durationSince } from "./transcript.tsx";

export const choicesOf = (option: SessionConfigOption | undefined): SessionConfigSelectOption[] =>
  option?.type === "select" ? option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])) : [];
export const settingOf = (options: SessionConfigOption[], category: string) => options.find((option) => option.category === category);

export function settingName(options: SessionConfigOption[], category: string) {
  const option = settingOf(options, category);
  const choice = choicesOf(option).find(({ value }) => value === option?.currentValue);
  // Claude Code names its default model and effort just "Default"; only the description says what that is.
  return choice?.value === "default" && category !== "mode" ? choice.description : choice?.name;
}
export function modelSettings(options: SessionConfigOption[] = []) {
  return [settingName(options, "model"), settingName(options, "thought_level")].filter(Boolean).join(" · ");
}

export function TaskHeader({ task }: { task: Task }) {
  const { color } = useTheme();
  const [, setTick] = useState(0);
  const endedAt = task.live?.endedAt;
  useEffect(() => {
    if (endedAt) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [endedAt]);

  return (
    <box flexDirection="column" flexShrink={0} marginBottom={1}>
      <text fg={color.text} wrapMode="none" truncate>
        <span fg={color.agent(task.author, !endedAt)}>⬢ {nameOf(task.author)}</span> · <strong>{task.name}</strong>
      </text>
      <text fg={color.muted} wrapMode="none" truncate>
        {[modelSettings(task.live?.options), `${endedAt ? "ended" : "running"} ${durationSince(task.startedAt, endedAt)}`, !endedAt && task.activity].filter(Boolean).join(" · ")}
      </text>
    </box>
  );
}

const OUTPUT_BYTES = 32 * 1024;

// One task of /tasks. The running one is undefined when it has ended. Claude writes the output into a file, and Codex
// sends it, which is what was received.
export function TaskDetails({ task, running, received, onStop, onBack }: { task: Task; running: Task | undefined; received: string | undefined; onStop: () => void; onBack: () => void }) {
  const { color } = useTheme();
  const { height } = useTerminalDimensions();
  const [written, setOutput] = useState("");
  const output = written || received?.trimEnd() || "";
  const [runtime, setRuntime] = useState(() => durationSince(task.startedAt));
  const isRunning = running !== undefined;
  // It can be known only after the task started.
  const outputFile = running?.outputFile ?? task.outputFile;

  useEffect(() => {
    let isOpen = true;
    const read = async () => {
      if (isRunning) setRuntime(durationSince(task.startedAt));
      if (!outputFile) return;
      const file = Bun.file(outputFile);
      // A missing file only means that nothing was written yet.
      const text = await file.slice(Math.max(0, file.size - OUTPUT_BYTES)).text().catch(() => "");
      // A \r that does not end a line is a progress bar, of which only the last state counts.
      if (isOpen) setOutput(Bun.stripANSI(text).replaceAll("\r\n", "\n").replace(/^.*\r(?=[^\n])/gm, "").trimEnd());
    };
    void read();
    // Also read once after the end, for the last lines.
    const timer = isRunning ? setInterval(() => void read(), 1000) : setTimeout(() => void read(), 500);
    return () => {
      isOpen = false;
      clearInterval(timer);
    };
  }, [isRunning, outputFile, task.startedAt]);

  useKeyboard((key) => {
    if (key.name === "escape" || key.name === "left") onBack();
    else if (key.name === "x" && isRunning) onStop();
    else return;
    key.preventDefault();
  });

  const lines = output.split("\n").slice(-Math.max(3, Math.min(12, Math.floor(height / 3))));
  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} flexShrink={0}>
      <text fg={color.text} wrapMode="none" truncate>
        <span fg={color.agent(task.author, isRunning)}>⬢</span> <strong>{task.name}</strong>
      </text>
      <text fg={color.muted} wrapMode="none" truncate>
        {[nameOf(task.author), modelSettings(task.live?.options), isRunning ? `running ${runtime}` : "ended", running?.activity].filter(Boolean).join(" · ")}
      </text>
      <box border={["left"]} borderColor={color.border} marginY={1} paddingLeft={1} flexShrink={0} flexDirection="column">
        {(output ? lines : ["No output yet"]).map((line, index) => (
          <text key={index} fg={color.faint} wrapMode="none" truncate>
            {line || " "}
          </text>
        ))}
      </box>
      <box flexDirection="row" columnGap={2} height={1}>
        {isRunning && (
          <text fg={color.muted} {...onClick(onStop)}>
            [x to stop]
          </text>
        )}
        <text fg={color.faint} {...onClick(onBack)}>
          ← to go back
        </text>
      </box>
    </box>
  );
}

export function TaskList({ author, tasks, selected, watching, requests, width, onSelect }: {
  author: string; tasks: Task[]; selected?: number; watching?: Task; requests: AgentRequest[]; width: number; onSelect: (task?: Task) => void;
}) {
  const { color } = useTheme();
  const [, setTick] = useState(0);
  const running = tasks.some((task) => !task.live?.endedAt);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);

  const count = tasks.length > 5 ? 4 : tasks.length;
  const start = Math.max(0, (selected ?? 0) - count + 1);
  const nameWidth = Math.max(...tasks.map((task) => (task.isDelegated ? nameOf(task.author).length : 0)));
  return (
    <box flexDirection="column" flexShrink={0}>
      {tasks.some((task) => task.isDelegated) && (
        <text selectable={false} fg={selected === -1 || !watching ? color.text : color.muted} {...onClick(() => onSelect())}>
          <span fg={color.accent}>{selected === -1 ? "→ " : "  "}</span><span fg={color.agent(author)}>⬢</span> main
        </text>
      )}
      {tasks.slice(start, start + count).map((task, offset) => {
        const { live } = task;
        const focused = start + offset === selected;
        const waiting = requests.some((request) => "task" in request && request.task?.id === task.id);
        const [mark, markColor] = !task.isDelegated ? ["$", color.faint]
          : waiting ? ["!", color.accent]
          : live?.outcome === "done" ? ["✓", color.added]
          : live?.outcome === "stopped" ? ["■", color.muted]
          : live?.outcome === "failed" ? ["✗", color.removed]
          : ["⬢", color.agent(task.author)];
        const name = task.isDelegated ? `${nameOf(task.author).padEnd(nameWidth)}  ` : "";
        const title = (task.command ?? task.name).split(/\r?\n/, 1)[0]!.replace(/^\$ /, "");
        const model = modelSettings(live?.options);
        const time = durationSince(task.startedAt, live?.endedAt);
        const tokens = live?.used === undefined ? "" : ` · ${Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(live.used).toLowerCase()} tokens`;
        // The title keeps some room before the tokens and the model get any.
        const room = width - Bun.stringWidth(`→ ${mark} ${name} ${time}`);
        const spare = room - Math.min(10, Bun.stringWidth(title));
        const shownTokens = Bun.stringWidth(tokens) <= spare ? tokens : "";
        const shownModel = model && Bun.stringWidth(`${model} · ${shownTokens}`) <= spare ? `${model} · ` : "";
        // The truncation of OpenTUI cuts in the middle, and that can hide the name of the agent.
        const shownTitle = Bun.sliceAnsi(title, 0, Math.max(1, room - Bun.stringWidth(shownModel + shownTokens)), { ellipsis: "…" });
        return (
          <box key={task.id} flexDirection="row" height={1} columnGap={1} {...onClick(() => onSelect(task))}>
            <text selectable={false} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" fg={focused || watching?.id === task.id ? color.text : color.muted}>
              <span fg={color.accent}>{focused ? "→ " : "  "}</span><span fg={markColor}>{mark}</span> {name}{shownModel}{shownTitle}
            </text>
            <text selectable={false} flexShrink={0} wrapMode="none" fg={color.faint}>{time}{shownTokens}</text>
          </box>
        );
      })}
      {tasks.length > count && <text selectable={false} fg={color.faint}>  +{tasks.length - count} more</text>}
    </box>
  );
}
