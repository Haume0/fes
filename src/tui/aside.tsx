import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useRef, useState } from "react";
import type { Aside as AsideState } from "../chat.ts";
import { nameOf } from "../settings.ts";
import { fileLinks } from "./file-links.ts";
import { useTheme } from "./theme.tsx";

export function Aside({ author, question, answer, isAnswering, isError, isCommand, onClose }: AsideState & { onClose: () => void }) {
  const { color, syntaxStyle } = useTheme();
  const { height } = useTerminalDimensions();
  const body = useRef<ScrollBoxRenderable>(null);
  const [bodyHeight, setBodyHeight] = useState(1);
  useKeyboard((key) => {
    if (key.name === "up" || key.name === "down") body.current?.scrollBy(key.name === "up" ? -1 : 1);
    else if (key.name === "pageup" || key.name === "pagedown") body.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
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
      </text>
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
      ) : (
        <text fg={color.faint}>{isAnswering ? `${nameOf(author)} is answering…` : `${nameOf(author)} gave no answer.`}</text>
      )}
      <text fg={color.faint}>{isAnswering ? "esc to cancel" : "↑↓ to scroll · space, enter or esc to close"}</text>
    </box>
  );
}
