import { useKeyboard } from "@opentui/react";
import { homedir } from "node:os";
import { useState } from "react";
import { AGENTS, findProgram, installCommand, loginCommand, setPath } from "../agents.ts";
import type { Profile } from "../db.ts";
import { useTheme } from "./theme.tsx";

// How to install an agent, or where it already is.
export function Setup({
  agent,
  hasMessages,
  onCopy,
  onFound,
  onClose,
}: {
  agent: Profile["agent"];
  hasMessages: boolean;
  onCopy: (text: string) => void;
  onFound: (program: string) => void;
  onClose: () => void;
}) {
  const { color } = useTheme();
  const [path, setPathInput] = useState("");
  const [message, setMessage] = useState("");
  const { title } = AGENTS[agent];
  const program = findProgram(agent);
  const login = loginCommand(agent);
  // Fes does not run the installer itself: it is a script from the internet, and that stays the user's decision.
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
    if (path.trim()) {
      const found = setPath(agent, path);
      if (found) onFound(found);
      else setMessage(`There is no ${AGENTS[agent].program} to run there`);
    } else if (!program) {
      onCopy(installCommand(agent));
      setMessage("Command copied");
    }
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} gap={1} flexShrink={0}>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text fg={color.text}>
          <strong>{program ? `Where ${title} is` : `Install ${title}`}</strong>
        </text>
        <text fg={color.faint}>esc</text>
      </box>
      {program ? (
        <text fg={color.muted}>
          Fes uses <span fg={color.text}>{program.replace(homedir(), "~")}</span>
        </text>
      ) : (
        <box flexDirection="column">
          {steps.map(({ text, command }, index) => (
            <text key={text} fg={color.muted}>
              {index + 1}. {text}
              {command && <span fg={color.text}>{`\n   ${command}`}</span>}
            </text>
          ))}
        </box>
      )}
      <box flexDirection="row" height={1}>
        <text width={2} flexShrink={0} fg={color.accent}>
          →
        </text>
        <input
          focused
          flexGrow={1}
          textColor={color.text}
          cursorColor={color.text}
          placeholder={program ? 'Paste another path, or "default" for the one on your PATH' : "Already installed? Paste its path or folder here"}
          placeholderColor={color.faint}
          onInput={(text) => {
            setPathInput(text);
            setMessage("");
          }}
        />
      </box>
      <text fg={color.faint}>{[message, path.trim() ? "enter to use this path" : !program && "enter to copy the install command", "esc to close"].filter(Boolean).join(" · ")}</text>
    </box>
  );
}
