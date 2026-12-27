import { randomUUIDv7 } from "bun";
import packageJson from "../package.json";
import { listProfiles } from "./db.ts";

export type DelegateArguments = { agent: string; task: string; model?: string };

// The tool that lets the opened agent hand a task to another one. All agents take tools over MCP, and of that this is the
// little that one tool needs.
export function serveDelegateTool(delegate: (args: DelegateArguments) => Promise<string>) {
  const answers: Record<string, (params: any) => unknown> = {
    // Codex shows its model these instructions, and the tool only when it looks for it.
    initialize: ({ protocolVersion }) => ({ protocolVersion, instructions: "Hands a task to another coding agent, when the user asks for that.", capabilities: { tools: {} }, serverInfo: { name: packageJson.name, version: packageJson.version } }),
    ping: () => ({}),
    "tools/list": () => ({
      tools: [
        {
          name: "delegate",
          // Claude Code otherwise only tells its model the name, and that it exists.
          _meta: { "anthropic/alwaysLoad": true },
          // The other agent asks the user itself before it does something. Without this Codex lets a model decide about the call.
          annotations: { destructiveHint: false, openWorldHint: false },
          description:
            "Hands a task to another coding agent, which works on it in the background in this same project while you and the user go on. Only use it when the user asks for it, because it uses the limits of another account. Its report comes to you as a message when it is done, so do not wait for it, do not look for its progress and do not do the task yourself. Until then do not edit the files it works on.",
          inputSchema: {
            type: "object",
            properties: {
              agent: { type: "string", enum: listProfiles().map(({ name }) => name) },
              task: { type: "string", description: "Everything it has to know, because it does not see this conversation: the goal, the files, the decisions made so far and how to check the result. Write [Image #1] as it is, and it gets the image." },
              model: { type: "string", description: "Only when the user names a model. A part of the name is enough; a wrong one is answered with the list of its models." },
            },
            required: ["agent", "task"],
          },
        },
      ],
    }),
    "tools/call": async ({ arguments: args }) => ({ content: [{ type: "text", text: await delegate(args) }] }),
  };

  // Every program on this computer can reach the port, but none of them knows the path.
  const path = `/${randomUUIDv7()}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The other agent opens before the tool answers.
    idleTimeout: 120,
    async fetch(request) {
      if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as { id?: number | string; method: string; params: unknown };
      if (id === undefined) return new Response(null, { status: 202 });
      const answer = answers[method];
      if (!answer) return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: `No method ${method}` } });
      return Response.json({ jsonrpc: "2.0", id, result: await answer(params) });
    },
  });
  return { url: `http://127.0.0.1:${server.port}${path}`, stop: () => server.stop(true) };
}
