import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useEffect, useRef, useState } from "react";
import type { Aside as AsideState } from "../chat.ts";
import { nameOf } from "../settings.ts";
import { Button } from "./components/button.tsx";
import { Shimmer } from "./components/shimmer.tsx";
import { durationSince } from "./transcript.tsx";
import { fileLinks } from "./file-links.ts";
import { useTheme } from "./theme.tsx";

export function Aside({ model, author, question, answer, isAnswering, isError, isCommand, startedAt, onMove, onClose }: AsideState & { model: string; onMove: () => void; onClose: () => void }) {
  const { color, syntaxStyle } = useTheme();
  const { height } = useTerminalDimensions();
  const body = useRef<ScrollBoxRenderable>(null);
  const [bodyHeight, setBodyHeight] = useState(1);
  const canMove = !isCommand && !isAnswering && !isError && !!answer.trim();
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!isAnswering || !startedAt) return;
    const timer = setInterval(() => setTick((tick) => tick + 1), 1000);
    return () => clearInterval(timer);
  }, [isAnswering, startedAt]);
  useKeyboard((key) => {
    if (key.name === "up" || key.name === "down") body.current?.scrollBy(key.name === "up" ? -1 : 1);
    else if (key.name === "pageup" || key.name === "pagedown") body.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
    else if (canMove && key.name === "m" && !key.ctrl && !key.meta) onMove();
    // Enter and space only close a finished answer, because the user may still be typing when the question is sent.
    else if (key.name !== "escape" && (isAnswering || (key.name !== "return" && key.name !== "space"))) return;
    else onClose();
    key.preventDefault();
  });

  return (
    <box flexDirection="column" flexShrink={0} border borderColor={color.border} paddingX={1} gap={1}>
      <text fg={color.text}>
        {!isCommand && <span fg={color.muted}>/btw </span>}
        <strong>{question}</strong>
        {model && <span fg={color.muted}> · {model}</span>}
      </text>
      {isAnswering && startedAt && (
        <text fg={color.faint}>
          <Shimmer text={answer ? "Writing" : "Thinking"} /> · {nameOf(author)} · {durationSince(startedAt)}
        </text>
      )}
      {answer ? (
        <scrollbox ref={body} flexGrow={0} flexShrink={0} height={Math.min(bodyHeight, Math.max(3, height - 18))} scrollbarOptions={{ visible: false }}>
          <box
            flexShrink={0}
            onSizeChange={function () {
              setBodyHeight(this.height);
            }}
          >
            {isError ? <text fg={color.accent}>{answer}</text> : <markdown inlineHook={fileLinks} content={answer} streaming={isAnswering} syntaxStyle={syntaxStyle} fg={color.text} tableOptions={{ borderColor: color.border }} />}
          </box>
        </scrollbox>
      ) : isAnswering && startedAt ? null : (
        <text fg={color.faint}>{isAnswering ? `${nameOf(author)} is answering…` : `${nameOf(author)} gave no answer.`}</text>
      )}
      <box flexDirection="row" columnGap={1} flexWrap="wrap">
        {canMove && <Button fg={color.accent} onPress={onMove}>[Move to chat]</Button>}
        {!isCommand && !isAnswering && <Button fg={color.muted} onPress={onClose}>[Close]</Button>}
        <text fg={color.faint}>{canMove && "m to move · "}{isAnswering ? "esc to cancel" : "↑↓ to scroll · space, enter or esc to close"}</text>
      </box>
    </box>
  );
}
