import { expect, test } from "bun:test";
import { withHistory } from "../src/handoff.ts";

test("short history retains the exact message order and authors", () => {
  const { message } = withHistory([
    { id: 1, author: "user", kind: "text", text: "First\n/inside" },
    { id: 2, author: "claude", kind: "text", text: "Second" },
  ], "next");
  expect(message).toContain("\n\n[user]\nFirst\n/inside\n\n[claude]\nSecond\n</conversation_history>\n\nnext");
});

test("history at the limit stays intact and the prompt has its own space", () => {
  const notices: string[] = [];
  const text = "x".repeat(64_000 - "[user]\n".length);
  expect(withHistory([], "next").message).toBe("next");
  expect(withHistory([{ id: 1, author: "user", kind: "text", text }], "next", (message) => notices.push(message)).message).toContain(`[user]\n${text}\n</conversation_history>\n\nnext`);
  expect(notices).toHaveLength(0);
});

test("shortening a reply keeps user constraints, recent corrections and the original data", () => {
  const notices: string[] = [];
  const reply = { id: 2, author: "codex", kind: "text" as const, text: "x".repeat(70_000) + "result" };
  const { message } = withHistory([
    { id: 1, author: "user", kind: "text", text: "No dependencies" },
    reply,
    { id: 3, author: "user", kind: "text", text: "Keep the old flag" },
  ], "continue", (text) => notices.push(text));
  expect(message).toMatch(/No dependencies[^]*\[codex\][^]*result[^]*Keep the old flag/);
  expect(reply.text.length).toBe(70_006);
  expect(notices).toHaveLength(1);
});

test("large outputs give way to instructions and recent results", () => {
  const prompt = "next".repeat(20_000);
  const { message } = withHistory([
    { id: 1, author: "user", kind: "text", text: "Keep the API" },
    { id: 2, author: "claude", kind: "tool", text: "x".repeat(70_000) },
    { id: 3, author: "user", kind: "shell", text: "y".repeat(70_000) + "failed" },
    { id: 4, author: "user", kind: "text", text: "Use v2" },
  ], prompt);
  expect(message).toMatch(/shortened[^]*Keep the API[^]*failed[^]*Use v2/);
  expect(message.endsWith(prompt)).toBe(true);
  expect(message.slice(message.indexOf("\n\n") + 2, message.indexOf("\n</conversation_history>")).length).toBeLessThanOrEqual(64_000);
});

test("a single oversized message keeps its author and complete Unicode characters", () => {
  const { message } = withHistory([{ id: 1, author: "user", kind: "text", text: "😀".repeat(40_000) + "end" }], "next");
  expect(message).toContain("[user]");
  expect(message).toContain("shortened");
  expect(message).toContain("end\n</conversation_history>");
  expect(message).toBe(Buffer.from(message).toString());
});

test("only retained user text supplies images, even when shell output belongs to the user", () => {
  const { userHistory } = withHistory([
    { id: 1, author: "user", kind: "shell", text: "[Image #1]" },
    { id: 2, author: "codex", kind: "tool", text: "[Image #2]" },
    { id: 3, author: "codex", kind: "text", text: "[Image #3]" },
    { id: 4, author: "user", kind: "text", text: "[Image #4]" },
  ], "next");
  expect(userHistory).toBe("[Image #4]");
});
