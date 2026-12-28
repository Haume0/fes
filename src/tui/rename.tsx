import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import type { Profile } from "../db.ts";
import { nameOf, profileNamed, setNick } from "../settings.ts";
import { useTheme } from "./theme.tsx";

// Gives an agent or account the name that the user wants to see.
export function Rename({ profile, profiles, onClose }: { profile: Profile; profiles: Profile[]; onClose: () => void }) {
  const { color } = useTheme();
  const [input, setInput] = useState(nameOf(profile.name));
  const [message, setMessage] = useState("");

  useKeyboard((key) => {
    if (key.name === "escape") return onClose();
    if (key.name !== "return") return;
    key.preventDefault();
    const nick = input.trim() || profile.name;
    if (nick !== profile.name) {
      // A single word, because /use, /ask and /delegate take it.
      if (!/^[\p{L}\p{N}_-]{1,20}$/u.test(nick)) return setMessage("One word of up to 20 letters, numbers, - and _");
      // Those mark who wrote a message, or belong to an account that exists or can be added later.
      const isTaken = /^(user|fes|(claude|codex|opencode|antigravity)(-.*)?)$/i.test(nick) || profiles.some(({ name }) => name === profileNamed(nick) && name !== profile.name);
      if (isTaken) return setMessage(`${nick} is already the name of another one`);
    }
    setNick(profile.name, nick);
    onClose();
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} gap={1} flexShrink={0}>
      <text fg={color.text}>
        <strong>New name for {nameOf(profile.name)}</strong>
      </text>
      <box flexDirection="row" height={1}>
        <text width={2} flexShrink={0} fg={color.accent}>
          →
        </text>
        <input focused flexGrow={1} textColor={color.text} cursorColor={color.text} value={nameOf(profile.name)} placeholder={profile.name} placeholderColor={color.faint} onInput={(text) => { setInput(text); setMessage(""); }} />
      </box>
      <text fg={color.faint}>{message || `enter to save · empty for ${profile.name} · esc to go back`}</text>
    </box>
  );
}
