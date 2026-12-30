import { flushSync, useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useState } from "react";
import type { PickerItem } from "./picker.tsx";
import { onClick } from "../click.ts";
import { Panel } from "./panel.tsx";
import { useTheme } from "../theme.tsx";

export function EffortSlider({ items, onClose }: { items: PickerItem[]; onClose: () => void }) {
  const { color } = useTheme();
  const { width } = useTerminalDimensions();
  const [selected, setSelected] = useState(() => Math.max(0, items.findIndex((item) => item.isCurrent)));
  const index = Math.min(selected, items.length - 1);
  const gap = Math.max(0, Math.min(6, Math.floor((width - 10 - items.length) / Math.max(1, items.length - 1))));
  const item = items[index]!;

  useKeyboard((key) => {
    // Flush before a fast Enter so it confirms the new level.
    if (key.name === "left") flushSync(() => setSelected(Math.max(0, index - 1)));
    else if (key.name === "right") flushSync(() => setSelected(Math.min(items.length - 1, index + 1)));
    else if (key.name === "return" && !key.shift && !key.meta) {
      onClose();
      if (!item.isCurrent) item.pick();
    } else return;
    key.preventDefault();
  });

  return (
    <Panel compact>
      <text fg={color.text}>
        <strong>effort · {item.name}</strong>
        <span fg={color.faint}>  ← → · enter · esc</span>
      </text>
      <box flexDirection="row">
        {items.map((level, i) => (
          <text key={level.name} fg={i <= index ? color.accent : color.faint} {...onClick(() => setSelected(i))}>
            {i > 0 ? "─".repeat(gap) : ""}{i === index ? "●" : "○"}
          </text>
        ))}
      </box>
      {item.description && <text fg={color.muted}>{item.description}</text>}
    </Panel>
  );
}
