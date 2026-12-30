import type { Chat, ChatState } from "../../chat.ts";
import { useTheme } from "../theme.tsx";
import { Button } from "./button.tsx";

export function Queue({ queue, chat }: { queue: ChatState["queue"]; chat: Chat }) {
  const { color } = useTheme();
  return queue.map(({ text, delivery }, index) => (
    <box key={index} flexDirection="column" flexShrink={0}>
      <box flexDirection="row" height={1} columnGap={1}>
        <text fg={color.muted} wrapMode="none" truncate flexShrink={1} flexGrow={1}>
          → {text.replaceAll("\n", " ")} ({delivery})
        </text>
        <Button fg={color.muted} onPress={() => chat.removeQueued(index)}>
          [×]
        </Button>
      </box>
      {chat.canSendNow(text) && (
        <Button fg={color.muted} marginLeft={2} onPress={() => chat.sendNow(index)}>
          [Send now]
        </Button>
      )}
    </box>
  ));
}
