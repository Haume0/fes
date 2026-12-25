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

// author is "user" or the name of the profile that replied. A reply is several rows:
// one per stretch of text and one per tool the agent ran.
db.run(`CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  author TEXT NOT NULL,
  text TEXT NOT NULL
)`);

// Databases from the first prototype have neither column.
if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version < 1) {
  db.run("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
  db.run("ALTER TABLE messages ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
  db.run("PRAGMA user_version = 1");
}

// Keyed by agent, not by profile: claude and claude-2 continue the same native session.
// seen_message_id is the last message that session already contains; anything newer is handed off.
db.run(`CREATE TABLE IF NOT EXISTS agent_sessions (
  conversation_id INTEGER NOT NULL REFERENCES conversations(id),
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seen_message_id INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, agent)
)`);

export type Profile = { name: string; agent: "claude" | "codex" | "opencode" };
export type Conversation = { id: number; cwd: string; profile: string };
export type Message = { id: number; author: string; kind: "text" | "tool"; text: string };
export type AgentSession = { session_id: string; seen_message_id: number };
export type RecentConversation = Conversation & { title: string; updated_at: number };

// Opening Fes and leaving without a message also creates a conversation; those have no title and drop out.
export const listRecentConversations = (cwd: string) =>
  db
    .query<RecentConversation, [string]>(
      `SELECT c.*, first.text AS title, MAX(m.created_at) AS updated_at
       FROM conversations c
       JOIN messages m ON m.conversation_id = c.id
       JOIN messages first ON first.id = (SELECT MIN(id) FROM messages WHERE conversation_id = c.id)
       WHERE c.cwd = ? GROUP BY c.id ORDER BY MAX(m.id) DESC LIMIT 50`,
    )
    .all(cwd);

export const listPrompts = (cwd: string) =>
  db
    .query<{ text: string }, [string]>(
      `SELECT m.text FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.cwd = ? AND m.author = 'user' GROUP BY m.text ORDER BY MAX(m.id) DESC LIMIT 200`,
    )
    .all(cwd)
    .map(({ text }) => text);

export const createConversation = (cwd: string, profile: string) =>
  db.query<Conversation, [string, string]>("INSERT INTO conversations (cwd, profile) VALUES (?, ?) RETURNING *").get(cwd, profile)!;

// An agent that was uninstalled keeps its row for the old conversations but cannot be chosen.
export const listProfiles = () =>
  db
    .query<Profile, []>("SELECT * FROM profiles ORDER BY name")
    .all()
    .filter(({ name, agent }) => name !== agent || Bun.which(agent));
