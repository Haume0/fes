import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FES_HOME } from "./agents.ts";

export type ModelChoice = { model?: string; effort?: string };

export type Settings = {
  // /ask and /btw share a preference per account, independent of its main session.
  questionDefaults?: Record<string, ModelChoice>;
  // Steer sends after running tools finish. Queue waits for the end of the reply.
  followUp: "steer" | "queue";
  notifications: boolean;
  // The name of the profile Fes starts with. Without one it is the last used.
  startWith?: string;
  // By folder, the names of the skills that the agents there get without asking the user.
  allowedSkills: Record<string, string[]>;
  // What the user calls an account, by its real name. Only shown, because its login and conversations hang on the real one.
  nicks: Record<string, string>;
  // Real names of the ones the user deleted from the list. Their conversations stay, and so does their login.
  removed: string[];
};

const SETTINGS_FILE = join(FES_HOME, "settings.json");
export const readSettings = (): Settings => ({ followUp: "steer", notifications: true, allowedSkills: {}, nicks: {}, removed: [], ...(existsSync(SETTINGS_FILE) ? JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) : {}) });
export const saveSettings = (settings: Settings) => writeFileSync(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);

// Kept, because the names are drawn far too often to read the file for them.
let { nicks } = readSettings();
export const nameOf = (profile: string) => nicks[profile] ?? profile;
// The other way around, for what the user or an agent writes. The real name keeps working.
export const profileNamed = (name: string) => Object.keys(nicks).find((profile) => nicks[profile]!.toLowerCase() === name.toLowerCase()) ?? name;

export function setNick(profile: string, nick: string) {
  const settings = readSettings();
  nicks = { ...settings.nicks, [profile]: nick };
  if (nick === profile) delete nicks[profile];
  saveSettings({ ...settings, nicks });
}

export function setRemoved(profile: string, isRemoved: boolean) {
  // The name is free again for another one.
  if (isRemoved) setNick(profile, profile);
  const settings = readSettings();
  saveSettings({ ...settings, removed: [...settings.removed.filter((name) => name !== profile), ...(isRemoved ? [profile] : [])] });
}
