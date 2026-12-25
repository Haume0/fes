import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { FES_HOME } from "./agents.ts";

mkdirSync(FES_HOME, { recursive: true });

export const db = new Database(join(FES_HOME, "fes.db"), { strict: true });
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA foreign_keys = ON");
db.run("PRAGMA busy_timeout = 5000");

db.run(`CREATE TABLE IF NOT EXISTS profiles (
  name TEXT PRIMARY KEY,
  agent TEXT NOT NULL
)`);

db.run(`CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  cwd TEXT NOT NULL,
  profile TEXT NOT NULL REFERENCES profiles(name)
)`);

// author is "user" or the name of the profile that replied.
db.run(`CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  author TEXT NOT NULL,
  text TEXT NOT NULL
)`);

// Keyed by agent, not by profile: claude-1 and claude-2 continue the same native session.
// seen_message_id is the last message that session already contains; anything newer is handed off.
db.run(`CREATE TABLE IF NOT EXISTS agent_sessions (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seen_message_id INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, agent)
)`);

export type Profile = { name: string; agent: "claude" | "codex" };
export type Conversation = { id: number; cwd: string; profile: string };
export type Message = { id: number; author: string; text: string };
export type AgentSession = { session_id: string; seen_message_id: number };
