import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useState } from "react";
import type { Task } from "../chat.ts";
import { nameOf } from "../settings.ts";
import { onClick } from "./click.ts";
import { useTheme } from "./theme.tsx";
import { durationSince } from "./transcript.tsx";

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
    <box flexDirection="column" flexShrink={0}>
      <text fg={color.text} wrapMode="none" truncate>
        <span fg={color.agent(task.author, !endedAt)}>⬢ {nameOf(task.author)}</span> · <strong>{task.name}</strong>
      </text>
      <text fg={color.muted} wrapMode="none" truncate>
        {endedAt ? "ended" : "running"} {durationSince(task.startedAt, endedAt)}{!endedAt && task.activity && ` · ${task.activity}`}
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
        {[nameOf(task.author), isRunning ? `running ${runtime}` : "ended", running?.activity].filter(Boolean).join(" · ")}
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
