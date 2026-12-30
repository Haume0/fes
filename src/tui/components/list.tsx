import { flushSync, useKeyboard } from "@opentui/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { onClick } from "../click.ts";
import { useTheme } from "../theme.tsx";

export type ListItem = { name: string; description?: string; input?: ReactNode; isCurrent?: boolean; isChecked?: boolean; markColor?: string; rename?: () => void; remove?: () => void };

// The one selectable list of the app: pickers, permission requests, questions and slash commands.
export function List({
  items,
  maxRows = 10,
  isNumbered,
  startAtEnd,
  onPick,
  onToggle,
  onComplete,
}: {
  items: ListItem[];
  maxRows?: number;
  isNumbered?: boolean;
  startAtEnd?: boolean;
  onPick: (index: number) => void;
  onToggle?: (index: number) => void;
  onComplete?: (index: number) => void;
}) {
  const { color } = useTheme();
  const [selected, setSelected] = useState(() => Math.max(0, startAtEnd ? items.length - 1 : items.findIndex((item) => item.isCurrent)));
  // Typing in a filter shortens the list under the selection.
  const editing = items.findIndex((item) => item.input != null);
  const index = editing >= 0 ? editing : Math.min(selected, Math.max(0, items.length - 1));
  useEffect(() => setSelected(index), [index]);

  const [isDeleting, setIsDeleting] = useState(false);
  const deletedAt = useRef(0);

  useKeyboard((key) => {
    // Digits, spaces and Enter belong to the answer while its row is being edited.
    if (items.length === 0 || editing >= 0) return;
    const isDelete = key.ctrl && key.name === "d" && items[index]!.remove !== undefined;
    // A held key repeats, and would go on to delete one row after the other. It repeats about every 30 ms, while
    // a longer limit would also swallow quick presses, and each of them would start it again.
    if (isDelete && Date.now() - deletedAt.current < 100) {
      deletedAt.current = Date.now();
      return key.preventDefault();
    }
    const asksToDelete = isDelete && !isDeleting;
    flushSync(() => setIsDeleting(asksToDelete));
    // Keys pressed quickly arrive together. Without the flush an enter right after an arrow
    // would pick the old row, which in a permission request means approving what was refused.
    if (isDelete && isDeleting) {
      items[index]!.remove!();
      // After the delete, because the repeats that wait for a slow one arrive when it is done.
      deletedAt.current = Date.now();
    } else if (key.name === "up") flushSync(() => setSelected((index - 1 + items.length) % items.length));
    else if (key.name === "down") flushSync(() => setSelected((index + 1) % items.length));
    else if (isNumbered && items[Number(key.name) - 1]) (onToggle ?? onPick)(Number(key.name) - 1);
    else if (key.name === "space" && onToggle) onToggle(index);
    else if (key.ctrl && key.name === "r" && items[index]!.rename) items[index]!.rename!();
    else if (key.name === "tab" && onComplete) onComplete(index);
    else if (key.name === "return" && !key.shift && !key.meta) onPick(index);
    else if (!asksToDelete) return;
    key.preventDefault();
  });

  const first = Math.max(0, Math.min(index - Math.floor(maxRows / 2), items.length - maxRows));
  const hasMark = items.some((item) => item.isCurrent || item.markColor || item.isChecked !== undefined);
  const nameWidth = Math.min(36, Math.max(...items.map((item) => item.name.length)) + (isNumbered ? 5 : 2));

  return (
    <box flexDirection="column" flexShrink={0}>
      {items.length === 0 && <text fg={color.faint}>Nothing matches</text>}
      {items.slice(first, first + maxRows).map((item, row) => {
        const isSelected = first + row === index;
        const description = isSelected && isDeleting ? "Press ctrl+d again to delete" : item.description?.replaceAll("\n", " ");
        return (
          <box key={first + row} flexDirection="row" height={1} {...onClick(() => !item.input && onPick(first + row))}>
            <text width={2} flexShrink={0} fg={color.accent}>
              {isSelected ? "→" : " "}
            </text>
            {hasMark && (
              <text width={2} flexShrink={0} fg={item.markColor ?? (item.isCurrent ? color.accent : isSelected ? color.text : color.muted)}>
                {item.isChecked !== undefined ? (item.isChecked ? "☒" : "☐") : item.isCurrent || item.markColor ? "⬢" : " "}
              </text>
            )}
            <text
              width={description ? nameWidth - 2 : undefined}
              marginRight={description ? 2 : 0}
              flexShrink={description ? 0 : 1}
              fg={isSelected ? color.text : color.muted}
              wrapMode="none"
              truncate
            >
              {isNumbered && `${first + row + 1}. `}
              {item.name}
              {item.input && "  "}
            </text>
            {item.input}
            {description && (
              <text flexShrink={1} fg={isSelected && isDeleting ? color.accent : color.faint} wrapMode="none" truncate>
                {description}
              </text>
            )}
          </box>
        );
      })}
      {items.length > maxRows && (
        <text fg={color.faint} paddingLeft={2}>
          {index + 1} of {items.length}
        </text>
      )}
    </box>
  );
}
