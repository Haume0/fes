import type { ReactNode } from "react";
import { listRecentConversations } from "../db.ts";
import { useTheme } from "./theme.tsx";

export function timeAgo(time: number) {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (time === 0) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 24) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 60 / 24)}d ago`;
}

export function Home({ cwd, rows, agents }: { cwd: string; rows: number; agents: ReactNode }) {
  const { color } = useTheme();
  const recent = listRecentConversations(cwd).slice(0, Math.max(0, rows));

  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={color.text}>
        <strong>f e s</strong>
      </text>
      <text fg={color.faint}>give your agent a fes</text>

      <box border={["top", "bottom"]} borderColor={color.border} flexDirection="row" flexWrap="wrap" columnGap={4} marginTop={1}>
        {agents}
      </box>

      {recent.length > 0 && (
        <box flexDirection="column" marginTop={1}>
          <text fg={color.text} marginBottom={1}>
            <strong>recently</strong>
            <span fg={color.faint}> · /resume to open</span>
          </text>
          {recent.map((conversation) => (
            <box key={conversation.id} flexDirection="row" height={1} columnGap={2}>
              <text flexGrow={1} flexShrink={1} fg={color.muted} wrapMode="none" truncate>
                {conversation.title.replaceAll("\n", " ")}
              </text>
              <text flexShrink={0} fg={color.faint}>
                {timeAgo(conversation.updated_at)}
              </text>
              <text flexShrink={0} bg={color.tag} fg={color.muted}>
                {` ${conversation.profile} `}
              </text>
            </box>
          ))}
        </box>
      )}
    </box>
  );
}
