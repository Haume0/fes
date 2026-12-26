#!/usr/bin/env bun
import packageJson from "../package.json";
import { AGENTS, installCommand, installAdapter, startLogin } from "./agents.ts";
import type { Account } from "./agents.ts";
import { addProfile, createConversation, db, listProfiles, listRecentConversations } from "./db.ts";
import type { Conversation } from "./db.ts";

const USAGE = `fes                       start a conversation in this folder
fes --continue            continue the last conversation in this folder
fes profile add <name>    log in to an extra account, e.g. claude-2 or codex-2
fes profile list          list installed agents and extra accounts
fes --version             show the version`;

const args = process.argv.slice(2);
const command = args.join(" ");

if (command === "--version" || command === "-v") {
  console.log(packageJson.version);
  process.exit(0);
}

const isAddingProfile = args[0] === "profile" && args[1] === "add";
if (!isAddingProfile && !["", "--continue", "profile list"].includes(command)) {
  console.log(USAGE);
  process.exit(command === "--help" || command === "-h" ? 0 : 1);
}

// The installed agents work without any setup; "fes profile add" is only for more accounts.
for (const agent of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) {
  if (Bun.which(AGENTS[agent].program)) addProfile({ name: agent, agent });
}

const profiles = listProfiles();
if (!profiles[0]) {
  console.error("Fes found no agent. Install one of these, then start Fes in a new terminal:");
  for (const agent of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) console.error(`\n${AGENTS[agent].title}\n  ${installCommand(agent)}`);
  process.exit(1);
}

if (command === "profile list") {
  console.log(profiles.map((profile) => profile.name).join("\n"));
  process.exit(0);
}

try {
  for (const agent of ["claude", "codex"] as const) if (Bun.which(agent)) await installAdapter(agent);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

if (isAddingProfile) {
  const name = args[2] ?? "";
  const agent = name.match(/^(claude|codex)-[a-z0-9-]+$/)?.[1] as Account["agent"] | undefined;
  if (!agent) {
    console.error("Extra accounts are named after the agent: claude-2, claude-work, codex-2");
    process.exit(1);
  }
  if (!Bun.which(agent)) {
    console.error(`Install ${agent} first; the account uses it.`);
    process.exit(1);
  }

  if ((await startLogin({ name, agent }, "inherit").exited) !== 0) {
    console.error(`Login failed, ${name} was not added.`);
    process.exit(1);
  }
  addProfile({ name, agent });
  console.log(`${name} is ready.`);
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Fes needs a terminal.");
  process.exit(1);
}

const lastUsed = db.query<Conversation, []>("SELECT * FROM conversations ORDER BY id DESC LIMIT 1").get();
const conversation =
  args[0] === "--continue" ? listRecentConversations(process.cwd())[0] : createConversation(process.cwd(), lastUsed?.profile ?? profiles[0].name);
if (!conversation) {
  console.error("No conversation in this folder yet.");
  process.exit(1);
}

const { startTui } = await import("./tui/start.tsx");
await startTui(conversation);
