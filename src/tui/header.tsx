import { homedir } from "node:os";
import { useEffect, useState } from "react";
import packageJson from "../../package.json";
import type { Profile } from "../db.ts";
import { nameOf } from "../settings.ts";
import { findUpdate } from "../update.ts";
import { useTheme } from "./theme.tsx";

// One letter is one pixel, colored by the header; a dot is empty and shows the terminal's background.
// A plain fez and not the logo, whose tilt and cuts cannot be read at this size.
const FEZ = [
  "..LLLYYYYY.",
  "..RRRRRRRY.",
  "..RRRRRRRY.",
  "..RRRRRRR..",
];

const AGENT_ART: Record<Profile["agent"], string[]> = {
  claude: [
    ".CCCCCCCCC.",
    ".CCKCCCKCC.",
    "CCCCCCCCCCC",
    ".CCCCCCCCC.",
    ".CCCCCCCCC.",
    ".C.C...C.C.",
  ],
  // The prompt from its logo as a face: >_
  codex: [
    ".BBBBBBBBB.",
    "BBWBBBBBBBB",
    "BBBWBBBBBBB",
    "BBWBBWWWBBB",
    "BBBBBBBBBBB",
    ".BBBBBBBBB.",
  ],
  opencode: [
    ".OOOOOOOOO.",
    ".OO.....OO.",
    ".OO.....OO.",
    ".OOIIIIIOO.",
    ".OOIIIIIOO.",
    ".OOOOOOOOO.",
  ],
  // The arch from its logo, in one color.
  antigravity: [
    "..GGGGGGG..",
    ".GGGGGGGGG.",
    ".GGGG.GGGG.",
    "GGGG...GGGG",
    "GGG.....GGG",
    "GG.......GG",
  ],
};

const PIXELS: Record<string, string> = {
  L: "#ff6a5c",
  R: "#e12d30",
  Y: "#f2b632",
  C: "#d97757",
  K: "#000000",
  B: "#6f7bf7",
  G: "#34a853",
  W: "#f1ecec",
};

export function Header({ profile, session, cwd }: { profile: Profile; session: string; cwd: string }) {
  const { color } = useTheme();
  const [update, setUpdate] = useState<Awaited<ReturnType<typeof findUpdate>>>();
  useEffect(() => void findUpdate().then(setUpdate), []);
  const art = [...FEZ, ...AGENT_ART[profile.agent]];
  // OpenCode's logo has no color of its own; a fixed gray would disappear on some backgrounds.
  const pixels: Record<string, string> = { ...PIXELS, O: color.muted, I: color.border };

  return (
    <box flexDirection="row" columnGap={2} marginBottom={1} flexShrink={0}>
      <box flexDirection="column" flexShrink={0}>
        {/* A terminal cell is twice as tall as it is wide, so each one shows two pixels: a half block over its background. */}
        {Array.from({ length: art.length / 2 }, (_, row) => (
          <text key={row} selectable={false}>
            {[...art[row * 2]!].map((letter, column) => {
              const top = pixels[letter];
              const bottom = pixels[art[row * 2 + 1]![column]!];
              return (
                <span key={column} fg={top ?? bottom} bg={top && bottom}>
                  {top ? "▀" : bottom ? "▄" : " "}
                </span>
              );
            })}
          </text>
        ))}
      </box>
      <box flexDirection="column" flexShrink={1} justifyContent="flex-end">
        <text fg={color.text} wrapMode="none" truncate>
          <strong>Fes</strong>
          <span fg={color.faint}> v{packageJson.version}</span>
          {update && (
            <span fg={color.yellow}>
              {" "}
              · v{update} is out: fes update
            </span>
          )}
        </text>
        <text fg={color.muted} wrapMode="none" truncate>
          {nameOf(profile.name)} · {session}
        </text>
        <text fg={color.muted} wrapMode="none" truncate>
          {cwd.replace(homedir(), "~")}
        </text>
      </box>
    </box>
  );
}
