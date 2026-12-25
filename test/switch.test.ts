// Runs the real Claude Code and Codex binaries against a fake API: the point is what each
// account's model request contains after a switch, which a mocked agent could not show.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fes-test-")));
const cwd = realpathSync(mkdtempSync(join(tmpdir(), "fes-work-")));
// Stands in for the user's installed agents: their homes, and a PATH with the binaries.
const installed = { CLAUDE_CONFIG_DIR: join(root, "installed-claude"), CODEX_HOME: join(root, "installed-codex") };
const bin = join(root, "bin");
Object.assign(process.env, { FES_HOME: root, ...installed });

type ModelRequest = { key: string; body: string };
const requests: ModelRequest[] = [];
let rejectEncryptedFor = "";

const sse = (events: { type: string; [field: string]: unknown }[]) =>
  new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

const api = Bun.serve({
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const body = await request.text();

    if (pathname.endsWith("/messages")) {
      const { messages, model, stream, tools } = JSON.parse(body);
      // Title generation and similar side requests carry no tools.
      if (tools?.length) requests.push({ key: request.headers.get("x-api-key") ?? "", body: JSON.stringify(messages) });
      const last = JSON.stringify(messages.findLast((message: { role: string }) => message.role === "user"));
      const content =
        last.includes("CREATE-FILE") && !last.includes("tool_result")
          ? { type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: join(cwd, "note.txt"), content: "hi" } }
          : { type: "text", text: `claude reply ${requests.length}` };
      const stop_reason = content.type === "tool_use" ? "tool_use" : "end_turn";
      const message = { id: `msg_${requests.length}`, type: "message", role: "assistant", model, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!stream) return Response.json({ ...message, content: [content], stop_reason, stop_sequence: null });
      return sse([
        { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null } },
        content.type === "tool_use"
          ? { type: "content_block_start", index: 0, content_block: { ...content, input: {} } }
          : { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        content.type === "tool_use"
          ? { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(content.input) } }
          : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: content.text } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]);
    }

    if (pathname.endsWith("/responses")) {
      // Codex tries a WebSocket first and falls back to HTTP on this status.
      if (request.method === "GET") return new Response(null, { status: 426 });
      const key = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
      requests.push({ key, body: JSON.stringify(JSON.parse(body).input) });
      if (key === rejectEncryptedFor && body.includes("codex reply") && !body.includes("<conversation_history>")) {
        return Response.json({ error: { code: "invalid_encrypted_content", message: "The encrypted content could not be verified." } }, { status: 400 });
      }
      const item = { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: `codex reply ${requests.length}` }] };
      return sse([
        { type: "response.created", response: { id: "r1" } },
        { type: "response.output_item.done", item },
        { type: "response.completed", response: { id: "r1", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]);
    }

    return Response.json({ data: [], models: [] });
  },
});

function startFes(...args: string[]) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), ...args], {
    cwd,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, FES_HOME: root, ...installed, OPENAI_API_KEY: "shell-key" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  let output = "";
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
  })();

  return {
    // Sends a line and returns what was printed until the given text shows up.
    async send(line: string, until: string) {
      const start = output.length;
      child.stdin.write(`${line}\n`);
      child.stdin.flush();
      return this.waitFor(until, start);
    },
    async waitFor(until: string, start = 0) {
      for (let waited = 0; !output.slice(start).includes(until); waited += 50) {
        if (waited > 12_000) throw new Error(`No "${until}" in:\n${output.slice(start)}`);
        await Bun.sleep(50);
      }
      return output.slice(start);
    },
    async exit() {
      child.stdin.write("/exit\n");
      child.stdin.end();
      await child.exited;
      await reading;
    },
  };
}

beforeAll(async () => {
  const { createProfileHome } = await import("../src/agents.ts");
  const { db } = await import("../src/db.ts");
  mkdirSync(bin);
  symlinkSync(Bun.resolveSync(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`, import.meta.dir), join(bin, "claude"));
  symlinkSync(Bun.resolveSync("@openai/codex/bin/codex.js", import.meta.dir), join(bin, "codex"));

  // "claude" and "codex" are deliberately not added: Fes has to find the installed ones itself.
  for (const name of ["claude", "claude-2", "codex", "codex-2"]) {
    const agent = name.startsWith("claude") ? "claude" : "codex";
    const isExtra = name !== agent;
    if (isExtra) {
      createProfileHome({ name, agent });
      db.query("INSERT INTO profiles VALUES (?, ?)").run(name, agent);
    }
    const home = isExtra ? join(root, "profiles", name) : join(root, `installed-${agent}`);
    mkdirSync(home, { recursive: true });
    if (agent === "claude") {
      writeFileSync(
        join(home, "settings.json"),
        JSON.stringify({ permissions: { defaultMode: "default" }, env: { ANTHROPIC_API_KEY: `key-${name}`, ANTHROPIC_BASE_URL: api.url.origin, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } }),
      );
    } else {
      writeFileSync(join(home, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: `key-${name}` }));
      writeFileSync(join(home, "config.toml"), `openai_base_url = "${api.url.origin}/v1"\n`);
    }
  }
});

afterAll(() => {
  api.stop(true);
  rmSync(root, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

test("the conversation survives account and agent switches", async () => {
  let fes = startFes();
  await fes.waitFor("claude › ");

  await fes.send("the secret word is BLUE-CAT", "claude › ");
  expect(requests.at(-1)!.key).toBe("key-claude");

  // Same agent, other account: the native session goes on, nothing is handed over as text.
  await fes.send("/use claude-2", "claude-2 › ");
  await fes.send("second question", "claude-2 › ");
  expect(requests.at(-1)!.key).toBe("key-claude-2");
  expect(requests.at(-1)!.body).toContain("BLUE-CAT");
  expect(requests.at(-1)!.body).not.toContain("<conversation_history>");

  // Other agent: gets everything it has not seen.
  await fes.send("/use codex", "codex › ");
  expect(await fes.send("third question", "codex › ")).toContain("4 messages handed to codex");
  expect(requests.at(-1)!.key).toBe("key-codex");
  expect(requests.at(-1)!.body).toContain("BLUE-CAT");

  await fes.send("/use codex-2", "codex-2 › ");
  expect(await fes.send("fourth question", "codex-2 › ")).not.toContain("handed to");
  expect(requests.at(-1)!.key).toBe("key-codex-2");
  expect(requests.at(-1)!.body).toContain("third question");

  // Back to Claude: only the four messages written while it was away.
  await fes.send("/use claude", "claude › ");
  expect(await fes.send("fifth question", "claude › ")).toContain("4 messages handed to claude");
  expect(requests.at(-1)!.body).toContain("fourth question");
  await fes.exit();

  // After a restart the conversation is still there.
  fes = startFes("--continue");
  expect(await fes.waitFor("claude › ")).toContain("BLUE-CAT");
  expect(await fes.send("sixth question", "claude › ")).not.toContain("handed to");
  expect(requests.at(-1)!.body).toContain("fifth question");
  await fes.exit();
}, 120_000);

test("a tool runs only after permission and the next agent hears about it", async () => {
  const fes = startFes();
  await fes.waitFor("claude › ");
  await fes.send("CREATE-FILE please", "Choose: ");
  expect(existsSync(join(cwd, "note.txt"))).toBe(false);
  await fes.send("1", "claude › ");
  expect(existsSync(join(cwd, "note.txt"))).toBe(true);

  await fes.send("/use codex", "codex › ");
  await fes.send("what happened?", "codex › ");
  expect(requests.at(-1)!.body).toContain("note.txt");
  await fes.exit();
}, 60_000);

test("codex continues from the visible history when it cannot read the other account's session", async () => {
  const fes = startFes();
  await fes.send("/use codex", "codex › ");
  await fes.send("the secret word is RED-DOG", "codex › ");
  await fes.send("/use codex-2", "codex-2 › ");

  rejectEncryptedFor = "key-codex-2";
  expect(await fes.send("lost question", "codex-2 › ")).toContain("Send another one to retry");
  expect(await fes.send("go on", "codex-2 › ")).toContain("codex reply");
  expect(requests.at(-1)!.body).toContain("RED-DOG");
  expect(requests.at(-1)!.body).toContain("lost question");
  await fes.exit();
}, 60_000);
