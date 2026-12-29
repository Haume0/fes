// The limits of an account are in the unstable part of the protocol; both adapters are pinned with it.
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable";
import type {
  AnyMessage,
  CreateElicitationRequest,
  CreateElicitationResponse,
  McpServer,
  QuotaPool,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import packageJson from "../package.json";
import type { LimitWindow, Profile } from "./db.ts";

export const FES_HOME = process.env.FES_HOME ?? join(homedir(), ".fes");

const ADAPTERS = { claude: "@agentclientprotocol/claude-agent-acp", codex: "@agentclientprotocol/codex-acp" } as const;
const adapterHome = (agent: keyof typeof ADAPTERS) => join(FES_HOME, "adapters", `${agent}-${packageJson.devDependencies[ADAPTERS[agent]]}`);

export function adapterFile(agent: keyof typeof ADAPTERS) {
  const file = join("node_modules", ADAPTERS[agent], "dist/index.js");
  // A clone of the repository has the adapters among its own packages.
  const own = join(import.meta.dir, "..", file);
  return existsSync(own) ? own : join(adapterHome(agent), file);
}

// Claude Code and Codex speak ACP through an adapter that runs the installed CLI; the others speak it themselves.
// Those have no login inside Fes, so the user gets the command for it (see loginCommand).
export const AGENTS: Record<Profile["agent"], { title: string; program: string; login?: string; install: { unix: string; windows: string } }> = {
  claude: {
    title: "Claude Code",
    program: "claude",
    install: { unix: "curl -fsSL https://claude.ai/install.sh | bash", windows: "irm https://claude.ai/install.ps1 | iex" },
  },
  codex: {
    title: "Codex",
    program: "codex",
    install: { unix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", windows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' },
  },
  opencode: {
    title: "OpenCode",
    program: "opencode",
    login: "auth login",
    // It has no install script for Windows.
    install: { unix: "curl -fsSL https://opencode.ai/v2/install | bash", windows: "npm install -g @opencode/cli" },
  },
  antigravity: {
    title: "Antigravity CLI",
    program: "agy",
    login: "acp --login",
    install: { unix: "curl -fsSL https://antigravity.google/cli/install.sh | bash", windows: "irm https://antigravity.google/cli/install.ps1 | iex" },
  },
};

export const installCommand = (agent: Profile["agent"]) => AGENTS[agent].install[process.platform === "win32" ? "windows" : "unix"];

// Where the user said an agent is. Not in the database, which already needs the agents when it opens.
const PATHS_FILE = join(FES_HOME, "paths.json");
export const customPaths = (): Partial<Record<Profile["agent"], string>> => (existsSync(PATHS_FILE) ? JSON.parse(readFileSync(PATHS_FILE, "utf8")) : {});

// An agent that is no longer at its own path can still be on the PATH.
export const findProgram = (agent: Profile["agent"]) => Bun.which(customPaths()[agent] ?? "") ?? Bun.which(AGENTS[agent].program);

// Takes what a file manager or a terminal gives, with quotes, "~" or escaped spaces.
export function typedPath(input: string, base = process.cwd()) {
  const typed = input.trim().replace(/^(["'])(.*)\1$/, "$2").replace(/^~(?=$|[/\\])/, homedir());
  return resolve(base, process.platform === "win32" ? typed : typed.replace(/\\(.)/g, "$1"));
}

// Takes the program or its folder. "default" goes back to the PATH. Changes nothing and returns null when there is no such program.
export function setPath(agent: Profile["agent"], input: string) {
  const paths = customPaths();
  if (input.trim() === "default") {
    delete paths[agent];
  } else {
    const path = typedPath(input);
    const program = statSync(path, { throwIfNoEntry: false })?.isDirectory() ? Bun.which(AGENTS[agent].program, { PATH: path }) : Bun.which(path);
    if (!program) return null;
    paths[agent] = program;
  }
  writeFileSync(PATHS_FILE, JSON.stringify(paths, null, 2));
  return findProgram(agent);
}

export function loginCommand(agent: Profile["agent"]) {
  const { program, login } = AGENTS[agent];
  if (!login) return undefined;
  const path = findProgram(agent);
  if (!path || path === Bun.which(program)) return `${program} ${login}`;
  // PowerShell only runs a quoted path after "&".
  return `${process.platform === "win32" ? "& " : ""}"${path}" ${login}`;
}

// Claude Code can move a running command to the background, but its adapter does not pass that on. So the request that
// stops a background task also does this, for the id of a tool call after this. An adapter without these parts still starts.
export const RUNNING_COMMAND = "fes-running-command:";
const ADD_BACKGROUND = `
const { ClaudeAcpAgent } = await import(new URL("v1/acp-agent.js", adapter)).catch(() => ({}));
const stop = ClaudeAcpAgent?.prototype.stopAsyncTask;
if (stop) ClaudeAcpAgent.prototype.stopAsyncTask = async function (params) {
  if (!params.asyncTaskId.startsWith("${RUNNING_COMMAND}")) return stop.call(this, params);
  return { stopped: await this.sessions[params.sessionId].query.backgroundTasks(params.asyncTaskId.slice(${RUNNING_COMMAND.length})) };
};`;

function agentCommand(agent: Profile["agent"]) {
  if (agent === "opencode" || agent === "antigravity") return [findProgram(agent) ?? AGENTS[agent].program, "acp"];
  // In the executable of Fes, execPath is Fes itself, and BUN_BE_BUN (see profileEnv) makes it the Bun inside it. The
  // adapter must not pass that on: Claude Code is such an executable too, and would also be just Bun.
  return [process.execPath, "-e", `delete process.env.BUN_BE_BUN; const adapter = Bun.pathToFileURL(process.argv[1]); ${agent === "claude" ? ADD_BACKGROUND : ""} await import(adapter)`, "--", adapterFile(agent)];
}

// The adapters are not dependencies of the package: each brings its own copy of the agent as an optional package, over
// 700 MB that Fes never runs, and only the one who installs can leave those out.
export async function installAdapter(agent: keyof typeof ADAPTERS, onDownload: (text: string) => void, signal?: AbortSignal) {
  if (existsSync(adapterFile(agent))) return;
  onDownload(`Setting up ${agent} for the first time…`);
  mkdirSync(join(FES_HOME, "adapters"), { recursive: true });
  // Moved into place when it is complete, so that an interrupted download starts over the next time.
  const download = mkdtempSync(join(FES_HOME, "adapters", "download-"));
  try {
    // Without a package.json here, bun would add the adapter to a project in a folder above.
    writeFileSync(join(download, "package.json"), "{}");
    const name = `${ADAPTERS[agent]}@${packageJson.devDependencies[ADAPTERS[agent]]}`;
    const bun = Bun.spawn([process.execPath, "add", "--omit=optional", name], { cwd: download, env: { ...process.env, BUN_BE_BUN: "1" }, stdout: "ignore", stderr: "pipe", signal });
    const output = await new Response(bun.stderr).text();
    if ((await bun.exited) !== 0) throw new Error(`The adapter for ${agent} could not be downloaded:\n${output.trim()}`);
    // Another Fes that started at the same moment can be first.
    if (!existsSync(adapterHome(agent))) renameSync(download, adapterHome(agent));
  } finally {
    rmSync(download, { recursive: true, force: true });
  }
}

// Agents whose login lives in a folder of its own, which is what makes a second account possible.
export const ACCOUNTS = {
  claude: {
    login: ["--cli", "auth", "login"],
    homeVariable: "CLAUDE_CONFIG_DIR",
    installedHome: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    sessions: ["projects"],
    settings: ["CLAUDE.md", "settings.json", "rules", "skills", "commands", "agents", "agent-memory", "output-styles", "plugins"],
  },
  codex: {
    login: ["cli", "login"],
    homeVariable: "CODEX_HOME",
    installedHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
    sessions: ["sessions", "thread-writer-locks"],
    settings: ["AGENTS.md", "AGENTS.override.md", "config.toml", "hooks.json", "rules", "skills", "prompts", "agents", "plugins"],
  },
};
// The installed agent itself, or an extra account of it.
export type Account = { name: string; agent: keyof typeof ACCOUNTS };

// A key wins over the account's own login, so an extra account would silently run on (and bill) the first one.
const KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"];

const accountHome = (name: string) => join(FES_HOME, "profiles", name);

function profileEnv({ name, agent }: Profile) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    CLAUDE_CODE_EXECUTABLE: findProgram("claude") ?? undefined,
    CODEX_PATH: findProgram("codex") ?? undefined,
    BUN_BE_BUN: agent === "claude" || agent === "codex" ? "1" : undefined,
    // With the background tasks on (see clientCapabilities), codex-acp also asks the model for a next message after
    // every turn. Fes does not show it, and it would use the limits of the account.
    CODEX_ACP_PROMPT_SUGGESTIONS: "false",
  };
  // A profile named just like its agent is the installed agent with its own login. Its home variable stays
  // as it is: setting it, even to the default path, makes Claude Code look for another login.
  if (name === agent || agent === "opencode" || agent === "antigravity") return env;

  env[ACCOUNTS[agent].homeVariable] = accountHome(name);
  // Codex keeps its thread index here, so every Codex account has to open the same one.
  env.CODEX_SQLITE_HOME ??= ACCOUNTS.codex.installedHome;
  for (const key of KEYS) delete env[key];
  return env;
}

export async function antigravityLimits(profile: Profile, signal: AbortSignal): Promise<LimitWindow[] | undefined> {
  const program = findProgram(profile.agent);
  if (!program) return;
  try {
    // Antigravity does not implement ACP quota/status, but its CLI reads quota without opening a session.
    const child = Bun.spawn([program, "usage", "--json"], {
      env: profileEnv(profile), stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 10_000, signal,
    });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    if (code !== 0 || signal.aborted) return;
    const result = JSON.parse(output);
    const groups = result?.command?.data?.groups;
    if (result?.status !== "SUCCESS" || result.command.name !== "usage" || !Array.isArray(groups)) return;

    const windows: LimitWindow[] = [];
    for (const [index, group] of groups.entries()) {
      if (typeof group?.name !== "string" || !group.name.trim() || !Array.isArray(group.buckets)) return;
      for (const bucket of group.buckets) {
        if (!bucket) return;
        const { window, remaining_fraction: remaining, reset_time: resetsAt } = bucket;
        if (typeof window !== "string" || !window.trim() || typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1 ||
          typeof resetsAt !== "string" || !Number.isFinite(Date.parse(resetsAt))) return;
        const duration = window.trim().toLowerCase();
        const time = duration === "weekly" ? "7d" : duration.replace(/^pt?(?=\d+[dhm]$)/, "").replace(/^(?:5|five)[ _-]?hours?$/, "5h");
        const name = index === 0 ? time : group.buckets.length > 1 ? `${group.name} ${time}` : group.name;
        windows.push({ name, isPlan: index === 0, usedPercent: (1 - remaining) * 100, resetsAt });
      }
    }
    if (windows.length) return windows;
  } catch {
    // Keep the last reading if the command fails or its output is unusable.
  }
}

// An extra account has its own login but works on the installed agent's session files and settings.
// That keeps the session when the account changes, and the agent behaves the same on both.
export function createAccountHome({ name, agent }: Account) {
  const { installedHome, sessions, settings } = ACCOUNTS[agent];
  for (const folder of sessions) mkdirSync(join(installedHome, folder), { recursive: true });
  mkdirSync(accountHome(name), { recursive: true });

  for (const entry of [...sessions, ...settings]) {
    const target = join(installedHome, entry);
    const link = join(accountHome(name), entry);
    if (!existsSync(target)) continue;
    if (entry === "settings.json" && [...KEYS, "apiKeyHelper"].some((key) => readFileSync(target, "utf8").includes(key))) continue;
    // Windows only lets administrators link a file, so there the account gets a copy whenever the original is newer.
    if (process.platform === "win32" && statSync(target).isFile()) {
      if (!existsSync(link) || statSync(link).mtimeMs < statSync(target).mtimeMs) copyFileSync(target, link);
    } else if (!existsSync(link)) {
      symlinkSync(target, link, "junction");
    }
  }
}

// Claude Code keeps the user's MCP servers in the same file as the account, which an extra account cannot
// share, so it gets them with the session. Codex has them in config.toml, which is linked.
export async function sharedMcpServers({ name, agent }: Profile, cwd: string): Promise<McpServer[]> {
  if (agent !== "claude" || name === agent) return [];
  type Server = { type?: "http" | "sse"; url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string> };
  type Config = { mcpServers?: Record<string, Server>; projects?: Record<string, { mcpServers?: Record<string, Server> }> };

  const file = Bun.file(join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json"));
  const config: Config = (await file.exists()) ? await file.json() : {};
  const pairs = (record: Record<string, string> = {}) => Object.entries(record).map(([name, value]) => ({ name, value }));
  // Claude Code writes the folder with slashes on Windows too.
  const project = config.projects?.[cwd.replaceAll("\\", "/")] ?? config.projects?.[cwd];
  return Object.entries({ ...config.mcpServers, ...project?.mcpServers }).flatMap(([name, server]): McpServer[] => {
    if (server.url) return [{ type: server.type ?? "http", name, url: server.url, headers: pairs(server.headers) }];
    return server.command ? [{ name, command: server.command, args: server.args ?? [], env: pairs(server.env) }] : [];
  });
}

// The agent's own CLI does the login; Fes never reads or stores a token.
export function startLogin(account: Account, stdio: "inherit" | "pipe") {
  if (account.name !== account.agent) createAccountHome(account);
  return Bun.spawn([...agentCommand(account.agent), ...ACCOUNTS[account.agent].login], {
    env: profileEnv(account),
    stdio: [stdio, stdio, stdio],
    // For killTree. In the terminal ctrl+c has to reach the login, which it would not in a group of its own.
    detached: stdio === "pipe" && process.platform !== "win32",
    windowsHide: true,
  });
}

// Also ends what the program started. Outside Windows it must have been started detached, as the head of its own group.
export function killTree(child: Bun.Subprocess) {
  if (process.platform === "win32") {
    Bun.spawn(["taskkill", "/pid", String(child.pid), "/t", "/f"], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    return;
  }
  try {
    process.kill(-child.pid);
  } catch {
    // It ended by itself in the same moment.
  }
}

// The modes in which an agent only reads, as long as its requests for more are declined. Antigravity is not here,
// because nothing shows yet that its plan mode changes nothing.
export const READ_ONLY_MODES: Partial<Record<Profile["agent"], string>> = { claude: "plan", codex: "read-only", opencode: "plan" };

// The plan mode of OpenCode can still write with a shell command, and the user's own settings can allow more. These come
// after those and leave only the tools that read, without the files with secrets that OpenCode asks about by default.
function readOnlyOpenCode() {
  const permission = { "*": "deny", read: { "*": "allow", "*.env": "deny", "*.env.*": "deny" }, glob: "allow", grep: "allow" };
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}"), permission, agent: { plan: { permission } } }) };
}

// What Claude Code runs in the background, such as a server, and "turn" for when it goes on by itself because of that.
export type BackgroundTask = { sessionUpdate: string; asyncTaskId: string; name?: string; description?: string; taskType?: string; state?: string; outputFilePath?: string };

// The messages of Claude Code that count what it writes. ACP only has the size of the whole context.
export type ClaudeMessage =
  | { type: "system"; subtype: "thinking_tokens"; estimated_tokens_delta: number }
  | { type: "stream_event"; parent_tool_use_id: string | null; event: { type: string; usage?: { output_tokens: number } } };

// Check once per CLI and profile, including its managed Windows policy.
const mxcSupport = new Map<string, Promise<boolean>>();

export async function connectAgent(
  profile: Profile,
  handlers: {
    onUpdate: (update: SessionUpdate) => void;
    onLimits: (pools: QuotaPool[]) => void;
    onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
    onQuestion: (request: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
    onBackgroundTask?: (task: BackgroundTask) => void;
    onClaudeMessage?: (message: ClaudeMessage) => void;
  },
  isReadOnly = false,
  signal?: AbortSignal,
) {
  // Again at every start, because settings can be added to the installed agent after the account was.
  if (profile.name !== profile.agent) createAccountHome(profile as Account);
  mkdirSync(join(FES_HOME, "logs"), { recursive: true });
  const env = profileEnv(profile);
  if (profile.agent === "codex" && process.platform === "win32" && env.CODEX_PATH) {
    const key = JSON.stringify([env.CODEX_PATH, env.CODEX_HOME]);
    if (!mxcSupport.has(key)) {
      const probe = Bun.spawn([env.CODEX_PATH, "-c", "windows.sandbox=mxc", "sandbox", "--include-managed-config", "--permission-profile", ":workspace", "--", "cmd.exe", "/d", "/c", "echo", "MXC_OK"], {
        env, stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 10_000, signal,
      });
      mxcSupport.set(key, probe.exited.then(async (code) => code === 0 && (await new Response(probe.stdout).text()).trim() === "MXC_OK"));
    }
    if (await mxcSupport.get(key)) {
      // prefer_mxc and CODEX_CONFIG alone still let background threads start elevated setup.
      // CODEX_PATH is the adapter's executable hook. Pass the real path separately so accounts can share it.
      const launcher = join(FES_HOME, "adapters", "codex-mxc.cmd");
      mkdirSync(join(FES_HOME, "adapters"), { recursive: true });
      const script = '@"%FES_CODEX_PATH%" -c windows.sandbox=mxc %*\r\n';
      if (!existsSync(launcher) || readFileSync(launcher, "utf8") !== script) writeFileSync(launcher, script);
      env.FES_CODEX_PATH = env.CODEX_PATH;
      env.CODEX_PATH = launcher;
    }
  }
  signal?.throwIfAborted();
  const child = Bun.spawn(agentCommand(profile.agent), {
    env: { ...env, ...(isReadOnly && profile.agent === "opencode" && readOnlyOpenCode()) },
    stdin: "pipe",
    stdout: "pipe",
    detached: !!signal && process.platform !== "win32",
    stderr: Bun.file(join(FES_HOME, "logs", `${profile.name}.log`)),
  });

  const stream = ndJsonStream(
    new WritableStream({
      write: async (chunk) => {
        child.stdin.write(chunk);
        await child.stdin.flush();
      },
    }),
    child.stdout,
  );
  // Not part of ACP yet, so its library refuses these updates and they are taken out before it sees them.
  const withoutTasks = new TransformStream<AnyMessage, AnyMessage>({
    transform(message, controller) {
      const { method, params } = message as { method?: string; params?: { update: BackgroundTask } };
      if (method === methods.client.session.update && params?.update.sessionUpdate.startsWith("async_task_")) handlers.onBackgroundTask?.(params.update);
      else controller.enqueue(message);
    },
  });

  const connection = client({ name: "fes" })
    .onNotification(methods.client.session.update, ({ params }) => handlers.onUpdate(params.update))
    .onNotification(methods.client.quota.statusUpdate, ({ params }) => handlers.onLimits(params.pools))
    .onNotification("_claude/sdkMessage", (params) => params as { message: ClaudeMessage }, ({ params }) => handlers.onClaudeMessage?.(params.message))
    .onRequest(methods.client.session.requestPermission, ({ params }) => handlers.onPermission(params))
    .onRequest(methods.client.elicitation.create, ({ params }) => handlers.onQuestion(params))
    .connect({ writable: stream.writable, readable: stream.readable.pipeThrough(withoutTasks) });

  // Closing stdin lets the adapter stop the agent process it started; killing the adapter
  // leaves that process running on session files the next profile is about to open.
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    child.stdin.end();
    // Give the adapter time to stop its agent, then stop the whole tree for a headless call.
    const killTimer = setTimeout(() => signal ? killTree(child) : child.kill(), 5000);
    await child.exited;
    clearTimeout(killTimer);
  })();

  try {
    const { agentCapabilities, _meta } = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "fes", title: "Fes", version: packageJson.version },
      // Without form support the adapters take away the agent's tool for asking the user a question.
      // Cursors are the points where a session can be cut, for going back to an earlier message.
      clientCapabilities: {
        elicitation: { form: {}, ...(signal && { url: {} }) },
        // Claude's tokens are counted from its own messages, which also tell them while it thinks.
        session: { cursors: {}, ...(profile.agent === "codex" && { tokenUsage: {} }) },
        // Makes the adapters tell what runs in the background. In Codex the same switch takes away the output of a command
        // while it runs, unless it is asked for.
        ...((profile.agent === "claude" || profile.agent === "codex") && { _meta: { terminal_output_delta: true, jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } } }),
      },
    }, { cancellationSignal: signal });
    // Not part of ACP yet, but the agents that can do it agree on this name.
    const canSteer = (_meta?.steering as { supported?: boolean } | undefined)?.supported === true;
    signal?.throwIfAborted();
    return { agent: connection.agent, capabilities: agentCapabilities, canSteer, close, exited: child.exited };
  } catch (error) {
    await close();
    throw error;
  }
}

// Codex can start in "Read-only", as it does on Windows without its sandbox. That mode promises to ask before an edit,
// but the adapter starts sessions with an automatic reviewer that approves instead of the user, until a mode is set.
export async function askBeforeEdits(agent: Awaited<ReturnType<typeof connectAgent>>["agent"], sessionId: string, profile: Profile, options: SessionConfigOption[], signal?: AbortSignal) {
  const mode = options.find(({ category }) => category === "mode");
  if (profile.agent !== "codex" || mode?.currentValue !== "read-only") return;
  await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: mode.id, value: "read-only" }, { cancellationSignal: signal });
}

export const modelsIn = (options: SessionConfigOption[]) => {
  const option = options.find(({ category }) => category === "model");
  return option?.type === "select" ? option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry])) : [];
};

export function errorText(error: unknown) {
  const { message, data } = (error ?? {}) as { message?: string; data?: { details?: string; message?: string } };
  return data?.details ?? data?.message ?? message ?? String(error);
}

export function matchModel(models: ReturnType<typeof modelsIn>, model: string) {
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9.]/g, "");
  const query = plain(model);
  if (!query) return;
  return models.find(({ name, value }) => [name, value].some((text) => plain(text) === query))
    ?? models.find(({ name, value }) => plain(`${name} ${value}`).includes(query));
}
