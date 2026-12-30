import { useKeyboard } from "@opentui/react";
import { useState } from "react";
import { EffortSlider } from "./effort-slider.tsx";
import { List, type ListItem } from "./list.tsx";
import { Panel } from "./panel.tsx";
import { useTheme } from "../theme.tsx";

export type PickerItem = ListItem & { pick: () => void };

export function Picker({
  title,
  initialFilter,
  items,
  isOpening,
  onClose,
  isEverywhere,
  onEverywhere,
  startAtEnd,
}: {
  title: string;
  initialFilter: string;
  items: PickerItem[];
  isOpening: boolean;
  onClose: () => void;
  isEverywhere?: boolean;
  onEverywhere?: () => void;
  startAtEnd?: boolean;
}) {
  const { color } = useTheme();
  const [filter, setFilter] = useState(initialFilter);
  // Among all projects the name of the folder finds a conversation too.
  const visible = items.filter(({ name, description }) => (isEverywhere ? `${name} ${description}` : name).toLowerCase().includes(filter.toLowerCase()));
  useKeyboard((key) => {
    if (key.name === "escape") onClose();
    if (key.ctrl && key.name === "a" && onEverywhere) {
      key.preventDefault();
      onEverywhere();
    }
  });

  if (title === "effort" && items.length > 0 && !initialFilter) return <EffortSlider items={items} onClose={onClose} />;

  return (
    <Panel compact>
      <box flexDirection="row" height={1} marginBottom={1}>
        <text flexShrink={0} fg={color.text}>
          <strong>{title} </strong>
        </text>
        <input focused flexGrow={1} textColor={color.text} cursorColor={color.text} value={initialFilter} placeholder="type to filter" placeholderColor={color.faint} onInput={setFilter} />
        <text flexShrink={0} fg={color.faint}>
          {[onEverywhere && (isEverywhere ? "ctrl+a this folder" : "ctrl+a all projects"), items[0]?.rename && "ctrl+r to rename", items[0]?.remove && "ctrl+d to delete", title === "config" && "enter to change", title === "tasks" && "enter to see or stop", "esc"].filter(Boolean).join(" · ")}
        </text>
      </box>
      {items.length === 0 ? (
        <text fg={color.faint}>{isOpening ? "Waiting for the agent to open…" : "Nothing to choose here."}</text>
      ) : (
        <List
          key={`${title} ${filter}`}
          items={visible}
          startAtEnd={startAtEnd}
          onPick={(index) => {
            onClose();
            // Reopening what is already open would run two agents on the same session.
            if (!visible[index]!.isCurrent) visible[index]!.pick();
          }}
        />
      )}
    </Panel>
  );
}
