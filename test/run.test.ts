import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "fes-run-"));
const home = join(root, "home");
const cwd = join(root, "project");
const fes = join(root, "fes");
const dbPath = join(fes, "fes.db");
const skillName = "fes-headless-test-skill";
const skillText = "HEADLESS-SKILL-CONTENT";
const claude = Bun.resolveSync(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude${process.platform === "win32" ? ".exe" : ""}`, import.meta.dir);
const opencode = Bun.which("opencode");
const agy = Bun.which("agy");
// The Windows adapter can fall back to the legacy sandbox when MXC is unavailable.
const codex = process.platform === "win32" ? null : Bun.which("codex");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ANTHROPIC|CLAUDE|CODEX|OPENAI|OPENCODE|GEMINI|GOOGLE|XDG|FES_)/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home,
  FES_HOME: fes, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
  XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_MAX_RETRIES: "0",
  GIT_ALLOW_PROTOCOL: "file",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
});

let waitingClaude: number[] = [];
const seen: { body: string; key: string; model: string; url: string }[] = [];
const sse = (events: object[]) => new Response(events.map((event) => {
  const { type } = event as { type?: string };
  return `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
}).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url).pathname;
    if (req.method === "GET") return new Response(null, { status: 426 });
    const body = await req.text();
    const { model, stream, messages, input, tools } = JSON.parse(body);
    const key = req.headers.get("x-api-key") ?? req.headers.get("x-goog-api-key") ?? req.headers.get("authorization") ?? "";
    // Claude also counts tokens and names the session, which are not the turn.
    if (!url.endsWith("/count_tokens") && !(url.endsWith("/messages") && !tools?.length)) seen.push({ body, key, model, url });
    if (body.includes("NO-LOGIN")) return Response.json({ type: "error", error: { type: "authentication_error", message: "Invalid API key" } }, { status: 401 });
    if (body.includes("WAIT-FOREVER")) {
      const sessions = join(env.CLAUDE_CONFIG_DIR!, "sessions");
      waitingClaude = readdirSync(sessions).flatMap((name) => /^\d+\.json$/.test(name) ? [Number(name.split(".")[0])] : []);
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) resolve();
        else req.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    const answer = "Headless reply.";
    if (url.endsWith("/messages")) {
      const last = JSON.stringify(messages.findLast(({ role }: { role: string }) => role === "user"));
      const skillCalls = messages.flatMap(({ content }: { content: unknown }) => Array.isArray(content) ? content : [])
        .filter(({ type, name }: { type: string; name?: string }) => type === "tool_use" && name === "mcp__fes__skill").length;
      const tool = last.includes("REQUEST-WRITE") ? { name: "Write", input: { file_path: join(cwd, "unauthorized.txt"), content: "no" } }
        : last.includes("REQUEST-ANSWER") ? { name: "AskUserQuestion", input: { questions: [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cool" }] }] } }
        : body.includes("REQUEST-SKILL") && skillCalls < 2 ? { name: "mcp__fes__skill", input: { name: skillName } }
        : undefined;
      const message = { id: "msg_test", type: "message", role: "assistant", model, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!stream) return Response.json({ ...message, content: [{ type: "text", text: answer }], stop_reason: "end_turn", stop_sequence: null });
      return sse([
        { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } },
        { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: `tool_test_${skillCalls}`, name: tool.name, input: {} } : { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text: answer } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    }
    if (url.endsWith("/chat/completions")) {
      const chunk = { id: "c1", object: "chat.completion.chunk" };
      return sse([
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: answer } }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]);
    }
    if (url.endsWith("/responses") && input) return sse([
      { type: "response.created", response: { id: "r1" } },
      { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: answer }] } },
      { type: "response.completed", response: { id: "r1", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, total_tokens: 2 } } },
    ]);
    if (url.endsWith(":streamGenerateContent")) {
      const candidates = [{ index: 0, content: { role: "model", parts: [{ text: answer }] }, finishReason: "STOP" }];
      return new Response(`data: ${JSON.stringify({ candidates, usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    return Response.json({ models: [], data: [] });
  },
});

let dbBefore: string;
beforeAll(() => {
  for (const path of [fes, cwd, env.CLAUDE_CONFIG_DIR!, env.CODEX_HOME!, join(fes, "profiles", "claude-2"), join(home, "config", "opencode"), join(home, ".gemini", "antigravity-cli", "cache")]) {
    mkdirSync(path, { recursive: true });
  }
  using db = new Database(dbPath);
  db.run("CREATE TABLE profiles (name TEXT PRIMARY KEY, agent TEXT NOT NULL)");
  db.run("CREATE TABLE conversations (id INTEGER PRIMARY KEY, cwd TEXT NOT NULL, profile TEXT NOT NULL)");
  db.run("INSERT INTO profiles VALUES ('claude-2', 'claude')");
  db.run("INSERT INTO conversations VALUES (17, ?, 'claude-2')", [cwd]);
  dbBefore = readFileSync(dbPath).toString("hex");
  writeFileSync(join(fes, "paths.json"), JSON.stringify({ claude, opencode, antigravity: agy, codex }));
  writeFileSync(join(fes, "settings.json"), JSON.stringify({ nicks: { "claude-2": "Work Claude" } }));
  writeFileSync(join(cwd, "CLAUDE.md"), "This project is called HEADLESS-CWD.\n");
  const skill = join(cwd, ".codex", "skills", skillName);
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), `---\nname: ${skillName}\ndescription: A headless test skill\n---\n${skillText}\n`);
  Object.assign(env, { ANTHROPIC_API_KEY: "key-claude", ANTHROPIC_BASE_URL: api.url.origin, OPENAI_API_KEY: "key-codex" });
  writeFileSync(join(fes, "profiles", "claude-2", "settings.json"), JSON.stringify({ env: { ANTHROPIC_API_KEY: "key-extra" } }));
  // The default of Claude lets a classifier approve instead of the user.
  writeFileSync(join(env.CLAUDE_CONFIG_DIR!, "settings.json"), JSON.stringify({ permissions: { defaultMode: "default" } }));
  writeFileSync(join(env.CODEX_HOME!, "config.toml"), `openai_base_url = "${api.url.origin}/v1"\n`);
  writeFileSync(join(env.CODEX_HOME!, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "key-codex" }));
  const mock = { npm: "@ai-sdk/openai-compatible", name: "Mock", options: { baseURL: `${api.url.origin}/v1`, apiKey: "key-opencode" }, models: { m1: { name: "Mock One" } } };
  writeFileSync(join(home, "config", "opencode", "opencode.json"), JSON.stringify({ provider: { mock }, model: "mock/m1" }));
  Object.assign(env, { GEMINI_API_KEY: "key-agy", GOOGLE_GEMINI_BASE_URL: api.url.origin, NO_PROXY: "localhost,127.0.0.1" });
  writeFileSync(join(home, ".gemini", "antigravity-cli", "cache", "acp-auth-state.json"), JSON.stringify({ methodId: "gemini-api-key" }));
});

afterAll(async () => {
  api.stop(true);
  const dbAfter = readFileSync(dbPath).toString("hex");
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true });
      break;
    } catch (error) {
      if (attempt === 19) throw error;
      await Bun.sleep(200);
    }
  }
  expect(dbAfter).toEqual(dbBefore);
});

async function run(args: string[], stdin?: string | "open") {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "run", ...(args.includes("--timeout") ? [] : ["--timeout", "12"]), ...args], {
    cwd: root, env, stdin: stdin === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true,
  });
  if (stdin !== undefined && stdin !== "open") {
    child.stdin!.write(stdin);
    child.stdin!.end();
  }
  const watchdog = setTimeout(() => {
    if (process.platform === "win32") Bun.spawnSync(["taskkill", "/pid", String(child.pid), "/t", "/f"], { stdio: ["ignore", "ignore", "ignore"], windowsHide: true });
    child.kill();
  }, 20_000);
  try {
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  } finally {
    clearTimeout(watchdog);
    if (stdin === "open") child.stdin!.end();
  }
}

test("Claude answers with plain text and leaves the database untouched", async () => {
  expect(await run(["claude", "Hello"])).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
  expect(seen.at(-1)?.key).toBe("key-claude");
  expect(readFileSync(dbPath).toString("hex")).toEqual(dbBefore);
}, 25_000);

test("extra profile, display name, JSON, model and working directory", async () => {
  for (const name of ["claude-2", "Work Claude"]) {
    const { code, out, err } = await run([name, "Hello", "--cwd", cwd, "--model", "haiku", "--json"]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ agent: "claude", profile: "claude-2", model: expect.stringMatching(/haiku/i), status: "success", result: "Headless reply.", duration_ms: expect.any(Number) });
    expect(seen.at(-1)).toMatchObject({ key: "key-extra", model: expect.stringMatching(/haiku/i), body: expect.stringContaining("HEADLESS-CWD") });
  }
}, 45_000);

test("piped prompts, appended stdin and an idle open pipe", async () => {
  expect((await run(["claude"], "PIPE-ONLY")).code).toBe(0);
  expect(seen.at(-1)?.body).toContain("PIPE-ONLY");
  expect((await run(["claude", "PROMPT-ARG"], "PIPE-APPENDED")).code).toBe(0);
  expect(seen.at(-1)?.body).toContain("PROMPT-ARG\\nPIPE-APPENDED");
  const start = Date.now();
  expect(await run(["claude", "OPEN-PIPE"], "open")).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
  expect(Date.now() - start).toBeGreaterThanOrEqual(2900);
}, 60_000);

test("skills mentioned in prompt arguments or stdin reach the model", async () => {
  const prompt = `Use codex@${skillName}`;
  for (const [args, stdin] of [[[prompt], undefined], [[], prompt]] as const) {
    expect(await run(["claude-2", ...args, "--cwd", cwd], stdin)).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
    expect(seen.at(-1)?.body).toContain(skillText);
  }
}, 45_000);

test("unallowed skills warn once and the agent finishes", async () => {
  const { code, out, err } = await run(["claude-2", "REQUEST-SKILL", "--cwd", cwd, "--json"]);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toMatchObject({ status: "success", result: "Headless reply." });
  expect(err).toBe(`Skill "codex@${skillName}" is not allowed here. Name it in the prompt or use --allow-skills.\n`);
  expect(seen.at(-1)?.body).toContain("Continue without it and do not try to get it another way.");
  expect(seen.at(-1)?.body).not.toContain(skillText);
}, 25_000);

test("folder permission and --allow-skills each grant access without changing the database", async () => {
  const settings = join(fes, "settings.json");
  const before = readFileSync(settings, "utf8");
  for (const flags of [["--allow-skills"], []]) {
    if (!flags.length) writeFileSync(settings, JSON.stringify({ ...JSON.parse(before), allowedSkills: { [cwd]: [skillName] } }));
    try {
      expect(await run(["claude-2", "REQUEST-SKILL", "--cwd", cwd, ...flags])).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
      expect(seen.at(-1)?.body).toContain(skillText);
      expect(readFileSync(dbPath).toString("hex")).toEqual(dbBefore);
    } finally {
      if (!flags.length) writeFileSync(settings, before);
    }
  }
}, 45_000);

test("invalid arguments, profile and cwd report exit 2", async () => {
  for (const [args, message] of [
    [["claude", "Hello", "--stream"], "Unknown option"],
    [["missing", "Hello"], "Unknown or unavailable profile"],
    [["claude", "Hello", "--cwd", join(root, "missing")], "Not a directory"],
    [["antigravity", "Hello", "--read-only"], agy ? "no read-only mode" : "Unknown or unavailable profile"],
  ] as const) {
    const { code, out, err } = await run([...args, "--json"]);
    expect(code).toBe(2);
    expect(err).toContain(message);
    expect(JSON.parse(out)).toMatchObject({ status: "error", result: "", error: expect.stringContaining(message) });
  }
}, 25_000);

test("an unknown model lists the available models", async () => {
  const { code, out, err } = await run(["claude", "Hello", "--model", "nonexistent", "--json"]);
  expect(code).toBe(2);
  expect(err).toMatch(/Its models:.*haiku/i);
  expect(JSON.parse(out)).toMatchObject({ status: "error", result: "", error: expect.stringContaining("Its models:") });
}, 25_000);

test("help and timeout while waiting for stdin work without connecting", async () => {
  const help = await run(["--help"]);
  expect(help).toMatchObject({ code: 0, out: expect.stringContaining("Usage: fes run"), err: "" });
  const timedOut = await run(["claude", "--timeout", "0.2", "--json"], "open");
  expect(timedOut).toMatchObject({ code: 124, err: "The request timed out.\n" });
  expect(JSON.parse(timedOut.out)).toMatchObject({ status: "error", result: "", error: "The request timed out." });
});

test("permission and question cancel the turn", async () => {
  for (const [prompt, message] of [["REQUEST-WRITE", "Permission needed:"], ["REQUEST-ANSWER", "Which color?"]]) {
    const { code, out, err } = await run(["claude", prompt!, "--cwd", cwd, "--json", "--allow-skills"]);
    expect(err).toContain(message!);
    expect(code).toBe(4);
    expect(JSON.parse(out)).toMatchObject({ status: "error", result: "", error: expect.stringContaining(message!) });
    expect(await Bun.file(join(cwd, "unauthorized.txt")).exists()).toBe(false);
  }
}, 45_000);

test("Claude can answer in read-only mode", async () => {
  expect(await run(["claude", "Hello", "--read-only"])).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
  expect(seen.at(-1)?.body).not.toContain('"name":"ExitPlanMode"');
}, 25_000);

test("an authentication error reports exit 3", async () => {
  const { code, out, err } = await run(["claude", "NO-LOGIN", "--json"]);
  expect(code).toBe(3);
  expect(err).toContain("Sign in");
  expect(JSON.parse(out)).toMatchObject({ status: "error", result: "", error: expect.stringContaining("Sign in") });
}, 25_000);

test("timeout stops a live turn and releases the agent log", async () => {
  const before = seen.length;
  const { code, out } = await run(["claude", "WAIT-FOREVER", "--timeout", "6", "--json"]);
  expect(seen.slice(before).some(({ body }) => body.includes("WAIT-FOREVER"))).toBe(true);
  expect(code).toBe(124);
  expect(JSON.parse(out)).toMatchObject({ status: "error", result: "", error: "The request timed out." });
  expect(waitingClaude.length).toBeGreaterThan(0);
  for (const pid of waitingClaude) expect(() => process.kill(pid, 0)).toThrow();
  rmSync(join(fes, "logs", "claude.log"));
}, 25_000);

for (const [agent, program, endpoint] of [
  ["codex", codex, "/responses"],
  ["opencode", opencode, "/chat/completions"],
  ["antigravity", agy, ":streamGenerateContent"],
] as const) {
  test.skipIf(!program)(`${agent} answers through ACP`, async () => {
    expect(await run([agent, "Hello", "--timeout", "15"])).toEqual({ code: 0, out: "Headless reply.\n", err: "" });
    expect(seen.at(-1)?.url).toEndWith(endpoint);
  }, 25_000);
}
