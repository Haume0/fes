import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FES_HOME } from "./agents.ts";

export type Settings = {
  // What a message does that is sent while an agent works: steer reaches the agent right away, queue waits for the reply.
  followUp: "steer" | "queue";
  notifications: boolean;
  // The name of the profile Fes starts with. Without one it is the last used.
  startWith?: string;
  // By folder, the names of the skills that the agents there get without asking the user.
  allowedSkills: Record<string, string[]>;
};

const SETTINGS_FILE = join(FES_HOME, "settings.json");
export const readSettings = (): Settings => ({ followUp: "steer", notifications: true, allowedSkills: {}, ...(existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) : {}) });
export const saveSettings = (settings: Settings) => writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
