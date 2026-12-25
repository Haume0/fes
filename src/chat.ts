import { methods } from "@agentclientprotocol/sdk";
import type {
  AvailableCommand,
  CreateElicitationRequest,
  CreateElicitationResponse,
  NewSessionRequest,
  PlanEntry,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
  ToolCall,
  ToolCallUpdate,
  SystemPrompt,
  UsageUpdate,
} from "@agentclientprotocol/sdk";
import { AGENTS, connectAgent } from "./agents.ts";
import { db, listProfiles } from "./db.ts";
import type { AgentSession, Conversation, Message, Profile } from "./db.ts";
import { withHistory } from "./handoff.ts";

export type FileChange = { path: string; oldText: string; newText: string };
export type Part = {
  author: string;
  // A notice is Fes talking to the user. It is shown but is not part of the conversation.
  kind: "text" | "tool" | "notice" | "error";
  text: string;
  toolCallId?: string;
  status?: "running" | "done" | "failed";
  changes?: FileChange[];
  output?: string;
};
export type AgentRequest =
  | { id: number; kind: "permission"; request: RequestPermissionRequest; answer: (response: RequestPermissionResponse) => void }
  | { id: number; kind: "question"; request: CreateElicitationRequest; answer: (response: CreateElicitationResponse) => void };

export type ChatState = {
  profile: Profile;
  // The agent that is running, which the fields up to usage are about. It differs from profile after
  // choosing another agent, until that one is needed.
  opened: Profile;
  connection: "opening" | "open" | "failed";
  turnStartedAt: number | undefined;
  parts: Part[];
  plan: PlanEntry[];
  queue: string[];
  requests: AgentRequest[];
  options: SessionConfigOption[];
  commands: AvailableCommand[];
  usage: UsageUpdate | undefined;
};

// The adapters start the agents through their SDK, and Claude then tells the user it runs non-interactively.
const RUNNING_IN_FES: SystemPrompt = {
  mode: "append",
  content: [
    {
      type: "text",
      text: "You are running inside Fes, an interactive terminal app. The user reads your replies as you write them and can answer questions and permission requests.",
    },
  ],
};

export class Chat {
  state: ChatState;
  private listeners = new Set<() => void>();
  private connection: Awaited<ReturnType<typeof connectAgent>> | undefined;
  private sessionId = "";
  // Closing the old agent and opening the next one must not overlap, even when switching quickly.
  private switching: Promise<void> = Promise.resolve();
  private lastSwitch = 0;
  private turn: Promise<void> = Promise.resolve();
  private savedParts = 0;
  // Whether the agent's own session contains every saved message.
  private agentIsUpToDate = false;
  private stopped = false;
  private lastRequestId = 0;

  constructor(readonly conversation: Conversation) {
    const profile = listProfiles().find(({ name }) => name === conversation.profile) ?? listProfiles()[0]!;
    this.state = {
      profile,
      opened: profile,
      connection: "opening",
      turnStartedAt: undefined,
      parts: db
        .query<Message, [number]>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id")
        .all(conversation.id)
        .map(({ author, kind, text }) => ({ author, kind, text })),
      plan: [],
      queue: [],
      requests: [],
      options: [],
      commands: [],
      usage: undefined,
    };
    this.savedParts = this.state.parts.length;
    this.start(this.state.profile);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = () => this.state;

  private set(change: Partial<ChatState>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  // Only chooses who answers next. The agent opens once it is needed, so moving past one costs nothing
  // and going back to the one that is still open does not reopen it.
  use(profile: Profile) {
    if (this.state.turnStartedAt) return this.notice("Stop the reply with esc before switching.");
    this.set({ profile });
    db.query("UPDATE conversations SET profile = ? WHERE id = ?").run(profile.name, this.conversation.id);
    if (this.state.queue.length > 0) this.openChosen();
  }

  openChosen() {
    if (this.state.opened.name !== this.state.profile.name) this.start(this.state.profile);
    else this.sendQueued();
  }

  private start(profile: Profile) {
    this.set({ opened: profile, connection: "opening", plan: [], options: [], commands: [], usage: undefined });
    const thisSwitch = ++this.lastSwitch;
    this.switching = this.switching.then(async () => {
      if (this.lastSwitch !== thisSwitch) return;
      await this.connection?.close();
      this.connection = undefined;
      try {
        await this.open(profile);
        // The user can move on while this agent opens. It must not get the message meant for the next one.
        if (this.lastSwitch === thisSwitch) this.set({ connection: "open" });
      } catch (error) {
        if (this.lastSwitch === thisSwitch) this.fail(error);
      }
    });
    void this.switching.then(() => this.sendQueued());
  }

  private async open(profile: Profile) {
    this.agentIsUpToDate = false;
    const connection = await connectAgent(profile, {
      onUpdate: (update) => this.receive(update),
      onPermission: (request) =>
        new Promise((answer) => this.ask({ id: ++this.lastRequestId, kind: "permission", request, answer })),
      onQuestion: (request) => new Promise((answer) => this.ask({ id: ++this.lastRequestId, kind: "question", request, answer })),
    });
    this.connection = connection;

    const setup: NewSessionRequest = {
      cwd: this.conversation.cwd,
      mcpServers: [],
      systemPrompt: connection.capabilities?.sessionCapabilities?.systemPrompt ? RUNNING_IN_FES : undefined,
    };
    const stored = this.storedSession(profile);
    if (stored) {
      try {
        const resumed = await connection.agent.request(methods.agent.session.resume, { ...setup, sessionId: stored.session_id });
        this.sessionId = stored.session_id;
        this.set({ options: resumed.configOptions ?? [] });
        return;
      } catch {
        this.notice(`${profile.name} could not reopen its session and continues from the conversation history.`);
        this.forgetSession(profile);
      }
    }
    const created = await connection.agent.request(methods.agent.session.new, setup);
    this.sessionId = created.sessionId;
    this.set({ options: created.configOptions ?? [] });
  }

  send(text: string) {
    this.set({ queue: [...this.state.queue, text] });
    if (this.state.connection === "failed") this.start(this.state.profile);
    else this.openChosen();
  }

  private sendQueued() {
    const { profile, opened, connection, turnStartedAt, queue } = this.state;
    if (opened.name !== profile.name || connection !== "open" || turnStartedAt || queue.length === 0) return;

    this.turn = this.runTurn(queue.join("\n\n")).then(() => this.sendQueued());
  }

  private async runTurn(text: string) {
    const { profile } = this.state;
    this.save();
    this.stopped = false;
    this.agentIsUpToDate = false;
    this.set({ queue: [], plan: [], turnStartedAt: Date.now(), parts: [...this.state.parts, { author: "user", kind: "text", text }] });
    const promptId = this.save();

    try {
      try {
        await this.prompt(text, promptId);
      } catch (error) {
        // Codex reasoning can be encrypted for the account that wrote it, and then codex-2 can never
        // read codex's session. Our own history is enough to go on in a new one. Codex gives this reason
        // as its reply and not in the error, so that reply is dropped here.
        const last = this.state.parts.at(-1);
        const reason = `${errorText(error)} ${last?.author === "user" ? "" : last?.text}`;
        if (!/earlier reasoning|invalid_encrypted_content/.test(reason)) throw error;
        this.set({ parts: this.state.parts.slice(0, this.savedParts) });
        this.notice(`${profile.name} cannot read the other account's session and continues from the conversation history.`);
        this.forgetSession(profile);
        await this.connection?.close();
        await this.open(profile);
        await this.prompt(text, promptId);
      }
      if (this.stopped) this.notice("Stopped");
    } catch (error) {
      this.fail(error);
    }

    this.set({
      turnStartedAt: undefined,
      parts: this.state.parts.map((part) => (part.status === "running" ? { ...part, status: "failed" } : part)),
    });
    this.save();
  }

  private async prompt(text: string, promptId: number) {
    const { profile } = this.state;
    const seen = this.storedSession(profile)?.seen_message_id ?? 0;
    db.query("INSERT OR IGNORE INTO agent_sessions VALUES (?, ?, ?, 0)").run(this.conversation.id, profile.agent, this.sessionId);

    const unseen = db
      .query<Message, [number, number, number]>("SELECT * FROM messages WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id")
      .all(this.conversation.id, seen, promptId);
    // Agents only recognize a command at the very start of a message, so the history waits for the next one.
    const handsOver = unseen.length > 0 && !/^\/\S+(\s|$)/.test(text);
    if (handsOver) this.notice(`${profile.name} caught up on the conversation`);

    const { stopReason } = await this.connection!.agent.request(methods.agent.session.prompt, {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text: handsOver ? withHistory(unseen, text) : text }],
    });
    this.agentIsUpToDate = handsOver || unseen.length === 0;
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests") this.notice("The agent reached its limit for one reply.");
    if (stopReason === "refusal") this.notice("The agent declined to continue.");
  }

  takeQueue() {
    const { queue } = this.state;
    this.set({ queue: [] });
    return queue.join("\n\n");
  }

  stop() {
    if (!this.state.turnStartedAt) return;
    this.stopped = true;
    void this.connection?.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
    for (const request of this.state.requests) {
      if (request.kind === "permission") request.answer({ outcome: { outcome: "cancelled" } });
      else request.answer({ action: "cancel" });
    }
  }

  async setOption(configId: string, value: string) {
    try {
      const { configOptions } = await this.connection!.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.sessionId,
        configId,
        value,
      });
      this.set({ options: configOptions });
    } catch (error) {
      this.addPart({ author: "fes", kind: "error", text: errorText(error) });
    }
  }

  async close() {
    this.lastSwitch++;
    this.set({ queue: [] });
    this.stop();
    await Promise.race([this.turn, Bun.sleep(3000)]);
    await this.switching;
    await this.connection?.close();
    this.save();
  }

  private ask(request: AgentRequest) {
    const answer = (response: never) => {
      this.set({ requests: this.state.requests.filter((other) => other !== pending) });
      request.answer(response);
    };
    const pending = { ...request, answer } as AgentRequest;
    this.set({ requests: [...this.state.requests, pending] });
  }

  private receive(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (update.content.type !== "text") return;
        const last = this.state.parts.at(-1);
        // A saved part is a finished reply; output that arrives after the turn starts a new one.
        if (last?.kind === "text" && last.author !== "user" && this.savedParts < this.state.parts.length) {
          this.set({ parts: [...this.state.parts.slice(0, -1), { ...last, text: last.text + update.content.text }] });
        } else if (update.content.text.trim()) {
          this.addPart({ author: this.state.opened.name, kind: "text", text: update.content.text });
        }
        return;
      }
      case "tool_call":
      case "tool_call_update":
        return this.receiveTool(update);
      case "plan":
        return this.set({ plan: update.entries });
      case "config_option_update":
        return this.set({ options: update.configOptions });
      case "available_commands_update":
        return this.set({ commands: update.availableCommands });
      case "usage_update":
        return this.set({ usage: update });
    }
  }

  private receiveTool(update: ToolCall | ToolCallUpdate) {
    const { parts, opened } = this.state;
    const known = parts.findLast((part) => part.toolCallId === update.toolCallId);
    // An update carries only what changed since the last one.
    const part: Part = {
      author: opened.name,
      kind: "tool",
      toolCallId: update.toolCallId,
      text: update.title ?? known?.text ?? "Tool",
      status:
        update.status === "completed" ? "done" : update.status === "failed" ? "failed" : update.status ? "running" : (known?.status ?? "running"),
      changes: known?.changes,
      output: known?.output,
    };
    if (update.content) {
      const changes = update.content.flatMap((item) =>
        item.type === "diff" ? [{ path: item.path, oldText: item.oldText ?? "", newText: item.newText }] : [],
      );
      const output = update.content
        .flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text] : []))
        .join("\n");
      if (changes.length > 0) part.changes = changes;
      if (output) part.output = output;
    }

    if (known) this.set({ parts: parts.map((other) => (other === known ? part : other)) });
    else this.addPart(part);
  }

  private addPart(part: Part) {
    this.set({ parts: [...this.state.parts, part] });
  }

  private notice(text: string) {
    this.addPart({ author: "fes", kind: "notice", text });
  }

  private fail(error: unknown) {
    const { opened: profile, parts } = this.state;
    const text = errorText(error);
    const isLogin = /authentication required|not logged in|please run \/login/i.test(text);
    // Claude Code also writes an API error as its reply, so do not show the same line twice.
    if (!parts.at(-1)?.text || !text.includes(parts.at(-1)!.text.trim())) this.addPart({ author: "fes", kind: "error", text });
    if (isLogin && profile.name === profile.agent) this.notice(`Log in with \`${AGENTS[profile.agent].login}\` in another terminal, then send your message again.`);
    else if (isLogin) this.notice(`Log in with \`fes profile add ${profile.name}\` in another terminal, then send your message again.`);

    // The next message starts a fresh process, which also covers an agent that crashed.
    const broken = this.connection;
    this.connection = undefined;
    this.set({ connection: "failed", requests: [], options: [] });
    this.switching = this.switching.then(() => broken?.close());
  }

  private storedSession({ agent }: Profile) {
    return db
      .query<AgentSession, [number, string]>("SELECT * FROM agent_sessions WHERE conversation_id = ? AND agent = ?")
      .get(this.conversation.id, agent);
  }

  private forgetSession({ agent }: Profile) {
    db.query("DELETE FROM agent_sessions WHERE conversation_id = ? AND agent = ?").run(this.conversation.id, agent);
  }

  // Writes the parts that are not in the database yet and returns the id of the last message.
  private save() {
    const insert = db.query<{ id: number }, [number, string, string, string, number]>(
      "INSERT INTO messages (conversation_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    );
    let lastId = 0;
    for (const { author, kind, text } of this.state.parts.slice(this.savedParts)) {
      if (kind === "text" || kind === "tool") lastId = insert.get(this.conversation.id, author, kind, text.trim(), Date.now())!.id;
    }
    this.savedParts = this.state.parts.length;

    // After an error the agent may not have stored the turn, so it stays unseen and is handed over
    // again: repeating it is better than losing it.
    if (this.agentIsUpToDate && lastId > 0) {
      db.query("UPDATE agent_sessions SET seen_message_id = ? WHERE conversation_id = ? AND agent = ?").run(lastId, this.conversation.id, this.state.opened.agent);
    }
    return lastId;
  }
}

function errorText(error: unknown) {
  const { message, data } = error as { message?: string; data?: { details?: string; message?: string } };
  return data?.details ?? data?.message ?? message ?? String(error);
}
