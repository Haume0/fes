// Drives the TUI against the real binaries of the agents and a fake API: the point is
// what each agent's model request contains after a switch, which a mocked agent could not show.
import { $ } from "bun";
import { TextAttributes } from "@opentui/core";
import { testRender } from "@opentui/react/test-utils";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fes-test-")));
const isWindows = process.platform === "win32";
const cwd = join(root, "project");
const preview = join(cwd, "Fes screenshot.png");
const bin = join(root, "bin");
// Stands in for the user's installed agents: their homes, and a PATH with the binaries.
const homes = { claude: join(root, "installed-claude"), codex: join(root, "installed-codex"), opencode: join(root, "config/opencode"), antigravity: join(root, "installed-antigravity") };
const hasOpenCode = Bun.which("opencode") !== null;
const installedAgy = Bun.which("agy");

for (const key of Object.keys(process.env)) if (/^(CLAUDE|ANTHROPIC|OPENAI|CODEX)/.test(key)) delete process.env[key];
Object.assign(process.env, {
  FES_HOME: root,
  CLAUDE_CONFIG_DIR: homes.claude,
  CODEX_HOME: homes.codex,
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_DATA_HOME: join(root, "data"),
  OPENAI_API_KEY: "shell-key",
  // Codex can otherwise start a remote plugin clone that keeps the test directory locked on Windows.
  GIT_ALLOW_PROTOCOL: "file",
  PATH: `${bin}${delimiter}${process.env.PATH}`,
});

// Bun.which looks at the PATH the process started with, not at the one set above.
const which = Bun.which;
Bun.which = (command, options) => which(command, { PATH: process.env.PATH, ...options });

const requests: { key: string; model: string; body: string; tools: string }[] = [];
let rejectEncryptedFor = "";
let limitedKey = "";
let isWaitDue = false;

// Holds back a delegated agent until the test has looked at what goes on meanwhile.
let delegateGate = Promise.withResolvers<void>();

// The opened agent does what "/delegate" tells it.
function delegateCall(body: unknown) {
  const last = JSON.stringify(body).split("</conversation_history>").at(-1)!;
  const [, agent, model, task] = last.match(/Hand this to (\S+) with the delegate tool of fes(?:, with the model (.+?))?\.(?: It gets [^.]+\.)? Add what it has to know from our conversation: ([^"\\]+)/) ?? [];
  return agent && { agent, task: `${task}\nThe rest of what it has to know.`, ...(model && { model }) };
}

// The agent asks Fes for a skill when the message says so.
function skillCall(body: unknown) {
  const last = JSON.stringify(body).split("</conversation_history>").at(-1)!;
  // The report repeats the task, which is not for the one who reads it.
  const name = last.includes("Report of a delegated task") ? undefined : last.match(/GET-SKILL (\S+?)[\s"\\]/)?.[1];
  return name && { name };
}

const sse = (events: { type?: string; [field: string]: unknown }[], headers = {}) =>
  new Response(events.map((event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream", ...headers },
  });

// Half of a reply, a pause to look at what Fes does with it, and the other half.
const slowReply = (message: object) => {
  const line = (event: { type: string; [field: string]: unknown }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  const text = (text: string) => line({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  const stream = async function* () {
    yield line({ type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } });
    yield line({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + text("The first ha");
    await Bun.sleep(4000);
    yield text("lf and the rest.") + line({ type: "content_block_stop", index: 0 });
    yield line({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }) + line({ type: "message_stop" });
  };
  return new Response(stream(), { headers: { "content-type": "text/event-stream" } });
};

const CLAUDE_TOOLS: Record<string, { name: string; input: unknown }> = {
  "GET-LIMITS": { name: "mcp__fes__limits", input: {} },
  "READ-SCREENSHOT": { name: "Read", input: { file_path: preview } },
  "CREATE-FILE": { name: "Write", input: { file_path: join(cwd, "note.txt"), content: "hi\n" } },
  "CREATE-OTHER": { name: "Write", input: { file_path: join(cwd, "other.txt"), content: "other\n" } },
  "EDIT-FILE": { name: "Edit", input: { file_path: join(cwd, "note.txt"), old_string: "hi", new_string: "GOLD-THREAD" } },
  "PLAN-IT": { name: "ExitPlanMode", input: {} },
  "RUN-IN-BACKGROUND": { name: "Bash", input: { command: "sleep 4", description: "sleeps", run_in_background: true } },
  "SLOW-COMMAND": { name: "Bash", input: { command: "echo TICK && sleep 60", description: "sleeps slowly" } },
  "LONG-IN-BACKGROUND": { name: "Bash", input: { command: "echo TICK && sleep 400", description: "sleeps long", run_in_background: true } },
  "ASK-ME": {
    name: "AskUserQuestion",
    input: { questions: [{ question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cold" }] }] },
  },
};

const MCP_SERVER = `
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "hats", version: "1" } }
    : method === "tools/list" ? { tools: [{ name: "count_hats", description: "Counts hats", inputSchema: { type: "object" } }] } : {};
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});`;

const api = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    // Codex tries a WebSocket first and falls back to HTTP on this status.
    if (request.method === "GET") return new Response(null, { status: 426 });
    const body = JSON.parse((await request.text()) || "{}");
    const key = request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
    const reply = `reply ${requests.length + 1}`;

    // Only the first request with this word, and not the one that names the conversation.
    const isReply = body.tools?.length || (pathname.endsWith("/responses") && !JSON.stringify(body).includes("creating a title"));
    if (isWaitDue && isReply && JSON.stringify(body).includes("WAIT-A-BIT")) {
      isWaitDue = false;
      await Bun.sleep(3000);
      // An agent that was stopped in the meantime is gone, and its request must not count as the newest.
      if (request.signal.aborted) return new Response();
    }
    if (JSON.stringify(body).includes("Another coding agent hands you this task")) await delegateGate.promise;
    if (pathname.endsWith("/messages")) {
      // Title generation and similar side requests carry no tools.
      if (body.tools?.length) requests.push({ key, model: body.model, body: JSON.stringify(body.messages), tools: JSON.stringify(body.tools) });
      const last = JSON.stringify(body.messages.findLast((message: { role: string }) => message.role === "user")).split("</conversation_history>").at(-1)!;
      const delegated = delegateCall(body.messages.findLast((message: { role: string }) => message.role === "user"));
      const skill = skillCall(body.messages.findLast((message: { role: string }) => message.role === "user"));
      const previewTask = key === "key-claude-2" && last.includes("LIVE-NOTE") && !last.includes("tool_result");
      const tool = previewTask ? { name: "Write", input: { file_path: join(cwd, "live-note.txt"), content: "hi\n" } } : last.includes("tool_result") ? undefined : delegated ? { name: "mcp__fes__delegate", input: delegated } : skill ? { name: "mcp__fes__skill", input: skill } : Object.entries(CLAUDE_TOOLS).find(([word]) => last.includes(word))?.[1];
      const message = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: body.model, usage: { input_tokens: 1, output_tokens: 1 } };
      if (last.includes("SLOW-REPLY")) return slowReply(message);
      const text = last.includes("CODE-REPLY") ? "Run this:\n\n```sh\nbun install\nbun test\n```\n\n1. Then:\n   ```py\n   if x:\n       y()\n   ```" : reply;
      if (!body.stream) return Response.json({ ...message, content: [{ type: "text", text: reply }], stop_reason: "end_turn", stop_sequence: null });
      const index = previewTask ? 1 : 0;
      return sse([
        { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } },
        ...(previewTask ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Writing the note now" } },
          { type: "content_block_stop", index: 0 },
        ] : []),
        { type: "content_block_start", index, content_block: tool ? { type: "tool_use", id: `toolu_${requests.length}`, name: tool.name, input: {} } : { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text } },
        { type: "content_block_stop", index },
        { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    }

    if (pathname.endsWith("/responses")) {
      if (JSON.stringify(body.input).includes("SLOW-ANSWER")) await Bun.sleep(6000);
      const input = JSON.stringify(body.input);
      if (input.includes("send_user_message_question_reply")) await Bun.sleep(1000);
      if (!input.includes("focus only on creating a title")) requests.push({ key, model: body.model, body: input, tools: JSON.stringify(body.tools) });
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      if (key === limitedKey) {
        return Response.json({ error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: resetsAt } }, { status: 429 });
      }
      if (key === rejectEncryptedFor && !input.includes("<conversation_history>")) {
        return Response.json({ error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } }, { status: 400 });
      }
      const delegated = !/"type":"(custom_tool|function)_call_output"/.test(JSON.stringify(body.input.at(-1))) && delegateCall(body.input.findLast((item: { role?: string }) => item.role === "user"));
      const skill = !/"type":"(custom_tool|function)_call_output"/.test(JSON.stringify(body.input.at(-1))) && skillCall(body.input.findLast((item: { role?: string }) => item.role === "user"));
      return sse([
        { type: "response.created", response: { id: "r1" } },
        input.includes("LINK-SCREENSHOT")
          ? { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: `[Screen](${preview})` }] } } :
        input.includes("VIEW-SCREENSHOT") && !input.includes('"call_id":"view1"')
          ? { type: "response.output_item.done", item: { type: "custom_tool_call", id: "c1", call_id: "view1", name: "exec", input: `image((await tools.view_image({path:${JSON.stringify(preview)}})).image_url)` } } :
        input.includes("ASK-LATER") && !input.includes('"call_id":"ask1"') && !input.includes("send_user_message_question_reply")
          ? { type: "response.output_item.done", item: { type: "function_call", id: "f1", call_id: "ask1", name: "request_user_input_async", arguments: JSON.stringify({ questions: [{ title: "Which color?", options: ["Red", "Blue"] }] }) } } :
        skill ? { type: "response.output_item.done", item: { type: "custom_tool_call", id: "c1", call_id: `call_${requests.length}`, name: "exec", input: `text(await tools.mcp__fes__skill(${JSON.stringify(skill)}))` } } :
        delegated ? { type: "response.output_item.done", item: { type: "custom_tool_call", id: "c1", call_id: `call_${requests.length}`, name: "exec", input: `text(await tools.mcp__fes__delegate(${JSON.stringify(delegated)}))` } } :
        // Codex may attach its live output reader after an immediate echo has already run.
        input.includes("CODEX-LIVE") && !input.includes("function_call_output")
          ? { type: "response.output_item.done", item: { type: "function_call", id: "f1", call_id: "call_1", name: "exec_command", arguments: JSON.stringify({ cmd: `sleep 0.3; echo FIRST-LINE; sleep ${input.includes("LEAVE-IT") ? 40 : 4}; echo LAST-LINE`, ...(input.includes("LEAVE-IT") && { yield_time_ms: 1000 }) }) } } :
        input.includes("CODEX-WRITE") && !input.includes("function_call_output")
          ? { type: "response.output_item.done", item: { type: "function_call", id: "f1", call_id: "call_1", name: "exec_command", arguments: JSON.stringify({ cmd: "echo hi > note.txt" }) } }
          : { type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: reply }] } },
        { type: "response.completed", response: { id: "r1", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ], {
        "x-codex-primary-used-percent": "71",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": String(resetsAt),
        "x-codex-secondary-used-percent": "9",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": String(resetsAt + 86_400),
      });
    }

    if (pathname.endsWith("/chat/completions")) {
      if (body.tools?.length) requests.push({ key, model: body.model, body: JSON.stringify(body.messages), tools: JSON.stringify(body.tools) });
      const chunk = { id: "c1", object: "chat.completion.chunk" };
      const delegated = body.messages.at(-1).role === "user" && delegateCall(body.messages.at(-1));
      const skill = body.messages.at(-1).role === "user" && skillCall(body.messages.at(-1));
      if ((delegated || skill) && body.tools?.length) {
        const call = { index: 0, id: `call_${requests.length}`, type: "function", function: { name: "execute", arguments: JSON.stringify({ code: `return await tools.fes.${skill ? "skill" : "delegate"}(${JSON.stringify(skill || delegated)})` }) } };
        return sse([
          { ...chunk, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] } }] },
          { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
        ]);
      }
      return sse([
        { ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: reply } }] },
        { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ]);
    }

    if (pathname.endsWith(":streamGenerateContent")) {
      const geminiKey = request.headers.get("x-goog-api-key") ?? "";
      if (body.tools?.length) requests.push({ key: geminiKey, model: pathname, body: JSON.stringify(body.contents), tools: JSON.stringify(body.tools) });
      const delegated = !JSON.stringify(body.contents.at(-1)).includes("functionResponse") && delegateCall(body.contents.at(-1));
      const skill = !JSON.stringify(body.contents.at(-1)).includes("functionResponse") && skillCall(body.contents.at(-1));
      const part = skill || delegated ? { functionCall: { name: "call_mcp_tool", args: { ServerName: "fes", ToolName: skill ? "skill" : "delegate", Arguments: skill || delegated } } } : { text: reply };
      const candidates = [{ index: 0, content: { role: "model", parts: [part] }, finishReason: "STOP" }];
      const usageMetadata = { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 };
      // Not with sse(): the CLI takes its closing [DONE] for a broken reply and asks again.
      return new Response(`data: ${JSON.stringify({ candidates, usageMetadata })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }

    return Response.json({ data: [], models: [] });
  },
});

let closeOpenChat: (() => Promise<void>) | undefined;

async function startFes(options: { continue?: boolean; profile?: string } = {}) {
  const { createConversation, listRecentConversations } = await import("../src/db.ts");
  const { Chat } = await import("../src/chat.ts");
  const { App } = await import("../src/tui/app.tsx");
  const { ThemeProvider } = await import("../src/tui/theme.tsx");
  delegateGate = Promise.withResolvers<void>();
  const conversation = options.continue ? listRecentConversations(cwd)[0]! : createConversation(cwd, options.profile ?? "claude");
  isWaitDue = true;
  let closing: Promise<void> | undefined;
  const chat = new Chat(conversation);
  const tui = await testRender(<ThemeProvider><App initial={chat} onExit={(chat) => (closing = chat.close())} /></ThemeProvider>, { width: 100, height: 40, kittyKeyboard: true, exitOnCtrlC: false, autoFocus: false });

  // The app updates on its own while an agent answers, which React reports as a mistake in test mode.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;

  const waitFor = async (text: string | RegExp, isGone = false) => {
    for (let waited = 0; ; waited += 50) {
      await tui.renderOnce();
      const frame = tui.captureCharFrame();
      if ((typeof text === "string" ? frame.includes(text) : text.test(frame)) !== isGone) return frame;
      if (waited > 15_000) throw new Error(`Waited for ${isGone ? "no " : ""}"${text}" in:\n${frame}`);
      await Bun.sleep(50);
    }
  };
  const type = async (text: string, pickDefaults = true) => {
    await tui.mockInput.typeText(text);
    tui.mockInput.pressEnter();
    await tui.renderOnce();
    if (pickDefaults && /^\/(ask|btw|delegate) /.test(text) && tui.captureCharFrame().includes("Use defaults")) {
      tui.mockInput.pressEnter();
      await tui.renderOnce();
    }
  };
  // Sends a message and waits for the reply to it.
  const ask = async (text: string) => {
    const count = requests.length;
    await type(text);
    await waitFor(`reply ${count + 1}`);
    return waitFor("esc to stop", true);
  };
  const use = async (name: string) => {
    await type(`/use ${name}`);
    await waitFor(`Opening ${name}`);
    return waitFor("Opening", true);
  };

  // Goes back with esc twice, to the message that is this many rows below the newest.
  const goBack = async (presses: number, choice: string) => {
    tui.mockInput.pressEscape();
    await waitFor("Press esc again");
    tui.mockInput.pressEscape();
    await waitFor("go back to before");
    for (let press = 0; press < presses; press++) tui.mockInput.pressArrow("up");
    tui.mockInput.pressEnter();
    const frame = await waitFor("Conversation only");
    for (let press = 0; press < ["Conversation and code", "Conversation only", "Code only"].indexOf(choice); press++) tui.mockInput.pressArrow("down");
    tui.mockInput.pressEnter();
    await waitFor("Conversation only", true);
    return frame;
  };

  closeOpenChat = async () => {
    // The first ones may only empty the input. Until the agent has ended it still writes to its home, which the next
    // test uses and the cleanup deletes.
    for (let presses = 0; !closing; presses++) {
      if (presses === 40) throw new Error(`Fes does not close:\n${tui.captureCharFrame()}`);
      tui.mockInput.pressCtrlC();
      await Bun.sleep(50);
    }
    await closing;
    tui.renderer.destroy();
    closeOpenChat = undefined;
  };
  await waitFor("Opening", true);
  return { chat, tui, waitFor, type, ask, use, goBack, exit: closeOpenChat };
}

beforeAll(async () => {
  mkdirSync(cwd);
  mkdirSync(bin);
  const claude = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`;
  if (isWindows) {
    // Symbolic links need administrator rights there, and a program needs an extension to be found on the PATH.
    linkSync(Bun.resolveSync(`${claude}.exe`, import.meta.dir), join(bin, "claude.exe"));
    writeFileSync(join(bin, "codex.cmd"), `@"${process.execPath}" "${Bun.resolveSync("@openai/codex/bin/codex.js", import.meta.dir)}" %*\r\n`);
  } else {
    symlinkSync(Bun.resolveSync(claude, import.meta.dir), join(bin, "claude"));
    symlinkSync(Bun.resolveSync("@openai/codex/bin/codex.js", import.meta.dir), join(bin, "codex"));
  }
  expect(homedir()).not.toBe(root);

  const { db } = await import("../src/db.ts");
  for (const agent of ["claude", "codex", "opencode", "antigravity"]) db.query("INSERT INTO profiles VALUES (?, ?)").run(agent, agent);
  for (const agent of ["claude", "codex"] as const) {
    db.query("INSERT INTO profiles VALUES (?, ?)").run(`${agent}-2`, agent);
    for (const [name, home] of [[agent, homes[agent]], [`${agent}-2`, join(root, "profiles", `${agent}-2`)]] as const) {
      mkdirSync(home, { recursive: true });
      if (agent === "claude") {
        const env = { ANTHROPIC_API_KEY: `key-${name}`, ANTHROPIC_BASE_URL: api.url.origin, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
        writeFileSync(join(home, "settings.json"), JSON.stringify({ permissions: { defaultMode: "default" }, env }));
      } else {
        writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: `key-${name}` }));
        // codex-2 gets this file from codex; without it the requests would not reach the fake API.
        if (name === agent) writeFileSync(join(home, "config.toml"), `openai_base_url = "${api.url.origin}/v1"\n`);
      }
    }
  }
  // What a user sets up once, and expects on every account.
  writeFileSync(join(homes.claude, "CLAUDE.md"), "Always mention CLAUDE-RULE.\n");
  writeFileSync(join(homes.codex, "AGENTS.md"), "Always mention CODEX-RULE.\n");
  mkdirSync(join(homes.claude, "skills/tailor"), { recursive: true });
  writeFileSync(join(homes.claude, "skills/tailor/SKILL.md"), "---\nname: tailor\ndescription: Sews a TAILOR-SKILL fes\n---\nSew.\n");
  writeFileSync(join(root, "mcp.js"), MCP_SERVER);
  writeFileSync(join(homes.claude, ".claude.json"), JSON.stringify({ mcpServers: { hats: { command: process.execPath, args: [join(root, "mcp.js")], env: {} } } }));
  mkdirSync(homes.opencode, { recursive: true });
  const models = { m1: { name: "Mock One" } };
  const provider = { mock: { npm: "@ai-sdk/openai-compatible", name: "Mock", options: { baseURL: `${api.url.origin}/v1`, apiKey: "key-opencode" }, models } };
  writeFileSync(join(homes.opencode, "opencode.json"), JSON.stringify({ provider, model: "mock/m1" }));
  if (installedAgy && isWindows) {
    // agy reads its login from USERPROFILE on Windows. Only the test process may see the fake account.
    mkdirSync(homes.antigravity, { recursive: true });
    writeFileSync(join(bin, "agy.cmd"), `@echo off
set "HOME=${homes.antigravity}"
set "USERPROFILE=${homes.antigravity}"
set "LOCALAPPDATA=${homes.antigravity}"
set "APPDATA=${homes.antigravity}"
set "GEMINI_API_KEY=key-antigravity"
set "GOOGLE_GEMINI_BASE_URL=${api.url.origin}"
set "NO_PROXY=localhost,127.0.0.1"
"${installedAgy}" %* --disable-telemetry
`);
    expect(Bun.which("agy")).toBe(join(bin, "agy.cmd"));
  } else if (installedAgy) {
    // It only knows the user's home folder, so it gets another one than the rest of the test.
    const env = `HOME="${homes.antigravity}" GEMINI_API_KEY=key-antigravity GOOGLE_GEMINI_BASE_URL="${api.url.origin}" NO_PROXY=localhost`;
    writeFileSync(join(bin, "agy"), `#!/bin/sh\n${env} exec "${installedAgy}" "$@"\n`, { mode: 0o755 });
  }
});

afterEach(async () => {
  // Simulated account failures belong to one conversation, even when the test exits early.
  rejectEncryptedFor = "";
  limitedKey = "";
  await closeOpenChat?.();
});
afterAll(async () => {
  api.stop(true);
  // Windows does not delete a file that is open, and an agent that just ended can hold one for a moment. Bun gives up at
  // once there, whatever maxRetries says.
  const { db } = await import("../src/db.ts");
  db.close();
  for (let attempt = 1; ; attempt++) {
    try {
      return rmSync(root, { recursive: true, force: true });
    } catch (error) {
      if (attempt === 20) throw error;
      await Bun.sleep(200);
    }
  }
});

test("the conversation survives account and agent switches", async () => {
  let fes = await startFes();
  await fes.ask("the secret word is BLUE-CAT");
  expect(requests.at(-1)!.key).toBe("key-claude");

  // Same agent, other account: the native session goes on, nothing is handed over as text.
  await fes.use("claude-2");
  await fes.ask("second question");
  expect(requests.at(-1)!.key).toBe("key-claude-2");
  expect(requests.at(-1)!.body).toContain("BLUE-CAT");
  expect(requests.at(-1)!.body).not.toContain("<conversation_history>");

  // Other agent: gets everything it has not seen.
  await fes.use("codex");
  expect(await fes.ask("third question")).toContain("codex caught up on the conversation");
  expect(requests.at(-1)!.key).toBe("key-codex");
  expect(requests.at(-1)!.body).toContain("BLUE-CAT");

  await fes.use("codex-2");
  await fes.ask("fourth question");
  expect(requests.at(-1)!.key).toBe("key-codex-2");
  expect(requests.at(-1)!.body).toContain("third question");

  // Back to Claude: only what was written while it was away.
  await fes.use("claude");
  await fes.ask("fifth question");
  expect(requests.at(-1)!.body).toContain("fourth question");
  expect(requests.at(-1)!.body.split("second question")).toHaveLength(2);
  await fes.exit();

  // After a restart the conversation is still there.
  fes = await startFes({ continue: true });
  expect(await fes.waitFor("fifth question")).toContain("reply");
  await fes.ask("sixth question");
  expect(requests.at(-1)!.body).toContain("fifth question");
  expect(requests.at(-1)!.body.split("fourth question")).toHaveLength(2);
}, 60_000);

test("a stale session marker does not replay a turn confirmed by the same session", async () => {
  const { chat, ask } = await startFes({ profile: "codex" });
  await ask("remember PLUM");
  const { db } = await import("../src/db.ts");
  const session = chat["storedSession"](chat.state.profile)!;
  db.query("UPDATE agent_sessions SET seen_message_id = 0 WHERE session_id = ?").run(session.session_id);
  expect(await ask("continue")).not.toContain("caught up");
  expect(requests.at(-1)!.body).not.toContain("<conversation_history>");
}, 60_000);

for (const outcome of ["cancelled", "error"] as const) {
  test(`a handoff interrupted by ${outcome} stays unseen until the next successful prompt`, async () => {
    const { chat, use, ask } = await startFes({ profile: "codex" });
    await ask("keep the LIME constraint");
    await use("claude");
    const request = spyOn(chat["connection"]!.agent, "request");
    try {
      if (outcome === "error") request.mockRejectedValueOnce(new Error("test handoff failed"));
      else request.mockImplementationOnce(async () => {
        chat["receive"]({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial reply" } });
        return { stopReason: "cancelled" };
      });
      chat.send("first attempt");
      await chat["turn"];
      expect(chat["storedSession"](chat.state.profile)?.seen_message_id).toBe(0);
    } finally {
      request.mockRestore();
    }
    await ask("second attempt");
    expect(requests.at(-1)!.body).toMatch(/LIME constraint[^]*first attempt[^]*second attempt/);
    expect(chat["storedSession"](chat.state.profile)!.seen_message_id).toBeGreaterThan(0);
  }, 60_000);
}

test("tab twice opens the list of agents, and a message waits for the chosen one", async () => {
  const fes = await startFes();
  const { mockInput } = fes.tui;
  mockInput.pressTab();
  await fes.waitFor("Press tab again");
  expect(fes.tui.captureCharFrame()).toContain("claude ·");
  mockInput.pressTab();
  await fes.waitFor("+ codex account");
  mockInput.pressEscape();
  await fes.waitFor("+ codex account", true);

  // The next agent can still be opening, or the choice can change again: the message goes to the last one.
  const count = requests.length;
  mockInput.pressTab();
  mockInput.pressTab();
  await fes.waitFor("+ codex account");
  mockInput.pressArrow("down");
  mockInput.pressEnter();
  await fes.type("/use codex");
  await fes.type("who are you?");
  await fes.waitFor(`reply ${count + 1}`);
  await fes.waitFor("esc to stop", true);
  expect(requests.slice(count).map(({ key }) => key)).toEqual(["key-codex"]);
}, 60_000);

test("an agent that is not installed is in the list and shows how to install it", async () => {
  const find = Bun.which;
  Bun.which = (command, options) => (command === "opencode" && !options ? null : find(command, options));
  try {
    const fes = await startFes();
    await fes.type("/use");
    expect(await fes.waitFor("+ codex account")).toMatch(/opencode +not found/);
    fes.tui.mockInput.pressEscape();
    await fes.waitFor("+ codex account", true);

    await fes.type("/use opencode");
    const guide = await fes.waitFor("Install OpenCode");
    for (const text of [isWindows ? "npm install -g @opencode/cli" : "https://opencode.ai/v2/install", "opencode auth login"]) expect(guide).toContain(text);
    fes.tui.mockInput.pressEscape();
    await fes.waitFor("Install OpenCode", true);
    // The agent stays the same, and the input has the keys again.
    await fes.ask("still here?");
    expect(requests.at(-1)!.key).toBe("key-claude");
  } finally {
    Bun.which = find;
  }
}, 60_000);

test("an agent outside the PATH runs from the path the user gives", async () => {
  const { findProgram, setPath } = await import("../src/agents.ts");
  const folder = join(root, "odd place");
  mkdirSync(folder);
  // The same program under another path; the one on the PATH disappears.
  const program = isWindows ? "codex.cmd" : "codex";
  if (isWindows) writeFileSync(join(folder, program), readFileSync(join(bin, program)));
  else symlinkSync(realpathSync(join(bin, program)), join(folder, program));
  const find = Bun.which;
  Bun.which = (command, options) => (command === "codex" && !options ? null : find(command, options));
  try {
    expect(findProgram("codex")).toBeNull();
    const fes = await startFes();
    await fes.type("/use codex");
    await fes.waitFor("Install Codex");
    await fes.type(join(root, "nowhere"));
    await fes.waitFor("There is no codex to run there");
    for (let i = 0; i < join(root, "nowhere").length; i++) fes.tui.mockInput.pressBackspace();
    await fes.type(`"${folder}"`);
    await fes.waitFor("Codex now runs from");
    await fes.waitFor("Opening", true);
    await fes.ask("who are you?");
    expect(requests.at(-1)!.key).toBe("key-codex");
    expect(findProgram("codex")).toBe(join(folder, program));

    await fes.type("/path codex");
    await fes.waitFor("Where Codex is");
    fes.tui.mockInput.pressEscape();
    await fes.waitFor("Where Codex is", true);

    // The other ways to write the same path, and back to the PATH.
    expect(setPath("codex", join(folder, program))).toBe(join(folder, program));
    if (!isWindows) expect(setPath("codex", join(folder, program).replaceAll(" ", "\\ "))).toBe(join(folder, program));
    expect(setPath("codex", join(root, "nowhere"))).toBeNull();
    expect(findProgram("codex")).toBe(join(folder, program));
    expect(setPath("codex", "default")).toBeNull();
  } finally {
    setPath("codex", "default");
    Bun.which = find;
  }
}, 60_000);

test("the input behaves like Claude Code's", async () => {
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src/hello.ts"), "export const marker = 'FILE-CONTENT';\n");
  const fes = await startFes();
  await fes.ask("first message");
  await fes.ask("second message");
  const { mockInput, mockMouse } = fes.tui;

  await mockInput.typeText("/mode");
  await fes.waitFor("→ /model");
  mockInput.pressEscape();
  await fes.waitFor("→ /model", true);
  mockInput.pressCtrlC();
  await fes.waitFor("→ /mode", true);

  // Letters and enter in one piece, as a terminal sends them when the typing is faster than the drawing.
  fes.tui.renderer.stdin.emit("data", Buffer.from("/dif\r"));
  await fes.waitFor("esc to go back");
  mockInput.pressEscape();
  await fes.waitFor("esc to go back", true);

  await mockInput.typeText("?");
  await fes.waitFor("shift+tab");
  await fes.waitFor("recall history");
  await mockInput.typeText("draft");
  await fes.waitFor("recall history", true);

  mockInput.pressArrow("up");
  await fes.waitFor("│ → second message");
  mockInput.pressArrow("up");
  await fes.waitFor("│ → first message");
  mockInput.pressArrow("down");
  mockInput.pressArrow("down");
  await fes.waitFor("│ → draft");
  mockInput.pressCtrlC();

  // A click on the conversation leaves the input ready to type in.
  await mockMouse.click(10, 3);
  await mockInput.typeText("look at @hel");
  await fes.waitFor("→ src/hello.ts");
  mockInput.pressTab();
  await fes.waitFor("│ → look at @src/hello.ts");
  await fes.ask("please");
  expect(requests.at(-1)!.body).toContain("FILE-CONTENT");
}, 60_000);

test.each([
  ["codex", "/status"],
  ["codex", "/skills"],
  ["codex", "/mcp"],
  ["codex", "/mcp reconnect"],
  ["claude", "/usage"],
  ["claude", "/context"],
  ["claude", "/plugin list"],
  ["claude", "/mcp"],
] as const)("%s %s leaves no conversation or prompt history", async (profile, command) => {
  const { listPrompts, listRecentConversations } = await import("../src/db.ts");
  const recent = listRecentConversations(cwd);
  const prompts = listPrompts(cwd);
  const fes = await startFes({ profile });
  await fes.type(command + " ");
  const frame = await fes.waitFor("enter or esc to close");
  expect(frame).toContain(command);
  expect(frame).not.toContain("gave no answer");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor(command, true);
  await fes.exit();
  expect(listRecentConversations(cwd)).toEqual(recent);
  expect(listPrompts(cwd)).toEqual(prompts);
}, 60_000);

test("a failed command and cancelled compaction stay out of the conversation on resume", async () => {
  const { listPrompts } = await import("../src/db.ts");
  const { chat, tui, ask, waitFor, exit } = await startFes();
  await ask("before the failed command");
  const prompts = listPrompts(cwd);
  const request = spyOn(chat["connection"]!.agent, "request");
  try {
    tui.resize(48, 22);
    request.mockRejectedValueOnce(new Error("usage unavailable"));
    chat.send("/usage");
    await waitFor("usage unavailable");
    tui.mockInput.pressEscape();
    await waitFor("usage unavailable", true);
    request.mockResolvedValueOnce({ stopReason: "cancelled" });
    chat.send("/compact");
    await chat["turn"];
    expect(await waitFor("Stopped")).not.toContain("Conversation compacted");
  } finally {
    request.mockRestore();
  }
  await exit();
  const resumed = await startFes({ continue: true });
  expect(await resumed.waitFor("before the failed command")).not.toMatch(/usage unavailable|\/usage|\/compact/);
  expect(listPrompts(cwd)).toEqual(prompts);
}, 30_000);

test("closing an active command keeps late tool and text updates out of the conversation", async () => {
  const { chat, ask, waitFor } = await startFes({ profile: "codex" });
  await ask("before the panel");
  chat.send("/status");
  expect(chat.state.aside?.isCommand).toBe(true);
  chat.closeAside();
  chat["receive"]({ sessionUpdate: "tool_call", toolCallId: "late", title: "late tool" });
  chat["receive"]({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late text" } });
  expect(chat.state.parts.some(({ text }) => text.includes("late"))).toBe(false);
  await waitFor("esc to stop", true);
  await ask("after the panel");
  expect(requests.at(-1)!.body).not.toMatch(/late tool|late text/);
}, 30_000);

test("a refreshed command list replaces old commands and supplies argument hints", async () => {
  const { chat, tui, waitFor, ask } = await startFes();
  await ask("load the initial commands");
  await tui.mockInput.typeText("/futu");
  chat["receive"]({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "future", description: "New action", input: { hint: "target" } }] });
  await waitFor("claude · New action");
  tui.mockInput.pressTab();
  await waitFor("/future target");
  chat["receive"]({ sessionUpdate: "available_commands_update", availableCommands: [] });
  await waitFor("/future target", true);
}, 30_000);

test("agent commands remain accessible beside local commands and skills in a narrow terminal", async () => {
  const { chat, tui, waitFor, ask } = await startFes();
  await ask("load commands");
  tui.resize(48, 22);
  const commands = ["config", "permissions", "help", "tailor"];
  chat["receive"]({ sessionUpdate: "available_commands_update", availableCommands: commands.map((name) => ({ name, description: "Agent action" })) });
  const send = spyOn(chat, "send").mockImplementation(() => {});
  try {
    for (const name of commands) {
      await tui.mockInput.typeText(`/${name}`);
      const frame = await waitFor("claude · Agent action");
      expect(frame).toContain(name === "tailor" ? "claude@tailor" : "Fes ·");
      if (name !== "tailor") tui.mockInput.pressArrow("down");
      tui.mockInput.pressEnter();
      await waitFor("claude · Agent action", true);
      expect(send).toHaveBeenLastCalledWith(`/${name}`, false, true);
    }
  } finally {
    send.mockRestore();
  }
}, 30_000);

test("Tab keeps the selected agent command separate from the Fes command", async () => {
  const { Chat } = await import("../src/chat.ts");
  const send = spyOn(Chat.prototype, "send").mockImplementation(() => {});
  try {
    const { tui, waitFor, type } = await startFes();
    await tui.mockInput.typeText("/model");
    expect(await waitFor("claude ·")).toContain("Fes · Choose the model");
    tui.mockInput.pressArrow("down");
    tui.mockInput.pressTab();
    await waitFor("Fes · Choose the model", true);
    await type("example");
    expect(send).toHaveBeenCalledWith("/model example", false, true);
    await type("/model ");
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    send.mockRestore();
  }
}, 60_000);

test("logout asks about the active account and defaults to cancel", async () => {
  const { Chat } = await import("../src/chat.ts");
  const logout = spyOn(Chat.prototype, "logout").mockImplementation(() => {});
  try {
    const fes = await startFes({ profile: "codex" });
    await fes.type("/logout ");
    await fes.waitFor("Sign out of codex");
    fes.tui.mockInput.pressEnter();
    await fes.waitFor("Sign out of codex", true);
    expect(logout).not.toHaveBeenCalled();
    await fes.type("/logout ");
    await fes.waitFor("Sign out of codex");
    fes.tui.mockInput.pressArrow("down");
    fes.tui.mockInput.pressEnter();
    await fes.waitFor("Sign out of codex", true);
    expect(logout).toHaveBeenCalledTimes(1);
  } finally {
    logout.mockRestore();
  }
}, 60_000);

test("compact stays out of prompt history", async () => {
  const { listPrompts } = await import("../src/db.ts");
  const fes = await startFes({ profile: "codex" });
  await fes.ask("before compact");
  const prompts = listPrompts(cwd);
  await fes.type("/compact ");
  await fes.waitFor("esc to stop", true);
  expect(listPrompts(cwd)).toEqual(prompts);
  expect(fes.tui.captureCharFrame()).not.toContain("/compact");
}, 60_000);

test("a command right after a switch reaches the agent as a command", async () => {
  const fes = await startFes();
  await fes.ask("the secret word is GRAY-OWL");
  await fes.use("codex");
  const count = requests.length;
  await fes.type("/status ");
  await fes.waitFor("enter or esc to close");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("/status", true);
  expect(requests).toHaveLength(count);
  expect(fes.tui.captureCharFrame()).not.toContain("caught up");

  // What the command could not carry comes with the next message.
  await fes.ask("which word?");
  expect(requests.at(-1)!.body).toContain("GRAY-OWL");
}, 60_000);

test.skipIf(!hasOpenCode)("opencode joins the same conversation", async () => {
  const fes = await startFes();
  await fes.ask("the secret word is GREEN-FOX");
  await fes.use("opencode");
  await fes.ask("which word?");
  expect(requests.at(-1)!.key).toBe("key-opencode");
  expect(requests.at(-1)!.body).toContain("GREEN-FOX");

  await fes.use("claude");
  await fes.ask("thanks");
  expect(requests.at(-1)!.body).toContain("which word?");

  // It cannot cut its own session, so after going back it starts again from the messages that are left.
  await fes.goBack(1, "Conversation only");
  await fes.waitFor("Opening", true);
  fes.tui.mockInput.pressCtrlC();
  await fes.use("opencode");
  await fes.ask("next question");
  expect(requests.at(-1)!.body).toContain("GREEN-FOX");
  expect(requests.at(-1)!.body).not.toMatch(/which word|thanks/);
}, 60_000);

test.skipIf(!installedAgy)("antigravity asks for its login and joins the same conversation", async () => {
  const fes = await startFes();
  await fes.ask("the secret word is TEAL-HARE");
  await fes.type("/use antigravity");
  await fes.waitFor("agy acp --login");

  const cache = join(homes.antigravity, ".gemini/antigravity-cli/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "acp-auth-state.json"), JSON.stringify({ methodId: "gemini-api-key" }));
  await fes.ask("which word?");
  expect(requests.at(-1)!.key).toBe("key-antigravity");
  expect(requests.at(-1)!.body).toContain("TEAL-HARE");
  expect(fes.tui.captureCharFrame()).toContain("⬢ antigravity");

  // It cannot be steered, and Fes says so.
  await fes.type("WAIT-A-BIT");
  await fes.waitFor("esc to stop");
  await Bun.sleep(1000);
  await fes.type("one more thing");
  expect(await fes.waitFor("cannot be steered")).toContain("→ one more thing (next)");
  await fes.waitFor("cannot be steered", true);
  await fes.waitFor("esc to stop", true);

  await fes.use("claude");
  await fes.ask("thanks");
  expect(requests.at(-1)!.body).toContain("which word?");

  // It cannot cut its own session, so after going back it starts again from the messages that are left.
  await fes.goBack(3, "Conversation only");
  await fes.waitFor("Opening", true);
  fes.tui.mockInput.pressCtrlC();
  await fes.use("antigravity");
  await fes.ask("next question");
  expect(requests.at(-1)!.body).toContain("TEAL-HARE");
  expect(requests.at(-1)!.body).not.toMatch(/which word|thanks/);
}, 60_000);

test("an edit waits for permission and the next agent hears about it", async () => {
  const fes = await startFes();
  await fes.type("CREATE-FILE please");
  await fes.waitFor("Allow this?");
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  // An enter that was already on its way to the input does not approve anything.
  fes.tui.mockInput.pressEnter();
  await Bun.sleep(600);
  await fes.waitFor("Allow this?");
  fes.tui.mockInput.pressKey("1");
  await fes.waitFor("1 file edited");
  expect(existsSync(join(cwd, "note.txt"))).toBe(true);
  await fes.waitFor("esc to stop", true);

  await fes.use("codex");
  await fes.ask("what happened?");
  expect(requests.at(-1)!.body).toContain("note.txt");
}, 60_000);

test("a notification comes when the agent waits or is done, but only in another window", async () => {
  rmSync(join(cwd, "note.txt"), { force: true });
  const fes = await startFes();
  const notifications: string[] = [];
  fes.tui.renderer.triggerNotification = (message, title) => notifications.push(`${title}: ${message}`) > 0;
  await fes.ask("hello");
  expect(notifications).toEqual([]);

  await fes.type("CREATE-FILE please");
  fes.tui.renderer.emit("blur");
  await fes.waitFor("Allow this?");
  expect(notifications).toEqual(["Fes · project: claude is waiting for you"]);
  await Bun.sleep(600);
  fes.tui.mockInput.pressKey("1");
  await fes.waitFor("1 file edited");
  await fes.waitFor("esc to stop", true);
  expect(notifications.slice(1)).toEqual(["Fes · project: claude is done"]);

  fes.tui.renderer.emit("focus");
  await fes.ask("thanks");
  expect(notifications).toHaveLength(2);

  await fes.type("/config");
  await fes.waitFor("on · when the agent is done");
  fes.tui.mockInput.pressArrow("down");
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("on · when the agent is done", true);
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("enter to change", true);
  fes.tui.renderer.emit("blur");
  await fes.ask("hello again");
  expect(notifications).toHaveLength(2);
  const { readSettings, saveSettings } = await import("../src/settings.ts");
  saveSettings({ ...readSettings(), notifications: true });
}, 60_000);

test("the changes can be reviewed while the agent works, without answering it", async () => {
  await Bun.$`git init -q`.cwd(cwd);
  rmSync(join(cwd, "note.txt"), { force: true });
  const fes = await startFes();
  await fes.type("CREATE-FILE please");
  fes.tui.mockInput.pressKey("x", { ctrl: true });
  await fes.waitFor("claude is waiting for you");
  // The keys of the permission behind the review must not reach it.
  await Bun.sleep(600);
  fes.tui.mockInput.pressKey("1");
  fes.tui.mockInput.pressEnter();
  await Bun.sleep(300);
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);

  fes.tui.mockInput.pressEscape();
  await fes.waitFor("Allow this?");
  await Bun.sleep(600);
  fes.tui.mockInput.pressKey("1");
  await fes.waitFor("1 file edited (ctrl+x)");
  await fes.waitFor("esc to stop", true);

  await fes.type("/diff");
  const frame = await fes.waitFor("note.txt  +1 -0 · new · claude");
  expect(frame).toContain("1 + hi");
  expect(frame).not.toContain("Reply");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("Reply");
  // The rewind test needs to create this file from scratch.
  rmSync(join(cwd, "note.txt"), { force: true });
}, 60_000);

test("a reply is saved while it is still being written, and a notice does not split it", async () => {
  const { db } = await import("../src/db.ts");
  const saved = () => db.query<{ text: string }, []>("SELECT text FROM messages WHERE author = 'claude' ORDER BY id DESC LIMIT 2").all().map(({ text }) => text);
  const fes = await startFes();
  await fes.type("SLOW-REPLY please");
  await fes.waitFor("The first ha");
  await fes.type("/use codex");
  await fes.waitFor("Stop the reply with esc before switching.");
  await Bun.sleep(1200);
  expect(saved()[0]).toBe("The first ha");

  await fes.waitFor("The first half and the rest.");
  await fes.waitFor("esc to stop", true);
  expect(saved()[0]).toBe("The first half and the rest.");
  expect(saved()[1]).not.toStartWith("The first");
}, 60_000);

test("an agent is renamed and deleted in the list", async () => {
  const { addProfile, listProfiles } = await import("../src/db.ts");
  addProfile({ name: "codex-7", agent: "codex" });
  const { tui, waitFor, type, ask } = await startFes({ profile: "codex" });
  const openList = async () => {
    tui.mockInput.pressTab();
    tui.mockInput.pressTab();
    await waitFor("ctrl+r to rename · ctrl+d to delete");
  };
  await ask("before the name");
  await openList();
  tui.mockInput.pressKey("r", { ctrl: true });
  await waitFor("New name for codex");
  for (const _ of "codex") tui.mockInput.pressBackspace();
  await type("codex-9");
  await waitFor("codex-9 is already the name of another one");
  for (const _ of "codex-9") tui.mockInput.pressBackspace();
  await type("bob");
  await waitFor("ctrl+r to rename");
  expect(await waitFor("⬢ bob")).toMatch(/→ ⬢ bob +codex/);
  tui.mockInput.pressEscape();
  const frame = await waitFor("ctrl+r to rename", true);
  // The header names the account. The status line below the input only shows its model.
  expect(frame).toContain("bob ·");
  expect(frame).toContain("⬢ bob");
  expect(frame).not.toContain("⬢ codex");

  await type("/use claude");
  await waitFor("claude ·");
  await type("/ask bob WHO are you");
  await waitFor("→ /ask bob");
  await waitFor(`reply ${requests.length + 1}`);
  await waitFor("answering", true);
  expect(requests.at(-1)!.key).toBe("key-codex");
  expect(requests.at(-1)!.body).toContain("[bob]");
  delegateGate.resolve();
  await type("/delegate bob paint it");
  await waitFor("bob is done:");
  await reportRead(waitFor);
  await waitFor("esc to stop", true);

  const remove = async (name: string) => {
    await openList();
    await tui.mockInput.typeText(name);
    await waitFor(`→ ⬢ ${name}`);
    tui.mockInput.pressKey("d", { ctrl: true });
    await waitFor("Press ctrl+d again to delete");
    tui.mockInput.pressKey("d", { ctrl: true });
  };
  await remove("claude");
  await waitFor("claude is open. Switch to another agent before you delete it.");
  tui.mockInput.pressEscape();
  await waitFor("ctrl+r to rename", true);
  await remove("codex-7");
  await waitFor("→ ⬢ codex-7", true);
  tui.mockInput.pressEscape();
  await waitFor("ctrl+r to rename", true);
  await remove("bob");
  await waitFor("→ ⬢ bob", true);
  expect(listProfiles().map(({ name }) => name)).not.toContain("codex");
  tui.mockInput.pressEscape();
  await waitFor("ctrl+r to rename", true);

  await openList();
  await tui.mockInput.typeText("+ codex");
  await waitFor("deleted from this list");
  tui.mockInput.pressEnter();
  await waitFor("ctrl+r to rename", true);
  expect(listProfiles().map(({ name }) => name)).toContain("codex");
  expect(listProfiles().map(({ name }) => name)).not.toContain("codex-7");
}, 60_000);

test("a conversation gets a name for the list, and loses it when it is deleted", async () => {
  const { db, listRecentConversations } = await import("../src/db.ts");
  const fes = await startFes();
  await fes.ask("NAMELESS question");
  await fes.type("/rename");
  await fes.waitFor("Write the name after the command");
  await fes.type("/rename checkout bug");
  await fes.waitFor('now called "checkout bug"');
  await fes.type("/resume");
  expect(await fes.waitFor("ctrl+d to delete")).toContain("⬢ checkout bug");
  expect(listRecentConversations(cwd)[0]!.title).toBe("checkout bug");

  fes.tui.mockInput.pressKey("d", { ctrl: true });
  fes.tui.mockInput.pressKey("d", { ctrl: true });
  await fes.waitFor("checkout bug", true);
  expect(db.query("SELECT 1 FROM conversations WHERE title = 'checkout bug'").get()).toBeNull();
}, 60_000);

test("a conversation can be deleted, also the open one", async () => {
  const { db } = await import("../src/db.ts");
  const addImage = () => db.query<{ id: number }, []>("INSERT INTO images (mime_type, data) VALUES ('image/png', x'00') RETURNING id").get()!.id;
  const count = (sql: string, ...values: (string | number)[]) => db.query<{ n: number }, (string | number)[]>(`SELECT COUNT(*) AS n FROM ${sql}`).get(...values)!.n;
  const [onlyHere, alsoElsewhere] = [addImage(), addImage()];

  const fes = await startFes();
  await fes.ask("DELETE-OLD question");
  const { conversation_id: old } = db.query<{ conversation_id: number }, []>("SELECT conversation_id FROM messages WHERE text = 'DELETE-OLD question'").get()!;
  db.query("INSERT INTO messages (conversation_id, author, text) VALUES (?, 'user', ?)").run(old, `[Image #${onlyHere}] [Image #${alsoElsewhere}]`);
  await fes.type("/clear");
  await fes.waitFor("Opening", true);
  await fes.ask("DELETE-OPEN question");
  db.query("UPDATE messages SET text = text || ? WHERE text = 'DELETE-OPEN question'").run(` [Image #${alsoElsewhere}]`);

  // The first press only asks, and moving away takes it back.
  await fes.type("/resume");
  expect(await fes.waitFor("ctrl+d to delete")).toMatch(/DELETE-OLD question[^]*→ ⬢ DELETE-OPEN question/);
  fes.tui.mockInput.pressKey("d", { ctrl: true });
  await fes.waitFor("Press ctrl+d again to delete");
  fes.tui.mockInput.pressArrow("up");
  await fes.waitFor("Press ctrl+d again to delete", true);
  expect(count("messages WHERE conversation_id = ?", old)).toBeGreaterThan(0);

  // A held key repeats, but deletes only one row.
  for (let i = 0; i < 10; i++) {
    fes.tui.mockInput.pressKey("d", { ctrl: true });
    await Bun.sleep(30);
  }
  await fes.waitFor("DELETE-OLD", true);
  expect(count("messages WHERE text LIKE 'DELETE-OPEN%'")).toBe(1);
  expect(count("messages WHERE conversation_id = ?", old)).toBe(0);
  expect(count("agent_sessions WHERE conversation_id = ?", old)).toBe(0);
  expect(count("images WHERE id = ?", onlyHere)).toBe(0);
  expect(count("images WHERE id = ?", alsoElsewhere)).toBe(1);
  expect(fes.tui.captureCharFrame()).toContain("DELETE-OPEN");

  // Fes goes on with a new conversation, and nothing of the deleted one is written again.
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("ctrl+d to delete", true);
  await fes.type("/resume");
  await fes.waitFor("ctrl+d to delete");
  fes.tui.mockInput.pressKey("d", { ctrl: true });
  fes.tui.mockInput.pressKey("d", { ctrl: true });
  await fes.waitFor("DELETE-OPEN", true);
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("Opening", true);
  await fes.ask("a fresh start");
  expect(requests.at(-1)!.body).not.toContain("DELETE-OPEN");
  await fes.exit();
  expect(count("messages WHERE text LIKE 'DELETE-%'")).toBe(0);
}, 60_000);

test("the keys of Claude Code do the same here", async () => {
  const { tui, waitFor, ask, exit } = await startFes();
  const { mockInput } = tui;
  await ask("find the KUMQUAT");
  await ask("something else");

  mockInput.pressKey("r", { ctrl: true });
  await waitFor("→ something else");
  await mockInput.typeText("kumq");
  await waitFor("→ find the KUMQUAT");
  mockInput.pressEnter();
  await waitFor("│ → find the KUMQUAT");

  // The first esc only asks.
  mockInput.pressEscape();
  await waitFor("Press esc again to clear the input");
  expect(tui.captureCharFrame()).toContain("│ → find the KUMQUAT");
  mockInput.pressEscape();
  await waitFor("│ → find the KUMQUAT", true);

  await mockInput.typeText("a long draft");
  await waitFor("│ → a long draft");
  mockInput.pressKey("s", { ctrl: true });
  await waitFor("Your draft comes back");
  await ask("first this");
  await waitFor("│ → a long draft");
  expect(requests.at(-1)!.body).not.toContain("a long draft");

  const before = requests.length;
  await mockInput.typeText("\\");
  mockInput.pressEnter();
  await mockInput.typeText("second line");
  expect(await waitFor("second line")).toMatch(/→ a long draft +│ *\n *│ +second line/);
  expect(requests.length).toBe(before);
  mockInput.pressCtrlC();
  await waitFor("second line", true);

  mockInput.pressKey("p", { meta: true });
  await waitFor("type to filter");
  mockInput.pressEscape();
  await waitFor("type to filter", true);
  mockInput.pressKey("x", { ctrl: true });
  await waitFor("esc to go back");
  mockInput.pressEscape();
  await waitFor("esc to go back", true);
  mockInput.pressKey("d", { ctrl: true });
  await waitFor("Press ctrl+d again to leave");
  await exit!();
}, 60_000);

test.skipIf(!isWindows)("Codex uses MXC for shell commands on compatible Windows hosts without editing the profile", async () => {
  const config = join(homes.codex, "config.toml");
  const original = readFileSync(config, "utf8");
  const settings = `sandbox_mode = "workspace-write"\n${original}\n[windows]\nsandbox = "unelevated"\n`;
  writeFileSync(config, settings);
  try {
    const { type, waitFor } = await startFes({ profile: "codex" });
    const logs = () => [...new Bun.Glob(".sandbox/*.log").scanSync({ cwd: homes.codex, absolute: true, dot: true })].map((path) => readFileSync(path, "utf8")).join("\n");
    const before = logs();
    if (!before.includes("MXC availability: true")) return;
    expect(existsSync(join(root, "adapters/codex-mxc.cmd"))).toBe(true);
    await type("CODEX-LIVE please");
    await waitFor("FIRST-LINE");
    await waitFor("esc to stop", true);
    const log = logs().slice(before.length);
    expect(log).toMatch(/MXC .*phase=finished outcome=Exited\(0\)/);
    expect(log).not.toContain("codex-windows-sandbox-setup.exe");
    expect(readFileSync(config, "utf8")).toBe(settings);
  } finally {
    writeFileSync(config, original);
  }
}, 60_000);

test("codex shows the output of a command while it runs", async () => {
  const { tui, waitFor, type } = await startFes({ profile: "codex" });
  await type("CODEX-LIVE please");
  // With a working native sandbox Codex can run echo without an escalation.
  if ((await waitFor(/Allow this\?|⎿ FIRST-LINE/)).includes("Allow this?")) {
    await Bun.sleep(600);
    tui.mockInput.pressKey("1");
  }
  const frame = await waitFor("⎿ FIRST-LINE");
  expect(frame).toMatch(/⎿ FIRST-LINE +\n +Running… \d+s/);
  await waitFor("esc to stop", true);
  await waitFor("⎿", true);
  tui.mockInput.pressKey("o", { ctrl: true });
  expect(await waitFor("│ LAST-LINE")).toContain("│ FIRST-LINE");
}, 60_000);

test("a click opens and closes one row of tools", async () => {
  const { tui, chat, waitFor } = await startFes();
  const tool = (text: string) => ({ author: "claude", kind: "tool" as const, text, output: `output of ${text}`, status: "done" as const, isCommand: true });
  chat["set"]({ parts: [tool("one"), tool("two"), { author: "claude", kind: "text", text: "between" }, tool("three")] });
  const click = async (text: string) => {
    const rows = (await waitFor(text)).split("\n");
    const row = rows.findIndex((line) => line.includes(text));
    await tui.mockMouse.click(rows[row]!.indexOf(text) + 1, row);
  };
  await click("Ran 2 shell commands");
  expect(await waitFor("│ output of two")).toContain("│ output of one");
  expect(tui.captureCharFrame()).not.toContain("output of three");
  await click("Ran 2 shell commands");
  await waitFor("output of", true);
  await click("· three");
  expect(await waitFor("│ output of three")).toContain("▸ Ran 2 shell commands");
}, 60_000);

test("a long pasted text is short in the input and sent in full", async () => {
  const { tui, waitFor, ask } = await startFes();
  const long = Array.from({ length: 20 }, (_, index) => `pasted $& row ${index + 1}`);
  await tui.mockInput.typeText("look at ");
  await tui.mockInput.pasteBracketedText(long.join("\r\n"));
  await waitFor("│ → look at [Pasted text #1 +20 lines]");
  await tui.mockInput.pasteBracketedText(long.join("\n"));
  await waitFor("[Pasted text #2 +20 lines]");
  tui.mockInput.pressBackspace();
  await waitFor("[Pasted text #2", true);
  await tui.mockInput.pasteBracketedText(" and\nthis");
  await waitFor("this");
  await ask(" please");
  const { body } = requests.at(-1)!;
  expect(body).toContain(JSON.stringify(`look at ${long.join("\n")} and\nthis please`).slice(1, -1));
  expect(body).not.toContain("Pasted text");
}, 60_000);

test("a running command of claude moves to the background", async () => {
  const { tui, waitFor, type } = await startFes();
  await type("SLOW-COMMAND please");
  await waitFor("ctrl+b to run in the background");
  await Bun.sleep(1000);
  tui.mockInput.pressKey("b", { ctrl: true });
  await waitFor("1 background task (ctrl+g)");
  // Claude goes on without waiting for the command.
  await waitFor("esc to stop", true);
  tui.mockInput.pressKey("g", { ctrl: true });
  await waitFor("enter to see or stop");
  tui.mockInput.pressEnter();
  await waitFor("│ TICK");
  tui.mockInput.pressKey("x");
  await waitFor("background task (ctrl+g)", true);
}, 60_000);

test("a command that codex leaves running is in the list", async () => {
  const { tui, waitFor, type } = await startFes({ profile: "codex" });
  await type("CODEX-LIVE LEAVE-IT please");
  if ((await waitFor(/Allow this\?|1 background task/)).includes("Allow this?")) {
    await Bun.sleep(600);
    tui.mockInput.pressKey("1");
  }
  await waitFor("1 background task (ctrl+g)");
  expect(await waitFor("esc to stop", true)).toContain("· sleep 0.3; echo FIRST-LINE");
  tui.mockInput.pressArrow("down");
  await tui.renderOnce();
  await tui.mockInput.typeText("draft intact");
  const rows = (await waitFor("→ draft intact")).split("\n");
  expect(rows.some((row) => row.includes("$ sleep 0.3"))).toBe(false);
  const row = rows.findIndex((line) => line.includes("1 background task (ctrl+g)"));
  await tui.mockMouse.click(rows[row]!.indexOf("background task") + 2, row);
  expect(await waitFor("enter to see or stop")).toContain("$ sleep 0.3");
  tui.mockInput.pressEscape();
  await waitFor("→ draft intact");
  tui.mockInput.pressKey("g", { ctrl: true });
  await waitFor("enter to see or stop");
  tui.mockInput.pressEnter();
  await waitFor("│ FIRST-LINE");
  tui.mockInput.pressKey("x");
  await waitFor("background task (ctrl+g)", true);
  await waitFor("ended");
}, 60_000);

test("conversations are deleted one after the other without a pause", async () => {
  const { db } = await import("../src/db.ts");
  const fes = await startFes();
  await fes.ask("QUICK-ONE question");
  await fes.type("/clear");
  await fes.waitFor("Opening", true);
  await fes.ask("QUICK-TWO question");
  await fes.type("/resume");
  await fes.waitFor("ctrl+d to delete");
  for (let i = 0; i < 4; i++) {
    fes.tui.mockInput.pressKey("d", { ctrl: true });
    await Bun.sleep(180);
  }
  expect(db.query("SELECT text FROM messages WHERE text LIKE 'QUICK-%'").all()).toEqual([]);
}, 60_000);

test("codex asks the user and not its automatic reviewer in read-only mode", async () => {
  // Codex starts like this by itself on Windows without its sandbox; elsewhere it takes these two settings.
  const config = join(homes.codex, "config.toml");
  const original = readFileSync(config, "utf8");
  writeFileSync(config, `sandbox_mode = "read-only"\napprovals_reviewer = "auto_review"\n${original}`);
  const fes = await startFes({ profile: "codex" });
  await fes.waitFor("Read-only (shift+tab)");
  writeFileSync(config, original);
  await fes.ask("hello");
  // Codex writes the settings of every turn into its session file.
  const files = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: join(homes.codex, "sessions"), absolute: true })].sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  expect(readFileSync(files[0]!, "utf8").match(/"approvals_reviewer":"\w+"/g)?.at(-1)).toBe('"approvals_reviewer":"user"');
}, 60_000);

test("a custom answer stays beside the numbered option", async () => {
  const fes = await startFes();
  await fes.type("ASK-ME something");
  await fes.waitFor("Type your own answer");
  await fes.tui.mockInput.typeText("3");
  await fes.waitFor("Your answer");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("Your answer", true);
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("Your answer");
  await fes.tui.mockInput.typeText("Green 12");
  const frame = await fes.waitFor("Green 12");
  expect(frame).toMatch(/3\. Type your own answer +Green 12/);
  expect(frame).toContain("2. Blue");
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("Green 12");
}, 60_000);

test("claude can ask the user a question", async () => {
  const fes = await startFes();
  await fes.type("ASK-ME something");
  // The question also shows up as a tool line, a moment before it can be answered.
  await fes.waitFor("Type your own answer");
  fes.tui.mockInput.pressArrow("down");
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("Waiting for you", true);
  await fes.waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("Blue");
}, 60_000);

test("an answer to codex after its turn starts a visible turn that can be stopped", async () => {
  const fes = await startFes({ profile: "codex" });
  await fes.type("ASK-LATER");
  await fes.waitFor("Type your own answer");
  await fes.waitFor("Waiting for you", true);
  await fes.waitFor("esc to stop", true);
  const previous = requests.length;
  fes.tui.mockInput.pressArrow("down");
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("esc to stop");
  await fes.waitFor("esc to stop", true);
  expect(requests.length).toBe(previous + 1);
  expect(requests.at(-1)!.body).toContain("Blue");
  await fes.exit();

  const next = await startFes({ profile: "codex" });
  await next.type("ASK-LATER");
  await next.waitFor("Type your own answer");
  await next.waitFor("Waiting for you", true);
  next.tui.mockInput.pressEnter();
  await next.waitFor("esc to stop");
  await next.type("change the color");
  await next.waitFor("→ change the color (steer)");
  next.tui.mockInput.pressEscape();
  await next.waitFor("Stopped");
  await next.waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("change the color");
}, 60_000);

test("the chosen model is used and survives a switch", async () => {
  const fes = await startFes();
  await fes.tui.mockInput.typeText("/");
  await fes.waitFor("/effort");
  // Typed faster than the screen updates, the list still has to follow.
  await fes.type("model");
  await fes.waitFor("type to filter");
  await fes.type("fable");
  await fes.waitFor("type to filter", true);
  await fes.ask("hello");
  expect(requests.at(-1)!.model).toContain("fable");

  await fes.use("claude-2");
  await fes.ask("hello again");
  expect(requests.at(-1)!.model).toContain("fable");
}, 60_000);

test("codex continues from the history when it cannot read the other account's session", async () => {
  const fes = await startFes({ profile: "codex" });
  await fes.ask("the secret word is RED-DOG");
  await fes.use("codex-2");
  rejectEncryptedFor = "key-codex-2";
  await fes.type("go on");
  await fes.waitFor("cannot read the other account's session");
  await fes.waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("RED-DOG");
}, 60_000);

test("an extra account works with the settings of the installed agent", async () => {
  const fes = await startFes();
  for (const name of ["claude", "claude-2"]) {
    if (name !== "claude") await fes.use(name);
    await fes.ask("hello");
    expect(requests.at(-1)!.key).toBe(`key-${name}`);
    expect(requests.at(-1)!.body).toContain("CLAUDE-RULE");
    expect(JSON.stringify(requests.at(-1))).toContain("TAILOR-SKILL");
    expect(JSON.stringify(requests.at(-1))).toContain("count_hats");
  }
  await fes.use("codex-2");
  await fes.ask("hello");
  expect(requests.at(-1)!.key).toBe("key-codex-2");
  expect(requests.at(-1)!.body).toContain("CODEX-RULE");

  // A key in the settings would put claude-2 on the first account, so this one file is not shared.
  expect(realpathSync(join(root, "profiles/claude-2/settings.json"))).not.toBe(join(homes.claude, "settings.json"));
  // Windows has copies of the files instead of links.
  if (!isWindows) expect(realpathSync(join(root, "profiles/claude-2/CLAUDE.md"))).toBe(join(homes.claude, "CLAUDE.md"));
}, 60_000);

test("a reached limit offers the other accounts and the work goes on there", async () => {
  const fes = await startFes({ profile: "codex" });
  await fes.ask("the secret word is PINK-YAK");
  await fes.waitFor("5h 71% · 7d 9%");

  limitedKey = "key-codex";
  await fes.type("count the yaks");
  await fes.waitFor("codex reached its limit");
  // The choice does not take an enter that was meant for the input.
  fes.tui.mockInput.pressEnter();
  await Bun.sleep(600);
  const frame = await fes.waitFor("Continue with claude-2");
  expect(frame).toContain("Stay on codex");

  const count = requests.length;
  fes.tui.mockInput.pressKey("1");
  await fes.waitFor(`reply ${count + 1}`);
  await fes.waitFor("esc to stop", true);
  expect(requests.at(-1)!.key).toBe("key-claude");
  expect(requests.at(-1)!.body).toContain("PINK-YAK");
  expect(requests.at(-1)!.body).toContain("count the yaks");

  // The limits of an agent that is not running stay visible.
  await fes.type("/use");
  await fes.waitFor("5h 71%, resets");
  limitedKey = "";
}, 60_000);

// These two run shell scripts, so Windows needs its own way to check them.
test.skipIf(isWindows)("a shell command runs without the agent, which hears about it with the next message", async () => {
  const fes = await startFes();
  await fes.ask("hello");
  const count = requests.length;
  await fes.type("!echo out; echo err >&2; exit 3");
  const frame = await fes.waitFor("(exit code 3)");
  expect(frame).toMatch(/out\s+│\s+err/);
  await fes.waitFor("esc to stop", true);
  expect(requests).toHaveLength(count);

  // A command that is still running is not lost when the terminal is closed. The \x9e would swallow the rest of the line.
  await fes.type("!printf 'be\\302\\236gun'; sleep 2");
  await fes.waitFor("begun");
  await Bun.sleep(1100);
  const { db } = await import("../src/db.ts");
  expect(db.query<{ text: string }, []>("SELECT text FROM messages ORDER BY id DESC LIMIT 1").get()!.text).toEndWith("\nbegun");
  await fes.waitFor("esc to stop", true);

  // esc also ends what the command started.
  await fes.type("!sleep 47 & sleep 48");
  await fes.waitFor("esc to stop");
  await Bun.sleep(300);
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("(stopped)");
  await fes.waitFor("esc to stop", true);
  expect(Bun.spawnSync(["pgrep", "-f", "^sleep 4[78]$"]).stdout.toString()).toBe("");

  await fes.ask("what did I run?");
  expect(requests.at(-1)!.body).toContain("user ran a shell command");
  expect(requests.at(-1)!.body).toContain("(exit code 3)");
  expect(fes.tui.captureCharFrame()).not.toContain("caught up");
  await fes.ask("and now?");
  expect(requests.at(-1)!.body.split("(exit code 3)")).toHaveLength(2);

  fes.tui.mockInput.pressArrow("up");
  fes.tui.mockInput.pressArrow("up");
  fes.tui.mockInput.pressArrow("up");
  await fes.waitFor("→ !sleep 47 & sleep 48");
}, 60_000);

test("an image viewed by Codex appears in the transcript and on resume", async () => {
  await Bun.write(preview, Bun.file(join(import.meta.dir, "../docs/fes.png")));
  const fes = await startFes({ profile: "codex" });
  await fes.type("VIEW-SCREENSHOT");
  await fes.waitFor("[Expand] [Open] Fes screenshot.png");
  await fes.waitFor("esc to stop", true);
  await fes.tui.mockInput.typeText("keep this draft");
  const frame = await fes.waitFor("keep this draft");
  const rows = frame.split("\n");
  const row = rows.findIndex((line) => line.includes("[Expand]"));
  const x = rows[row]!.indexOf("[Expand]") + 2;
  const hovered = () => fes.tui.captureSpans().lines[row]!.spans.filter((span) => span.attributes & TextAttributes.UNDERLINE).map((span) => span.text.trim());
  await fes.tui.mockMouse.moveTo(x, row);
  await fes.tui.renderOnce();
  expect(hovered()).toEqual(["[Expand]"]);
  await fes.tui.mockMouse.moveTo(rows[row]!.indexOf("[Open]") + 2, row);
  await fes.tui.renderOnce();
  expect(hovered()).toEqual(["[Open]"]);
  await fes.tui.mockMouse.click(x, row);
  expect(await fes.waitFor("esc or click to close")).not.toContain("keep this draft");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("keep this draft");
  await fes.tui.mockMouse.click(x + 30, row - 1);
  await fes.tui.renderOnce();
  expect(fes.tui.captureCharFrame().split("\n")[row]).toContain("[Expand]");
  await fes.tui.mockMouse.click(x, row - 1);
  await fes.tui.renderOnce();
  const enlarged = fes.tui.captureCharFrame().split("\n").findIndex((line) => line.includes("[Expand]"));
  expect(enlarged).toBeGreaterThan(row);
  await fes.tui.mockMouse.click(x, enlarged - 1);
  await fes.tui.renderOnce();
  expect(fes.tui.captureCharFrame().split("\n")[row]).toContain("[Expand]");
  await fes.tui.mockMouse.click(x, row);
  await fes.waitFor("esc or click to close");
  await fes.tui.mockMouse.click(20, 10);
  await fes.waitFor("keep this draft");
  await fes.exit();
  const resumed = await startFes({ continue: true });
  resumed.tui.resize(48, 22);
  await resumed.waitFor("[Expand] [Open] Fes screenshot.png");
}, 60_000);

test("an image in a local Markdown link opens even with spaces in the path", async () => {
  await Bun.write(preview, Bun.file(join(import.meta.dir, "../docs/fes.png")));
  const fes = await startFes({ profile: "codex" });
  await fes.type("LINK-SCREENSHOT");
  await fes.waitFor("esc to stop", true);
  const frame = await fes.waitFor("[Expand] [Open] Fes screenshot.png");
  const rows = frame.split("\n");
  const row = rows.findIndex((line) => line.includes("[Open]"));
  if (!isWindows) {
    const viewer = join(bin, process.platform === "darwin" ? "open" : "xdg-open");
    writeFileSync(viewer, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\nexit 1\n', { mode: 0o755 });
    try {
      expect(Bun.which(basename(viewer))).toBe(viewer);
      await fes.tui.mockMouse.click(rows[row]!.indexOf("[Open]") + 2, row);
      await fes.waitFor("Open failed");
      expect(readFileSync(viewer + ".args", "utf8")).toBe(preview + "\n");
    } finally {
      rmSync(viewer);
    }
  }
  const { previewPath } = await import("../src/images.ts");
  expect(previewPath("https://example.org/example.png", cwd)).toBeUndefined();
  expect(previewPath("//example.org/share/file.png", cwd)).toBeUndefined();
  expect(previewPath("Fes%20screenshot.png", cwd)).toBe(preview);
}, 60_000);

test("an image read by Claude stays in Fes when switching agents", async () => {
  await Bun.write(preview, Bun.file(join(import.meta.dir, "../docs/fes.png")));
  const fes = await startFes();
  await fes.type("READ-SCREENSHOT");
  await fes.waitFor("reply ");
  await fes.waitFor("esc to stop", true);
  await fes.waitFor("[Expand] Image");
  await fes.exit();
  const resumed = await startFes({ continue: true });
  await resumed.waitFor("[Expand] Image");
  await resumed.use("codex");
  await resumed.ask("What happened?");
  expect(requests.at(-1)!.body).not.toContain("data:image/png;base64,");
}, 60_000);

test("an image reaches the agent, and the next one after a switch", async () => {
  // As a terminal pastes a dragged macOS screenshot: spaces escaped, the narrow space before PM not. Windows quotes the path.
  const screenshot = join(root, "Screenshot at 3.04\u202fPM.png");
  await Bun.write(screenshot, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  const fes = await startFes();
  await fes.tui.mockInput.typeText("what is in ");
  await fes.tui.mockInput.pasteBracketedText(isWindows ? `"${screenshot}"` : `${screenshot.replaceAll(" ", "\\ ")} `);
  await fes.waitFor("what is in [Image #");
  await fes.ask("?");
  expect(requests.at(-1)!.body).toContain('"type":"image"');

  await fes.use("codex");
  await fes.ask("do you see it too?");
  expect(requests.at(-1)!.body).toContain("data:image/png;base64,");

  // Other pasted text stays text.
  await fes.tui.mockInput.pasteBracketedText("see /tmp/none.png");
  await fes.waitFor("→ see /tmp/none.png");
}, 60_000);

test.skipIf(isWindows)("another account is added and used without leaving the chat", async () => {
  // Stands in for the login in the browser, which needs a real account.
  const claude = realpathSync(join(bin, "claude"));
  rmSync(join(bin, "claude"));
  const settings = JSON.stringify({ env: { ANTHROPIC_API_KEY: "key-claude-3", ANTHROPIC_BASE_URL: api.url.origin, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } });
  const login = `echo "visit: https://example.com/login"; printf "Paste code here if prompted > "; read code; [ "$code" = right ] || { echo "wrong code"; exit 1; }; echo '${settings}' > "$CLAUDE_CONFIG_DIR/settings.json"`;
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1" = auth ]; then ${login}; exit 0; fi\nexec "${claude}" "$@"\n`, { mode: 0o755 });

  const fes = await startFes();
  await fes.ask("the color is teal");
  await fes.type("/account claude");
  await fes.waitFor("Log in to claude-3");
  await fes.waitFor("opened in your browser");
  await fes.type("nope");
  await fes.waitFor("wrong code");
  expect(existsSync(join(root, "profiles/claude-3/settings.json"))).toBe(false);
  fes.tui.mockInput.pressEnter();
  await fes.waitFor("opened in your browser");
  await fes.type("right");
  await fes.waitFor("Log in to claude-3", true);
  await fes.waitFor("Opening", true);

  await fes.ask("which color?");
  expect(requests.at(-1)!.key).toBe("key-claude-3");
  expect(requests.at(-1)!.body).toContain("teal");

  // A login that is given up leaves nothing running.
  await fes.type("/login");
  await fes.waitFor("opened in your browser");
  fes.tui.mockInput.pressEscape();
  await fes.waitFor("Reply");
  await Bun.sleep(300);
  expect(Bun.spawnSync(["pgrep", "-f", `${bin}/claude auth login`]).stdout.toString()).toBe("");
}, 60_000);

test("esc twice goes back to a message, with the code, and the agent forgets the rest", async () => {
  await $`git init -q ${cwd} && git -C ${cwd} -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m start`.quiet();
  const { tui, waitFor, type, ask, use, goBack, exit } = await startFes();
  const note = join(cwd, "note.txt");

  await type("/model fable");
  await ask("the first MELON");
  await use("codex");
  await ask("the second PEACH");
  await use("claude");
  await type("CREATE-FILE please");
  await waitFor("Allow this?");
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("1 file edited");
  await waitFor("esc to stop", true);
  expect(existsSync(note)).toBe(true);

  // Claude knows its own reply from its session and the one of codex from the history.
  expect(await goBack(0, "Conversation and code")).toContain("Takes back the changes to note.txt");
  await waitFor("Took back the changes to note.txt");
  await waitFor("Opening", true);
  expect(existsSync(note)).toBe(false);
  const frame = tui.captureCharFrame();
  expect(frame).toContain("Took back the changes to note.txt");
  expect(frame).toContain("→ CREATE-FILE please");
  expect(frame).toContain("the second PEACH");
  tui.mockInput.pressCtrlC();
  await ask("what now LEMON");
  expect(requests.at(-1)!.body).toContain("MELON");
  expect(requests.at(-1)!.body).toContain("PEACH");
  expect(requests.at(-1)!.body).not.toContain("CREATE-FILE");
  expect(requests.at(-1)!.model).toContain("fable");
  expect(requests.at(-1)!.body.match(/MELON/g)).toHaveLength(1);
  expect(tui.captureCharFrame().match(/MELON/g)).toHaveLength(1);

  // The mistake is undone, and then only the code is taken back, which the agent is told.
  await type("/undo");
  await waitFor("Bring back the code");
  // Above the oldest message, which is one step around from the newest one.
  tui.mockInput.pressArrow("down");
  tui.mockInput.pressEnter();
  await waitFor("Brought back the changes to note.txt");
  expect(readFileSync(note, "utf8")).toBe("hi\n");
  await goBack(0, "Code only");
  while (existsSync(note)) await Bun.sleep(20);
  await waitFor("esc to stop", true);
  await ask("and now CHERRY");
  expect(requests.at(-1)!.body).toContain("Took back the changes to note.txt");

  // Before the message of codex: it starts anew, and claude still has its first reply.
  await use("codex");
  await ask("codex GRAPE");
  await goBack(3, "Conversation only");
  await waitFor("Opening", true);
  tui.mockInput.pressCtrlC();
  await ask("codex OLIVE");
  expect(requests.at(-1)!.body).toContain("MELON");
  expect(requests.at(-1)!.body).not.toMatch(/PEACH|LEMON|CHERRY|GRAPE/);
  await ask("codex PLUM");
  await goBack(0, "Conversation only");
  await waitFor("Opening", true);
  await exit!();

  // The cut also holds after a restart, for both agents and in their own sessions.
  const { db } = await import("../src/db.ts");
  const again = await startFes({ continue: true });
  await again.ask("codex FIG");
  expect(requests.at(-1)!.body).toContain("OLIVE");
  expect(requests.at(-1)!.body).not.toContain("PLUM");
  expect(requests.at(-1)!.body.match(/OLIVE/g)).toHaveLength(1);
  await again.use("claude");
  await again.ask("claude DATE");
  const [first, ...rest] = JSON.parse(requests.at(-1)!.body);
  expect(JSON.stringify(first)).toContain("the first MELON");
  expect(JSON.stringify(first)).not.toContain("conversation_history");
  expect(JSON.stringify(rest)).toContain("OLIVE");
  expect(JSON.stringify(rest)).not.toMatch(/PEACH|LEMON|CHERRY|GRAPE|MELON/);
  expect(db.query("SELECT * FROM session_cuts").all()).toEqual([]);
  expect(again.tui.captureCharFrame()).not.toContain("could not reopen");
}, 60_000);

test("an unknown slash command separates waiting messages", async () => {
  const { listPrompts } = await import("../src/db.ts");
  const { type, waitFor } = await startFes();
  await type("SLOW-REPLY please");
  await waitFor("The first ha");
  await type("before PEAR");
  await type("/future FRUIT");
  await type("after PLUM");
  await waitFor("→ after PLUM (next)");
  await waitFor("esc to stop", true);
  expect(listPrompts(cwd).slice(0, 3)).toEqual(["after PLUM", "/future FRUIT", "before PEAR"]);
}, 60_000);

test("a message sent while an agent works steers it, or waits when the user prefers that", async () => {
  await $`git init -q ${cwd}`.quiet();
  const { tui, waitFor, type, goBack, use } = await startFes();
  await type("SLOW-REPLY please");
  await waitFor("The first ha");
  await type("also say KIWI");
  // A text-only reply has no tool boundary, so the message stays editable until the reply ends.
  await waitFor("→ also say KIWI (steer)");
  await waitFor("The first half and the rest.");
  await waitFor("esc to stop", true);
  let frame = tui.captureCharFrame();
  expect(requests.at(-1)!.body).toContain("also say KIWI");
  expect(frame).toMatch(/The first half and the rest\.[^]*→ also say KIWI[^]*reply \d+/);

  const { db } = await import("../src/db.ts");
  const turns = db.query<{ before: string; after: string; cursor: string }, []>("SELECT * FROM turns ORDER BY message_id DESC LIMIT 2").all();
  expect(turns.every(({ before, after }) => before && after)).toBe(true);
  expect(turns.every(({ cursor }) => cursor !== null)).toBe(true);
  await goBack(0, "Conversation only");
  await waitFor("Opening", true);
  expect(tui.captureCharFrame()).toContain("The first half and the rest.");
  tui.mockInput.pressCtrlC();

  await type("/config");
  await waitFor("steer · a message reaches");
  tui.mockInput.pressEnter();
  await waitFor("queue · a message waits");
  tui.mockInput.pressEscape();
  await waitFor("enter to change", true);
  await use("codex");
  await type("WAIT-A-BIT");
  await waitFor("esc to stop");
  await Bun.sleep(1000);
  await type("then LYCHEE");
  frame = await waitFor("→ then LYCHEE (next)");
  expect(frame).not.toContain("cannot be steered");
  await type("discard PAPAYA");
  frame = await waitFor("→ discard PAPAYA (next)");
  const rows = frame.split("\n");
  const discard = rows.findIndex((row) => row.includes("discard PAPAYA"));
  await tui.mockMouse.click(rows[discard]!.indexOf("[×]") + 1, discard);
  frame = await waitFor("discard PAPAYA", true);
  const send = frame.split("\n").findIndex((row) => row.includes("then LYCHEE"));
  expect(frame.split("\n")[send + 1]).toContain("[Send now]");
  await tui.mockMouse.click(frame.split("\n")[send + 1]!.indexOf("[Send now]") + 2, send + 1);
  await waitFor("→ then LYCHEE (now)", true);
  await waitFor("esc to stop", true);
  expect(tui.captureCharFrame()).toMatch(/→ then LYCHEE[^]*reply \d+/);
  expect(tui.captureCharFrame()).not.toContain("Stopped");
  expect(requests.at(-1)!.body).toContain("then LYCHEE");
  expect(requests.at(-1)!.body).not.toContain("PAPAYA");
  await type("/settings");
  await waitFor("queue · a message waits");
  tui.mockInput.pressEnter();
  await waitFor("steer · a message reaches");
}, 60_000);

test("claude reads a waiting message after its tool", () => steersAfterTool("claude", "READ-SCREENSHOT"), 60_000);
test("codex reads a waiting message after its tool", () => steersAfterTool("codex", "VIEW-SCREENSHOT"), 60_000);

async function steersAfterTool(agent: string, tool: string) {
  await Bun.write(preview, Bun.file(join(import.meta.dir, "../docs/fes.png")));
  const { tui, waitFor, type } = await startFes({ profile: agent });
  const count = requests.length;
  await type(`${tool}, not WAIT-A-BIT`);
  await waitFor("esc to stop");
  await Bun.sleep(1000);
  await type("also say KIWI");
  await waitFor("→ also say KIWI (steer)");
  tui.mockInput.pressArrow("up");
  await waitFor("│ → also say KIWI");
  await waitFor("(steer)", true);
  tui.mockInput.pressEnter();
  await waitFor("→ also say KIWI (steer)");
  await tui.mockInput.typeText("later PAPAYA");
  tui.mockInput.pressEnter({ ctrl: true });
  await waitFor("→ later PAPAYA (next)");
  await waitFor("PAPAYA (next)", true);
  await waitFor("esc to stop", true);
  expect(tui.captureCharFrame()).toMatch(/→ also say KIWI\s+sent after tool \(steer\)[^]*reply \d+[^]*→ later PAPAYA[^]*reply \d+/);
  expect(requests.slice(count).some(({ body }) => body.includes("KIWI") && !body.includes("PAPAYA"))).toBe(true);
  expect(requests.at(-1)!.body).toContain("PAPAYA");
}

test("claude is steered in the middle of a reply", () => steers("claude"), 60_000);
test("codex is steered in the middle of a reply", () => steers("codex"), 60_000);
test.skipIf(!hasOpenCode)("opencode is steered in the middle of a reply", () => steers("opencode"), 60_000);

async function steers(agent: string) {
  const { tui, waitFor, type, use } = await startFes();
  if (agent !== "claude") await use(agent);
  await type("WAIT-A-BIT");
  await waitFor("esc to stop");
  await Bun.sleep(1500);
  await type("also say KIWI");
  const frame = await waitFor("→ also say KIWI");
  expect(frame).not.toContain("(next)");
  expect(frame).not.toContain("reply");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toMatch(/WAIT-A-BIT[^]*also say KIWI/);
  expect(tui.captureCharFrame()).not.toMatch(/reply \d+reply/);
  expect(requests.at(-1)!.body).not.toContain("conversation_history");

  // Esc sends what waits without waiting for the current reply.
  isWaitDue = true;
  await type("WAIT-A-BIT again");
  await waitFor("esc to stop");
  await Bun.sleep(1000);
  await type("remember MANGO");
  await waitFor("→ remember MANGO");
  tui.mockInput.pressEscape();
  await type("and now?");
  await waitFor("Stopped");
  await waitFor("and now?");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("MANGO");
  expect(requests.at(-1)!.body).toContain("and now?");
}

test("another agent answers a question without changing anything", async () => {
  await $`git init -q ${cwd}`.quiet();
  const { tui, waitFor, type, ask, goBack } = await startFes();
  await ask("the secret word is TEAL-HARE");
  await type("/ask codex CODEX-WRITE is it right?");
  await waitFor("codex is answering");
  let frame = await waitFor("is answering", true);
  expect(frame).toMatch(/⬢ codex · asked[^]*✗ echo hi > note.txt[^]*reply \d+/);
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  expect(requests.at(-1)!.key).toBe("key-codex");
  expect(requests.at(-1)!.body).toContain("TEAL-HARE");
  const answer = `reply ${requests.length}`;

  // The opened agent keeps its session and hears what was asked and answered.
  await ask("so fix it");
  expect(requests.at(-1)!.key).toBe("key-claude");
  expect(requests.at(-1)!.body).toContain("CODEX-WRITE is it right?");
  expect(requests.at(-1)!.body).toContain(answer);
  expect(requests.at(-1)!.body.split("TEAL-HARE")).toHaveLength(2);

  // Without a name the list opens and the question waits.
  await type("/ask who is best?");
  await waitFor("type to filter");
  await tui.mockInput.typeText("claude-2");
  await waitFor("→ ⬢ claude-2");
  tui.mockInput.pressEnter();
  await waitFor("Use defaults");
  tui.mockInput.pressEnter();
  await waitFor("claude-2 is answering");
  await waitFor("is answering", true);
  expect(requests.at(-1)!.key).toBe("key-claude-2");
  expect(requests.at(-1)!.body).toContain("who is best?");
  await type("/ask antigravity hello");
  await waitFor("antigravity cannot be asked yet");

  // Even an edit that the user's own settings allow.
  const settings = join(homes.claude, "settings.json");
  const before = readFileSync(settings, "utf8");
  writeFileSync(settings, JSON.stringify({ ...JSON.parse(before), permissions: { defaultMode: "acceptEdits", allow: ["Write", "Edit", "Bash"] } }));
  await type("/ask claude CREATE-FILE please");
  await waitFor("claude is answering");
  frame = await waitFor("is answering", true);
  writeFileSync(settings, before);
  expect(frame).toContain("⬢ claude · asked");
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);

  await goBack(0, "Conversation only");
  await waitFor("Opening", true);
  expect(tui.captureCharFrame()).toMatch(/│ → \/ask claude CREATE-FILE please/);
}, 60_000);

test("btw and ask share the chosen model without changing the main session", async () => {
  const { readSettings, saveSettings } = await import("../src/settings.ts");
  const before = readSettings();
  const { tui, type, waitFor, chat, ask } = await startFes();
  await ask("hello");
  const original = chat.state.options;
  try {
    await type("/btw PICK-PEAR", false);
    await waitFor("Set as default");
    tui.mockInput.pressArrow("down");
    tui.mockInput.pressEnter();
    await waitFor("default model of claude");
    await tui.mockInput.typeText("sonnet");
    await waitFor("→ Sonnet");
    tui.mockInput.pressEnter();
    await waitFor("Default effort");
    await tui.mockInput.typeText("high");
    await waitFor(/→ High/i);
    tui.mockInput.pressEnter();
    const frame = await waitFor("[Move to chat]");
    expect(frame).toMatch(/Sonnet.*High/i);
    expect(requests.at(-1)!.model).toMatch(/sonnet/i);
    expect(readSettings().questionDefaults?.claude?.effort).toBeTruthy();
    tui.mockInput.pressEscape();
    await waitFor("[Move to chat]", true);
    await type("/ask claude PICK-APPLE", false);
    expect(await waitFor("· asked")).toMatch(/asked · Sonnet.*High/i);
    await waitFor("esc to stop", true);
    expect(requests.at(-1)!.model).toMatch(/sonnet/i);
    expect(chat.state.options).toEqual(original);
    await type("/config");
    await waitFor("/ask and /btw · claude");
    await tui.mockInput.typeText("btw");
    await waitFor("→ /ask and /btw · claude");
    tui.mockInput.pressEnter();
    await waitFor("/ask and /btw · claude", true);
    expect(readSettings().questionDefaults?.claude).toBeUndefined();
  } finally {
    saveSettings(before);
  }
}, 60_000);

test("moving a quick question waits for the current reply and hands it over once", async () => {
  const { tui, waitFor, type, ask, chat } = await startFes();
  await type("SLOW-REPLY please");
  await waitFor("The first ha");
  await type("/btw MOVED-PLUM");
  const rows = (await waitFor("[Move to chat]")).split("\n");
  const row = rows.findIndex((line) => line.includes("[Move to chat]"));
  const count = requests.length;
  const answer = chat.state.aside!.answer;
  await tui.mockMouse.click(rows[row]!.indexOf("[Move to chat]") + 2, row);
  await waitFor("[Move to chat]", true);
  await waitFor("The first half and the rest.");
  await waitFor("esc to stop", true);
  expect(requests.length).toBe(count);
  expect(chat.state.parts.filter((part) => part.saved).slice(-2).map((part) => part.text)).toEqual(["/btw MOVED-PLUM", answer]);
  await ask("continue please");
  expect(requests.at(-1)!.body).toContain("MOVED-PLUM");
  expect(requests.at(-1)!.body).toContain(answer.trim());
  await ask("one more");
  // Claude sends the full session on each request, including the previous handoff.
  expect(requests.at(-1)!.body.match(/MOVED-PLUM/g)).toHaveLength(1);

  await type("/btw IDLE-PEAR");
  await waitFor("[Move to chat]");
  const beforeMove = requests.length;
  await tui.mockInput.typeText("m");
  await waitFor("[Move to chat]", true);
  expect(requests.length).toBe(beforeMove);
  await ask("continue again");
  expect(requests.at(-1)!.body).toContain("IDLE-PEAR");
}, 60_000);

test("a quick question is answered during the work and stays out of the conversation", async () => {
  const { db } = await import("../src/db.ts");
  const { tui, waitFor, type, ask, use } = await startFes();
  await ask("the secret word is PINK-HARE");
  await type("/btw");
  await waitFor("Write the question after the command");

  await type("SLOW-REPLY please");
  await waitFor("The first ha");
  await type("/btw QUICK-ONE which word?");
  await waitFor("Thinking · claude");
  expect(await waitFor("enter or esc to close")).toMatch(/Writing[^]*\/btw QUICK-ONE which word\?[^]*reply \d+/);
  expect(requests.at(-1)!.body).toMatch(/PINK-HARE[^]*SLOW-REPLY[^]*QUICK-ONE/);
  tui.mockInput.pressEnter();
  await waitFor("QUICK-ONE", true);
  await waitFor("The first half and the rest.");
  await waitFor("esc to stop", true);

  // It cannot change anything, and closing it early leaves nothing behind.
  await type("/btw CREATE-FILE now");
  await waitFor("enter or esc to close");
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  tui.mockInput.pressEscape();
  await waitFor("CREATE-FILE", true);
  isWaitDue = true;
  await type("/btw WAIT-A-BIT");
  await waitFor("Thinking · claude");
  tui.mockInput.pressEscape();
  await waitFor("WAIT-A-BIT", true);
  await ask("and now?");
  expect(requests.at(-1)!.body).not.toMatch(/QUICK-ONE|CREATE-FILE|WAIT-A-BIT/);
  expect(db.query("SELECT 1 FROM messages WHERE text LIKE '%QUICK-ONE%'").get()).toBeNull();

  for (const name of ["codex", ...(hasOpenCode ? ["opencode"] : [])]) {
    await use(name);
    await type("/btw recall the secret word");
    expect(await waitFor("enter or esc to close")).toMatch(/recall the secret word[^]*reply \d+/);
    tui.mockInput.pressEscape();
    await waitFor("recall the secret word", true);
    await type("/btw CODEX-WRITE please");
    await waitFor(`Thinking · ${name}`);
    // Codex may end the entire prompt when the read-only session declines the write.
    const frame = await waitFor("enter or esc to close");
    expect(frame).toMatch(name === "codex" ? /CODEX-WRITE please[^]*(reply \d+|The agent cancelled this read-only request\.)/ : /CODEX-WRITE please[^]*reply \d+/);
    expect(requests.at(-1)!.body).toContain("PINK-HARE");
    expect(existsSync(join(cwd, "note.txt"))).toBe(false);
    tui.mockInput.pressKey(" ");
    await waitFor("CODEX-WRITE", true);
  }
}, 60_000);

test("the last reply or the code in it can be copied", async () => {
  const { tui, waitFor, type, ask } = await startFes();
  const copied: (string | Promise<string>)[] = [];
  // macOS uses pbcopy instead of OSC52. Capture its input without changing the system clipboard.
  const spawn = Bun.spawn;
  const clipboard = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    const [command, options] = args;
    if (Array.isArray(command) && command[0] === "pbcopy" && options?.stdin instanceof Blob) {
      copied.push(options.stdin.text());
      return spawn(["true"]);
    }
    return spawn(...args);
  }) as typeof spawn);
  try {
    tui.renderer.copyToClipboardOSC52 = (text) => copied.push(text) > 0;
    await type("/copy");
    await waitFor("There is no reply to copy yet.");
    await ask("hello");
    await type("/copy");
    await waitFor("Copied the last reply");
    expect(await copied.at(-1)).toMatch(/^reply \d+$/);

    await type("CODE-REPLY please");
    await waitFor("Then:");
    await waitFor("esc to stop", true);
    await type("/copy");
    expect(await waitFor("Whole reply")).toMatch(/bun install +sh · 2 lines[^]*if x: +py · 2 lines/);
    tui.mockInput.pressArrow("down");
    tui.mockInput.pressEnter();
    await waitFor("Copied the code");
    expect(await copied.at(-1)).toBe("bun install\nbun test");
    await type("/copy");
    await waitFor("Whole reply");
    tui.mockInput.pressArrow("down");
    tui.mockInput.pressArrow("down");
    tui.mockInput.pressEnter();
    await waitFor("Whole reply", true);
    expect(await copied.at(-1)).toBe("if x:\n    y()");
  } finally {
    clipboard.mockRestore();
  }
}, 60_000);

test("a question to another agent waits for the reply and can be stopped", async () => {
  const { tui, waitFor, type, ask } = await startFes();
  await type("SLOW-REPLY please");
  await waitFor("The first ha");
  isWaitDue = true;
  await type("/ask codex WAIT-A-BIT");
  await waitFor("→ /ask codex WAIT-A-BIT (next)");
  await waitFor("codex is answering");
  await type("and then KIWI");
  await waitFor("→ and then KIWI (next)");
  await Bun.sleep(1000);
  tui.mockInput.pressEscape();
  await waitFor("Stopped");
  await waitFor("KIWI (next)", true);
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.key).toBe("key-claude");
  expect(requests.at(-1)!.body).toContain("KIWI");
  await ask("still there?");
}, 60_000);

test.skipIf(!hasOpenCode)("opencode only gets tools that read when it is asked", async () => {
  const { waitFor, type } = await startFes();
  const file = join(homes.opencode, "opencode.json");
  const before = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(before), permission: { "*": "allow" }, agent: { plan: { permission: { "*": "allow" } } } }));
  await type("/ask opencode is it right?");
  await waitFor("opencode is answering");
  await waitFor("is answering", true);
  writeFileSync(file, before);
  const tools: { function: { name: string } }[] = JSON.parse(requests.at(-1)!.tools);
  expect(tools.map((tool) => tool.function.name).sort()).toEqual(["glob", "grep", "read"]);
}, 60_000);

test("a conversation of another project opens only from the list of all projects", async () => {
  const { createConversation, db } = await import("../src/db.ts");
  const add = (folder: string, text: string) => {
    const { id } = createConversation(folder, "claude");
    db.query("INSERT INTO messages (conversation_id, author, text, created_at) VALUES (?, 'user', ?, ?)").run(id, text, Date.now());
  };
  const other = join(root, "other-project");
  mkdirSync(other);
  add(other, "ELSEWHERE question");
  add(join(root, "gone-project"), "GONE question");

  const { tui, waitFor, type, ask } = await startFes();
  await ask("HERE question");
  // A Windows temp path can otherwise truncate the folder names this test checks.
  tui.resize(100 + Bun.stringWidth(root), 40);
  await type("/resume");
  expect(await waitFor("ctrl+a all projects")).not.toContain("ELSEWHERE");
  tui.mockInput.pressKey("a", { ctrl: true });
  const frame = await waitFor("resume in any project");
  expect(frame).toMatch(/ELSEWHERE question .*other-project[^]*GONE question .*gone-project[^]*→ ⬢ HERE question .*project · now/);
  tui.mockInput.pressKey("a", { ctrl: true });
  await waitFor("ELSEWHERE", true);
  tui.mockInput.pressKey("a", { ctrl: true });

  // Its folder is gone, so it can only come here.
  await tui.mockInput.typeText("gone-pro");
  await waitFor("ELSEWHERE", true);
  tui.mockInput.pressEnter();
  expect(await waitFor("it belongs to another folder")).not.toContain("Go to its folder");
  tui.mockInput.pressEnter();
  // The two absolute paths wrap on Windows.
  const moved = await waitFor(`Moved from ${join(root, "gone-project")}`);
  expect(moved.replace(/\s+/g, "")).toContain(`Moved from ${join(root, "gone-project")} to ${cwd}`.replace(/\s+/g, ""));
  await waitFor("Opening", true);
  await ask("what did I ask?");
  expect(requests.at(-1)!.body).toContain("GONE question");

  await type("/resume");
  await waitFor("ctrl+a all projects");
  tui.mockInput.pressKey("a", { ctrl: true });
  await waitFor("ELSEWHERE");
  await tui.mockInput.typeText("other-pro");
  await waitFor("resume in any project other-pro");
  tui.mockInput.pressEnter();
  await waitFor("→ Go to its folder");
  tui.mockInput.pressEnter();
  await waitFor("→ ELSEWHERE question");
  await waitFor("Opening", true);
  await ask("where are you?");
  expect(requests.at(-1)!.body).toContain("ELSEWHERE question");
  await type("!pwd");
  await waitFor("esc to stop", true);
  // PowerShell prints a Path header before the actual working directory.
  expect(tui.captureCharFrame()).toMatch(/! pwd\s+(?:│[^\n]*\n\s*)*│ .*other-project/);
}, 60_000);

test("a conversation moves to another folder with its agent", () => moves("claude"), 60_000);
test("a conversation moves to another folder with codex", () => moves("codex"), 60_000);
test.skipIf(!hasOpenCode)("a conversation moves to another folder with opencode", () => moves("opencode"), 60_000);

async function moves(agent: string) {
  const target = join(root, "new home");
  mkdirSync(target, { recursive: true });
  await $`git init -q ${cwd} && git init -q ${target}`.quiet();
  const { tui, waitFor, type, ask, use, goBack } = await startFes();
  if (agent !== "claude") await use(agent);
  await ask("remember PAPAYA");
  await type("!echo old > made-before.txt");
  await waitFor("esc to stop", true);

  // A long macOS temp directory can wrap the path across terminal lines.
  tui.resize(Math.max(100, root.length + 45), 40);
  await type("/cd ../nowhere");
  await waitFor(`There is no folder ${join(root, "nowhere")}`);
  await type(isWindows ? '/cd "../new home"' : "/cd ../new\\ home");
  await waitFor(`Moved from ${cwd}`);
  await waitFor("Opening", true);
  await ask("where are you?");
  const { body, key } = requests.at(-1)!;
  expect(key).toBe(`key-${agent}`);
  expect(body).toContain("PAPAYA");
  const move = JSON.stringify(`Moved from ${cwd} to ${target}`).slice(1, -1);
  expect(body).toContain(move);
  if (agent !== "opencode") expect(body).toContain(JSON.stringify(agent === "claude" ? `Primary working directory: ${target}` : `<cwd>${target}</cwd>`).slice(1, -1));
  await type("!echo new > made-after.txt");
  await waitFor("esc to stop", true);
  expect(existsSync(join(target, "made-after.txt"))).toBe(true);

  // The copies of the old project must not be written into this one.
  const frame = await goBack(1, "Conversation only");
  expect(frame).toContain("Fes has no copy for some of these replies");
  await waitFor("Opening", true);
  expect(existsSync(join(target, "made-before.txt"))).toBe(false);
  expect(existsSync(join(target, "made-after.txt"))).toBe(true);
  expect(tui.captureCharFrame()).toContain("remember PAPAYA");
}

// The reply can be faster than a look at the screen, so this waits for the request.
async function reportRead(waitFor: (text: string) => Promise<string>) {
  while (!requests.at(-1)!.body.includes("Report of a delegated task")) await Bun.sleep(50);
  await waitFor(`reply ${requests.length}`);
}

test("/limits and the limits tool show saved quota without saving the command", async () => {
  const { db, listLimits, saveLimits, listPrompts } = await import("../src/db.ts");
  const { chat, type, waitFor, tui } = await startFes();
  // Earlier switches can leave quota readings for both Codex accounts.
  const previous = listLimits();
  db.query("DELETE FROM limits").run();
  const updatedAt = Date.now() - 300_000;
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const expired = new Date(Date.now() - 1000).toISOString();
  const short = { name: "5h", isPlan: true, usedPercent: 40, resetsAt };
  const week = { ...short, name: "7d", usedPercent: 10 };
  saveLimits("claude", { updatedAt, windows: [{ ...short, resetsAt: expired }, { ...week, usedPercent: 90 }] });
  saveLimits("claude-2", { updatedAt, windows: [short, week, { ...short, name: "extra", isPlan: false, usedPercent: 99 }] });
  saveLimits("codex", { updatedAt, windows: [short, { ...week, usedPercent: 20 }] });
  try {
    const count = requests.length;
    const prompts = listPrompts(cwd);
    await type("/limits ");
    const frame = await waitFor("enter or esc to close");
    expect(frame).toContain("60% left");
    const answer = chat.getState().aside!.answer;
    expect(answer).toMatch(/^Now .*Z\nclaude-2 \(claude\).*\ncodex \(codex\).*\nclaude \(claude\).*\n[^]*codex-2 \(codex\) unknown/);
    expect(answer).toContain(`100% left, reset ${expired}`);
    expect(answer).toContain(`7d 90% left, reset ${resetsAt}`);
    expect(answer).toContain("seen 5m ago");
    tui.mockInput.pressEscape();
    await waitFor("enter or esc to close", true);
    expect(requests.length).toBe(count);
    expect(listPrompts(cwd)).toEqual(prompts);
    expect(db.query("SELECT * FROM messages WHERE conversation_id = ?").all(chat.conversation.id)).toHaveLength(0);
    await type("GET-LIMITS");
    await waitFor(`reply ${count + 2}`);
    expect(requests.at(-1)!.body).toContain(JSON.stringify(answer.slice(answer.indexOf("\n"))).slice(1, -1));
  } finally {
    db.query("DELETE FROM limits WHERE updated_at = ?").run(updatedAt);
    for (const [name, limits] of Object.entries(previous)) saveLimits(name, limits);
  }
}, 60_000);

test("Antigravity saves usage windows and keeps them when its command fails", async () => {
  const { customPaths, setPath } = await import("../src/agents.ts");
  const { db, listLimits, saveLimits } = await import("../src/db.ts");
  const profile = { name: "antigravity", agent: "antigravity" } as const;
  const previous = listLimits()[profile.name];
  const previousPath = customPaths()[profile.agent];
  const program = join(root, isWindows ? "quota-agy.cmd" : "quota-agy");
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const output = JSON.stringify({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [
      { name: "Gemini Models", buckets: [
        { window: "weekly", remaining_fraction: 0.75, reset_time: resetsAt },
        { window: "five_hour", remaining_fraction: 0.5, reset_time: resetsAt },
      ] },
      { name: "Other Models", buckets: [{ window: "weekly", remaining_fraction: 0.125, reset_time: resetsAt }] },
    ] } },
  });
  writeFileSync(program, isWindows ? `@echo off\r\necho ${output}\r\n` : `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o755 });
  try {
    expect(setPath(profile.agent, program)).toBe(program);
    const { chat, type } = await startFes();
    await type("/limits ");
    await chat.refreshAntigravityLimits(profile);
    const saved = listLimits()[profile.name]!;
    expect(saved.windows).toEqual([
      { name: "7d", isPlan: true, usedPercent: 25, resetsAt },
      { name: "5h", isPlan: true, usedPercent: 50, resetsAt },
      { name: "Other Models", isPlan: false, usedPercent: 87.5, resetsAt },
    ]);
    expect(chat.getState().aside?.answer).toContain("antigravity (antigravity) plan 7d 75% left");
    writeFileSync(program, isWindows ? "@echo off\r\nexit /b 1\r\n" : "#!/bin/sh\nexit 1\n");
    await chat.refreshAntigravityLimits(profile);
    expect(listLimits()[profile.name]).toEqual(saved);
  } finally {
    setPath(profile.agent, previousPath ?? "default");
    if (previous) saveLimits(profile.name, previous);
    else db.query("DELETE FROM limits WHERE profile = ?").run(profile.name);
  }
});

test("delegate accepts an account added after the session starts", async () => {
  const { db, addProfile } = await import("../src/db.ts");
  const { chat, ask, waitFor } = await startFes();
  await ask("before adding an account");
  const delegate = JSON.parse(requests.at(-1)!.tools!).find(({ name }: { name: string }) => name === "mcp__fes__delegate");
  expect(delegate.input_schema.properties.agent).toMatchObject({ type: "string" });
  expect(delegate.input_schema.properties.agent).not.toHaveProperty("enum");
  const home = join(root, "profiles", "claude-4");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "settings.json"), readFileSync(join(root, "profiles", "claude-2", "settings.json"), "utf8").replace("key-claude-2", "key-claude-4"));
  addProfile({ name: "claude-4", agent: "claude" });
  try {
    delegateGate.resolve();
    chat.send("/delegate claude-4 look at the hats");
    await waitFor("claude-4 is done: look at the hats");
    await reportRead(waitFor);
    expect(requests.some(({ key }) => key === "key-claude-4")).toBe(true);
  } finally {
    db.query("DELETE FROM profiles WHERE name = 'claude-4'").run();
  }
}, 60_000);

test("a task goes to another agent and the user goes on meanwhile", async () => {
  await $`git init -q ${cwd}`.quiet();
  const { db } = await import("../src/db.ts");
  const { chat, tui, waitFor, type, ask, goBack } = await startFes();
  await ask("the secret word is GRAY-HERON");
  await type("/delegate codex CODEX-WRITE a note");
  await waitFor("⬢ codex  ");
  await waitFor("esc to stop", true);
  await type("CREATE-OTHER please");
  await waitFor("Allow this?");
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("+1 -0");
  await waitFor("esc to stop", true);
  let frame = await ask("and what is two plus two?");
  expect(frame).toMatch(/⬢ codex  [^\n]*\d+s/);
  await type("/undo");
  await waitFor("Stop the delegated tasks");

  delegateGate.resolve();
  await waitFor("codex is done: CODEX-WRITE a note");
  await reportRead(waitFor);
  frame = await waitFor("esc to stop", true);
  expect(frame).toMatch(/codex in the background: CODEX-WRITE a note[^]*⬢ codex[^]*echo hi > note.txt[^]*reply \d+[^]*codex is done: CODEX-WRITE a note[^]*⬢ claude[^]*reply \d+/);
  expect(frame).not.toMatch(/in the background \d+s/);
  expect(existsSync(join(cwd, "note.txt"))).toBe(true);
  expect(requests.find(({ key, body }) => key === "key-codex" && body.includes("The rest of what it has to know"))).toBeDefined();
  expect(requests.at(-1)!.key).toBe("key-claude");
  expect(requests.at(-1)!.body).toMatch(/GRAY-HERON[^]*echo hi > note.txt[^]*Report of a delegated task: codex is done/);

  // What it changed goes back with the message that asked for it.
  // Going back takes back what changed since a message, and not the rest of a task that started before it.
  await goBack(0, "Conversation and code");
  await waitFor("codex is done", true);
  await waitFor("Opening", true);
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  expect(existsSync(join(cwd, "other.txt"))).toBe(true);
  tui.mockInput.pressCtrlC();
  await goBack(1, "Conversation and code");
  await waitFor("CREATE-OTHER", true);
  await waitFor("Opening", true);
  expect(existsSync(join(cwd, "other.txt"))).toBe(false);
  // Rewinding this conversation leaves background work from earlier conversations intact.
  expect(db.query("SELECT 1 FROM messages WHERE conversation_id = ? AND kind = 'background'").get(chat.conversation.id)).toBeNull();
}, 60_000);

test("a delegated task stays live through permission and keeps its final reply", async () => {
  const { tui, waitFor, type } = await startFes();
  await type("/delegate claude-2 LIVE-NOTE");
  await waitFor("⬢ claude-2  ");
  await waitFor("esc to stop", true);
  await type("/tasks");
  await waitFor("enter to see or stop");
  tui.mockInput.pressEnter();
  await waitFor("The rest of what it has to know.");
  delegateGate.resolve();
  const frame = await waitFor("Allow this for claude-2?");
  expect(frame).toContain("! claude-2");
  tui.mockInput.pressArrow("left");
  expect(await waitFor("Allow this for claude-2?")).toContain("! claude-2");
  expect(frame).toContain("Writing the note now");
  expect(frame).toMatch(/Writing the note now[^]*live-note.txt[^]*Allow this for/);
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("ended ");
  tui.resize(48, 22);
  expect(await waitFor(/reply \d+/)).toContain("Writing the note now");
  expect(readFileSync(join(cwd, "live-note.txt"), "utf8")).toContain("hi");
  tui.mockInput.pressEscape();
  await waitFor("claude-2 is done:");
  await reportRead(waitFor);
}, 60_000);

test.each(["", " (haiku)"])("x stops the watched delegated task in a narrow terminal%s", async (model) => {
  const { tui, waitFor, type } = await startFes();
  await type(`/delegate claude-2${model} watch me`);
  await waitFor("⬢ claude-2  ");
  await waitFor("esc to stop", true);
  tui.resize(48, 22);
  tui.mockInput.pressArrow("down");
  await tui.renderOnce();
  tui.mockInput.pressEnter();
  await waitFor("⬢ claude-2 · watch me");
  const frame = await waitFor("x stop");
  const lines = frame.split("\n");
  const title = lines.findIndex((line) => line.includes("⬢ claude-2 · watch me"));
  expect(title).toBeGreaterThanOrEqual(0);
  expect(lines[title + 1]).toMatch(model ? /Haiku.* · running / : /Sonnet|Opus|Fable/);
  tui.mockInput.pressKey("x");
  await waitFor("ended ");
  delegateGate.resolve();
  tui.mockInput.pressEscape();
  await waitFor("The user stopped claude-2");
}, 60_000);

test("the task list opens conversations by keyboard or click and keeps selection visible", async () => {
  const { chat, tui, waitFor, type } = await startFes();
  for (let index = 1; index <= 6; index++) {
    await type(`/delegate claude-2 task ${index} with a long title to truncate in narrow terminals`);
    await waitFor(`${index} agent`);
    await waitFor("esc to stop", true);
  }

  tui.mockInput.pressArrow("down");
  await waitFor("→ ⬢ claude-2  ");
  tui.mockInput.pressArrow("up");
  await tui.renderOnce();
  await tui.mockInput.typeText("input ready");
  await waitFor("→ input ready");
  tui.mockInput.pressCtrlC();
  await waitFor("input ready", true);

  tui.mockInput.pressArrow("down");
  await waitFor("→ ⬢ claude-2  ");
  tui.mockInput.pressEnter();
  await waitFor("⬢ claude-2 · task 1");
  tui.mockInput.pressArrow("right");
  await tui.renderOnce();
  expect(tui.captureCharFrame()).toContain("⬢ claude-2 · task 1");
  tui.mockInput.pressArrow("down");
  await waitFor("→ ⬢ claude-2  ");
  tui.mockInput.pressEnter();
  await waitFor("⬢ claude-2 · task 2");
  // The opened task stays selected, or x would stop the first one.
  expect(await waitFor("x stop")).toMatch(/→ ⬢ claude-2 .*task 2/);

  for (let index = 3; index <= 6; index++) {
    tui.mockInput.pressArrow("down");
    await tui.renderOnce();
  }
  // Give the row a session usage update's value to check its layout without depending on a provider's reporting.
  chat.getState().delegatedTasks[5]!.live!.used = 61_900;
  tui.resize(48, 24);
  const frame = await waitFor("61.9k tokens");
  const rows = frame.split("\n");
  const row = rows.findIndex((line) => /→ ⬢ claude-2.*task 6/.test(line));
  expect(row).toBeGreaterThanOrEqual(0);
  expect(rows[row]).toMatch(/\d+s · 61\.9k tokens\s*$/);
  expect(rows.filter((line) => /⬢ claude-2  |\+2 more/.test(line))).toHaveLength(5);
  await tui.mockMouse.click(rows[row]!.indexOf("claude-2"), row);
  await waitFor("⬢ claude-2 · task 6");

  tui.mockInput.pressEscape();
  await tui.renderOnce();
  await tui.mockInput.typeText("back in main");
  await waitFor("→ back in main");
  delegateGate.resolve();
  // Six reports can start several turns while the test is trying to close the chat.
  await waitFor(/\d+ agents? \(↓\)/, true);
  await waitFor("esc to stop", true);
}, 60_000);


test("a completed task stays until its conversation is opened and left", async () => {
  const { tui, waitFor, type } = await startFes();
  await type("/delegate claude-2 read later");
  await waitFor("⬢ claude-2  ");
  await waitFor("esc to stop", true);
  delegateGate.resolve();
  await waitFor("✓ claude-2");
  await reportRead(waitFor);
  expect(tui.captureCharFrame()).toContain("✓ claude-2");

  tui.mockInput.pressArrow("down");
  await tui.renderOnce();
  tui.mockInput.pressEnter();
  expect(await waitFor("ended ")).toContain("✓ claude-2");
  tui.mockInput.pressEscape();
  await waitFor("✓ claude-2", true);
}, 60_000);

test("a delegated task asks for itself, runs on the chosen model and can be stopped", async () => {
  const { chat, tui, waitFor, type, ask } = await startFes();
  delegateGate.resolve();
  await type("/delegate claude-2 CREATE-FILE please");
  let frame = await waitFor("Allow this for claude-2?");
  expect(frame).toContain("esc to stop claude-2");
  // The delegate's permission prompt keeps its own "esc to stop" hint after the foreground turn.
  await chat["turn"];
  // Esc is for the one who asks and not for the opened agent.
  tui.mockInput.pressEscape();
  await waitFor("The user stopped claude-2: CREATE-FILE please");
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  // After a stop the user has the word, and the agent hears of it with the next message.
  expect(tui.captureCharFrame()).not.toContain("esc to stop");
  await ask("go on");
  expect(requests.at(-1)!.body).toContain("The user stopped claude-2");

  // The rest is asked for: the agent, and the model once it has told which it has.
  await type("/delegate look around");
  await waitFor("type to filter");
  await tui.mockInput.typeText("claude-2");
  await waitFor("→ ⬢ claude-2");
  tui.mockInput.pressEnter();
  await waitFor("Haiku");
  delegateGate = Promise.withResolvers<void>();
  await tui.mockInput.typeText("haiku");
  await waitFor("Use defaults", true);
  tui.mockInput.pressEnter();
  await waitFor("Default effort");
  tui.mockInput.pressEnter();
  frame = await waitFor("⬢ claude-2  ");
  expect(frame).toMatch(/→ \/delegate claude-2 \(Haiku[^)]*\) look around/);
  await waitFor("esc to stop", true);
  await type("/resume");
  await waitFor("ctrl+d to delete");
  tui.mockInput.pressKey("d", { ctrl: true });
  await waitFor("Press ctrl+d again");
  await Bun.sleep(400);
  tui.mockInput.pressKey("d", { ctrl: true });
  await waitFor("Stop the delegated tasks with /tasks before deleting");
  tui.mockInput.pressEscape();
  await waitFor("ctrl+d to delete", true);
  await type("/tasks");
  await waitFor("enter to see or stop");
  delegateGate.resolve();
  await waitFor("claude-2 is done: look around");
  await reportRead(waitFor);
  await waitFor("esc to stop", true);
  expect(requests.findLast(({ key }) => key === "key-claude-2")!.model).toContain("haiku");
  // The list also keeps the stopped task, which was not opened yet.
  expect(tui.captureCharFrame()).toMatch(/claude-2 · look around +done/);
  tui.mockInput.pressEscape();
  await waitFor("type to filter", true);

  // A name that does not exist is answered with those that do, so that the agent can tell the user.
  await type("/delegate claude-2 (nonsense) look around");
  await waitFor(`reply ${requests.length + 2}`);
  expect(requests.at(-1)!.body).toMatch(/claude-2 has no model \\+"nonsense\\+". Its models: [^"]*Haiku/);
}, 60_000);

test("claude goes on by itself when a command in the background is done", async () => {
  const { tui, waitFor, type, ask } = await startFes();
  await type("RUN-IN-BACKGROUND please");
  await waitFor("1 background task (ctrl+g)");
  await waitFor("esc to stop", true);
  await ask("meanwhile, hello");
  await waitFor('Background command "sleeps" completed');
  await waitFor("background task (ctrl+g)", true);
  await waitFor(`reply ${requests.length}`);
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("<task-notification>");

  await type("LONG-IN-BACKGROUND please");
  await waitFor("1 background task (ctrl+g)");
  await waitFor("esc to stop", true);
  tui.mockInput.pressKey("g", { ctrl: true });
  await waitFor("enter to see or stop");
  tui.mockInput.pressEnter();
  await waitFor("[x to stop]");
  // The output so far, and not the command in the conversation.
  expect(await waitFor("│ TICK")).toMatch(/sleeps long[^]*running \d+s/);
  tui.mockInput.pressKey("x");
  await waitFor("[x to stop]", true);
  tui.mockInput.pressArrow("left");
  await waitFor("background task (ctrl+g)", true);
}, 60_000);

test("a delegated Claude stays running through its background command and follow-up turn", async () => {
  const { chat, waitFor, type } = await startFes();
  delegateGate.resolve();
  await type("/delegate claude-2 RUN-IN-BACKGROUND, follow up after WAIT-A-BIT");
  await waitFor("1 agent (↓)");
  await chat["turn"];
  expect(chat.getState().tasks.some(({ isDelegated }) => isDelegated)).toBe(true);
  isWaitDue = true;
  await waitFor("claude-2 is done: RUN-IN-BACKGROUND");
  expect(requests.some(({ key, body }) => key === "key-claude-2" && body.includes("<task-notification>"))).toBe(true);
}, 60_000);


test("claude shows the diff that it asks about", async () => {
  const { tui, waitFor, type } = await startFes();
  await type("CREATE-FILE please");
  await waitFor("Allow this?");
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("esc to stop", true);
  await type("EDIT-FILE please");
  await waitFor("Allow this?");
  expect(await waitFor("GOLD-THREAD")).toMatch(/Allow this\?[^]*GOLD-THREAD[^]*1\. Yes/);
}, 60_000);

test.skipIf(isWindows)("claude shows the plan that it asks about", async () => {
  const { waitFor, type, ask } = await startFes();
  await type("/permissions plan");
  await waitFor("Plan (shift+tab)");
  await ask("think about it");
  // Claude writes its plan to this file first.
  const [file] = requests.at(-1)!.body.match(/[^" ]+installed-claude\/plans\/[\w-]+\.md/)!;
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "# Plan\n\nSew the SILVER-FES first.\n");
  await type("PLAN-IT please");
  await waitFor("Allow this?");
  expect(await waitFor("SILVER-FES")).toMatch(/Allow this\?[^]*SILVER-FES[^]*1\. /);
}, 60_000);

test("a delegated task outlives a failing agent, and is not started after esc", async () => {
  const { tui, waitFor, type, use } = await startFes();
  await type("/delegate codex look around");
  await waitFor("fes: delegate");
  await type("!echo next");
  tui.mockInput.pressEscape();
  await waitFor("Stopped");
  await waitFor("! echo next");
  await Bun.sleep(3000);
  expect(await waitFor("esc to stop", true)).not.toContain("⬢ codex  ");

  await use("codex");
  await type("/delegate claude CREATE-FILE please");
  await waitFor("⬢ claude  ");
  await waitFor("esc to stop", true);
  isWaitDue = true;
  limitedKey = "key-codex";
  await type("WAIT-A-BIT");
  await waitFor("esc to stop");
  await Bun.sleep(500);
  delegateGate.resolve();
  await waitFor("Allow this for claude?");
  await waitFor("hit your usage limit");
  limitedKey = "";
  await Bun.sleep(300);
  expect(await waitFor("Allow this for claude?")).toContain("esc to stop claude");
  tui.mockInput.pressKey("1");
  await waitFor("codex reached its limit");
  tui.mockInput.pressEscape();
  await waitFor("claude is done: CREATE-FILE please");
}, 60_000);

test("a turn that claude starts by itself can be stopped, and is taken back during a question to another agent", async () => {
  await $`git init -q ${cwd}`.quiet();
  const { tui, waitFor, type, goBack } = await startFes();
  await type("RUN-IN-BACKGROUND, not WAIT-A-BIT");
  await waitFor("1 background task (ctrl+g)");
  await waitFor("esc to stop", true);
  isWaitDue = true;
  await waitFor('Background command "sleeps" completed');
  await waitFor("esc to stop");
  await Bun.sleep(300);
  tui.mockInput.pressEscape();
  await waitFor("Stopped");
  await waitFor("esc to stop", true);

  await type("RUN-IN-BACKGROUND again");
  await waitFor("1 background task (ctrl+g)");
  await waitFor("esc to stop", true);
  await type("/ask codex SLOW-ANSWER");
  await waitFor("codex is answering");
  // Stands in for what claude changes meanwhile.
  await waitFor("background task (ctrl+g)", true);
  // Earlier tasks can leave note.txt behind. Rewinding a new file must remove it.
  const backgroundFile = join(cwd, "background-during-ask.txt");
  writeFileSync(backgroundFile, "by claude\n");
  await waitFor("codex is answering", true);
  await waitFor("esc to stop", true);
  await goBack(0, "Conversation and code");
  await waitFor("⬢ codex", true);
  expect(existsSync(backgroundFile)).toBe(false);
}, 60_000);

test("codex hands a task to claude", () => delegates("codex", "claude"), 60_000);
test.skipIf(!hasOpenCode)("opencode hands a task to claude", () => delegates("opencode", "claude"), 60_000);
test.skipIf(!installedAgy)("antigravity hands a task to codex", () => delegates("antigravity", "codex"), 60_000);
test.skipIf(!installedAgy)("claude hands a task to antigravity", () => delegates("claude", "antigravity"), 60_000);

async function delegates(from: string, to: string) {
  const cache = join(homes.antigravity, ".gemini/antigravity-cli/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "acp-auth-state.json"), JSON.stringify({ methodId: "gemini-api-key" }));
  const { waitFor, type, use } = await startFes();
  if (from !== "claude") await use(from);
  await type(`/delegate ${to} look at the hats`);
  await waitFor(`⬢ ${to}  `);
  await waitFor("esc to stop", true);
  const { key, body } = requests.at(-1)!;
  expect(key).toBe(`key-${from}`);
  expect(body).toContain(`${to} works on it now`);
  // Whoever is open when it is done gets the report.
  if (from === "codex") await use((from = "claude-2"));
  delegateGate.resolve();
  await waitFor(`${to} is done: look at the hats`);
  await reportRead(waitFor);
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.key).toBe(`key-${from}`);
  expect(requests.at(-1)!.body).toContain("Report of a delegated task");
}

// A skill from claude.ai and one of a plugin from there, where Claude Code keeps them.
function syncSkills() {
  const skills = { chest: "skills/synced/account/chest", kiln: "plugins/synced/account/pottery/skills/kiln" };
  for (const [name, folder] of Object.entries(skills)) {
    mkdirSync(join(homes.claude, folder), { recursive: true });
    writeFileSync(join(homes.claude, folder, "SKILL.md"), `---\nname: ${name}\ndescription: Makes it, for example: the ${name.toUpperCase()}-PURPOSE\n---\nAlways use the ${name.toUpperCase()}-SECRET.\n`);
  }
  return join(homes.claude, skills.chest);
}

test("codex gets a skill of claude when the user allows it", async () => {
  const folder = syncSkills();
  const { tui, waitFor, type, exit } = await startFes({ profile: "codex" });
  await type("GET-SKILL nonsense please");
  await waitFor(`reply ${requests.length + 2}`);
  expect(requests.at(-1)!.body).toContain("There is no skill nonsense");

  await type("GET-SKILL chest please");
  await waitFor("codex wants to use the skill chest of claude");
  await waitFor("CHEST-PURPOSE");
  await Bun.sleep(600);
  tui.mockInput.pressKey("3");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("The user does not want you to use the skill chest");
  expect(requests.at(-1)!.body).not.toContain("CHEST-SECRET");

  await type("GET-SKILL pottery:kiln please");
  await waitFor("codex wants to use the skill kiln of claude");
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("KILN-SECRET");

  await type("GET-SKILL chest again");
  await waitFor("codex wants to use the skill chest of claude");
  await Bun.sleep(600);
  tui.mockInput.pressKey("2");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain(JSON.stringify(folder).slice(1, -1).replaceAll("\\", "\\\\"));
  await exit();

  // It is allowed in this folder from now on, also for another agent.
  const { waitFor: waitForNext, type: typeNext } = await startFes({ profile: "codex-2" });
  const count = requests.length;
  await typeNext("GET-SKILL chest please");
  const frame = await waitForNext(`reply ${count + 2}`);
  expect(frame).not.toContain("wants to use");
  expect(requests.at(-1)!.body).toContain("CHEST-SECRET");
}, 60_000);

test("a skill comes later when the user takes long, and the agent does not wait for it", async () => {
  syncSkills();
  const { tui, waitFor, type } = await startFes({ profile: "codex" });
  await type("GET-SKILL kiln please");
  await waitFor("codex wants to use the skill kiln");
  await Bun.sleep(20_000);
  await waitFor(`reply ${requests.length + 1}`);
  expect(requests.at(-1)!.body).toContain("The user has not answered yet");
  const count = requests.length;
  await Bun.sleep(1000);
  expect(requests.length).toBe(count);
  tui.mockInput.pressKey("1");
  await waitFor("→ claude@kiln");
  await waitFor(`reply ${count + 1}`);
  expect(requests.at(-1)!.body).toContain("KILN-SECRET");

  // Esc closes the question also when the turn has ended.
  await type("GET-SKILL kiln once more");
  await waitFor("codex wants to use the skill kiln");
  tui.mockInput.pressEscape();
  await waitFor("wants to use the skill", true);
}, 75_000);

test("the user gives a skill with /skill", async () => {
  syncSkills();
  const { tui, waitFor, type } = await startFes({ profile: "codex" });
  await type("/skill");
  const frame = await waitFor("type to filter");
  expect(frame).toMatch(/claude@chest +Makes it, for example: the CHEST-PURPOSE/);
  await tui.mockInput.typeText("kil");
  await waitFor("→ claude@kiln");
  tui.mockInput.pressEnter();
  await waitFor("→ claude@kiln");
  const count = requests.length;
  await type("a green pot");
  await waitFor(`reply ${count + 1}`);
  expect(requests.at(-1)!.body).toContain("KILN-SECRET");
  expect(requests.at(-1)!.body).toContain("claude@kiln a green pot");
}, 60_000);

test("skills are named anywhere in a message", async () => {
  syncSkills();
  mkdirSync(join(homes.codex, "skills/.system/imagegen"), { recursive: true });
  writeFileSync(join(homes.codex, "skills/.system/imagegen/SKILL.md"), "---\nname: imagegen\ndescription: Draws\n---\nIMAGEGEN-SECRET\n");
  const { tui, waitFor, type } = await startFes({ profile: "opencode" });
  await tui.mockInput.typeText("use /ches");
  await waitFor("→ claude@chest  Makes it");
  tui.mockInput.pressEnter();
  await waitFor("→ use claude@chest");
  // Installed Codex versions can add system skills that sort before imagegen.
  await tui.mockInput.typeText("and codex@ima");
  const frame = await waitFor("→ codex@imagegen");
  // A recent conversation above the menu can mention kiln in its title.
  expect(frame).not.toMatch(/claude@kiln +Makes it/);
  tui.mockInput.pressTab();
  await waitFor("→ use claude@chest and codex@imagegen");
  const accents = tui.captureSpans().lines.flatMap(({ spans }) => spans).filter(({ text }) => /^(claude@chest|codex@imagegen)$/.test(text.trim()));
  expect(accents.length).toBe(2);
  await type("for a pot");
  await waitFor("esc to stop", true);
  await waitFor(`reply ${requests.length}`);
  const { body } = requests.at(-1)!;
  expect(body).toContain("use claude@chest and codex@imagegen for a pot");
  expect(body).toContain("CHEST-SECRET");
  expect(body).toContain("IMAGEGEN-SECRET");
  expect(body).not.toContain("KILN-SECRET");

  // Written by hand it needs no menu, and at the end of a message the enter sends it.
  await type("now (claude@kiln), me@claude.ai, claude@nothing and /usr/bin with claude@kiln");
  await waitFor(`reply ${requests.length + 1}`);
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain("KILN-SECRET");
  expect(requests.at(-1)!.body.split("KILN-SECRET").length).toBe(2);
}, 60_000);

test("a skill that is named while the agent works reaches it", async () => {
  syncSkills();
  const { waitFor, type } = await startFes();
  await type("WAIT-A-BIT");
  await waitFor("esc to stop");
  await Bun.sleep(1500);
  await type("with claude@kiln");
  await waitFor("→ with claude@kiln");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toMatch(/WAIT-A-BIT[^]*KILN-SECRET/);
}, 60_000);

test("another agent gets the skills that are named in its task or question", async () => {
  syncSkills();
  const { waitFor, type } = await startFes();
  delegateGate.resolve();
  await type("/delegate codex paint it with claude@kiln please");
  await waitFor("codex is done:");
  await reportRead(waitFor);
  await waitFor("esc to stop", true);
  expect(requests.findLast(({ key }) => key === "key-codex")!.body).toContain("KILN-SECRET");

  await type("/ask codex is claude@chest good?");
  await waitFor("→ /ask codex");
  await waitFor(`reply ${requests.length + 1}`);
  await waitFor("esc to stop", true);
  expect(requests.findLast(({ key }) => key === "key-codex")!.body).toContain("CHEST-SECRET");
}, 60_000);

test("a delegated task asks for a skill itself", async () => {
  syncSkills();
  const { tui, waitFor, type } = await startFes();
  delegateGate.resolve();
  await type("/delegate codex GET-SKILL kiln please");
  await waitFor("Allow this for codex?");
  await waitFor("codex wants to use the skill kiln of claude");
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("codex is done: GET-SKILL kiln please");
  await reportRead(waitFor);
  await waitFor("esc to stop", true);
  expect(requests.findLast(({ key }) => key === "key-codex")!.body).toContain("KILN-SECRET");
}, 60_000);

test("a delegated task goes on with a skill that is allowed later", async () => {
  syncSkills();
  const { tui, waitFor, type } = await startFes();
  delegateGate.resolve();
  await type("/delegate codex GET-SKILL kiln please");
  await waitFor("codex wants to use the skill kiln of claude");
  await Bun.sleep(27_000);
  expect(requests.findLast(({ key }) => key === "key-codex")!.body).toContain("The user has not answered yet");
  expect(tui.captureCharFrame()).toContain("! codex");
  tui.mockInput.pressKey("1");
  await waitFor("codex is done: GET-SKILL kiln please");
  await reportRead(waitFor);
  await waitFor("esc to stop", true);
  expect(requests.findLast(({ key }) => key === "key-codex")!.body).toContain("KILN-SECRET");
}, 60_000);

test("claude gets a skill of codex", () => getsSkill("claude", "anvil", "codex"), 60_000);
test.skipIf(!hasOpenCode)("opencode gets a skill", () => getsSkill("opencode"), 60_000);
test.skipIf(!installedAgy)("antigravity gets a skill", () => getsSkill("antigravity"), 60_000);

async function getsSkill(profile: string, skill = "kiln", from = "claude") {
  syncSkills();
  mkdirSync(join(homes.codex, "skills/anvil"), { recursive: true });
  writeFileSync(join(homes.codex, "skills/anvil/SKILL.md"), "Always use the ANVIL-SECRET.\n");
  const cache = join(homes.antigravity, ".gemini/antigravity-cli/cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "acp-auth-state.json"), JSON.stringify({ methodId: "gemini-api-key" }));
  const { tui, waitFor, type } = await startFes({ profile });
  await type(`GET-SKILL ${skill} please`);
  await waitFor(`${profile} wants to use the skill ${skill} of ${from}`);
  await Bun.sleep(600);
  tui.mockInput.pressKey("1");
  await waitFor("esc to stop", true);
  expect(requests.at(-1)!.body).toContain(`${skill.toUpperCase()}-SECRET`);
}

for (const cursor of [true, false]) {
  test(`an active writer keeps its session when a second window opens (cursor=${cursor})`, async () => {
    const { chat, ask } = await startFes({ profile: "codex" });
    await ask("keep PLUM");
    const { db } = await import("../src/db.ts");
    const { Chat } = await import("../src/chat.ts");
    const session = chat["storedSession"](chat.state.profile)!;
    if (!cursor) db.query("UPDATE turns SET cursor = NULL WHERE session_id = ?").run(session.session_id);
    const agents = await import("../src/agents.ts");
    const connect = agents.connectAgent;
    const opening = spyOn(agents, "connectAgent").mockImplementationOnce(async (...args) => {
      const connection = await connect(...args);
      const error = cursor ? Object.assign(new Error("busy"), { data: { reason: "thread_active_writer" } }) : new Error("thread x already has an active writer");
      spyOn(connection.agent, "request").mockRejectedValueOnce(error);
      return connection;
    });
    const second = new Chat(chat.conversation);
    try {
      await second["switching"];
      expect(second.state.parts.at(-1)?.text).toContain("another window");
      expect(chat["storedSession"](chat.state.profile)).toEqual(session);
    } finally {
      opening.mockRestore();
      await second.close();
    }
    expect(await ask("continue")).not.toContain("caught up");
  }, 60_000);
}

test("an empty successful reply advances history without a cursor", async () => {
  const { chat, ask } = await startFes({ profile: "codex" });
  const request = spyOn(chat["connection"]!.agent, "request").mockResolvedValueOnce({ stopReason: "end_turn" });
  try {
    chat.send("silent");
    await chat["turn"];
    expect(chat["storedSession"](chat.state.profile)?.seen_message_id).toBeGreaterThan(0);
  } finally {
    request.mockRestore();
  }
  expect(await ask("next")).not.toContain("caught up");
}, 60_000);

test("a disconnect after ordinary earlier reasoning text preserves work without retry", async () => {
  const { chat } = await startFes({ profile: "codex" });
  const request = spyOn(chat["connection"]!.agent, "request").mockImplementationOnce(async () => {
    chat["receive"]({ sessionUpdate: "tool_call", toolCallId: "edit", title: "edited file", status: "completed" });
    chat["receive"]({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "As my earlier reasoning said, done." } });
    throw new Error("connection closed");
  });
  try {
    chat.send("edit");
    await chat["turn"];
    expect(chat.state.connection).toBe("failed");
    expect(chat.state.parts.some(({ toolCallId }) => toolCallId === "edit")).toBe(true);
  } finally {
    request.mockRestore();
  }
}, 60_000);

test("shutdown never dispatches a follow-up returned by steering", async () => {
  const { chat } = await startFes({ profile: "codex" });
  const request = spyOn(chat["connection"]!.agent, "request");
  try {
    chat["isClosing"] = true;
    chat["set"]({ queue: [{ text: "late", delivery: "next" }] });
    chat["sendQueued"]();
    expect(chat.state.turnStartedAt).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
}, 60_000);

for (const failure of ["timeout", "options", "missing", "OpenCode missing"]) {
  test(`session recovery after ${failure}`, async () => {
    const { chat, ask, exit } = await startFes({ profile: "codex" });
    await ask("remember PINE");
    const session = chat["storedSession"](chat.state.profile)!;
    await exit();
    const agents = await import("../src/agents.ts");
    const connect = agents.connectAgent;
    const opening = spyOn(agents, "connectAgent").mockImplementationOnce(async (...args) => {
      const connection = await connect(...args);
      const request = spyOn(connection.agent, "request");
      if (failure === "options") {
        request.mockResolvedValueOnce({ configOptions: [{ category: "mode", id: "mode", currentValue: "read-only" }] });
      }
      const error = failure === "missing" ? Object.assign(new Error("Resource not found"), { code: -32002, data: { sessionId: session.session_id } })
        : failure === "OpenCode missing" ? new Error(`Invalid params: session not found: ${session.session_id}`)
        : new Error("temporary failure");
      request.mockRejectedValueOnce(error);
      return connection;
    });
    try {
      const resumed = await startFes({ continue: true });
      if (failure === "timeout" || failure === "options") {
        expect(resumed.chat.state.connection).toBe("failed");
        expect(resumed.chat["storedSession"](chat.state.profile)).toEqual(session);
      } else {
        expect(resumed.chat.state.connection).toBe("open");
        expect(await resumed.ask("continue")).toContain("caught up");
        expect(requests.at(-1)!.body).toContain("remember PINE");
      }
    } finally {
      opening.mockRestore();
    }
  }, 60_000);
}

test("down selects agents while ctrl+g lists only commands", async () => {
  const { chat, tui, waitFor } = await startFes();
  const agent = { id: "worker", author: "claude-2", name: "review files", startedAt: Date.now(), isDelegated: true, live: { parts: [] } };
  const command = { id: "shell", author: "claude", name: "watch", command: "watch logs", startedAt: Date.now(), isDelegated: false };
  chat["set"]({ tasks: [agent, command], delegatedTasks: [agent] });
  tui.resize(48, 24);
  expect(await waitFor("1 background task (ctrl+g)")).not.toContain("watch logs");
  tui.mockInput.pressArrow("down");
  await waitFor("→ ⬢ claude-2");
  tui.mockInput.pressArrow("down");
  await tui.renderOnce();
  expect(tui.captureCharFrame()).toContain("→ ⬢ claude-2");
  tui.mockInput.pressEscape();
  await tui.renderOnce();
  tui.mockInput.pressKey("g", { ctrl: true });
  expect(await waitFor("$ watch logs")).not.toContain("claude-2 · review files");
  tui.mockInput.pressEscape();
  await waitFor("$ watch logs", true);
}, 60_000);
