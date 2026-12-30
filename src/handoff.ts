import type { Message } from "./db.ts";
import { nameOf } from "./settings.ts";

// Roughly 16k tokens. A long conversation must not fill the new agent's context before it starts.
const HISTORY_LIMIT = 64_000;

export function withHistory(unseen: Message[], prompt: string, notice?: (text: string) => void) {
  if (unseen.length === 0) return { message: prompt, userHistory: "" };

  const does = { text: "", tool: " ran a tool", shell: " ran a shell command", undo: ", the app, for the user", move: ", the app, for the user", background: ", the app" };
  const entries = unseen.map(({ author, kind, text }) => ({
    header: `[${nameOf(author)}${does[kind]}]\n`,
    text,
    userText: author === "user" && kind === "text",
    // Shell output is attributed to the user, but should not displace their instructions.
    priority: kind === "tool" || kind === "shell" ? 0 : author === "user" ? 2 : 1,
  }));
  let excess = entries.reduce((size, entry) => size + entry.header.length + entry.text.length + 2, -2) - HISTORY_LIMIT;
  let warning = "";
  if (excess > 0) {
    warning = "(History shortened. Some messages or outputs may be missing.)\n";
    notice?.("History shortened for this request. The saved conversation is unchanged.");
    excess += warning.length;
    // Trim oldest first within each group. Keep the end of a large result where errors usually appear.
    for (const entry of entries.toSorted((a, b) => a.priority - b.priority)) {
      if (excess <= 0) break;
      const marker = "… (start omitted)\n";
      const cut = excess + marker.length;
      if (cut >= entry.text.length) {
        excess -= entry.header.length + entry.text.length + 2;
        entry.header = "";
        entry.text = "";
      } else {
        // A UTF-16 offset can fall between the two halves of an emoji.
        entry.text = marker + entry.text.slice(cut).replace(/^[\uDC00-\uDFFF]/, "");
        break;
      }
    }
  }
  const visible = warning + entries.filter(({ header }) => header).map(({ header, text }) => header + text).join("\n\n");

  // Only visible user messages can attach images. Shell output also has the author "user".
  const userHistory = entries.filter(({ userText }) => userText).map(({ text }) => text).join("\n");
  const message = `<conversation_history>
This conversation is already in progress. These are the messages you have not seen, oldest first; replies are marked with the name of the agent that wrote them. Use them as context and do not redo finished work. Answer only the new message after this block.

${visible}
</conversation_history>

${prompt}`;
  return { message, userHistory };
}
