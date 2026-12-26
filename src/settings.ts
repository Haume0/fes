import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FES_HOME } from "./agents.ts";

// What a message does that is sent while an agent works: steer reaches the agent right away, queue waits for the reply.
export type Settings = { followUp: "steer" | "queue" };

const SETTINGS_FILE = join(FES_HOME, "settings.json");
export const readSettings = (): Settings => ({ followUp: "steer", ...(existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) : {}) });
export const saveSettings = (settings: Settings) => writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
