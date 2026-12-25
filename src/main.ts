#!/usr/bin/env bun
import { AGENTS, createAccountHome, login } from "./agents.ts";
import type { ExtraAccount } from "./agents.ts";
import { createConversation, db, listProfiles, listRecentConversations } from "./db.ts";
import type { Conversation } from "./db.ts";

const USAGE = `fes                       start a conversation in this folder
fes --continue            continue the last conversation in this folder
fes profile add <name>    log in to an extra account, e.g. claude-2 or codex-2
fes profile list          list installed agents and extra accounts`;

const args = process.argv.slice(2);

// The installed agents work without any setup; "fes profile add" is only for more accounts.
for (const agent of Object.keys(AGENTS)) {
  if (Bun.which(agent)) db.query("INSERT OR IGNORE INTO profiles (name, agent) VALUES (?, ?)").run(agent, agent);
}

if (args[0] === "profile" && args[1] === "add") {
  const name = args[2] ?? "";
  const agent = name.match(/^(claude|codex)-[a-z0-9-]+$/)?.[1] as ExtraAccount["agent"] | undefined;
  if (!agent) {
    console.error("Extra accounts are named after the agent: claude-2, claude-work, codex-2");
    process.exit(1);
  }

  createAccountHome({ name, agent });
  if (!(await login({ name, agent }))) {
    console.error(`Login failed, ${name} was not added.`);
    process.exit(1);
  }
  // Adding an existing profile is how you log in again, so a duplicate is not an error.
  db.query("INSERT OR IGNORE INTO profiles (name, agent) VALUES (?, ?)").run(name, agent);
  console.log(`${name} is ready.`);
  process.exit(0);
}

const profiles = listProfiles();
if (!profiles[0]) {
  console.error("Fes found no agent. Install Claude Code, Codex or OpenCode first.");
  process.exit(1);
}

if (args[0] === "profile" && args[1] === "list") {
  console.log(profiles.map((profile) => profile.name).join("\n"));
  process.exit(0);
}

if (args.length > 0 && args[0] !== "--continue") {
  console.log(USAGE);
  process.exit(args[0] === "--help" ? 0 : 1);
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
