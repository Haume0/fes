import type { Limits } from "../db.ts";
import { listLimits, listProfiles } from "../db.ts";
import { nameOf } from "../settings.ts";
import { timeAgo } from "./home.tsx";

export function limitsOverview() {
  const now = new Date();
  const saved = listLimits();
  const accounts = listProfiles().map(({ name, agent }) => {
    const limits = saved[name];
    const label = `${nameOf(name)} (${agent})`;
    if (!limits?.windows.length) return { left: -Infinity, longer: -1, line: `${label} unknown` };

    let left = -1;
    let longer = -1;
    let longest = -1;
    const windows = limits.windows.map(({ name, isPlan, usedPercent, resetsAt }) => {
      // A reset restores the window even if the account has not been opened since.
      const reset = resetsAt ? Date.parse(resetsAt) : NaN;
      const remaining = reset <= now.getTime() ? 100 : Math.max(0, Math.min(100, 100 - usedPercent));
      if (isPlan) {
        left = left < 0 ? remaining : Math.min(left, remaining);
        // Compare the duration (5h, 7d), since a weekly window can reset before an hourly one.
        const minutes = (parseFloat(name) || 0) * (name.endsWith("d") ? 1440 : name.endsWith("h") ? 60 : 1);
        if (minutes > longest) {
          longest = minutes;
          longer = remaining;
        }
      }
      return `${isPlan ? "plan " : ""}${name} ${Number(remaining.toFixed(2))}% left, reset ${Number.isFinite(reset) ? new Date(reset).toISOString() : "unknown"}`;
    });
    return { left, longer, line: `${label} ${windows.join(" · ")} · seen ${timeAgo(limits.updatedAt)}` };
  });
  accounts.sort((a, b) => b.left - a.left || b.longer - a.longer);
  return [`Now ${now.toISOString()}`, ...accounts.map(({ line }) => line)].join("\n");
}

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
