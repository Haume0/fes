import { pathToFiletype } from "@opentui/core";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard } from "@opentui/react";
import { join } from "node:path";
import { useEffect, useRef, useState } from "react";
import { listChanges } from "../changes.ts";
import type { ChangedFile } from "../changes.ts";
import type { Part } from "../chat.ts";
import { nameOf } from "../settings.ts";
import { useTheme } from "./theme.tsx";

export function Review({ cwd, parts, waiting, onClose }: { cwd: string; parts: Part[]; waiting: string | undefined; onClose: () => void }) {
  const { color, syntaxStyle } = useTheme();
  const [changes, setChanges] = useState<Awaited<ReturnType<typeof listChanges>> | "loading" | "failed">("loading");
  // By path and not by position, because the list can grow while the agent works.
  const [path, setPath] = useState<string>();
  const body = useRef<ScrollBoxRenderable>(null);

  // The agent can go on working behind this screen, so every tool it finishes reads the changes again.
  // One reading at a time: a big repository takes seconds, and the agent can be faster than that.
  const finishedTools = parts.filter(({ kind, status }) => kind !== "text" && status !== "running").length;
  const [readAfter, setReadAfter] = useState(-1);
  const isReading = useRef(false);
  useEffect(() => {
    if (isReading.current || readAfter === finishedTools) return;
    isReading.current = true;
    void listChanges(cwd)
      .catch(() => "failed" as const)
      .then((result) => {
        isReading.current = false;
        setChanges(result);
        setReadAfter(finishedTools);
      });
  }, [cwd, finishedTools, readAfter]);

  const edits = parts.flatMap(({ author, status, changes }) => (status === "done" && changes ? changes.map(({ path }) => ({ author, path })) : []));
  const authorsOf = (file: ChangedFile) => {
    const fullPath = typeof changes === "object" ? join(changes.root, file.path) : "";
    return [...new Set(edits.filter(({ path }) => path === fullPath).map(({ author }) => author))];
  };
  // The files of this conversation come first; the others were changed before it or by hand.
  const files = typeof changes === "object" ? changes.files.toSorted((a, b) => Number(authorsOf(b).length > 0) - Number(authorsOf(a).length > 0)) : [];
  const index = Math.max(0, files.findIndex((file) => file.path === path));
  const file = files[index];
  // Keeps the first file on screen when the agent changes one that is listed before it.
  if (file && !path) setPath(file.path);

  function show(next: number) {
    if (files.length === 0) return;
    setPath(files[(next + files.length) % files.length]!.path);
    body.current?.scrollTo(0);
  }

  useKeyboard((key) => {
    if (key.name === "escape" || key.name === "q") onClose();
    else if (key.name === "n" || key.name === "right") show(index + 1);
    else if (key.name === "p" || key.name === "left") show(index - 1);
    else if (key.name === "down" || key.name === "j") body.current?.scrollBy(1);
    else if (key.name === "up" || key.name === "k") body.current?.scrollBy(-1);
    else if (key.name === "pagedown" || key.name === "space") body.current?.scrollBy(0.9, "viewport");
    else if (key.name === "pageup") body.current?.scrollBy(-0.9, "viewport");
    else return;
    key.preventDefault();
  });

  const authors = file ? authorsOf(file) : [];
  return (
    <box flexDirection="column" flexGrow={1}>
      {file ? (
        <>
          <box flexDirection="row" height={1} columnGap={2} flexShrink={0}>
            <text flexShrink={1} fg={color.text} wrapMode="none" truncate>
              <strong>{file.path}</strong>
            </text>
            <text flexGrow={1} flexShrink={0} fg={color.faint}>
              <span fg={color.added}>+{file.added}</span> <span fg={color.removed}>-{file.removed}</span>
              {[file.note, authors.map(nameOf).join(", ")].filter(Boolean).map((fact) => ` · ${fact}`)}
            </text>
            <text flexShrink={0} fg={color.faint}>
              {index + 1} of {files.length}
            </text>
          </box>
          <scrollbox ref={body} flexGrow={1} border={["top", "bottom"]} borderColor={color.border} scrollbarOptions={{ visible: false }}>
            {file.patch ? (
              <diff
                key={file.path}
                diff={file.patch}
                filetype={pathToFiletype(file.path)}
                syntaxStyle={syntaxStyle}
                fg={color.text}
                lineNumberFg={color.faint}
                addedBg={color.addedBackground}
                removedBg={color.removedBackground}
                addedSignColor={color.added}
                removedSignColor={color.removed}
                wrapMode="char"
              />
            ) : (
              <text fg={color.faint}>No lines to show.</text>
            )}
          </scrollbox>
        </>
      ) : (
        <text flexGrow={1} fg={color.faint}>
          {changes === "loading"
            ? "Reading the changes…"
            : changes === undefined
              ? "This folder is not in a git repository, so there is nothing to compare with."
              : changes === "failed"
                ? "Git could not read the changes in this folder."
                : "Everything is committed."}
        </text>
      )}
      <text flexShrink={0} height={2} fg={color.faint} wrapMode="none" truncate>
        {waiting && <span fg={color.accent}>{nameOf(waiting)} is waiting for you · </span>}
        {files.length > 1 && "n next file · p previous · "}
        {file && "↑↓ pgup pgdn scroll · "}esc to go back
      </text>
    </box>
  );
}
