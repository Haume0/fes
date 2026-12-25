import type { Limits } from "../db.ts";
import { timeAgo } from "./home.tsx";

export function formatReset(resetsAt: string) {
  const date = new Date(resetsAt);
  const time = { hour: "2-digit", minute: "2-digit" } as const;
  if (date.toDateString() === new Date().toDateString()) return date.toLocaleTimeString("en-GB", time);
  const isThisWeek = date.getTime() - Date.now() < 6 * 24 * 60 * 60_000;
  return date.toLocaleString("en-GB", isThisWeek ? { weekday: "short", ...time } : { day: "numeric", month: "short" });
}

// After its reset a window starts from zero, and what was read before says nothing about it.
const currentWindows = (limits: Limits | undefined) => (limits?.windows ?? []).filter(({ resetsAt }) => !resetsAt || Date.parse(resetsAt) > Date.now());

// What belongs next to the name of an agent: the plan, and any other limit that is about to matter.
export const shownWindows = (limits: Limits | undefined) => currentWindows(limits).filter(({ isPlan, usedPercent }) => isPlan || usedPercent >= 75);

export function describeLimits(limits: Limits | undefined, isRunning: boolean) {
  // When a window resets only matters once a good part of it is used.
  const windows = currentWindows(limits).map(
    ({ name, usedPercent, resetsAt }) => `${name} ${Math.round(usedPercent)}%${resetsAt && usedPercent >= 50 ? `, resets ${formatReset(resetsAt)}` : ""}`,
  );
  if (windows.length === 0) return undefined;
  return [...windows, !isRunning && `seen ${timeAgo(limits!.updatedAt)}`].filter(Boolean).join(" · ");
}
