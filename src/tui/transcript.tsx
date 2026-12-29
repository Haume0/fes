import { useTerminalDimensions } from "@opentui/react";
import { structuredPatch } from "diff";
import { basename, sep } from "node:path";
import { memo, useEffect, useState } from "react";
import type { FileChange, Part } from "../chat.ts";
import { linkedImages } from "../images.ts";
import { MENTION } from "../skills.ts";
import { onClick } from "./click.ts";
import { fileLinks } from "./file-links.ts";
import { useTheme } from "./theme.tsx";

const DETAIL_LINES = 20;
const LIVE_LINES = 4;

const hunksOf = ({ path, oldText, newText }: FileChange) => structuredPatch(path, path, oldText, newText, undefined, undefined, { context: 2 }).hunks;

// Agents name files in full; inside the project the short path is easier to read.
export const shorten = (text: string, cwd: string) => text.replaceAll(`${cwd}${sep}`, "");

const duration = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};
export const durationSince = (start: number, end = Date.now()) => duration(end - start);

// Under a command that runs, with its last lines where the agent sends them before the end, which Claude does not.
function Running({ startedAt, timeout, lines, canMove }: { startedAt: number; timeout?: number; lines: string[]; canMove: boolean }) {
  const { color } = useTheme();
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <box flexDirection="column" paddingLeft={4} flexShrink={0}>
      {lines.map((line, index) => (
        <text key={index} fg={color.faint} wrapMode="none" truncate>
          {index === 0 ? "⎿ " : "  "}
          {line}
        </text>
      ))}
      <text fg={color.faint} wrapMode="none" truncate>
        {lines.length === 0 ? "⎿ " : "  "}Running… {durationSince(startedAt)}
        {timeout && ` · timeout ${duration(timeout).replace(" 0s", "")}`}
        {canMove && " · ctrl+b to run in the background"}
      </text>
    </box>
  );
}

// Without line numbers: agents often send only the edited piece of a file, so the numbers would be wrong.
export function Diff({ change, maxLines = Infinity }: { change: FileChange; maxLines?: number }) {
  const { color } = useTheme();
  const lines = hunksOf(change).flatMap((hunk, index) => (index > 0 ? ["  ⋯", ...hunk.lines] : hunk.lines));
  return (
    <box flexDirection="column" flexShrink={0}>
      {lines.slice(0, maxLines).map((line, index) => {
        const isAdded = line.startsWith("+");
        const isRemoved = line.startsWith("-");
        return (
          <text key={index} width="100%" fg={isAdded || isRemoved ? color.text : color.muted} bg={isAdded ? color.addedBackground : isRemoved ? color.removedBackground : undefined}>
            <span fg={isAdded ? color.added : color.removed}>{line[0]}</span> {line.slice(1)}
          </text>
        );
      })}
      {lines.length > maxLines && <text fg={color.faint}>{lines.length - maxLines} more lines</text>}
    </box>
  );
}

// The lines that open with a click cannot be selected, because a selection is copied and would replace the clipboard.
function Tool({ part, cwd, showDetails, onToggle }: { part: Part; cwd: string; showDetails: boolean; onToggle: () => void }) {
  const { color } = useTheme();
  const mark = part.status === "failed" ? "✗" : part.status === "stopped" ? "■" : part.status === "running" ? "◌" : "·";
  // What a command is for says more than the command while the user waits for it.
  const command = part.status === "running" && part.isCommand && part.description ? `$ ${shorten(part.text, cwd).replaceAll("\n", " ")}` : undefined;
  const output = part.output?.trimEnd().split("\n") ?? [];

  return (
    <box flexDirection="column" flexShrink={0}>
      {part.changes ? (
        part.changes.map((change, index) => {
          const lines = hunksOf(change).flatMap((hunk) => hunk.lines);
          return (
            <box key={index} flexDirection="column" border borderColor={color.border} paddingX={1} flexShrink={0}>
              <text fg={part.status === "running" ? color.text : color.muted} wrapMode="none" truncate selectable={false} {...onClick(onToggle)}>
                {part.status === "failed" && <span fg={color.accent}>✗ </span>}
                {shorten(change.path, cwd)}
                <span fg={color.added}> +{lines.filter((line) => line.startsWith("+")).length}</span>
                <span fg={color.removed}> -{lines.filter((line) => line.startsWith("-")).length}</span>
              </text>
              {showDetails && <Diff change={change} maxLines={DETAIL_LINES} />}
            </box>
          );
        })
      ) : (
        <text fg={part.status === "failed" ? color.accent : part.status === "running" ? color.text : color.faint} wrapMode="none" truncate paddingLeft={2} selectable={false} {...onClick(onToggle)}>
          {mark} {command ? part.description : shorten(part.text, cwd).replaceAll("\n", " ")}
        </text>
      )}
      {part.status === "running" && part.isCommand && part.startedAt && <Running startedAt={part.startedAt} timeout={part.timeout} lines={[...(command ? [command] : []), ...(part.output === part.description ? [] : output.filter((line) => line.trim()).slice(-LIVE_LINES))]} canMove={part.author.split("-")[0] === "claude"} />}
      {showDetails && !part.changes && output[0] && (
        <box border={["left"]} borderColor={color.border} marginLeft={2} paddingLeft={1} flexShrink={0}>
          <text fg={color.faint}>
            {output.slice(0, DETAIL_LINES).join("\n")}
            {output.length > DETAIL_LINES && `\n${output.length - DETAIL_LINES} more lines`}
          </text>
        </box>
      )}
    </box>
  );
}

function Preview({ source, onExpand }: { source: string | Uint8Array; onExpand?: (source: string | Uint8Array) => void }) {
  const { color } = useTheme();
  const { height } = useTerminalDimensions();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const label = typeof source === "string" ? basename(source) : "Image";
  if (status === "failed") return <text fg={color.faint} paddingLeft={2}>{label} · Preview unavailable</text>;
  return (
    <box marginLeft={2} flexShrink={0} maxWidth={72} flexDirection="column"
      {...onClick(() => status === "ready" && onExpand?.(source))}>
      <image source={source} protocol="auto" fit="fit" width="100%" height={Math.max(3, Math.min(16, Math.floor(height * 0.4)))}
        onLoad={() => setStatus("ready")} onError={() => setStatus("failed")} />
      <text fg={color.faint} wrapMode="none" truncate>
        <span fg={color.accent}>{status === "loading" ? "Loading · " : onExpand ? "[Expand] " : ""}</span>
        {label}
      </text>
    </box>
  );
}

const isFolded = (part: Part | undefined) => part?.kind === "tool" && (!part.status || part.status === "done") && !part.changes && !part.images;

// Tools in a row that are done become one line, so that the messages between them stand out. Undefined for a part that
// is shown as it is, and empty for one that the line before stands for.
export function foldedLine(parts: Part[], index: number) {
  if (!isFolded(parts[index])) return undefined;
  if (isFolded(parts[index - 1])) return "";
  let end = index;
  while (isFolded(parts[end])) end++;
  const row = parts.slice(index, end);
  if (row.length === 1) return undefined;
  return row.every(({ isCommand }) => isCommand) ? `Ran ${row.length} shell commands` : `Used ${row.length} tools`;
}

// Memoized because every streamed word changes the chat state, and a long conversation has hundreds of parts.
export const TranscriptPart = memo(function TranscriptPart({
  part,
  author,
  previous,
  cwd,
  showDetails,
  folded,
  start,
  onToggle,
  isStreaming,
  onExpand,
}: {
  part: Part;
  // As the user calls it, so that a new name is drawn too.
  author: string;
  previous: Part | undefined;
  cwd: string;
  showDetails: boolean;
  folded: string | undefined;
  // The part that opens and closes with a click, which for tools in a row is the first of them.
  start: string;
  onToggle: (start: string) => void;
  isStreaming: boolean;
  onExpand?: (source: string | Uint8Array) => void;
}) {
  const { color, syntaxStyle } = useTheme();

  if (folded === "") return null;
  if (part.kind === "notice" || part.kind === "undo" || part.kind === "move" || part.kind === "background" || part.kind === "error") {
    return (
      <text marginTop={1} fg={part.kind === "error" ? color.accent : color.faint} flexShrink={0}>
        {part.text}
      </text>
    );
  }
  if (part.kind === "shell") {
    const [command, ...output] = part.text.split("\n");
    // The end of the output has the result and the exit code, so the start is what is left out.
    const hidden = showDetails ? 0 : Math.max(0, output.length - DETAIL_LINES);
    return (
      <box flexDirection="column" marginTop={previous ? 2 : 0} flexShrink={0}>
        <text fg={color.text}>
          <span fg={color.accent}>! </span>
          <strong>{command}</strong>
        </text>
        {output.length > 0 && (
          <box flexDirection="column" border={["left"]} borderColor={color.border} paddingLeft={1} flexShrink={0}>
            {output.length > DETAIL_LINES && (
              <text fg={color.faint} selectable={false} {...onClick(() => onToggle(start))}>
                {hidden > 0 ? `▸ ${hidden} earlier lines (ctrl+o)` : "▾ all lines (ctrl+o)"}
              </text>
            )}
            <text fg={color.muted}>{output.slice(hidden).join("\n")}</text>
          </box>
        )}
      </box>
    );
  }
  if (part.author === "user") {
    return (
      // Filled across the whole width, because an arrow alone gets lost between the agent's paragraphs.
      <box flexDirection="row" marginTop={previous ? 1 : 0} paddingX={1} backgroundColor={color.tag} flexShrink={0}>
        <text width={2} flexShrink={0} fg={color.accent}>
          →
        </text>
        <text flexShrink={1} fg={color.text}>
          <strong>
            {/* The group in the pattern puts every mention at an odd place. */}
            {part.text.split(MENTION).map((piece, index) => (index % 2 ? <span key={index} fg={color.accent}>{piece}</span> : piece))}
          </strong>
          {part.isSteer && <span fg={color.muted}>{"\n"}sent after tool (steer)</span>}
        </text>
      </box>
    );
  }

  const isNewAuthor = previous?.author !== part.author;
  // Tools in a row read as one list; text gets air around it.
  const isToolRow = part.kind === "tool" && !part.changes && previous?.kind === "tool" && !previous.changes;
  const images = part.images ?? (part.kind === "text" && part.text.includes("](") ? [...linkedImages(part.text, cwd)] : []);
  return (
    <box flexDirection="column" flexShrink={0} marginTop={isToolRow && !isNewAuthor ? 0 : 1}>
      {isNewAuthor && (
        <text fg={color.muted} marginBottom={1}>
          <span fg={color.agent(part.author)}>⬢</span> {author}
          {previous?.author === "user" && previous.text.startsWith("/ask ") && " · asked"}
        </text>
      )}
      {folded && (
        <text fg={color.faint} paddingLeft={2} selectable={false} {...onClick(() => onToggle(start))}>
          {showDetails ? "▾" : "▸"} {folded} (ctrl+o)
        </text>
      )}
      {part.kind === "tool" ? (
        (!folded || showDetails) && <Tool part={part} cwd={cwd} showDetails={showDetails} onToggle={() => onToggle(start)} />
      ) : part.text ? (
        // The mark shows where a message starts, because its paragraphs look like those of the one before it.
        <box flexDirection="row" flexShrink={0}>
          <text width={2} flexShrink={0} fg={color.text}>
            ●
          </text>
          <box flexDirection="column" flexGrow={1} flexShrink={1}>
            <markdown inlineHook={fileLinks} content={part.text} streaming={isStreaming} syntaxStyle={syntaxStyle} fg={color.text} tableOptions={{ borderColor: color.border }} />
          </box>
        </box>
      ) : null}
      {part.status !== "running" && part.status !== "failed" && images.map((source, index) => (
        <Preview key={typeof source === "string" ? source : index} source={source} onExpand={onExpand} />
      ))}
    </box>
  );
});
