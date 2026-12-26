import { useKeyboard } from "@opentui/react";
import { useEffect, useState } from "react";
import type { Chat, Part } from "../chat.ts";
import { nameFiles } from "../snapshots.ts";
import type { Undo } from "../snapshots.ts";
import { List } from "./list.tsx";
import { useTheme } from "./theme.tsx";

// What to take back, after the user chose a message to go back to.
export function Rewind({ chat, message, onPick, onClose }: { chat: Chat; message: Part; onPick: (what: { code: boolean; conversation: boolean }) => void; onClose: () => void }) {
  const { color } = useTheme();
  const [undo, setUndo] = useState<Undo | "loading" | undefined>("loading");
  useEffect(() => {
    void Promise.resolve(chat.previewUndo(message)).then(setUndo);
  }, []);
  useKeyboard((key) => {
    if (key.name === "escape") onClose();
  });

  const files = undo !== "loading" && undo ? undo : { undone: [], kept: [] };
  const choices = [
    ...(files.undone.length > 0 ? [{ name: "Conversation and code", what: { conversation: true, code: true } }] : []),
    { name: "Conversation only", what: { conversation: true, code: false } },
    ...(files.undone.length > 0 ? [{ name: "Code only", what: { conversation: false, code: true } }] : []),
  ];

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} gap={1} flexShrink={0}>
      <box flexDirection="row" height={1} justifyContent="space-between" columnGap={2}>
        <text fg={color.text} wrapMode="none" truncate>
          <strong>Go back to before</strong> {message.text.replaceAll("\n", " ")}
        </text>
        <text fg={color.faint} flexShrink={0}>
          esc
        </text>
      </box>
      {undo === "loading" ? (
        <text fg={color.faint}>Looking at the files…</text>
      ) : (
        <>
          <box flexDirection="column">
            {files.undone.length > 0 && (
              <text fg={color.muted}>
                Takes back the changes to <span fg={color.text}>{nameFiles(files.undone)}</span>
              </text>
            )}
            {files.kept.length > 0 && (
              <text fg={color.accent}>Stays as it is, because the same lines changed again: {nameFiles(files.kept)}</text>
            )}
            {undo && files.undone.length === 0 && files.kept.length === 0 && <text fg={color.faint}>No files to take back.</text>}
            {!undo && <text fg={color.faint}>Fes has no copy of the files from then. It makes one in git projects.</text>}
            {undo && !chat.hasEverySnapshotSince(message) && <text fg={color.accent}>Fes has no copy for some of these replies. What they changed stays.</text>}
          </box>
          <List items={choices} onPick={(index) => onPick(choices[index]!.what)} />
        </>
      )}
    </box>
  );
}
