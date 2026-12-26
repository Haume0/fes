import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import { AGENTS, installCommand } from "../agents.ts";
import type { Profile } from "../db.ts";
import { useTheme } from "./theme.tsx";

// Fes does not run the installer itself: it is a script from the internet, and that stays the user's decision.
export function InstallGuide({ agent, hasMessages, onCopy, onClose }: { agent: Profile["agent"]; hasMessages: boolean; onCopy: (text: string) => void; onClose: () => void }) {
  const { color } = useTheme();
  const [isCopied, setIsCopied] = useState(false);
  const { title, login } = AGENTS[agent];
  const steps = [
    { text: `Run this in ${process.platform === "win32" ? "PowerShell" : "another terminal"}`, command: installCommand(agent) },
    ...(login ? [{ text: "Log in", command: login }] : []),
    // The new program is often in a folder that only a new terminal has on its PATH.
    { text: "Leave Fes and start it again in a new terminal", command: hasMessages ? "fes --continue" : "fes" },
    { text: `Choose ${agent} in the list${login ? "" : ", and log in with /login if it asks for it"}` },
  ];

  useKeyboard((key) => {
    if (key.name === "escape") return onClose();
    if (key.name !== "return") return;
    key.preventDefault();
    onCopy(installCommand(agent));
    setIsCopied(true);
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} gap={1} flexShrink={0}>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text fg={color.text}>
          <strong>Install {title}</strong>
        </text>
        <text fg={color.faint}>esc</text>
      </box>
      <box flexDirection="column">
        {steps.map(({ text, command }, index) => (
          <text key={text} fg={color.muted}>
            {index + 1}. {text}
            {command && <span fg={color.text}>{`\n   ${command}`}</span>}
          </text>
        ))}
      </box>
      <text fg={color.faint}>{isCopied ? "Command copied · esc to close" : "enter to copy the install command · esc to close"}</text>
    </box>
  );
}
