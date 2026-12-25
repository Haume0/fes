import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import packageJson from "../package.json";
import type { Profile } from "./db.ts";

export const FES_HOME = process.env.FES_HOME ?? join(homedir(), ".fes");

const adapter = (name: string) => [
  process.execPath,
  join(dirname(Bun.resolveSync(`@agentclientprotocol/${name}/package.json`, import.meta.dir)), "dist/index.js"),
];

// Claude Code and Codex speak ACP through an adapter that runs the installed CLI; OpenCode speaks it itself.
export const AGENTS = {
  claude: { command: adapter("claude-agent-acp"), login: "claude auth login" },
  codex: { command: adapter("codex-acp"), login: "codex login" },
  opencode: { command: ["opencode", "acp"], login: "opencode auth login" },
};

// Agents whose login lives in a folder of its own, which is what makes a second account possible.
const ACCOUNTS = {
  claude: {
    login: ["--cli", "auth", "login"],
    homeVariable: "CLAUDE_CONFIG_DIR",
    installedHome: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    shared: ["projects"],
  },
  codex: {
    login: ["cli", "login"],
    homeVariable: "CODEX_HOME",
    installedHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
    shared: ["sessions", "thread-writer-locks"],
  },
};
export type ExtraAccount = { name: string; agent: keyof typeof ACCOUNTS };

const accountHome = (name: string) => join(FES_HOME, "profiles", name);

function profileEnv({ name, agent }: Profile) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    // Use the agent the user already has; without one the adapters run their own copy.
    CLAUDE_CODE_EXECUTABLE: Bun.which("claude") ?? undefined,
    CODEX_PATH: Bun.which("codex") ?? undefined,
  };
  // A profile named just like its agent is the installed agent with its own login. Its home variable stays
  // as it is: setting it, even to the default path, makes Claude Code look for another login.
  if (name === agent || agent === "opencode") return env;

  env[ACCOUNTS[agent].homeVariable] = accountHome(name);
  // Codex keeps its thread index here, so every Codex account has to open the same one.
  env.CODEX_SQLITE_HOME ??= ACCOUNTS.codex.installedHome;
  // A key exported in the shell wins over the profile's own login, so an extra account
  // would silently run on (and bill) the first one.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) {
    delete env[key];
  }
  return env;
}

// An extra account has its own login but works on the installed agent's session files.
// That is what keeps the session when the account changes.
export function createAccountHome({ name, agent }: ExtraAccount) {
  mkdirSync(accountHome(name), { recursive: true });
  for (const entry of ACCOUNTS[agent].shared) {
    const target = join(ACCOUNTS[agent].installedHome, entry);
    const link = join(accountHome(name), entry);
    mkdirSync(target, { recursive: true });
    if (!existsSync(link)) symlinkSync(target, link, "junction");
  }
}

// The agent's own CLI does the login; Fes never reads or stores a token.
export async function login(account: ExtraAccount) {
  const child = Bun.spawn([...AGENTS[account.agent].command, ...ACCOUNTS[account.agent].login], {
    env: profileEnv(account),
    stdio: ["inherit", "inherit", "inherit"],
  });
  return (await child.exited) === 0;
}

export async function connectAgent(
  profile: Profile,
  handlers: {
    onUpdate: (update: SessionUpdate) => void;
    onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
    onQuestion: (request: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
  },
) {
  mkdirSync(join(FES_HOME, "logs"), { recursive: true });
  const child = Bun.spawn(AGENTS[profile.agent].command, {
    env: profileEnv(profile),
    stdin: "pipe",
    stdout: "pipe",
    stderr: Bun.file(join(FES_HOME, "logs", `${profile.name}.log`)),
  });

  const connection = client({ name: "fes" })
    .onNotification(methods.client.session.update, ({ params }) => handlers.onUpdate(params.update))
    .onRequest(methods.client.session.requestPermission, ({ params }) => handlers.onPermission(params))
    .onRequest(methods.client.elicitation.create, ({ params }) => handlers.onQuestion(params))
    .connect(
      ndJsonStream(
        new WritableStream({
          write: async (chunk) => {
            child.stdin.write(chunk);
            await child.stdin.flush();
          },
        }),
        child.stdout,
      ),
    );

  // Closing stdin lets the adapter stop the agent process it started; killing the adapter
  // leaves that process running on session files the next profile is about to open.
  const close = async () => {
    child.stdin.end();
    const killTimer = setTimeout(() => child.kill(), 5000);
    await child.exited;
    clearTimeout(killTimer);
  };

  try {
    const { agentCapabilities } = await connection.agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "fes", title: "Fes", version: packageJson.version },
      // Without form support the adapters take away the agent's tool for asking the user a question.
      clientCapabilities: { elicitation: { form: {} } },
    });
    return { agent: connection.agent, capabilities: agentCapabilities, close };
  } catch (error) {
    await close();
    throw error;
  }
}
