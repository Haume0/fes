#!/usr/bin/env bun
import { methods } from "@agentclientprotocol/sdk";
import type { RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import { createInterface } from "node:readline/promises";
import { connectAgent, createProfileHome, login } from "./agents.ts";
import { db } from "./db.ts";
import type { AgentSession, Conversation, Message, Profile } from "./db.ts";
import { withHistory } from "./handoff.ts";

const USAGE = `fes                       start a new conversation in this folder
fes --continue            continue the last conversation in this folder
fes profile add <name>    log in to an extra account, e.g. claude-2 or codex-2
fes profile list          list profiles`;

const CHAT_HELP = `/use <profile>   continue this conversation with another account or agent
/profiles        list profiles
/exit            leave (Ctrl+C stops a running reply)`;

const NO_PROFILES = "Claude Code and Codex are not installed. Install one, or log in with: fes profile add claude-1";

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const red = (text: string) => `\x1b[31m${text}\x1b[0m`;

// The installed agents work without any setup; "fes profile add" is only for more accounts.
for (const agent of ["claude", "codex"]) {
  if (Bun.which(agent)) db.query("INSERT OR IGNORE INTO profiles (name, agent) VALUES (?, ?)").run(agent, agent);
}

const listProfiles = () => db.query<Profile, []>("SELECT * FROM profiles ORDER BY name").all();
const args = process.argv.slice(2);

if (args[0] === "profile" && args[1] === "add") {
  const name = args[2] ?? "";
  const agent = name.match(/^(claude|codex)-[a-z0-9-]+$/)?.[1] as Profile["agent"] | undefined;
  if (!agent) {
    console.error("Extra accounts are named after the agent: claude-2, claude-work, codex-2");
    process.exit(1);
  }

  const profile: Profile = { name, agent };
  createProfileHome(profile);
  if (!(await login(profile))) {
    console.error(red(`Login failed, ${name} was not added.`));
    process.exit(1);
  }
  // Adding an existing profile is how you log in again, so a duplicate is not an error.
  db.query("INSERT OR IGNORE INTO profiles (name, agent) VALUES ($name, $agent)").run(profile);
  console.log(`${name} is ready.`);
  process.exit(0);
}

if (args[0] === "profile" && args[1] === "list") {
  console.log(listProfiles().map((profile) => profile.name).join("\n") || NO_PROFILES);
  process.exit(0);
}

if (args.length > 0 && args[0] !== "--continue") {
  console.log(USAGE);
  process.exit(args[0] === "--help" ? 0 : 1);
}

const profiles = listProfiles();
if (!profiles[0]) {
  console.error(NO_PROFILES);
  process.exit(1);
}

const lastUsed = db.query<Conversation, []>("SELECT * FROM conversations ORDER BY id DESC LIMIT 1").get();
const conversation =
  args[0] === "--continue"
    ? db
        .query<Conversation, [string]>(
          // Opening fes and leaving without a message also creates a conversation; skip those.
          "SELECT * FROM conversations WHERE cwd = ? AND id IN (SELECT conversation_id FROM messages) ORDER BY id DESC LIMIT 1",
        )
        .get(process.cwd())
    : db
        .query<Conversation, [string, string]>("INSERT INTO conversations (cwd, profile) VALUES (?, ?) RETURNING *")
        .get(process.cwd(), lastUsed?.profile ?? profiles[0].name);
if (!conversation) {
  console.error("No conversation in this folder yet.");
  process.exit(1);
}

let profile = profiles.find((candidate) => candidate.name === conversation.profile)!;
let connection: Awaited<ReturnType<typeof connectAgent>> | undefined;
let sessionId = "";
let reply = "";
let turn: AbortController | undefined;
const toolTitles = new Map<string, string>();

const terminal = createInterface({ input: process.stdin, output: process.stdout });
terminal.on("close", async () => {
  await connection?.close();
  process.exit(0);
});
terminal.on("SIGINT", () => {
  if (!turn) return terminal.close();
  turn.abort();
  connection?.agent.notify(methods.agent.session.cancel, { sessionId });
});

// A pasted prompt arrives as several lines at once and question() only takes the first,
// so the rest would be lost without collecting them here.
const pastedLines: string[] = [];
terminal.on("line", (line) => pastedLines.push(line));

function showUpdate(update: SessionUpdate) {
  // Outside a turn this is replayed or background output that is not part of the reply.
  if (!turn) return;

  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
    process.stdout.write(update.content.text);
    reply += update.content.text;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    // Adapters start with a generic title and send the real one later, so show the tool when it ends.
    if (update.title) toolTitles.set(update.toolCallId, update.title);
    if (update.status === "completed" || update.status === "failed") {
      const line = `${update.status === "failed" ? "✗" : "●"} ${toolTitles.get(update.toolCallId) ?? "tool"}`;
      console.log(dim(`\n${line}`));
      // Kept in the reply so that the next agent knows what was already done.
      reply += `\n[${line}]\n`;
    }
  }
}

async function askPermission({ toolCall, options }: RequestPermissionRequest): Promise<RequestPermissionResponse> {
  console.log(`\n${toolCall.title ?? toolTitles.get(toolCall.toolCallId) ?? "The agent asks for permission"}`);
  options.forEach((option, index) => console.log(`  ${index + 1}. ${option.name}`));

  while (turn) {
    const answer = await terminal.question("Choose: ", { signal: turn.signal }).catch(() => "");
    const option = options[Number(answer) - 1];
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
    if (turn?.signal.aborted) break;
  }
  return { outcome: { outcome: "cancelled" } };
}

for (const message of db
  .query<Message, [number]>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id")
  .all(conversation.id)) {
  console.log(message.author === "user" ? `\n${dim("you ›")} ${message.text}` : `\n${dim(message.author)}\n${message.text}`);
}
console.log(dim(`\n${profile.name} · /use <profile> to switch · /help`));

while (true) {
  pastedLines.length = 0;
  const firstLine = await terminal.question(`\n${profile.name} › `);
  await Bun.sleep(30);
  const input = [firstLine, ...pastedLines].join("\n").trim();
  if (!input) continue;

  if (input === "/exit") {
    terminal.close();
    break;
  }
  if (input === "/help") {
    console.log(CHAT_HELP);
    continue;
  }
  if (input === "/profiles") {
    for (const { name } of profiles) console.log(name === profile.name ? `${name} (current)` : name);
    continue;
  }
  if (/^\/use(\s|$)/.test(input)) {
    const next = profiles.find((candidate) => candidate.name === input.slice(4).trim());
    if (!next) {
      console.log(`Usage: /use <profile>. Profiles: ${profiles.map(({ name }) => name).join(", ")}`);
      continue;
    }
    // Two agents must not have the same session open, so the old one closes first.
    await connection?.close();
    connection = undefined;
    profile = next;
    db.query("UPDATE conversations SET profile = ? WHERE id = ?").run(profile.name, conversation.id);
    continue;
  }

  let session = db
    .query<AgentSession, [number, string]>("SELECT * FROM agent_sessions WHERE conversation_id = ? AND agent = ?")
    .get(conversation.id, profile.agent);
  const { id: promptId } = db
    .query<Message, [number, string]>("INSERT INTO messages (conversation_id, author, text) VALUES (?, 'user', ?) RETURNING *")
    .get(conversation.id, input)!;

  reply = "";
  let finished = false;
  turn = new AbortController();
  try {
    if (!connection) {
      connection = await connectAgent(profile, showUpdate, askPermission);
      if (session) {
        sessionId = session.session_id;
        try {
          await connection.agent.request(methods.agent.session.resume, { sessionId, cwd: conversation.cwd, mcpServers: [] });
        } catch {
          console.log(dim(`${profile.name} could not reopen its session, starting a new one from the history`));
          session = null;
        }
      }
    }
    if (!session) {
      const created = await connection.agent.request(methods.agent.session.new, { cwd: conversation.cwd, mcpServers: [] });
      sessionId = created.sessionId;
      session = { session_id: sessionId, seen_message_id: 0 };
      db.query("INSERT OR REPLACE INTO agent_sessions VALUES (?, ?, ?, 0)").run(conversation.id, profile.agent, sessionId);
    }

    const unseen = db
      .query<Message, [number, number, number]>("SELECT * FROM messages WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id")
      .all(conversation.id, session.seen_message_id, promptId);
    if (unseen.length > 0) console.log(dim(`${unseen.length} messages handed to ${profile.name}`));

    const { stopReason } = await connection.agent.request(methods.agent.session.prompt, {
      sessionId,
      prompt: [{ type: "text", text: withHistory(unseen, input) }],
    });
    console.log(stopReason === "end_turn" ? "" : dim(`\n(${stopReason})`));
    finished = true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(red(`\n${message}`));
    console.log(dim("Your message is saved. Send another one to retry, or /use <profile> to continue elsewhere."));

    // Codex reasoning can be encrypted for the account that wrote it, and then codex-2 can never
    // read codex-1's session. Forgetting the session makes the next turn start from our history.
    if (/earlier reasoning|invalid_encrypted_content/.test(message)) {
      db.query("DELETE FROM agent_sessions WHERE conversation_id = ? AND agent = ?").run(conversation.id, profile.agent);
    }
    await connection?.close();
    connection = undefined;
  }
  turn = undefined;

  const lastMessageId = reply.trim()
    ? db
        .query<Message, [number, string, string]>("INSERT INTO messages (conversation_id, author, text) VALUES (?, ?, ?) RETURNING *")
        .get(conversation.id, profile.name, reply.trim())!.id
    : promptId;
  // After an error the agent may not have stored the turn, so it stays unseen and is handed over
  // again: repeating it is better than losing it.
  if (finished) {
    db.query("UPDATE agent_sessions SET seen_message_id = ? WHERE conversation_id = ? AND agent = ?").run(lastMessageId, conversation.id, profile.agent);
  }
}
