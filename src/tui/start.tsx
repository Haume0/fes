import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { FES_HOME } from "../agents.ts";
import { Chat } from "../chat.ts";
import type { Conversation } from "../db.ts";
import { App } from "./app.tsx";
import { ThemeProvider } from "./theme.tsx";

export async function startTui(conversation: Conversation) {
  // Bun writes warnings outside OpenTUI's frame, leaving stale characters in unchanged cells.
  const defaultWarning = process.listeners("warning").find((listener) => listener.name === "onWarning");
  const logWarning = (warning: Error) => {
    try {
      mkdirSync(join(FES_HOME, "logs"), { recursive: true });
      appendFileSync(join(FES_HOME, "logs", "tui.log"), `${new Date().toISOString()} ${warning.stack ?? warning}\n`);
    } catch {
      // A log failure should not turn a runtime warning into a crash.
      defaultWarning?.call(process, warning);
    }
  };
  const renderer = await createCliRenderer({
    onDestroy() {
      process.off("warning", logWarning);
      if (defaultWarning) process.on("warning", defaultWarning);
    },
    exitOnCtrlC: false,
    // A click would move the focus to whatever is under it, and typing would go nowhere.
    autoFocus: false,
  });
  if (defaultWarning) process.off("warning", defaultWarning);
  process.on("warning", logWarning);
  createRoot(renderer).render(
    <ThemeProvider>
      <App
        initial={new Chat(conversation)}
        onExit={async (chat) => {
          renderer.destroy();
          await chat.close();
          if (chat.getState().parts.some((part) => part.author === "user")) console.log("Continue this conversation with fes --continue");
          process.exit(0);
        }}
      />
    </ThemeProvider>,
  );
}
