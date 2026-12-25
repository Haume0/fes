import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { Chat } from "../chat.ts";
import type { Conversation } from "../db.ts";
import { App } from "./app.tsx";
import { color } from "./theme.ts";

export async function startTui(conversation: Conversation) {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    // A click would move the focus to whatever is under it, and typing would go nowhere.
    autoFocus: false,
    backgroundColor: color.background,
  });
  createRoot(renderer).render(
    <App
      initial={new Chat(conversation)}
      onExit={async (chat) => {
        renderer.destroy();
        await chat.close();
        if (chat.getState().parts.some((part) => part.author === "user")) console.log("Continue this conversation with fes --continue");
        process.exit(0);
      }}
    />,
  );
}
