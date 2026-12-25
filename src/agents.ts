import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { RequestPermissionRequest, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Profile } from "./db.ts";

export const FES_HOME = process.env.FES_HOME ?? join(homedir(), ".fes");

const AGENTS = {
  claude: {
    adapter: "@agentclientprotocol/claude-agent-acp",
    login: ["--cli", "auth", "login"],
    homeVariable: "CLAUDE_CONFIG_DIR",
    installedHome: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
    shared: ["projects"],
  },
  codex: {
    adapter: "@agentclientprotocol/codex-acp",
    login: ["cli", "login"],
    homeVariable: "CODEX_HOME",
    installedHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
    shared: ["sessions", "thread-writer-locks"],
  },
};

const adapterCommand = (profile: Profile) => [
  process.execPath,
  join(dirname(Bun.resolveSync(`${AGENTS[profile.agent].adapter}/package.json`, import.meta.dir)), "dist/index.js"),
];

const profileHome = (profile: Profile) => join(FES_HOME, "profiles", profile.name);

function profileEnv(profile: Profile) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    // Use the agent the user already has; without one the adapters run their own copy.
    CLAUDE_CODE_EXECUTABLE: Bun.which("claude") ?? undefined,
    CODEX_PATH: Bun.which("codex") ?? undefined,
  };
  // The profiles named just "claude" and "codex" are the installed agent with its own login. Its home
  // variable stays as it is: setting it, even to the default path, makes Claude Code look for another login.
  if (profile.name === profile.agent) return env;

  env[AGENTS[profile.agent].homeVariable] = profileHome(profile);
  // Codex keeps its thread index here, so every Codex account has to open the same one.
  env.CODEX_SQLITE_HOME ??= AGENTS.codex.installedHome;
  // A key exported in the shell wins over the profile's own login, so an extra account
  // would silently run on (and bill) the first one.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY"]) {
    delete env[key];
  }
  return env;
}

// An extra account has its own login but works on the installed agent's session files.
// That is what keeps the session when the account changes.
export function createProfileHome(profile: Profile) {
  mkdirSync(profileHome(profile), { recursive: true });
  for (const entry of AGENTS[profile.agent].shared) {
    const target = join(AGENTS[profile.agent].installedHome, entry);
    const link = join(profileHome(profile), entry);
    mkdirSync(target, { recursive: true });
    if (!existsSync(link)) symlinkSync(target, link, "junction");
  }
}

// The agent's own CLI does the login; Fes never reads or stores a token.
export async function login(profile: Profile) {
  const child = Bun.spawn([...adapterCommand(profile), ...AGENTS[profile.agent].login], {
    env: profileEnv(profile),
    stdio: ["inherit", "inherit", "inherit"],
  });
  return (await child.exited) === 0;
}

export async function connectAgent(
  profile: Profile,
  onUpdate: (update: SessionUpdate) => void,
  onPermission: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>,
) {
  mkdirSync(join(FES_HOME, "logs"), { recursive: true });
  const child = Bun.spawn(adapterCommand(profile), {
    env: profileEnv(profile),
    stdin: "pipe",
    stdout: "pipe",
    stderr: Bun.file(join(FES_HOME, "logs", `${profile.name}.log`)),
  });

  const connection = client({ name: "fes" })
    .onNotification(methods.client.session.update, ({ params }) => onUpdate(params.update))
    .onRequest(methods.client.session.requestPermission, ({ params }) => onPermission(params))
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

  await connection.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });

  return {
    agent: connection.agent,
    // Closing stdin lets the adapter stop the agent process it started; killing the adapter
    // leaves that process running on session files the next profile is about to open.
    close: async () => {
      child.stdin.end();
      const killTimer = setTimeout(() => child.kill(), 5000);
      await child.exited;
      clearTimeout(killTimer);
    },
  };
}
