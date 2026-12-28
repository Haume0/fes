import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, FES_HOME, findProgram } from "./agents.ts";
import { readSettings } from "./settings.ts";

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
// Without it the list of conversations reads all messages once for each of them, which takes seconds at a few hundred.
db.run("CREATE INDEX IF NOT EXISTS messages_of_conversation ON messages(conversation_id)");

// Databases from the first prototype have neither column.
if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version < 1) {
  db.run("ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
  db.run("ALTER TABLE messages ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
  db.run("PRAGMA user_version = 1");
}
// The name the user gave a conversation. Without one the list shows the first message.
if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version < 2) {
  db.run("ALTER TABLE conversations ADD COLUMN title TEXT");
  db.run("PRAGMA user_version = 2");
}
// The code before and after each time the user took it back, as JSON, to bring it back after a mistake.
if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version < 3) {
  db.run("ALTER TABLE conversations ADD COLUMN undos TEXT");
  db.run("PRAGMA user_version = 3");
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

// Where an agent continues after the user went back, as a point inside its session, until it is cut there. Not a column
// of agent_sessions, because a window with an older Fes that is still open could then not add a session.
db.run(`CREATE TABLE IF NOT EXISTS session_cuts (
  conversation_id INTEGER NOT NULL,
  agent TEXT NOT NULL,
  cursor TEXT NOT NULL,
  PRIMARY KEY (conversation_id, agent),
  FOREIGN KEY (conversation_id, agent) REFERENCES agent_sessions(conversation_id, agent) ON DELETE CASCADE
)`);

// What it takes to go back to before a message: the project before and after the reply to it, and for agents that can
// cut their own session the end of this reply in it. A row without an agent is the user taking changes back.
db.run(`CREATE TABLE IF NOT EXISTS turns (
  message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  agent TEXT,
  before TEXT,
  after TEXT,
  session_id TEXT,
  cursor TEXT,
  seen_message_id INTEGER
)`);

// What the agent of a profile last said about its limits. Only a running agent can be asked, so for the
// others this is all there is to show.
db.run(`CREATE TABLE IF NOT EXISTS limits (
  profile TEXT PRIMARY KEY REFERENCES profiles(name),
  windows TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);

db.run(`CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY,
  mime_type TEXT NOT NULL,
  data BLOB NOT NULL
)`);

// Previews stay out of the message text: only images attached by the user go to another agent.
// SQLite keeps a local path as TEXT and an inline ACP image as a BLOB.
db.run(`CREATE TABLE IF NOT EXISTS message_images (
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  source BLOB NOT NULL
)`);
db.run("CREATE INDEX IF NOT EXISTS images_of_message ON message_images(message_id)");

export type Profile = { name: string; agent: "claude" | "codex" | "opencode" | "antigravity" };
export type Conversation = { id: number; cwd: string; profile: string };
export type Message = { id: number; author: string; kind: "text" | "tool" | "shell" | "undo" | "move" | "background"; text: string };
export type AgentSession = { agent: Profile["agent"]; session_id: string; seen_message_id: number };
export type Turn = { message_id: number; agent: Profile["agent"] | null; before: string | null; after: string | null; session_id: string | null; cursor: string | null; seen_message_id: number | null };
// isPlan is false for a limit on one model or on extra usage, which only matters once it runs out.
export type LimitWindow = { name: string; isPlan: boolean; usedPercent: number; resetsAt?: string };
export type Limits = { windows: LimitWindow[]; updatedAt: number };
export type RecentConversation = Conversation & { title: string; updated_at: number };

// Opening Fes and leaving without a message also creates a conversation; those have no title and drop out.
// Without a folder these are the conversations of all projects.
export const listRecentConversations = (cwd?: string) =>
  db
    .query<RecentConversation, [string | null]>(
      `SELECT c.id, c.cwd, c.profile, COALESCE(c.title, first.text) AS title, MAX(m.created_at) AS updated_at
       FROM conversations c
       JOIN messages m ON m.conversation_id = c.id
       JOIN messages first ON first.id = (SELECT MIN(id) FROM messages WHERE conversation_id = c.id AND author = 'user')
       WHERE ?1 IS NULL OR c.cwd = ?1 GROUP BY c.id ORDER BY MAX(m.id) DESC LIMIT 200`,
    )
    .all(cwd ?? null);

// A shell message is the command and its output; only the command can be run again.
export const listPrompts = (cwd: string) =>
  db
    .query<{ text: string }, [string]>(
      `SELECT CASE m.kind WHEN 'shell' THEN '!' || substr(m.text, 1, instr(m.text || char(10), char(10)) - 1) ELSE m.text END AS text
       FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.cwd = ? AND m.author = 'user' GROUP BY 1 ORDER BY MAX(m.id) DESC LIMIT 200`,
    )
    .all(cwd)
    .map(({ text }) => text);

export const createConversation = (cwd: string, profile: string) =>
  db.query<Conversation, [string, string]>("INSERT INTO conversations (cwd, profile) VALUES (?, ?) RETURNING *").get(cwd, profile)!;

export const renameConversation = (id: number, title: string) => db.query("UPDATE conversations SET title = ? WHERE id = ?").run(title, id);

// The agents start again from the messages, because their own sessions belong to the old folder. So do the copies of the
// files, which going back would otherwise write into the new one.
export const moveConversation = db.transaction((id: number, from: string, to: string) => {
  db.query("DELETE FROM agent_sessions WHERE conversation_id = ?").run(id);
  db.query("DELETE FROM turns WHERE message_id IN (SELECT id FROM messages WHERE conversation_id = ?)").run(id);
  db.query("UPDATE conversations SET cwd = ?, undos = NULL WHERE id = ?").run(to, id);
  db.query(
    `INSERT INTO messages (conversation_id, author, kind, text, created_at)
     SELECT ?1, 'fes', 'move', ?2, ?3 WHERE EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?1)`,
  ).run(id, `Moved from ${from} to ${to}`, Date.now());
});

// The empty row stays, and drops out of the list like any conversation without a message: SQLite would give its id to
// the next conversation, and another window that still has this one open would write into that.
export const deleteConversation = db.transaction((id: number) => {
  // A recalled message brings its image into another conversation, which still needs it.
  db.query(
    `WITH deleted AS MATERIALIZED (SELECT text FROM messages WHERE conversation_id = ?1 AND text LIKE '%[Image #%'),
          kept AS MATERIALIZED (SELECT text FROM messages WHERE conversation_id != ?1 AND text LIKE '%[Image #%')
     DELETE FROM images
     WHERE EXISTS (SELECT 1 FROM deleted WHERE instr(text, '[Image #' || images.id || ']'))
       AND NOT EXISTS (SELECT 1 FROM kept WHERE instr(text, '[Image #' || images.id || ']'))`,
  ).run(id);
  db.query("DELETE FROM agent_sessions WHERE conversation_id = ?").run(id);
  db.query("DELETE FROM messages WHERE conversation_id = ?").run(id);
  db.query("UPDATE conversations SET title = NULL, undos = NULL WHERE id = ?").run(id);
});

const ORDER = Object.keys(AGENTS);
// An agent that was uninstalled or deleted keeps its rows for the old conversations but cannot be chosen.
export function listProfiles() {
  const { removed } = readSettings();
  return db
    .query<Profile, []>("SELECT * FROM profiles ORDER BY name")
    .all()
    .filter(({ name, agent }) => findProgram(agent) && !removed.includes(name))
    // Not by name alone: the first one is what a new user starts with, and what a reached limit offers first.
    .sort((a, b) => ORDER.indexOf(a.agent) - ORDER.indexOf(b.agent));
}

// Adding a profile that exists is how an account logs in again, so a duplicate is not an error.
export const addProfile = ({ name, agent }: Profile) => db.query("INSERT OR IGNORE INTO profiles (name, agent) VALUES (?, ?)").run(name, agent);

export const listLimits = (): Record<string, Limits> =>
  Object.fromEntries(
    db
      .query<{ profile: string; windows: string; updated_at: number }, []>("SELECT * FROM limits")
      .all()
      .map(({ profile, windows, updated_at }) => [profile, { windows: JSON.parse(windows), updatedAt: updated_at }]),
  );

export const saveLimits = (profile: string, { windows, updatedAt }: Limits) =>
  db.query("INSERT OR REPLACE INTO limits VALUES (?, ?, ?)").run(profile, JSON.stringify(windows), updatedAt);
