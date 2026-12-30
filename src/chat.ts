import { methods } from "@agentclientprotocol/sdk/unstable";
import type {
  AvailableCommand,
  ContentChunk,
  CreateElicitationRequest,
  CreateElicitationResponse,
  NewSessionRequest,
  PlanEntry,
  QuotaPool,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
  SystemPrompt,
  UsageUpdate,
} from "@agentclientprotocol/sdk/unstable";
import type { BackgroundTask, ClaudeMessage } from "./agents.ts";
import { antigravityLimits, askBeforeEdits, connectAgent, errorText, killTree, loginCommand, matchModel, modelsIn, READ_ONLY_MODES, RUNNING_COMMAND, sharedMcpServers } from "./agents.ts";
import { db, listLimits, listProfiles, saveLimits } from "./db.ts";
import type { AgentSession, Conversation, Limits, LimitWindow, Message, Profile, Turn } from "./db.ts";
import { withHistory } from "./handoff.ts";
import { imagesIn, imageSource, linkedImages, previewPath } from "./images.ts";
import { type ModelChoice, nameOf, profileNamed, readSettings, saveSettings } from "./settings.ts";
import { findSkill, mentionedSkills, readSkill, skillsOfOthers, withSkills } from "./skills.ts";
import type { Skill } from "./skills.ts";
import { nameFiles, takeSnapshot, undoTurns } from "./snapshots.ts";
import type { Undo } from "./snapshots.ts";
import { serveTools, usesTool } from "./tools.ts";
import { limitsOverview } from "./tui/limits.ts";
import type { DelegateArguments } from "./tools.ts";

export type FileChange = { path: string; oldText: string; newText: string };
export type Part = {
  author: string;
  // A notice is Fes talking to the user. It is shown but is not part of the conversation.
  // The text of a shell part is the command on the first line and then its output.
  // An undo is the user taking back changes of the agents, who have to know about it. So do they when the user moves the
  // conversation to another folder, and what happens in the background.
  kind: "text" | "tool" | "shell" | "undo" | "move" | "background" | "notice" | "error";
  text: string;
  toolCallId?: string;
  messageId?: string;
  questionOptions?: SessionConfigOption[];
  isSteer?: boolean;
  isCommand?: boolean;
  // Only of a tool that runs now, to show that it goes on. Claude says what a command is for and when it gives up.
  startedAt?: number;
  description?: string;
  timeout?: number;
  // Stopped by the user, which is no error and not shown as one.
  status?: "running" | "done" | "failed" | "stopped";
  changes?: FileChange[];
  output?: string;
  images?: (string | Uint8Array)[];
  // What the database has of this part, which can still be growing.
  saved?: { id: number; text: string; images?: Part["images"] };
};
// A question of /btw and its answer, kept separate until the user moves them to chat.
export type Aside = { questionOptions?: SessionConfigOption[]; author: string; question: string; answer: string; isAnswering: boolean; startedAt?: number; isError?: boolean; isCommand?: boolean };

// What goes on in the background: a task delegated to another agent, or a command that the agent left running.
export type Task = { id: string; author: string; name: string; command?: string; startedAt: number; activity?: string; outputFile?: string; isDelegated: boolean; live?: { parts: Part[]; options?: SessionConfigOption[]; used?: number; endedAt?: number; outcome?: "done" | "stopped" | "failed" } };
type AskingTask = Pick<Task, "id" | "author">;

// The task is set when a delegated agent asks, and not the opened one.
export type AgentRequest =
  | { id: number; kind: "permission"; task?: AskingTask; request: RequestPermissionRequest; content: () => ToolCallContent[]; answer: (response: RequestPermissionResponse) => void }
  | { id: number; kind: "question"; task?: AskingTask; request: CreateElicitationRequest; answer: (response: CreateElicitationResponse) => void }
  | { id: number; kind: "limit"; profile: Profile; resetsAt?: string; answer: (next: Profile | undefined) => void };

export type ChatState = {
  profile: Profile;
  // The agent that is running, which the fields up to usage are about. It differs from profile after
  // choosing another agent, until that one is needed.
  opened: Profile;
  connection: "opening" | "open" | "failed";
  canSteer: boolean;
  isPrompting: boolean;
  // The agent thinks since its last text or tool. What it thinks is not shown.
  isThinking: boolean;
  // What Codex says it thinks about, as a short heading.
  thought: string | undefined;
  // The agent that got the last message with /ask.
  asked: string | undefined;
  turnStartedAt: number | undefined;
  // What Claude or Codex wrote in this turn, with its thoughts. The other agents do not report it.
  outputTokens: number;
  parts: Part[];
  plan: PlanEntry[];
  queue: { text: string; delivery: "steer" | "next" | "now"; agentCommand?: boolean; choice?: ModelChoice }[];
  requests: AgentRequest[];
  options: SessionConfigOption[];
  commands: AvailableCommand[];
  usage: UsageUpdate | undefined;
  // By profile name.
  limits: Record<string, Limits>;
  aside: Aside | undefined;
  tasks: Task[];
  delegatedTasks: Task[];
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

// JSON-RPC code of an agent whose account has used up its limit.
const QUOTA_EXCEEDED = -32003;
// Without a window PowerShell knows no width and can print a table as empty lines, so it gets one. The exit code
// is only set by programs; a failed command of PowerShell itself just leaves $? false.
// Windows PowerShell reads a file as ANSI unless told otherwise, which breaks every letter outside ASCII.
const POWERSHELL = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$PSDefaultParameterValues["Get-Content:Encoding"] = "UTF8"
. { COMMAND
$script:ok = $? } | Out-String -Stream -Width 200
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if (!$ok) { exit 1 }`;
// The agent reads the output of a "!" command with the next message, so it must leave room for the rest.
const SHELL_OUTPUT_LIMIT = 30_000;

const LOGGED_OUT = /authentication required|not logged in|please run \/login/i;

// Without this an agent in its plan mode answers with a plan, and Codex tries to edit and is stopped.
const ASKED = "The user asks you for a second opinion while another agent does the work. You can read the project but not change it, so only answer the question, without a plan and without editing anything.";
const ASKED_ASIDE = "The user has a quick question on the side, while you go on with the work in another session. Answer it briefly from the conversation, and only read a file when the answer is not in it. Do not edit anything and do not go on with the work.";

const DELEGATED = "Another coding agent hands you this task. It works in the same project at the same time, so change only what the task needs, and leave nothing running in the background. Do it on your own and end with a short report: what you did, how you checked it and what is open.";
// "/delegate codex write the tests" or "/delegate codex (GPT-5.5) write the tests"
export const DELEGATE = /^\/delegate\s+(\S+)\s+(?:\(([^)]+)\)\s+)?([\s\S]+)$/;

// Codex waits 30 seconds for a tool and Claude Code 60, and every further wait costs the user a request.
const SKILL_ANSWER_TIME = 25_000;

// "/ask codex is this right?"
const ASK = /^\/ask\s+(\S+)\s+([\s\S]+)$/;
const isForAnother = (text: string) => text.startsWith("!") || ASK.test(text);
const SLASH_COMMAND = /^\/\S+/;
// Match only the adapter's own forms. A similarly named skill can start real work.
function isSessionCommand(agent: Profile["agent"], text: string) {
  const command = text.trimEnd();
  if (agent === "claude") return /^\/(status|usage|context|plugin +list|compact|mcp( +(reconnect|enable|disable)( +\S+)?)?)$/.test(command);
  return agent === "codex" && /^\/(status|skills|compact|mcp( +reconnect)?)$/.test(command);
}

type Agent = Awaited<ReturnType<typeof connectAgent>>["agent"];

async function applyChoice(agent: Agent, sessionId: string, options: SessionConfigOption[], choice?: ModelChoice) {
  // Changing the model can replace the available effort levels.
  for (const [category, value] of [["model", choice?.model], ["thought_level", choice?.effort]] as const) {
    if (!value) continue;
    const option = options.find((entry) => entry.category === category);
    if (!option) throw new Error(`This session does not offer ${category}.`);
    if (option.currentValue === value) continue;
    options = (await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: option.id, value })).configOptions;
    if (!options.some((entry) => entry.category === category && entry.currentValue === value)) throw new Error(`Could not select ${value}.`);
  }
  return options;
}

const REPORTED = "Report of a delegated task:";

// Keep the cooldown when the user opens another conversation.
const antigravityCheckedAt = new Map<string, number>();

export class Chat {
  private antigravityChecks = new Map<string, AbortController>();
  state: ChatState;
  private listeners = new Set<() => void>();
  private connection: Awaited<ReturnType<typeof connectAgent>> | undefined;
  private sessionId = "";
  // Closing the old agent and opening the next one must not overlap, even when switching quickly.
  private switching: Promise<void> = Promise.resolve();
  private lastSwitch = 0;
  private turn: Promise<void> = Promise.resolve();
  private shell: Bun.Subprocess | undefined;
  // The message the running reply answers, which is the last one that steered it.
  private promptId: number | undefined;
  private steering: Promise<void> = Promise.resolve();
  // The session that answers an /ask.
  private asking: Awaited<ReturnType<Chat["openReader"]>> | undefined;
  private pendingAsides: Part[] = [];
  // The session that answers a /btw, until the user closes the answer.
  private aside: ReturnType<Chat["openReader"]> | undefined;
  private commandReply: ((chunk: ContentChunk) => void) | undefined;
  private answering: Promise<void> = Promise.resolve();
  private savedParts = 0;
  // Whether the agent's own session contains every saved message.
  private agentIsUpToDate = false;
  // The end of the last reply in the agent's own session.
  private cursor: string | undefined;
  private stopped = false;
  private isClosing = false;
  private lastRequestId = 0;
  private lastTaskId = 0;
  private tools = serveTools({
    skills: () => skillsOfOthers(this.conversation.cwd, this.state.opened.agent),
    // After esc a call that was already on its way can still arrive.
    useSkill: async (name) => (this.stopped ? "Your turn has ended." : this.useSkill(name, { name: this.state.opened.name })),
    delegate: (args) => this.delegate(args),
    limits: limitsOverview,
  });
  // The user asked for it in this turn with /delegate, so the tool needs no permission.
  private mayDelegate = false;
  private delegateChoice?: { profile: string; choice: ModelChoice };
  // The ones the user named in a task, which the other agent gets without a question.
  private skillsOfTask: Skill[] = [];
  // By the id of the task.
  private delegated = new Map<string, { stop: () => void; ended: Promise<void> }>();
  private finished: { parts: Part[]; result: string; isStopped: boolean }[] = [];
  // A turn started by the agent itself, and what ends it.
  private ownTurn: { id: string; reason: string } | undefined;
  private endOwnTurn: (() => void) | undefined;
  // It started while another turn was on screen, which has to count its changes.
  private hadOwnTurn = false;
  // Counts the stops, because the next turn already resets whether this one was stopped.
  private stops = 0;

  constructor(readonly conversation: Conversation) {
    const profile = listProfiles().find(({ name }) => name === conversation.profile) ?? listProfiles()[0]!;
    const previews = db.query<{ message_id: number; source: string | Uint8Array }, [number]>(
      "SELECT message_id, source FROM message_images JOIN messages ON messages.id = message_id WHERE conversation_id = ? ORDER BY message_images.rowid",
    ).all(conversation.id);
    const byMessage = Map.groupBy(previews, (image) => image.message_id);
    this.state = {
      profile,
      opened: profile,
      connection: "opening",
      canSteer: false,
      isPrompting: false,
      isThinking: false,
      thought: undefined,
      asked: undefined,
      turnStartedAt: undefined,
      outputTokens: 0,
      parts: db
        .query<Message, [number]>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id")
        .all(conversation.id)
        .map(({ id, author, kind, text }) => {
          const images = byMessage.get(id)?.map(({ source }) => source);
          return { author, kind, text, images, saved: { id, text, images } };
        }),
      plan: [],
      queue: [],
      requests: [],
      options: [],
      commands: [],
      usage: undefined,
      limits: listLimits(),
      aside: undefined,
      tasks: [],
      delegatedTasks: [],
    };
    this.savedParts = this.state.parts.length;
    this.start(this.state.profile);
    void this.refreshAntigravityLimits();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = () => this.state;

  private tokensBefore = 0;
  private thoughts = "";

  private set(change: Partial<ChatState>) {
    // Every turn counts from zero, also one that is not a message, such as a "!" command.
    this.state = { ...this.state, ...("turnStartedAt" in change && { outputTokens: 0 }), ...change };
    for (const listener of this.listeners) listener();
  }

  // A running agent keeps the login it started with, so it has to be opened again after a new one.
  use(profile: Profile, hasNewLogin = false) {
    if (this.state.turnStartedAt) return this.notice("Stop the reply with esc before switching.");
    this.set({ profile });
    db.query("UPDATE conversations SET profile = ? WHERE id = ?").run(profile.name, this.conversation.id);
    if (hasNewLogin || this.state.opened.name !== profile.name) this.start(profile);
  }

  logout() {
    const { profile, opened, connection, turnStartedAt, queue, tasks } = this.state;
    if (turnStartedAt || queue.length || tasks.some(({ author }) => author === profile.name)) return this.notice("Wait for the account to finish its work before signing out.");
    if (connection !== "open" || profile.name !== opened.name || !this.connection) return this.notice("Open the account before signing out.");
    // Logout belongs to the account, never to a conversation or its prompt queue.
    this.set({ turnStartedAt: Date.now() });
    this.turn = this.connection.agent.request(methods.agent.logout, {}).then(
      () => {
        db.query("DELETE FROM limits WHERE profile = ?").run(profile.name);
        this.set({ usage: undefined, limits: listLimits() });
        this.notice(`Signed out of ${nameOf(profile.name)}. Use /login to sign in again.`);
      },
      (error) => this.showError(error),
    ).finally(() => {
      this.set({ turnStartedAt: undefined });
      this.sendQueued();
    });
  }

  private start(profile: Profile) {
    // What the old agent runs in the background ends with it. The delegated tasks go on.
    this.set({ opened: profile, connection: "opening", plan: [], options: [], commands: [], usage: undefined, tasks: this.state.tasks.filter(({ isDelegated }) => isDelegated) });
    const thisSwitch = ++this.lastSwitch;
    this.switching = this.switching.then(async () => {
      if (this.lastSwitch !== thisSwitch) return;
      await this.connection?.close();
      this.connection = undefined;
      try {
        const { agent, canSteer } = await this.open(profile);
        // The user can move on while this agent opens. It must not get the message meant for the next one.
        if (this.lastSwitch === thisSwitch) this.set({ connection: "open", canSteer });
        // Not awaited, because it can take seconds. An agent or account without limits answers with an error.
        if (profile.agent !== "antigravity") void agent.request(methods.agent.quota.status, {}).then(({ pools }) => this.receiveLimits(profile, pools), () => {});
      } catch (error) {
        if (this.lastSwitch === thisSwitch) this.fail(error);
      }
    });
    void this.switching.then(() => this.sendQueued());
  }

  private async open(profile: Profile) {
    const opening = this.lastSwitch;
    this.agentIsUpToDate = false;
    const connection = await connectAgent(profile, {
      onUpdate: (update) => {
        // A closing agent can still publish its command list while the next one opens.
        if (update.sessionUpdate === "available_commands_update" && opening !== this.lastSwitch) return;
        this.receive(update);
      },
      onLimits: (pools) => this.receiveLimits(profile, pools),
      onPermission: (request) => {
        const allow = request.options.find(({ kind }) => kind === "allow_once");
        if (allow && (usesTool(request, "skill") || usesTool(request, "limits") || (this.mayDelegate && usesTool(request, "delegate")))) return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
        return new Promise((answer) => this.ask({ id: ++this.lastRequestId, kind: "permission", request, content: () => contentOf(request, this.state.parts), answer }));
      },
      onQuestion: (request) => new Promise((answer) => this.ask({ id: ++this.lastRequestId, kind: "question", request, answer })),
      onBackgroundTask: (task) => this.receiveTask(task),
      onClaudeMessage: (message) => this.countTokens(message),
    });
    this.connection = connection;
    this.ownTurn = undefined;
    // Without this a turn of its own that the agent dies in would never end.
    void connection.exited.then(() => {
      if (this.connection !== connection) return;
      this.ownTurn = undefined;
      this.endOwnTurn?.();
      this.set({ tasks: this.state.tasks.filter(({ isDelegated }) => isDelegated) });
    });

    const setup: NewSessionRequest = {
      cwd: this.conversation.cwd,
      mcpServers: [...(await sharedMcpServers(profile, this.conversation.cwd)), this.tools.mcpServer],
      _meta: { claudeCode: { options: { promptSuggestions: false }, emitRawSDKMessages: [{ type: "system", subtype: "thinking_tokens" }, { type: "stream_event" }] } },
      systemPrompt: connection.capabilities?.sessionCapabilities?.systemPrompt ? RUNNING_IN_FES : undefined,
    };
    const stored = this.storedSession(profile);
    const cut = db.query<{ cursor: string }, [number, string]>("SELECT cursor FROM session_cuts WHERE conversation_id = ? AND agent = ?").get(this.conversation.id, profile.agent);
    if (stored) {
      const request = { ...setup, sessionId: stored.session_id };
      let resumed;
      try {
        // A fork leaves the original as it is, so the user can go back to any point in it again.
        resumed = cut
          ? await connection.agent.request(methods.agent.session.fork, { ...request, cursorId: cut.cursor })
          : { ...(await connection.agent.request(methods.agent.session.resume, request)), sessionId: stored.session_id };
      } catch (error) {
        const failure = error as { code?: number; data?: { reason?: string; sessionId?: string } } | null;
        const reason = errorText(error);
        if (failure?.data?.reason === "thread_active_writer" || /already has an active writer|session is in use by another Codex client/i.test(reason)) {
          throw new Error("This conversation is open in another window. Close it there and try again.");
        }
        // OpenCode reports a missing session as invalid params. Transient errors must keep the shared history marker.
        const missing = failure?.code === -32002 && failure.data?.sessionId === stored.session_id;
        if (!missing && !/^(?:Invalid params: )?Session not found(?::|$)/i.test(reason)) throw error;
        this.notice(`${nameOf(profile.name)} could not reopen its session and continues from the conversation history.`);
        this.forgetSession(profile);
      }
      if (resumed) {
        this.sessionId = resumed.sessionId;
        db.query("UPDATE agent_sessions SET session_id = ? WHERE conversation_id = ? AND agent = ?").run(this.sessionId, this.conversation.id, profile.agent);
        db.query("DELETE FROM session_cuts WHERE conversation_id = ? AND agent = ?").run(this.conversation.id, profile.agent);
        await this.startWithOptions(profile, resumed.configOptions ?? []);
        return connection;
      }
    }
    const created = await connection.agent.request(methods.agent.session.new, setup);
    this.sessionId = created.sessionId;
    await this.startWithOptions(profile, created.configOptions ?? []);
    return connection;
  }

  private async startWithOptions(profile: Profile, options: SessionConfigOption[]) {
    this.set({ options });
    await askBeforeEdits(this.connection!.agent, this.sessionId, profile, options);
  }

  canSendNow(text: string) {
    // Commands only work at the start of a turn. Snapshots and /ask also show "Working" without an active prompt.
    return this.state.isPrompting && this.state.canSteer && !this.stopped && !text.startsWith("!") && !SLASH_COMMAND.test(text);
  }

  send(text: string, queueOnly = false, agentCommand = false, choice?: ModelChoice) {
    if (!agentCommand && text.trim() === "/limits") {
      void this.refreshAntigravityLimits();
      return this.set({ aside: { author: this.state.opened.name, question: "/limits", answer: limitsOverview(), isCommand: true, isAnswering: false } });
    }
    // A follow-up must not overtake a queued command at the next tool boundary.
    const steer = !queueOnly && this.canSendNow(text) && !this.state.queue.some((entry) => SLASH_COMMAND.test(entry.text)) && readSettings().followUp === "steer";
    this.set({ queue: [...this.state.queue, { text, delivery: steer ? "steer" : "next", agentCommand, choice }] });
    if (this.state.connection === "failed" && (agentCommand || !isForAnother(text))) this.start(this.state.profile);
    else this.sendQueued();
  }

  private sendQueued(): void {
    const { profile, opened, connection, turnStartedAt, queue } = this.state;
    if (turnStartedAt) return;
    // Finish the current turn first so its session cursor cannot mark the aside as seen.
    if (this.pendingAsides.length) {
      this.agentIsUpToDate = false;
      this.set({ parts: [...this.state.parts, ...this.pendingAsides.splice(0)] });
      this.save();
    }
    // A pending steering request can return a message to the queue during shutdown.
    if (this.isClosing) return;
    if (this.ownTurn) {
      this.turn = this.runOwnTurn(this.ownTurn.reason).then(() => this.sendQueued());
      return;
    }
    // What was delegated comes first, because the user may be talking about it.
    if (this.finished.length > 0 && opened.name === profile.name && connection !== "opening") return this.takeReports();
    const first = queue[0];
    if (!first) return;
    if (!first.agentCommand && isForAnother(first.text)) {
      this.set({ queue: queue.slice(1) });
      this.turn = (first.text.startsWith("!") ? this.runShell(first.text.slice(1).trim()) : this.askAnother(first.text, first.choice)).then(() => this.sendQueued());
      return;
    }
    if (opened.name !== profile.name || connection !== "open") return;

    // Session commands need the active session, but must never share a prompt with a user message.
    if (isSessionCommand(profile.agent, first.text)) {
      if (this.state.aside) return;
      this.set({ queue: queue.slice(1) });
      this.turn = this.showCommand(first.text.trim()).then(() => this.sendQueued());
      return;
    }
    const nextOther = queue.findIndex(({ text }) => isForAnother(text) || SLASH_COMMAND.test(text));
    const count = first.delivery === "now" || nextOther === 0 ? 1 : nextOther === -1 ? queue.length : nextOther;
    this.set({ queue: queue.slice(count) });
    const messages = queue.slice(0, count).map(({ text }) => text);
    this.mayDelegate = !first.agentCommand && messages.some((text) => DELEGATE.test(text));
    const target = first.text.match(DELEGATE)?.[1];
    this.delegateChoice = target && first.choice ? { profile: profileNamed(target), choice: first.choice } : undefined;
    const { cwd } = this.conversation;
    this.skillsOfTask = this.mayDelegate ? messages.filter((text) => DELEGATE.test(text)).flatMap((text) => mentionedSkills(cwd, text)) : [];
    const prompt = messages.map((text) => {
      const [command, name, model, task] = this.mayDelegate ? text.match(DELEGATE) ?? [] : [];
      if (!command) return withSkills(text, mentionedSkills(cwd, text));
      return `Hand this to ${name} with the delegate tool of fes${model ? `, with the model ${model}` : ""}.${this.skillsOfTask.length > 0 ? " It gets the skills that are named in it." : ""} Add what it has to know from our conversation: ${task}`;
    });
    this.turn = this.runTurn({ author: "user", kind: "text", text: messages.join("\n\n") }, prompt.join("\n\n")).then(() => this.sendQueued());
  }

  // Gives the agent a message in the middle of its reply. It takes it in after what it is doing now.
  private async steer(text: string) {
    const images = imagesIn(text);
    const response = this.canSendNow(text) && await this.connection?.agent
      .request<{ outcome: string }>("_session/steering", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: withSkills(text, mentionedSkills(this.conversation.cwd, text)) }, ...images],
        // Otherwise a reply that just ended would be followed by one that Fes does not wait for.
        _meta: { steering: { idleBehavior: "promptRequired" } },
      })
      .catch(() => undefined);
    if (!response || response.outcome !== "injected") {
      // The turn can finish while the adapter is accepting the message.
      this.set({ queue: [{ text, delivery: "next" }, ...this.state.queue] });
      return this.sendQueued();
    }

    const part: Part = { author: "user", kind: "text", text, isSteer: true };
    this.addPart(part);
    this.write();
    // From here on it is a turn of its own, so that the user can also go back to this message.
    const now = await takeSnapshot(this.conversation.cwd, this.conversation.id);
    db.query("UPDATE turns SET after = ? WHERE message_id = ?").run(now ?? null, this.promptId!);
    this.promptId = part.saved!.id;
    db.query("INSERT INTO turns (message_id, agent, before) VALUES (?, ?, ?)").run(this.promptId, this.state.profile.agent, now ?? null);
  }

  // Asks another agent a question about the conversation, in a session of its own that can only read. The opened agent
  // hears the answer with the next message, like everything else it missed.
  private async askAnother(text: string, choice?: ModelChoice) {
    const [, name, question] = text.match(ASK)!;
    const profile = listProfiles().find((other) => other.name === profileNamed(name!))!;
    this.save();
    this.stopped = false;
    this.agentIsUpToDate = false;
    const questionPart: Part = { author: "user", kind: "text", text };
    this.set({ plan: [], asked: profile.name, turnStartedAt: Date.now(), parts: [...this.state.parts, questionPart] });
    const promptId = this.save();
    const saving = this.keepSaving();
    // It changes nothing, but going back needs to know that for every message.
    const now = (await this.takeTurnSnapshot()) ?? null;
    db.query("INSERT INTO turns (message_id, before, after) VALUES (?, ?, ?)").run(promptId, now, now);

    let reader: Awaited<ReturnType<Chat["openReader"]>> | undefined;
    try {
      reader = await this.openReader(profile, choice, (update) => {
        if (["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(update.sessionUpdate)) this.receive(update, profile.name);
      });
      if (!this.stopped) {
        this.asking = reader;
        this.set({ parts: this.state.parts.map((part) => part === questionPart ? { ...part, questionOptions: reader!.options } : part) });
        const history = db.query<Message, [number, number]>("SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id").all(this.conversation.id, promptId);
        const { message, userHistory } = withHistory(history, `${ASKED}\n\n${withSkills(question!, mentionedSkills(this.conversation.cwd, question!))}`, (text) => this.notice(text));
        const images = imagesIn(userHistory + "\n" + question);
        if (images.length > 0 && !reader.capabilities?.promptCapabilities?.image) this.notice(`${nameOf(profile.name)} cannot see images.`);
        const { stopReason } = await reader.agent.request(methods.agent.session.prompt, { sessionId: reader.sessionId, prompt: [{ type: "text", text: message }, ...images] });
        // Codex ends its reply when it is not allowed to do something.
        if (stopReason === "cancelled" && !this.stopped) this.notice(`${nameOf(profile.name)} wanted to change something and stopped, because with /ask it can only read.`);
      }
      if (this.stopped) this.notice("Stopped");
    } catch (error) {
      this.showError(error);
      if (LOGGED_OUT.test(errorText(error))) this.notice(`Log in to ${nameOf(profile.name)} first: switch to it with /use ${nameOf(profile.name)}.`);
    }

    void this.refreshAntigravityLimits(profile);
    this.asking = undefined;
    await this.takeTurnSnapshot();
    // Its end takes a moment that only the next switch has to wait for.
    const closing = reader?.close();
    this.switching = this.switching.then(() => closing);
    clearInterval(saving);
    this.set({ turnStartedAt: undefined, parts: this.state.parts.map((part) => (part.status === "running" ? { ...part, status: this.stopped ? "stopped" : "failed" } : part)) });
    this.save();
  }

  // An agent only tells its models once it is open.
  async optionsOf(profile: Profile, model?: string) {
    if (!model && profile.name === this.state.opened.name && this.state.connection === "open") return this.state.options;
    const { agent, close } = await connectAgent(profile, {
      onUpdate: () => {},
      onLimits: (pools) => this.receiveLimits(profile, pools),
      onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      onQuestion: async () => ({ action: "cancel" }),
    });
    try {
      const { sessionId, configOptions } = await agent.request(methods.agent.session.new, { cwd: this.conversation.cwd, mcpServers: [] });
      return await applyChoice(agent, sessionId, configOptions ?? [], { model });
    } finally {
      void close();
    }
  }

  // An agent wants a skill that another one has. Only the user can give it.
  private async useSkill(name: string, asker: { name: string; task?: AskingTask; requests?: Set<AgentRequest>; later?: Promise<string>[] }) {
    const { cwd } = this.conversation;
    const skill = findSkill(cwd, name);
    if (!skill) return `There is no skill ${name}. Call this tool without a name for the list.`;
    if (readSettings().allowedSkills[cwd]?.includes(skill.name)) return readSkill(skill);

    const answer = new Promise<boolean>((resolve) => {
      const request = this.ask({
        id: ++this.lastRequestId,
        kind: "permission",
        task: asker.task,
        request: {
          sessionId: this.sessionId,
          toolCall: { toolCallId: "", title: `${nameOf(asker.name)} wants to use the skill ${skill.name} of ${skill.from}` },
          options: [
            { optionId: "once", name: "Yes", kind: "allow_once" },
            { optionId: "always", name: "Yes, always in this folder", kind: "allow_always" },
            { optionId: "no", name: "No", kind: "reject_once" },
          ],
        },
        content: () => [{ type: "content", content: { type: "text", text: skill.description } }],
        answer: ({ outcome }) => {
          const choice = outcome.outcome === "selected" ? outcome.optionId : "no";
          if (choice === "always") {
            const settings = readSettings();
            saveSettings({ ...settings, allowedSkills: { ...settings.allowedSkills, [cwd]: [...(settings.allowedSkills[cwd] ?? []), skill.name] } });
          }
          resolve(choice !== "no");
        },
      });
      asker.requests?.add(request);
    });
    const result = answer.then((isAllowed) => (isAllowed ? readSkill(skill) : `The user does not want you to use the skill ${skill.name}. Go on without it.`));
    const inTime = await Promise.race([result, Bun.sleep(SKILL_ANSWER_TIME)]);
    if (inTime) return inTime;
    // The one with a task has no conversation in which it could get a message.
    if (asker.later) asker.later.push(result);
    else void answer.then((isAllowed) => isAllowed && this.send(skill.mention));
    return "The user has not answered yet. Do not call this again: say in one sentence what you wait for and end your turn. The skill comes as a message when the user allows it.";
  }

  // The opened agent hands a task to another one. The answer is for the agent, and comes as soon as the other one works.
  private async delegate({ agent: named, task, model }: DelegateArguments) {
    const name = profileNamed(named ?? "");
    const profile = listProfiles().find((other) => other.name === name);
    if (!profile || !task) return `Not started. Name a task and one of these agents: ${listProfiles().map(({ name }) => nameOf(name)).join(", ")}`;
    // After esc a call that was already on its way can still arrive.
    if (this.stopped || !(this.promptId ?? this.endOwnTurn)) return "Not started, because your turn has ended.";
    const { cwd } = this.conversation;
    const id = `delegated-${++this.lastTaskId}`;
    // The parent may paraphrase the task. Only apply the user's selection to the intended profile.
    const choice = this.mayDelegate && this.delegateChoice?.profile === name ? this.delegateChoice.choice : undefined;
    const skills = this.mayDelegate ? this.skillsOfTask : [];
    const { stops } = this;
    const requests = new Set<AgentRequest>();
    const later: Promise<string>[] = [];
    let isStopped = false;
    const background = new Map<string, boolean>();
    let hadBackground = false;
    let prompting = true;
    let codexActive = false;
    let wake: (() => void) | undefined;
    // The open picker keeps this transcript after the task leaves the running list.
    const live: NonNullable<Task["live"]> = { parts: [{ author: "user", kind: "text", text: task }] };
    const tools = serveTools({
      skills: () => skillsOfOthers(cwd, profile.agent),
      useSkill: async (skill) => (isStopped ? "The user stopped you." : this.useSkill(skill, { name, task: { id, author: name }, requests, later })),
    });
    let connection: Awaited<ReturnType<typeof connectAgent>> | undefined;
    try {
      connection = await connectAgent(profile, {
        onBackgroundTask: ({ asyncTaskId, taskType, sessionUpdate, state }) => {
          if (state && state !== "running") background.delete(asyncTaskId);
          else if (taskType === "turn" || sessionUpdate === "async_task_spawned") {
            hadBackground = true;
            background.set(asyncTaskId, taskType === "turn");
          }
          wake?.();
        },
        onUpdate: (update) => {
          if (profile.agent === "codex" && update.sessionUpdate === "session_info_update") {
            const status = codexThreadStatus(update);
            if (status) {
              // As on the main connection, an active prompt belongs to the turn we already await.
              if (status !== "active" || !prompting) codexActive = status === "active";
              wake?.();
            }
            return;
          }
          if (update.sessionUpdate === "config_option_update" || update.sessionUpdate === "usage_update") {
            // The open transcript shares live data with the running task.
            if (update.sessionUpdate === "config_option_update") live.options = update.configOptions;
            else live.used = update.used;
            this.set({ tasks: [...this.state.tasks] });
            return;
          }
          if (update.sessionUpdate === "agent_message_chunk") live.parts = withReply(live.parts, update, name, cwd);
          else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") live.parts = withTool(live.parts, update, name, cwd);
          else return;
          const last = live.parts.at(-1);
          const activity = last?.kind === "tool" ? last.text : undefined;
          this.set({ tasks: this.state.tasks.map((other) => (other.id === id ? { ...other, activity } : other)) });
        },
        onLimits: (pools) => this.receiveLimits(profile, pools),
        onPermission: (request) => {
          const allow = request.options.find(({ kind }) => kind === "allow_once");
          if (allow && usesTool(request, "skill")) return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
          return new Promise((answer) => requests.add(this.ask({ id: ++this.lastRequestId, kind: "permission", task: { id, author: name }, request, content: () => contentOf(request, live.parts), answer })));
        },
        onQuestion: (request) => new Promise((answer) => requests.add(this.ask({ id: ++this.lastRequestId, kind: "question", task: { id, author: name }, request, answer }))),
      });
      const { agent } = connection;
      const { sessionId, configOptions } = await agent.request(methods.agent.session.new, {
        cwd,
        mcpServers: [...(await sharedMcpServers(profile, cwd)), tools.mcpServer],
        _meta: { claudeCode: { options: { promptSuggestions: false } } },
      });
      live.options ??= configOptions ?? undefined;
      await askBeforeEdits(agent, sessionId, profile, configOptions ?? []);
      if (choice) live.options = await applyChoice(agent, sessionId, configOptions ?? [], choice);
      else if (model) {
        const models = modelsIn(configOptions ?? []);
        const match = matchModel(models, model);
        if (!match) throw new Error(`${nameOf(name)} has no model "${model}". Its models: ${models.map(({ name }) => name).join(", ") || "it does not offer a choice"}`);
        live.options = (await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: configOptions!.find(({ category }) => category === "model")!.id, value: match.value })).configOptions;
      }
      const images = imagesIn(task);
      if (images.length > 0 && !connection.capabilities?.promptCapabilities?.image) this.notice(`${nameOf(name)} cannot see images.`);
      if (this.isClosing || this.stops !== stops) throw new Error("The user stopped it.");

      const { close } = connection;
      const end = async (result: string, failed = false) => {
        void this.refreshAntigravityLimits(profile);
        for (const request of requests) this.set({ requests: this.state.requests.filter((other) => other !== request) });
        await this.takeTurnSnapshot();
        live.endedAt = Date.now();
        live.outcome = isStopped ? "stopped" : failed ? "failed" : "done";
        live.parts = live.parts.map((part): Part => (part.status === "running" ? { ...part, status: isStopped ? "stopped" : "failed" } : part));
        this.finished.push({ parts: [start, ...live.parts.slice(1)], result, isStopped });
        this.set({ tasks: this.state.tasks.filter((other) => other.id !== id) });
        this.sendQueued();
        await close();
        tools.stop();
        this.delegated.delete(id);
      };
      const title = task.split("\n")[0]!;
      // Both can be the same agent with different models, so its name alone does not tell who did what.
      const start: Part = { author: "fes", kind: "background", text: `${nameOf(name)} in the background: ${title}` };
      const stop = () => {
        if (isStopped) return;
        isStopped = true;
        wake?.();
        void agent.notify(methods.agent.session.cancel, { sessionId });
        for (const [asyncTaskId, isTurn] of background) {
          if (!isTurn) void agent.request("_session/async_task/stop", { sessionId, asyncTaskId }).catch(() => {});
        }
        for (const request of requests) cancel(request);
      };
      // Keep the shared transcript visible after the task leaves the running list.
      const delegated = { id, author: name, name: title, startedAt: Date.now(), isDelegated: true, live };
      this.set({ tasks: [...this.state.tasks, delegated], delegatedTasks: [...this.state.delegatedTasks, delegated] });
      let disconnected = false;
      void connection.exited.then(() => {
        disconnected = true;
        wake?.();
      });
      const work = async () => {
        await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: withSkills(`${DELEGATED}\n\n${task}`, skills) }, ...images] });
        prompting = false;
        // It ended its turn to wait for the answer of the user.
        for (const answer of later) {
          const text = await answer;
          if (isStopped) break;
          prompting = true;
          await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] });
          prompting = false;
        }
        while (!isStopped && hadBackground && !disconnected) {
          const idle = background.size === 0 && !codexActive;
          const changed = Promise.withResolvers<boolean>();
          wake = () => changed.resolve(false);
          // The command can finish before the adapter announces its follow-up turn.
          const grace = idle ? setTimeout(() => changed.resolve(true), 5000) : undefined;
          const expired = await changed.promise;
          clearTimeout(grace);
          wake = undefined;
          if (expired) break;
        }
        if (disconnected && !isStopped) throw new Error("The agent disconnected.");
      };
      const ended = work().then(
        () => end(isStopped ? `The user stopped ${nameOf(name)}: ${title}` : `${nameOf(name)} is done: ${title}`),
        (error) => isStopped ? end(`The user stopped ${nameOf(name)}: ${title}`) : end(`${nameOf(name)} failed: ${errorText(error)}`, true),
      );
      this.delegated.set(id, { stop, ended });
      return `${nameOf(name)} works on it now, in the background. Its report comes as a message when it is done. Tell the user in one sentence and end your turn, or go on with something else that does not touch its files.`;
    } catch (error) {
      await connection?.close();
      tools.stop();
      return `Not started. ${errorText(error)}`;
    }
  }

  // Shows what the delegated agents did, and lets the opened one go on with it.
  private takeReports(): void {
    const reports = this.finished;
    this.finished = [];
    this.save();
    this.agentIsUpToDate = false;
    this.set({ parts: [...this.state.parts, ...reports.flatMap(({ parts }) => parts)] });
    const message: Part = { author: "fes", kind: "background", text: reports.map(({ result }) => result).join("\n") };
    // After a stop the user decides what comes next.
    if (this.isClosing || this.state.connection !== "open" || reports.every(({ isStopped }) => isStopped)) {
      this.addPart(message);
      this.save();
      return this.sendQueued();
    }
    this.mayDelegate = false;
    this.turn = this.runTurn(message, `${REPORTED} ${message.text}\nCheck the result, and tell the user briefly what came out of it.`).then(() => this.sendQueued());
  }

  // The command goes on, and the agent with it.
  moveToBackground() {
    if (this.state.opened.agent !== "claude") {
      const text = `${nameOf(this.state.opened.name)} cannot move a running command to the background.`;
      const last = this.state.parts.at(-1);
      if (last?.kind !== "notice" || last.text !== text) this.notice(text);
      return;
    }
    for (const { toolCallId } of this.state.parts.filter(({ status, isCommand }) => status === "running" && isCommand)) {
      void this.moveCommand(toolCallId!).catch((error) => this.showError(error));
    }
  }

  private async moveCommand(id: string) {
    // Claude Code can only do it two or three seconds after the command started, and the key is often pressed before.
    for (let attempt = 0; attempt < 10; attempt++) {
      if (!this.state.parts.some(({ toolCallId, status }) => toolCallId === id && status === "running")) return;
      const { stopped } = await this.connection!.agent.request<{ stopped: boolean }>("_session/async_task/stop", { sessionId: this.sessionId, asyncTaskId: `${RUNNING_COMMAND}${id}` });
      if (stopped) return;
      await Bun.sleep(500);
    }
    this.notice("This command cannot be moved to the background.");
  }

  dismissTask(id: string) {
    this.set({ delegatedTasks: this.state.delegatedTasks.filter((task) => task.id !== id) });
  }

  stopTask(id: string) {
    const delegated = this.delegated.get(id);
    if (delegated) return delegated.stop();
    void this.connection?.agent.request<{ stopped: boolean }>("_session/async_task/stop", { sessionId: this.sessionId, asyncTaskId: id }).then(
      ({ stopped }) => stopped || this.notice(`${nameOf(this.state.opened.name)} does not let this task be stopped on its own.`),
      (error) => this.showError(error),
    );
  }

  private receiveTask({ sessionUpdate, asyncTaskId: id, name, description, taskType, state, outputFilePath }: BackgroundTask) {
    // An agent that is being closed can still tell something.
    if (this.state.connection !== "open") return;
    if (taskType === "turn") {
      this.hadOwnTurn = this.state.turnStartedAt !== undefined;
      this.ownTurn = { id, reason: description ?? "" };
      this.sendQueued();
    } else if (sessionUpdate === "async_task_spawned") {
      // Claude names background commands by their tool description and gives them a new task ID.
      const command = this.state.parts.findLast((part) => part.isCommand && (part.toolCallId === id || (part.description && (part.description === name || part.description === description))))?.text;
      this.set({ tasks: [...this.state.tasks.filter((task) => task.id !== id), { id, author: this.state.opened.name, name: name ?? "Command", command, startedAt: Date.now(), outputFile: outputFilePath, isDelegated: false }] });
    } else if (state && state !== "running") {
      if (id === this.ownTurn?.id) {
        this.ownTurn = undefined;
        this.endOwnTurn?.();
      }
      this.set({ tasks: this.state.tasks.filter((task) => task.id !== id) });
    } else if (outputFilePath) {
      this.set({ tasks: this.state.tasks.map((task) => (task.id === id ? { ...task, outputFile: outputFilePath } : task)) });
    }
  }

  // Claude Code can resume after background work, Codex after a late answer to a question.
  private async runOwnTurn(reason: string) {
    const { opened } = this.state;
    const ended = new Promise<void>((resolve) => (this.endOwnTurn = resolve));
    this.save();
    this.stopped = false;
    this.cursor = undefined;
    this.mayDelegate = false;
    const text = reason || `${nameOf(opened.name)} goes on by itself`;
    // Codex is already running while we take the snapshot, so follow-ups can be queued immediately.
    this.set({ plan: [], asked: undefined, turnStartedAt: Date.now(), isPrompting: opened.agent === "codex", parts: [...this.state.parts, { author: "fes", kind: "background", text }] });
    const messageId = this.save();
    const saving = this.keepSaving();
    const before = await this.takeTurnSnapshot();
    db.query("INSERT INTO turns (message_id, agent, before) VALUES (?, ?, ?)").run(messageId, opened.agent, before ?? null);
    if (opened.agent === "codex") this.promptId = messageId;
    await ended;
    void this.refreshAntigravityLimits(opened);
    if (opened.agent === "codex") {
      this.set({ isPrompting: false });
      await this.steering;
    }
    this.endOwnTurn = undefined;
    this.ownTurn = undefined;
    if (this.stopped) this.notice("Stopped");
    const after = before && (await this.takeTurnSnapshot());
    clearInterval(saving);
    this.set({ turnStartedAt: undefined, parts: this.state.parts.map((part) => (part.status === "running" ? { ...part, status: this.stopped ? "stopped" : "failed" } : part)) });
    const lastId = Math.max(messageId, this.save());
    const cursor = (this.agentIsUpToDate && this.cursor) || null;
    db.query("UPDATE turns SET after = ?, session_id = ?, cursor = ?, seen_message_id = ? WHERE message_id = ?").run(after ?? null, this.sessionId, cursor, lastId, this.promptId ?? messageId);
    this.promptId = undefined;
  }

  // Opens another session, next to the one of the conversation, that can read the project but not change it.
  private async openReader(profile: Profile, choice: ModelChoice | undefined, onUpdate: (update: SessionUpdate) => void) {
    const connection = await connectAgent(
      profile,
      {
        onUpdate,
        onLimits: (pools) => this.receiveLimits(profile, pools),
        onPermission: async ({ options }) => {
          const decline = options.find(({ kind }) => kind === "reject_once");
          return { outcome: decline ? { outcome: "selected", optionId: decline.optionId } : { outcome: "cancelled" } };
        },
        onQuestion: async () => ({ action: "decline" }),
      },
      true,
    );
    try {
      const { agent, capabilities } = connection;
      const { sessionId, configOptions } = await agent.request(methods.agent.session.new, {
        cwd: this.conversation.cwd,
        mcpServers: [],
        systemPrompt: capabilities?.sessionCapabilities?.systemPrompt ? RUNNING_IN_FES : undefined,
        // In its plan mode Claude Code hands in the answer as a plan to approve, which would be declined.
        _meta: { claudeCode: { options: { disallowedTools: ["ExitPlanMode"], promptSuggestions: false } } },
      });
      const options = await applyChoice(agent, sessionId, configOptions ?? [], choice);
      const mode = options.find(({ category }) => category === "mode");
      const value = READ_ONLY_MODES[profile.agent]!;
      const changed = mode ? (await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: mode.id, value })).configOptions : [];
      if (changed.find(({ category }) => category === "mode")?.currentValue !== value) throw new Error(`${nameOf(profile.name)} has no mode that only reads, so it was not asked.`);
      return { ...connection, sessionId, options: changed };
    } catch (error) {
      await connection.close();
      throw error;
    }
  }

  // Answers a question in a second session of the agent, so it does not wait for the reply and the conversation never
  // hears of it.
  askAside(question: string, choice?: ModelChoice) {
    const { profile } = this.state;
    let messageId: string | null | undefined;
    const reader = this.openReader(profile, choice, (update) => {
      if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text" || !this.state.aside) return;
      const { answer } = this.state.aside;
      change({ answer: answer + (answer && update.messageId !== messageId ? "\n\n" : "") + update.content.text });
      messageId = update.messageId;
    });
    // The user can close it at any time, and nothing of it may show up in the next one.
    const change = (next: Partial<Aside>) => {
      if (this.aside === reader) this.set({ aside: { ...this.state.aside!, ...next } });
    };
    this.aside = reader;
    this.set({ aside: { author: profile.name, question, answer: "", startedAt: Date.now(), isAnswering: true } });
    this.answering = this.answerAside(question, reader).then(
      () => change({ isAnswering: false }),
      (error) => change({ isAnswering: false, isError: true, answer: errorText(error) }),
    );
  }

  private async answerAside(question: string, reader: NonNullable<Chat["aside"]>) {
    const { agent, sessionId, close, options } = await reader;
    try {
      if (this.aside !== reader) return;
      this.set({ aside: { ...this.state.aside!, questionOptions: options } });
      // Also what the agent has written so far of a reply that is not done.
      this.write();
      const history = db.query<Message, [number]>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY id").all(this.conversation.id);
      const { message, userHistory } = withHistory(history, `${ASKED_ASIDE}\n\n${withSkills(question, mentionedSkills(this.conversation.cwd, question))}`, (text) => this.notice(text));
      const { stopReason } = await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: message }, ...imagesIn(userHistory + "\n" + question)] });
      if (this.aside === reader && stopReason === "cancelled" && !this.state.aside?.answer) throw new Error("The agent cancelled this read-only request.");
    } finally {
      // The answer does not wait for its end, but leaving Fes does.
      const closing = close();
      this.switching = this.switching.then(() => closing);
    }
  }

  private async showCommand(command: string) {
    const compact = command === "/compact";
    const aside: Aside = { author: this.state.opened.name, question: command, answer: "", isAnswering: true, isCommand: true };
    this.stopped = false;
    this.set({ aside: compact ? undefined : aside, turnStartedAt: Date.now() });
    let answer = "";
    let messageId: string | null | undefined;
    this.commandReply = (chunk) => {
      if (chunk.content.type !== "text") return;
      answer += (answer && chunk.messageId !== messageId ? "\n\n" : "") + chunk.content.text;
      if (!compact && this.state.aside?.isCommand) this.set({ aside: { ...aside, answer } });
      messageId = chunk.messageId;
    };
    try {
      const { stopReason } = await this.connection!.agent.request(methods.agent.session.prompt, { sessionId: this.sessionId, prompt: [{ type: "text", text: command }] });
      if (!compact) return;
      if (this.stopped || stopReason === "cancelled") return this.notice("Stopped");
      this.notice(answer.trim() || (stopReason === "end_turn" ? "Conversation compacted." : `Compaction stopped: ${stopReason}`));
    } catch (error) {
      if (compact) this.showError(error);
      else if (this.state.aside?.isCommand) this.set({ aside: { ...aside, isError: true, answer: errorText(error) } });
    } finally {
      this.commandReply = undefined;
      this.set({ turnStartedAt: undefined, ...(!compact && this.state.aside?.isCommand && { aside: { ...this.state.aside, isAnswering: false } }) });
    }
  }

  moveAsideToChat() {
    const { aside } = this.state;
    if (!aside || aside.isCommand || aside.isAnswering || aside.isError || !aside.answer.trim()) return;
    this.pendingAsides.push(
      { author: "user", kind: "text", text: `/btw ${aside.question}`, questionOptions: aside.questionOptions },
      { author: aside.author, kind: "text", text: aside.answer },
    );
    this.closeAside();
  }

  closeAside() {
    if (this.state.aside?.isCommand && this.commandReply && !this.stopped) this.stop();
    void this.aside?.then(({ agent, sessionId }) => agent.notify(methods.agent.session.cancel, { sessionId })).catch(() => {});
    this.aside = undefined;
    this.set({ aside: undefined });
    if (!this.isClosing) this.sendQueued();
  }

  // Runs a command of the user, not of the agent. The agent has not seen it, so it is handed over
  // with the next message like everything else it missed.
  private async runShell(command: string) {
    if (!command) return;
    this.stopped = false;
    let part: Part = { author: "user", kind: "shell", text: command, status: "running" };
    this.set({ asked: undefined, turnStartedAt: Date.now(), parts: [...this.state.parts, part] });
    const saving = this.keepSaving();
    const show = (output: string, status: Part["status"]) => {
      const next = { ...part, text: `${command}\n${output}`.trimEnd(), status };
      this.set({ parts: this.state.parts.map((other) => (other === part ? next : other)) });
      part = next;
    };

    let output = "";
    try {
      const isWindows = process.platform === "win32";
      this.shell = Bun.spawn(
        isWindows
          ? ["powershell", "-NoProfile", "-Command", POWERSHELL.replace("COMMAND", () => command)]
          : // The outer sh joins errors and output in the order they were written, whatever the user's own shell is.
            ["sh", "-c", 'exec "$0" -c "$1" 2>&1', process.env.SHELL || "sh", command],
        {
          cwd: this.conversation.cwd,
          stdio: ["ignore", "pipe", "pipe"],
          // A group of its own, so that esc also stops what the command started, and a program that wants
          // the terminal cannot draw over Fes. On Windows it would open a window instead.
          detached: !isWindows,
          windowsHide: true,
        },
      );
      const read = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
          // Windows ends its lines with \r\n. Any other \r is a progress bar that rewrites its line, and only
          // the last state of it is worth keeping.
          // Wrongly decoded text can contain C1 control characters, and stripANSI drops everything after one.
          const text = decoder.decode(chunk, { stream: true }).replace(/[\x80-\x9f]/g, "");
          output = Bun.stripANSI(output + text).replaceAll("\r\n", "\n").replace(/^.*\r(?=[^\n])/gm, "");
          if (output.length > SHELL_OUTPUT_LIMIT) output = `…${output.slice(-SHELL_OUTPUT_LIMIT)}`;
          show(output, "running");
        }
      };
      await Promise.all([read(this.shell.stdout as ReadableStream), read(this.shell.stderr as ReadableStream)]);
      const exitCode = await this.shell.exited;
      if (this.stopped) show(`${output.trimEnd()}\n(stopped)`, "stopped");
      else show(exitCode === 0 ? output : `${output.trimEnd()}\n(exit code ${exitCode})`, exitCode === 0 ? "done" : "failed");
    } catch (error) {
      show(errorText(error), "failed");
    }

    if (this.hadOwnTurn) await this.takeTurnSnapshot();
    clearInterval(saving);
    this.shell = undefined;
    this.agentIsUpToDate = false;
    this.set({ turnStartedAt: undefined });
    this.save();
  }

  private async runTurn(message: Part, text = message.text) {
    const { profile } = this.state;
    this.save();
    this.stopped = false;
    this.agentIsUpToDate = false;
    this.set({ plan: [], asked: undefined, turnStartedAt: Date.now(), parts: [...this.state.parts, message] });
    const promptId = this.save();
    const saving = this.keepSaving();
    this.cursor = undefined;
    const before = await this.takeTurnSnapshot();
    db.query("INSERT INTO turns (message_id, agent, before) VALUES (?, ?, ?)").run(promptId, profile.agent, before ?? null);
    this.promptId = promptId;
    const userText = message.author === "user" ? message.text : "";

    try {
      try {
        // The user can stop it before it starts.
        if (!this.stopped) await this.prompt(text, promptId, userText);
      } catch (error) {
        // Codex reasoning can be encrypted for the account that wrote it, and then codex-2 can never
        // read codex's session. Our own history is enough to go on in a new one. Codex gives this reason
        // as its reply and not in the error, so that reply is dropped here.
        const output = this.state.parts.slice(this.savedParts).filter(({ kind }) => kind !== "notice");
        // Retrying after a tool could repeat an edit. Only discard a standalone adapter error.
        if (profile.agent !== "codex" || this.stopped || this.isClosing || output.length > 1) throw error;
        const reply = output[0];
        const encrypted = "The current provider can't read this thread's earlier reasoning, which another provider or account encrypted. This happens after the provider changes in a thread. Switch back to the previous provider or start a new thread.";
        if (reply) {
          if (reply.kind !== "text" || reply.author !== profile.name || reply.text.trim() !== encrypted) throw error;
        } else if (errorText(error) !== encrypted && !/\binvalid_encrypted_content\b/.test(errorText(error))) {
          throw error;
        }
        if (reply?.saved) db.query("DELETE FROM messages WHERE id = ?").run(reply.saved.id);
        this.set({ parts: this.state.parts.slice(0, this.savedParts) });
        this.notice(`${nameOf(profile.name)} cannot read the other account's session and continues from the conversation history.`);
        this.forgetSession(profile);
        await this.connection?.close();
        if (!this.isClosing && !this.stopped) await this.open(profile);
        if (!this.isClosing && !this.stopped) await this.prompt(text, promptId, userText);
      }
      // With "Send now" the message that comes next says it.
      if (this.stopped && this.state.queue[0]?.delivery !== "now") this.notice("Stopped");
    } catch (error) {
      this.fail(error);
    }

    await this.steering;
    if (this.stopped && this.promptId !== promptId) {
      // A stopped agent may not have read the last message that steered it, so it gets it again.
      this.agentIsUpToDate = false;
      // Claude Code now starts to work on that message, unseen. Ending it takes two seconds, in which it could change a
      // file, so it is stopped again first. The first time can be too early.
      for (const wait of [0, 100, 300]) {
        await Bun.sleep(wait);
        void this.connection?.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
      }
      if (!this.isClosing) this.start(profile);
    }
    const after = before && (await this.takeTurnSnapshot());
    clearInterval(saving);
    // Marks the end of the work, and so the last message.
    const seconds = Math.floor((Date.now() - this.state.turnStartedAt!) / 1000);
    if (seconds >= 1 && !this.stopped && this.state.parts.at(-1)?.kind === "text") {
      this.notice(`✻ Worked for ${seconds < 60 ? "" : `${Math.floor(seconds / 60)}m `}${seconds % 60}s · done ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
    }
    this.set({
      turnStartedAt: undefined,
      parts: this.state.parts.map((part) => (part.status === "running" ? { ...part, status: this.stopped ? "stopped" : "failed" } : part)),
    });
    const lastId = this.save(promptId);
    db.query("UPDATE turns SET after = ? WHERE message_id = ?").run(after ?? null, this.promptId);
    if (this.agentIsUpToDate && this.cursor) {
      db.query("UPDATE turns SET session_id = ?, cursor = ?, seen_message_id = ? WHERE message_id = ?").run(this.sessionId, this.cursor, lastId, this.promptId);
    }
    this.promptId = undefined;
    void this.refreshAntigravityLimits(profile);
  }

  private async prompt(text: string, promptId: number, userText: string) {
    const { profile } = this.state;
    db.query("INSERT OR IGNORE INTO agent_sessions VALUES (?, ?, ?, 0)").run(this.conversation.id, profile.agent, this.sessionId);

    // A stale session marker must not replay turns already confirmed by this session.
    const { seen } = db.query<{ seen: number }, [number, string, string]>(`
      SELECT max(seen_message_id, coalesce((
        SELECT t.seen_message_id FROM turns t JOIN messages m ON m.id = t.message_id
        WHERE m.conversation_id = ?1 AND t.agent = ?2 AND t.session_id = ?3 AND t.cursor IS NOT NULL
        ORDER BY t.message_id DESC LIMIT 1
      ), 0)) AS seen
      FROM agent_sessions WHERE conversation_id = ?1 AND agent = ?2
    `).get(this.conversation.id, profile.agent, this.sessionId)!;
    const unseen = db
      .query<Message, [number, number, number]>("SELECT * FROM messages WHERE conversation_id = ? AND id > ? AND id < ? ORDER BY id")
      .all(this.conversation.id, seen, promptId);
    // Agents only recognize a command at the very start of a message, so the history waits for the next one.
    const handsOver = unseen.length > 0 && !SLASH_COMMAND.test(text);
    if (handsOver && !text.startsWith(REPORTED) && unseen.some(({ kind }) => kind === "text" || kind === "tool")) this.notice(`${nameOf(profile.name)} caught up on the conversation`);
    const { message, userHistory } = withHistory(handsOver ? unseen : [], text, (warning) => this.notice(warning));
    const images = imagesIn(userHistory + "\n" + userText);
    if (images.length > 0 && !this.connection!.capabilities?.promptCapabilities?.image) this.notice(`${nameOf(profile.name)} cannot see images.`);

    const reply = this.connection!.agent.request(methods.agent.session.prompt, {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text: message }, ...images],
    });
    this.set({ isPrompting: true });
    const { stopReason } = await reply.finally(() => this.set({ isPrompting: false }));
    // A partial reply can be saved even if the agent discarded the interrupted handoff.
    this.agentIsUpToDate = unseen.length === 0 || (handsOver && stopReason !== "cancelled" && !this.stopped);
    if (stopReason === "max_tokens" || stopReason === "max_turn_requests") this.notice("The agent reached its limit for one reply.");
    if (stopReason === "refusal") this.notice("The agent declined to continue.");
  }

  sendNow(index: number) {
    const { queue } = this.state;
    const entry = queue[index];
    if (!entry || !this.canSendNow(entry.text)) return;
    // Steering alone cannot interrupt a long-running tool. Wait for cancellation before starting a new prompt.
    this.set({ queue: [{ text: entry.text, delivery: "now" }, ...queue.toSpliced(index, 1)] });
    this.stop();
  }

  removeQueued(index: number) {
    const { queue } = this.state;
    this.set({ queue: queue.toSpliced(index, 1) });
  }

  recallQueued(draft: string) {
    const { queue } = this.state;
    // Editing across a slash boundary would turn later messages into arguments.
    const command = queue.findLastIndex(({ text }) => SLASH_COMMAND.test(text));
    if (command === queue.length - 1 && command >= 0) {
      if (draft) return;
      this.removeQueued(command);
      return queue[command];
    }
    // A shell command must never absorb the draft or another message as shell input.
    const recall = ({ text }: { text: string }) => !text.startsWith("!") || (!draft && queue.length === 1);
    const messages = queue.slice(command + 1).filter(recall);
    if (!messages.length) return;
    this.set({ queue: queue.filter((entry, index) => index <= command || !recall(entry)) });
    return { text: [...messages.map(({ text }) => text), draft].filter(Boolean).join("\n"), agentCommand: false };
  }

  stop() {
    // A delegated task goes on, so its question stays.
    const requests = this.state.requests.filter((request) => !isOfTask(request));
    // The question about a skill can outlast the turn.
    if (!this.state.turnStartedAt) return requests.forEach(cancel);
    this.stopped = true;
    this.stops++;
    if (this.shell) return killTree(this.shell);
    // While it still opens, it stops by itself before it gets the question.
    if (this.state.asked) return void this.asking?.agent.notify(methods.agent.session.cancel, { sessionId: this.asking.sessionId });
    void this.connection?.agent.notify(methods.agent.session.cancel, { sessionId: this.sessionId });
    // Claude Code tells when a turn that it started by itself has ended. If not, the user must still get on.
    if (this.endOwnTurn) setTimeout(this.endOwnTurn, 5000);
    requests.forEach(cancel);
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

  // What taking back the changes since this message would do. Undefined where Fes has no snapshots.
  previewUndo(message: Part) {
    const turns = this.turnsSince(message);
    return turns.length === 0 ? undefined : undoTurns(this.conversation.cwd, this.conversation.id, turns, true).catch(() => undefined);
  }

  // For the start and the end of a turn. What a delegated agent changes between two turns belongs to the earlier one, so
  // that turns never overlap and going back takes back exactly what changed since a message, whoever changed it.
  private async takeTurnSnapshot() {
    const now = await takeSnapshot(this.conversation.cwd, this.conversation.id);
    if (now && (this.delegated.size > 0 || this.hadOwnTurn)) {
      db.query(
        `UPDATE turns SET after = ? WHERE after IS NOT NULL AND message_id =
         (SELECT MAX(t.message_id) FROM turns t JOIN messages m ON m.id = t.message_id WHERE m.conversation_id = ?)`,
      ).run(now, this.conversation.id);
    }
    this.hadOwnTurn = false;
    return now;
  }

  private turnsSince(message: Part) {
    return db
      .query<{ before: string; after: string }, [number, number]>(
        `SELECT t.before, t.after FROM turns t JOIN messages m ON m.id = t.message_id
         WHERE m.conversation_id = ? AND m.id >= ? AND t.before IS NOT NULL AND t.after IS NOT NULL ORDER BY m.id DESC`,
      )
      .all(this.conversation.id, message.saved!.id);
  }

  // A reply has no copy when Fes was closed in the middle of it, or when it is older than this feature.
  hasEverySnapshotSince(message: Part) {
    const missing = db.query(
      `SELECT 1 FROM messages m LEFT JOIN turns t ON t.message_id = m.id
       WHERE m.conversation_id = ? AND m.id >= ? AND m.author = 'user' AND m.kind = 'text' AND t.after IS NULL`,
    );
    return !missing.get(this.conversation.id, message.saved!.id);
  }

  // What the user took back and can bring back, the newest last.
  get undos(): Undo[] {
    return JSON.parse(db.query<{ undos: string | null }, [number]>("SELECT undos FROM conversations WHERE id = ?").get(this.conversation.id)?.undos ?? "[]");
  }

  private set undos(undos: Undo[]) {
    db.query("UPDATE conversations SET undos = ? WHERE id = ?").run(JSON.stringify(undos), this.conversation.id);
  }

  // Asked again when the user has chosen, because a turn can start by itself meanwhile.
  canGoBack() {
    const { turnStartedAt, queue, tasks } = this.state;
    // A delegated task would go on to change the files that are taken back.
    const reason = turnStartedAt || queue.length > 0 ? "Stop the reply with esc" : tasks.some(({ isDelegated }) => isDelegated) ? "Stop the delegated tasks with /tasks" : undefined;
    if (reason) this.notice(`${reason} before going back.`);
    return !reason;
  }

  // Goes back to before a message. False when nothing happened.
  async rewind(message: Part, { code, conversation }: { code: boolean; conversation: boolean }) {
    if (!this.canGoBack()) return false;
    if (code) {
      // An agent that keeps the conversation still knows its changes, so it has to hear that they are gone.
      const undo = await this.undo(this.turnsSince(message), "Took back", !conversation);
      if (!undo) return false;
      if (undo.undone.length > 0) this.undos = [...this.undos, undo];
    }
    if (!conversation) {
      this.sendQueued();
      return true;
    }

    const messageId = message.saved!.id;
    const index = this.state.parts.findIndex(({ saved }) => saved?.id === messageId);
    db.transaction(() => {
      for (const { agent, seen_message_id } of db.query<AgentSession, [number]>("SELECT * FROM agent_sessions WHERE conversation_id = ?").all(this.conversation.id)) {
        const turns = db.query<Turn, [number, string]>(
          "SELECT t.* FROM turns t JOIN messages m ON m.id = t.message_id WHERE m.conversation_id = ? AND t.agent = ? ORDER BY t.message_id DESC",
        ).all(this.conversation.id, agent);
        if (seen_message_id < messageId && !turns.some(({ message_id }) => message_id >= messageId)) continue;
        // The agent keeps what it read and did until then. Without such a point it starts again from the messages.
        const last = turns.find(({ message_id, cursor }) => message_id < messageId && cursor);
        if (last) {
          db.query("UPDATE agent_sessions SET session_id = ?, seen_message_id = ? WHERE conversation_id = ? AND agent = ?").run(last.session_id, last.seen_message_id, this.conversation.id, agent);
          db.query("INSERT OR REPLACE INTO session_cuts VALUES (?, ?, ?)").run(this.conversation.id, agent, last.cursor);
        } else db.query("DELETE FROM agent_sessions WHERE conversation_id = ? AND agent = ?").run(this.conversation.id, agent);
      }
      db.query("DELETE FROM messages WHERE conversation_id = ? AND id >= ?").run(this.conversation.id, messageId);
    })();
    // What Fes said about taking back the code belongs to now and not to the part that is gone.
    const notices = code ? this.state.parts.slice(-1) : [];
    this.savedParts = index;
    this.set({ parts: [...this.state.parts.slice(0, index), ...notices] });
    this.start(this.state.profile);
    return true;
  }

  async bringBack() {
    if (!this.canGoBack()) return;
    const { undos } = this;
    const undo = await this.undo(undos.slice(-1), "Brought back", true);
    // What could not be brought back can still be once the user has changed those files.
    if (undo?.kept.length === 0) this.undos = undos.slice(0, -1);
    this.sendQueued();
  }

  private async undo(turns: { before: string; after: string }[], action: "Took back" | "Brought back", tellAgents: boolean) {
    // Messages wait until it is done.
    this.set({ turnStartedAt: Date.now() });
    const undo = await undoTurns(this.conversation.cwd, this.conversation.id, turns, false).catch(() => undefined);
    this.set({ turnStartedAt: undefined });
    if (!undo) {
      this.notice("Fes could not change the files. Everything is as it was.");
      return undefined;
    }
    const changed = undo.undone.length > 0 ? `${action} the changes to ${nameFiles(undo.undone)}` : `${action} nothing, the files are already like that`;
    const text = [changed, undo.kept.length > 0 && `Left as it is, because the same lines changed again: ${nameFiles(undo.kept)}`].filter(Boolean).join("\n");
    if (!tellAgents || undo.undone.length === 0) this.notice(text);
    else {
      this.agentIsUpToDate = false;
      this.addPart({ author: "fes", kind: "undo", text });
      db.query("INSERT INTO turns (message_id, before, after) VALUES (?, ?, ?)").run(this.save(), undo.before, undo.after);
    }
    return undo;
  }

  async close() {
    this.isClosing = true;
    for (const check of this.antigravityChecks.values()) check.abort();
    this.lastSwitch++;
    this.set({ queue: [] });
    this.stop();
    this.closeAside();
    const delegated = [...this.delegated.values()];
    for (const { stop } of delegated) stop();
    await Promise.race([Promise.all([this.turn, this.answering, ...delegated.map(({ ended }) => ended)]), Bun.sleep(3000)]);
    await this.switching;
    await this.connection?.close();
    this.tools.stop();
    if (this.finished.length > 0) this.takeReports();
    this.save();
  }

  private ask(request: AgentRequest) {
    const answer = (response: never) => {
      this.set({ requests: this.state.requests.filter((other) => other !== pending) });
      request.answer(response);
    };
    const pending = { ...request, answer } as AgentRequest;
    this.set({ requests: [...this.state.requests, pending] });
    return pending;
  }

  async refreshAntigravityLimits(afterTurn?: Profile) {
    if (this.isClosing || (afterTurn && afterTurn.agent !== "antigravity")) return;
    await Promise.all(listProfiles().map(async (profile) => {
      if (profile.agent !== "antigravity" || (afterTurn && profile.name !== afterTurn.name)) return;
      const now = Date.now();
      if (!afterTurn && now - (antigravityCheckedAt.get(profile.name) ?? -Infinity) < 60_000) return;
      antigravityCheckedAt.set(profile.name, now);
      // A reading started before the turn ended may miss that turn's usage.
      this.antigravityChecks.get(profile.name)?.abort();
      const check = new AbortController();
      this.antigravityChecks.set(profile.name, check);
      try {
        const windows = await antigravityLimits(profile, check.signal);
        if (windows && !check.signal.aborted && listProfiles().some(({ name }) => name === profile.name)) this.storeLimits(profile, windows);
      } finally {
        if (this.antigravityChecks.get(profile.name) === check) this.antigravityChecks.delete(profile.name);
      }
    }));
  }

  private receiveLimits(profile: Profile, pools: QuotaPool[]) {
    const windows = pools.flatMap((pool, index) =>
      pool.meters.flatMap(({ usedPercent, window, resetsAt }) => {
        if (usedPercent == null) return [];
        // PT5H and P7D are durations; 5h and 7d is how people write them.
        const time = window?.replace(/^PT?/, "").toLowerCase();
        // The first pool is the plan. The others have a name, such as "Fable weekly".
        const name = index === 0 ? time : pool.meters.length > 1 ? `${pool.label} ${time}` : pool.label;
        return [{ name: name ?? "limit", isPlan: index === 0, usedPercent, resetsAt: resetsAt ?? undefined }];
      }),
    );
    if (windows.length === 0) return;
    this.storeLimits(profile, windows);
  }

  private storeLimits(profile: Profile, windows: LimitWindow[]) {
    const limits = { windows, updatedAt: Date.now() };
    saveLimits(profile.name, limits);
    const { aside } = this.state;
    this.set({
      limits: { ...this.state.limits, [profile.name]: limits },
      ...(aside?.isCommand && aside.question === "/limits" && { aside: { ...aside, answer: limitsOverview() } }),
    });
  }

  private countTokens(message: ClaudeMessage) {
    if (message.type === "system") return this.set({ outputTokens: this.state.outputTokens + message.estimated_tokens_delta });
    // A subagent has its own messages, which would mix with this one.
    if (message.parent_tool_use_id) return;
    if (message.event.type === "message_start") this.tokensBefore = this.state.outputTokens;
    // The real count of the message, in place of the estimate while it was thinking.
    else if (message.event.type === "message_delta" && message.event.usage) this.set({ outputTokens: this.tokensBefore + message.event.usage.output_tokens });
  }

  private receive(update: SessionUpdate, author = this.state.opened.name) {
    // A panel owns the entire reply, including tool events received while cancellation is pending.
    if (this.commandReply && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "plan")) return;
    switch (update.sessionUpdate) {
      case "session_info_update": {
        // A late form answer can start a Codex turn outside session/prompt. ACP v1 only reports it in threadStatus.
        if (this.state.opened.agent !== "codex" || this.state.connection !== "open" || this.isClosing) return;
        const status = codexThreadStatus(update);
        if (status === "active" && this.state.turnStartedAt === undefined) {
          this.ownTurn = { id: this.sessionId, reason: "" };
          this.sendQueued();
        } else if (status && status !== "active" && this.ownTurn?.id === this.sessionId) {
          this.endOwnTurn?.();
        }
        return;
      }
      case "agent_thought_chunk": {
        // Thoughts arrive word by word, and only the first one and a new heading change what is shown.
        this.thoughts = `${this.state.isThinking ? this.thoughts : ""}${update.content.type === "text" ? update.content.text : ""}`;
        const thought = [...this.thoughts.matchAll(/^\*\*(.+?)\*\*/gm)].at(-1)?.[1];
        if (!this.state.isThinking || thought !== this.state.thought) this.set({ isThinking: true, thought });
        return;
      }
      case "agent_message_chunk":
        // Keep draining a cancelled command until ACP acknowledges it, even after Esc.
        if (this.commandReply) return this.commandReply(update);
        return this.set({ isThinking: false, parts: withReply(this.state.parts, update, author, this.conversation.cwd, this.savedParts) });
      case "tool_call":
      case "tool_call_update": {
        // The agent reports a tool that the user stopped as failed.
        const parts = withTool(this.state.parts, update, author, this.conversation.cwd).map((part) =>
          this.stopped && update.status === "failed" && part.toolCallId === update.toolCallId ? { ...part, status: "stopped" as const } : part,
        );
        this.set({ isThinking: false, parts });
        // ACP cannot retract an accepted prompt. Keep it editable until the last parallel tool finishes.
        if (update.status !== "completed" && update.status !== "failed") return;
        const { queue } = this.state;
        const pending = queue.filter(({ delivery }) => delivery === "steer");
        if (!pending.length || !this.promptId || !this.state.isPrompting || this.stopped || parts.some((part) => part.status === "running")) return;
        this.set({ queue: queue.filter(({ delivery }) => delivery !== "steer") });
        const text = pending.map((entry) => entry.text).join("\n\n");
        this.steering = this.steering.then(() => this.steer(text));
        return;
      }
      case "plan":
        return this.set({ plan: update.entries });
      case "config_option_update":
        return this.set({ options: update.configOptions });
      case "available_commands_update":
        return this.set({ commands: update.availableCommands });
      case "usage_update":
        return this.set({ usage: update });
      case "token_usage":
        // One for every call of the model, and its thoughts are part of the output.
        return this.set({ outputTokens: this.state.outputTokens + (update.usage.outputTokens ?? 0) });
      case "cursor_update":
        // The adapters also announce the point before a message; cutting there would drop the reply to it.
        if (update.cursorId.startsWith("after:")) this.cursor = update.cursorId;
        return;
    }
  }

  private addPart(part: Part) {
    this.set({ parts: [...this.state.parts, part] });
  }

  notice(text: string) {
    this.addPart({ author: "fes", kind: "notice", text });
  }

  private showError(error: unknown) {
    const text = errorText(error);
    const last = this.state.parts.at(-1)?.text.trim();
    // Agents also write an API error as their reply, so do not show the same line twice.
    if (!last || !text.includes(last)) this.addPart({ author: "fes", kind: "error", text });
  }

  private fail(error: unknown) {
    const { opened: profile } = this.state;
    const login = loginCommand(profile.agent);
    this.showError(error);
    if (LOGGED_OUT.test(errorText(error))) this.notice(`Log in with ${login ? `\`${login}\` in another terminal` : "/login"}, then send your message again.`);

    // The next message starts a fresh process, which also covers an agent that crashed.
    const broken = this.connection;
    this.connection = undefined;
    this.ownTurn = undefined;
    // A delegated task goes on, so its question stays.
    this.set({ connection: "failed", requests: this.state.requests.filter(isOfTask), options: [], commands: [], tasks: this.state.tasks.filter(({ isDelegated }) => isDelegated) });
    this.switching = this.switching.then(() => broken?.close());

    if ((error as { code?: number }).code === QUOTA_EXCEEDED && listProfiles().length > 1) {
      const answer = (next: Profile | undefined) => {
        if (!next) return;
        this.set({ queue: [{ text: `${nameOf(profile.name)} reached its usage limit. Continue my last request from where it stopped.`, delivery: "next" }, ...this.state.queue] });
        this.use(next);
      };
      this.ask({ id: ++this.lastRequestId, kind: "limit", profile, resetsAt: (error as { data?: { resetsAt?: string } }).data?.resetsAt, answer });
    }
  }

  private storedSession({ agent }: Profile) {
    return db
      .query<AgentSession, [number, string]>("SELECT * FROM agent_sessions WHERE conversation_id = ? AND agent = ?")
      .get(this.conversation.id, agent);
  }

  private forgetSession({ agent }: Profile) {
    db.query("DELETE FROM agent_sessions WHERE conversation_id = ? AND agent = ?").run(this.conversation.id, agent);
  }

  // Closing the terminal ends Fes without a warning, so what is on screen is saved while it is still growing.
  private keepSaving() {
    this.write();
    return setInterval(() => this.write(), 1000);
  }

  // Writes the parts of this turn that are new or have changed and returns the id of the last message.
  private write() {
    const insert = db.query<{ id: number }, [number, string, string, string, number]>(
      "INSERT INTO messages (conversation_id, author, kind, text, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id",
    );
    let lastId = 0;
    db.transaction(() => {
      for (const part of this.state.parts.slice(this.savedParts)) {
        if (part.kind === "notice" || part.kind === "error") continue;
        const text = part.text.trim();
        if (!part.saved) part.saved = { id: insert.get(this.conversation.id, part.author, part.kind, text, Date.now())!.id, text };
        else if (part.saved.text !== text) {
          db.query("UPDATE messages SET text = ? WHERE id = ?").run(text, part.saved.id);
          part.saved.text = text;
        }
        lastId = part.saved.id;
        if (part.images !== part.saved.images) {
          db.query("DELETE FROM message_images WHERE message_id = ?").run(lastId);
          for (const source of part.images ?? []) db.query("INSERT INTO message_images VALUES (?, ?)").run(lastId, source);
          part.saved.images = part.images;
        }
      }
    })();
    return lastId;
  }

  // The turn is over: what comes next is a new message.
  private save(promptId = 0) {
    // A successful empty reply still consumed its prompt, even without a cursor.
    const lastId = Math.max(promptId, this.write());
    this.savedParts = this.state.parts.length;

    // After an error the agent may not have stored the turn, so it stays unseen and is handed over
    // again: repeating it is better than losing it.
    if (this.agentIsUpToDate && lastId > 0) {
      db.query("UPDATE agent_sessions SET seen_message_id = ? WHERE conversation_id = ? AND agent = ?").run(lastId, this.conversation.id, this.state.opened.agent);
    }
    return lastId;
  }
}

// Adds the next piece of a reply. A saved part is a finished reply; output that arrives after the turn starts a new one.
function withReply(parts: Part[], { content, messageId }: ContentChunk, author: string, cwd: string, savedParts = 0): Part[] {
  if (content.type !== "text") {
    const source = imageSource(content, cwd);
    return source ? [...parts, { author, kind: "text", text: "", images: [source] }] : parts;
  }
  // A notice of Fes can appear in the middle of a reply and must not split it. The same goes for a message of
  // the user that steers the agent, which first finishes its sentence.
  const before = parts.findLastIndex(({ author, kind }) => kind !== "notice" && author !== "user");
  const index = messageId && parts[before]?.messageId === messageId ? before : parts.findLastIndex(({ kind }) => kind !== "notice");
  const last = parts[index];
  if (last?.kind === "text" && last.author === author && last.messageId === (messageId ?? undefined) && index >= savedParts) {
    return parts.with(index, { ...last, text: last.text + content.text });
  }
  return content.text.trim() ? [...parts, { author, kind: "text", text: content.text, messageId: messageId ?? undefined }] : parts;
}

function codexThreadStatus(update: Extract<SessionUpdate, { sessionUpdate: "session_info_update" }>) {
  return (update._meta?.codex as { threadStatus?: { type?: string } } | undefined)?.threadStatus?.type;
}

function withTool(parts: Part[], update: ToolCall | ToolCallUpdate, author: string, cwd: string): Part[] {
  const known = parts.findLast((part) => part.toolCallId === update.toolCallId);
  const input = update.rawInput as { description?: unknown; timeout?: unknown } | null | undefined;
  // An update carries only what changed since the last one.
  const part: Part = {
    author,
    kind: "tool",
    toolCallId: update.toolCallId,
    text: update.title ?? known?.text ?? "Tool",
    status:
      update.status === "completed" ? "done" : update.status === "failed" ? "failed" : update.status ? "running" : (known?.status ?? "running"),
    isCommand: update.kind ? update.kind === "execute" : known?.isCommand,
    startedAt: known?.startedAt ?? Date.now(),
    description: typeof input?.description === "string" ? input.description : known?.description,
    timeout: typeof input?.timeout === "number" ? input.timeout : known?.timeout,
    changes: known?.changes,
    output: known?.output,
    images: known?.images,
    saved: known?.saved,
  };
  // Codex reports view_image through locations and a generated file without bytes through savedPath.
  const images = new Set<string | Uint8Array>();
  for (const item of update.content ?? []) {
    if (item.type !== "content") continue;
    const source = imageSource(item.content, cwd);
    if (source) images.add(source);
  }
  if (!images.size) {
    const output = update.rawOutput as { savedPath?: unknown; path?: unknown } | null;
    for (const path of [output?.savedPath, output?.path, ...(update.locations ?? []).map(({ path }) => path)]) {
      const source = previewPath(path, cwd);
      if (source) images.add(source);
    }
  }
  // The turn does not wait for a command that Codex leaves running, and its end must not mark it as failed.
  const air = (update._meta?.jetbrains as { air?: { asyncTasks?: { backgrounded?: boolean } } } | undefined)?.air;
  if (air?.asyncTasks?.backgrounded && part.status === "running") part.status = "done";
  // Codex sends the output of a command while it runs, and not again at the end.
  const live = (update._meta?.terminal_output_delta as { data?: unknown } | undefined)?.data;
  if (typeof live === "string") part.output = Bun.stripANSI(`${part.output ?? ""}${live}`).replaceAll("\r\n", "\n").slice(-SHELL_OUTPUT_LIMIT);
  if (update.content) {
    const changes = update.content.flatMap((item) =>
      item.type === "diff" ? [{ path: item.path, oldText: item.oldText ?? "", newText: item.newText }] : [],
    );
    const output = update.content
      .flatMap((item) => (item.type === "content" && item.content.type === "text" ? [item.content.text] : []))
      .join("\n");
    if (changes.length > 0) part.changes = changes;
    if (output) part.output = output;
    if (!images.size && output) {
      for (const path of linkedImages(output, cwd)) images.add(path);
      if (/screenshot/i.test(part.text)) {
        const path = previewPath(output.trim().replace(/^.*?saved to:?\s+/i, ""), cwd);
        if (path) images.add(path);
      }
    }
  }
  if (images.size) part.images = [...images];
  if (part.status === "failed") part.images = undefined;
  return known ? parts.map((other) => (other === known ? part : other)) : [...parts, part];
}

// Whether the agent asks for a tool of Fes. Antigravity calls all of them through one of its own.
const isOfTask = (request: AgentRequest) => "task" in request && request.task !== undefined;

// With its background tasks switched on, the Claude adapter leaves out what it already sent with the tool: the diff or
// the plan, which the user has to see before allowing it. Read each time it is drawn, because it can come after the request.
function contentOf({ toolCall }: RequestPermissionRequest, parts: Part[]): ToolCallContent[] {
  if (toolCall.content?.length) return toolCall.content;
  const tool = parts.findLast(({ toolCallId }) => toolCallId === toolCall.toolCallId);
  const changes = (tool?.changes ?? []).map((change) => ({ type: "diff" as const, ...change }));
  return tool?.output ? [...changes, { type: "content", content: { type: "text", text: tool.output } }] : changes;
}

function cancel(request: AgentRequest) {
  if (request.kind === "permission") request.answer({ outcome: { outcome: "cancelled" } });
  else if (request.kind === "question") request.answer({ action: "cancel" });
}
