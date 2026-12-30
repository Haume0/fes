import { useTerminalDimensions } from "@opentui/react";
import { basename } from "node:path";
import type { ChatState } from "../../chat.ts";
import { shownWindows } from "../limits.ts";
import { settingName } from "../task.tsx";
import { useTheme } from "../theme.tsx";
import { Button } from "./button.tsx";

export type PendingKey = "ctrl+c" | "ctrl+d" | "tab" | "esc" | "esc to clear";

export function Footer({ visible, state, cwd, branch, model, pressed, commandCount, onCommands }: {
  visible: boolean;
  state: ChatState;
  cwd: string;
  branch: string;
  model: string;
  pressed?: PendingKey;
  commandCount: number;
  onCommands: () => void;
}) {
  const { color } = useTheme();
  const { width } = useTerminalDimensions();
  const mode = settingName(state.options, "mode");
  const hints = [mode && `${mode} (shift+tab)`, "agents (tab×2)", "help (?)"].filter(Boolean).join(" · ");
  const agents = state.tasks.length - commandCount;
  const agentHint = agents ? `${agents} agent${agents === 1 ? "" : "s"} (↓)` : "";
  const commandHint = commandCount ? `${commandCount} background task${commandCount === 1 ? "" : "s"} (ctrl+g)` : "";
  // Keep the command shortcut visible before the regular hints on narrow terminals.
  const showAgents = agentHint && (!commandHint || Bun.stringWidth(agentHint + commandHint) + 10 <= width);
  const showHints = !agentHint && !commandHint || Bun.stringWidth(hints + agentHint + commandHint) + 12 <= width;
  const { usage } = state;
  const details = [model, usage && usage.size > 0 && `${Math.round((usage.used / usage.size) * 100)}% context`].filter(Boolean).join(" · ");
  const editedFiles = new Set(state.parts.flatMap((part) => (part.status === "done" ? (part.changes ?? []).map((change) => change.path) : []))).size;

  return (
    <box visible={visible} flexDirection="column" flexShrink={0}>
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
        {showAgents && !pressed && <text fg={color.muted} flexShrink={0}>{agentHint}</text>}
        {commandHint && !pressed && <Button fg={color.muted} onPress={onCommands}>{commandHint}</Button>}
        <text fg={color.faint} flexShrink={1} wrapMode="none" truncate>
          {basename(cwd) || cwd}{branch && ` · ${branch}`}
        </text>
      </box>
    </box>
  );
}
