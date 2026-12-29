#!/usr/bin/env bun
import packageJson from "../package.json";
import { AGENTS, customPaths, findProgram, installCommand, installAdapter, setPath, startLogin } from "./agents.ts";
import type { Account } from "./agents.ts";
import type { Conversation } from "./db.ts";
import { nameOf, readSettings, setRemoved } from "./settings.ts";
import { findSkill, listSkills, readSkill } from "./skills.ts";
import { update } from "./update.ts";

const USAGE = `fes                       start a conversation in this folder
fes --continue            continue the last conversation in this folder
fes run <profile>         send a prompt without opening the TUI
fes profile add <name>    log in to an extra account, e.g. claude-2 or codex-2
fes profile list          list installed agents and extra accounts
fes path                  show where each agent is
fes path <agent> <path>   use an agent that Fes does not find by itself, e.g. fes path codex ~/tools/codex
fes skill                 list the skills of all agents
fes skill <name>          print a skill for any agent to read, e.g. fes skill claude@low-poly
fes update                install the latest version
fes --version             show the version`;

const args = process.argv.slice(2);
const command = args.join(" ");

if (args[0] === "run") {
  const { run } = await import("./run.ts");
  process.exit(await run(args.slice(1)));
}

if (command === "--version" || command === "-v") {
  console.log(packageJson.version);
  process.exit(0);
}

if (command === "update") {
  try {
    await update();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
  process.exit(0);
}

if (args[0] === "path") {
  const agent = args[1] as keyof typeof AGENTS | undefined;
  if (agent && (!Object.hasOwn(AGENTS, agent) || !args[2])) {
    console.error(`Name the agent and its path, like: fes path codex ~/tools/codex\nThe agents are ${Object.keys(AGENTS).join(", ")}.`);
    process.exit(1);
  }
  // "default" also works when that leaves the agent nowhere to be found.
  if (agent && !setPath(agent, args.slice(2).join(" ")) && args[2] !== "default") {
    console.error(`There is no ${AGENTS[agent].program} to run at ${args.slice(2).join(" ")}`);
    process.exit(1);
  }
  for (const name of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) console.log(`${name.padEnd(12)} ${findProgram(name) ?? "not found"}${customPaths()[name] ? " (set by you)" : ""}`);
  process.exit(0);
}

// For an agent that runs without Fes: it is told to run this, and reads what it prints.
if (args[0] === "skill") {
  const cwd = process.cwd();
  const names = args.slice(1);
  const missing = names.find((name) => !findSkill(cwd, name));
  if (missing) {
    console.error(`There is no skill ${missing}. "fes skill" lists them.`);
    process.exit(1);
  }
  // Cut to one line each in a terminal. An agent reads a pipe, which has no width, and gets the whole description.
  const list = listSkills(cwd).map(({ mention, description }) => `${mention}  ${description.replaceAll("\n", " ")}`.slice(0, process.stdout.columns));
  await Bun.write(Bun.stdout, `${names.length > 0 ? names.map((name) => readSkill(findSkill(cwd, name)!)).join("\n\n") : list.join("\n") || "No agent on this computer has a skill."}\n`);
  process.exit(0);
}

// Only now, because it writes to the home folder, where the sandbox of an agent that runs "fes skill" lets nobody write.
const { addProfile, createConversation, db, listProfiles, listRecentConversations } = await import("./db.ts");
const { deleteOldSnapshots } = await import("./snapshots.ts");

const isAddingProfile = args[0] === "profile" && args[1] === "add";
if (!isAddingProfile && !["", "--continue", "profile list"].includes(command)) {
  console.log(USAGE);
  process.exit(command === "--help" || command === "-h" ? 0 : 1);
}

// The installed agents work without any setup; "fes profile add" is only for more accounts.
for (const agent of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) {
  if (findProgram(agent)) addProfile({ name: agent, agent });
}

const profiles = listProfiles();
if (!profiles[0]) {
  console.error("Fes found no agent. Install one of these, then start Fes in a new terminal:");
  for (const agent of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) console.error(`\n${AGENTS[agent].title}\n  ${installCommand(agent)}`);
  console.error("\nIs one already installed? Then tell Fes where: fes path <agent> <path>");
  process.exit(1);
}

if (command === "profile list") {
  console.log(profiles.map(({ name }) => (nameOf(name) === name ? name : `${name} (${nameOf(name)})`)).join("\n"));
  process.exit(0);
}

try {
  for (const agent of ["claude", "codex"] as const) if (findProgram(agent)) await installAdapter(agent, console.log);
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
  if (!findProgram(agent)) {
    console.error(`Install ${agent} first; the account uses it.`);
    process.exit(1);
  }

  if ((await startLogin({ name, agent }, "inherit").exited) !== 0) {
    console.error(`Login failed, ${name} was not added.`);
    process.exit(1);
  }
  addProfile({ name, agent });
  setRemoved(name, false);
  console.log(`${name} is ready.`);
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("Fes needs a terminal.");
  process.exit(1);
}

deleteOldSnapshots();
const lastUsed = db.query<Conversation, []>("SELECT * FROM conversations ORDER BY id DESC LIMIT 1").get();
// An agent that is no longer installed is not among the profiles.
const startWith = profiles.find(({ name }) => name === readSettings().startWith)?.name ?? lastUsed?.profile ?? profiles[0].name;
const conversation =
  args[0] === "--continue" ? listRecentConversations(process.cwd())[0] : createConversation(process.cwd(), startWith);
if (!conversation) {
  console.error("No conversation in this folder yet.");
  process.exit(1);
}

const { startTui } = await import("./tui/start.tsx");
await startTui(conversation);
