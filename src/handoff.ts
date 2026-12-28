import type { Message } from "./db.ts";
import { nameOf } from "./settings.ts";

// Roughly 16k tokens. A long conversation must not fill the new agent's context before it starts.
const HISTORY_LIMIT = 64_000;

export function withHistory(unseen: Message[], prompt: string) {
  if (unseen.length === 0) return prompt;

  const does = { text: "", tool: " ran a tool", shell: " ran a shell command", undo: ", the app, for the user", move: ", the app, for the user", background: ", the app" };
  const history = unseen.map(({ author, kind, text }) => `[${nameOf(author)}${does[kind]}]\n${text}`).join("\n\n");
  // The newest messages matter most for continuing the work, so the cut is at the start.
  const visible =
    history.length > HISTORY_LIMIT ? `(older messages omitted)\n…${history.slice(-HISTORY_LIMIT)}` : history;

  return `<conversation_history>
This conversation is already in progress. These are the messages you have not seen, oldest first; replies are marked with the name of the agent that wrote them. Use them as context and do not redo finished work. Answer only the new message after this block.

${visible}
</conversation_history>

${prompt}`;
}
