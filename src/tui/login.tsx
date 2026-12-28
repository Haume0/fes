import { useKeyboard } from "@opentui/react";
import { useEffect, useRef, useState } from "react";
import { killTree, startLogin } from "../agents.ts";
import type { Account } from "../agents.ts";
import { nameOf } from "../settings.ts";
import { useTheme } from "./theme.tsx";

// The agent's own CLI does the login in the background; this only shows its link and passes on the code.
export function Login({ account, onCopy, onDone, onClose }: { account: Account; onCopy: (text: string) => void; onDone: () => void; onClose: () => void }) {
  const { color } = useTheme();
  const [attempt, setAttempt] = useState(1);
  const [output, setOutput] = useState("");
  const [hasFailed, setHasFailed] = useState(false);
  const [isCopied, setIsCopied] = useState(false);
  const [code, setCode] = useState("");
  const child = useRef<ReturnType<typeof startLogin>>(undefined);
  const link = output.match(/https:\/\/\S+/)?.[0];

  useEffect(() => {
    setOutput("");
    setHasFailed(false);
    setIsCopied(false);
    let isCurrent = true;
    const login = startLogin(account, "pipe");
    child.current = login;
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) if (isCurrent) setOutput((text) => text + Bun.stripANSI(decoder.decode(chunk, { stream: true })));
    };
    void Promise.all([login.exited, read(login.stdout as ReadableStream), read(login.stderr as ReadableStream)]).then(([exitCode]) => {
      if (!isCurrent) return;
      if (exitCode === 0) onDone();
      else setHasFailed(true);
    });
    return () => {
      isCurrent = false;
      killTree(login);
    };
  }, [attempt]);

  useKeyboard((key) => {
    if (key.name === "escape") return onClose();
    if (key.name !== "return") return;
    key.preventDefault();
    if (hasFailed) return setAttempt(attempt + 1);
    if (code.trim()) {
      const stdin = child.current!.stdin as Bun.FileSink;
      stdin.write(`${code.trim()}\n`);
      void stdin.flush();
      setCode("");
    } else if (link) {
      onCopy(link);
      setIsCopied(true);
    }
  });

  return (
    <box flexDirection="column" border borderColor={color.muted} paddingX={1} gap={1} flexShrink={0}>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text fg={color.text}>
          <strong>Log in to {nameOf(account.name)}</strong>
        </text>
        <text fg={color.faint}>esc</text>
      </box>
      {hasFailed ? (
        <text fg={color.accent}>{output.trim().split("\n").at(-1)!.replace(/^.*prompted > /, "") || "The login did not finish."}</text>
      ) : link ? (
        <text fg={color.text}>
          {`Log in on the page that opened in your browser, with the account you want for ${nameOf(account.name)}.\n`}
          <span fg={color.faint}>If the browser opens the wrong account, use the link in a private window.</span>
        </text>
      ) : (
        <text fg={color.text}>Opening the login page…</text>
      )}
      {/* Codex always hears from the browser itself; Claude Code can show a code instead. */}
      {!hasFailed && account.agent === "claude" && (
        <box flexDirection="row" height={1}>
          <text width={2} flexShrink={0} fg={color.accent}>
            →
          </text>
          <input
            key={attempt}
            focused
            flexGrow={1}
            value={code}
            textColor={color.text}
            cursorColor={color.text}
            placeholder="Only if the page shows a code, paste it here"
            placeholderColor={color.faint}
            onInput={setCode}
          />
        </box>
      )}
      <text fg={color.faint}>{hasFailed ? "enter to try again · esc to close" : isCopied ? "Link copied · waiting for the browser" : "enter to copy the link · esc to cancel"}</text>
    </box>
  );
}
