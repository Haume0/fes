import type { McpServer, RequestPermissionRequest } from "@agentclientprotocol/sdk/unstable";
import { randomUUIDv7 } from "bun";
import packageJson from "../package.json";
import type { Skill } from "./skills.ts";

export type DelegateArguments = { agent: string; task: string; model?: string };
type Tools = {
  // What another agent on this computer has and this one does not.
  skills: () => Skill[];
  useSkill: (name: string) => Promise<string>;
  // Not for an agent that was handed a task itself.
  delegate?: (args: DelegateArguments) => Promise<string>;
  limits?: () => string;
};

export function usesTool({ toolCall: { title, name, rawInput } }: RequestPermissionRequest, tool: string) {
  const { ServerName, ToolName } = (rawInput ?? {}) as { ServerName?: string; ToolName?: string };
  return title === `fes: ${tool}` || (name === "call_mcp_tool" && ServerName === "fes" && ToolName === tool);
}

// The tools that Fes gives an agent. All agents take tools over MCP, and of that this is the little that they need.
export function serveTools({ skills, useSkill, delegate, limits }: Tools) {
  const quota = "Delegate only when the user asks. When asked for the account with the most quota, call limits first. Choose the highest minimum percent left across plan windows, breaking ties by more left in the longer window. Skip unknown accounts unless all are unknown. Tell the user which account you chose and why.";
  const names = () => skills().map(({ name }) => name).join(", ");
  const answers: Record<string, (params: any) => unknown> = {
    // Codex shows its model these instructions, and the tools only when it looks for them.
    initialize: ({ protocolVersion }) => ({
      protocolVersion,
      instructions: [delegate && `Hands a task to another coding agent. ${quota}`, names() && `Gets a skill that you do not have from another coding agent. Look here before you say that a skill is missing. These are there: ${names()}`].filter(Boolean).join(" "),
      capabilities: { tools: {} },
      serverInfo: { name: packageJson.name, version: packageJson.version },
    }),
    ping: () => ({}),
    "tools/list": () => ({
      tools: [
        delegate && {
          name: "delegate",
          // Claude Code otherwise only tells its model the name, and that it exists.
          _meta: { "anthropic/alwaysLoad": true },
          // The other agent asks the user itself before it does something. Without this Codex lets a model decide about the call.
          annotations: { destructiveHint: false, openWorldHint: false },
          description:
            `Hands a task to another coding agent, which works on it in the background in this same project while you and the user go on. ${quota} Its report comes to you as a message when it is done, so do not wait for it, do not look for its progress and do not do the task yourself. Until then do not edit the files it works on.`,
          inputSchema: {
            type: "object",
            properties: {
              // Clients cache the schema, but an account can be added during the session.
              agent: { type: "string", description: "Account name. An unknown name returns the current account list." },
              task: { type: "string", description: "Everything it has to know, because it does not see this conversation: the goal, the files, the decisions made so far and how to check the result. Write [Image #1] as it is, and it gets the image." },
              model: { type: "string", description: "Only when the user names a model. A part of the name is enough; a wrong one is answered with the list of its models." },
            },
            required: ["agent", "task"],
          },
        },
        limits && {
          name: "limits",
          _meta: { "anthropic/alwaysLoad": true },
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          description: `Shows saved quota left and reset times for every account without contacting agents. ${quota}`,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        },
        names() && {
          name: "skill",
          _meta: { "anthropic/alwaysLoad": true },
          // Fes asks the user itself, so the agent does not have to.
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
          description: `Gets a skill that another coding agent on this computer has and you do not. Use it when the user or the instructions of the project name such a skill, or when one clearly fits the work, and before you say that a skill is missing. Fes checks whether the user allows it. These are there: ${names()}`,
          inputSchema: { type: "object", properties: { name: { type: "string", description: "The name of the skill. Leave it out to get the list with what each one is for." } } },
        },
      ].filter(Boolean),
    }),
    "tools/call": async ({ name, arguments: args }) => {
      const list = () => skills().map(({ name, description }) => `- ${name}: ${description}`).join("\n");
      if (name !== "skill" && !(name === "limits" && limits) && !(name === "delegate" && delegate)) {
        return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
      }
      const text = name === "limits" ? limits!() : name === "delegate" ? await delegate!(args) : typeof args?.name === "string" && args.name ? await useSkill(args.name) : list();
      return { content: [{ type: "text", text }] };
    },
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
  const mcpServer: McpServer = { type: "http", name: "fes", url: `http://127.0.0.1:${server.port}${path}`, headers: [] };
  return { mcpServer, stop: () => server.stop(true) };
}
