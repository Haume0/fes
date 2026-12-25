import { homedir } from "node:os";
import packageJson from "../../package.json";
import type { Profile } from "../db.ts";
import { useTheme } from "./theme.tsx";

// One letter is one pixel, colored by the header; a dot is empty and shows the terminal's background.
// The Fes logo: a light crown, a wall that brightens to the right, and a black tassel hanging over its front.
const FEZ = [
  "...LLLLL...",
  "..LLLTTTL..",
  "..SMMRRTR..",
  ".SSMMRRTRR.",
  ".SSMMRTTTR.",
  ".SSMMRTTTR.",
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
};

const PIXELS: Record<string, string> = {
  L: "#f2624e",
  S: "#941521",
  M: "#b52427",
  R: "#d6322d",
  T: "#1d0b0f",
  C: "#d97757",
  K: "#000000",
  B: "#6f7bf7",
  W: "#f1ecec",
};

export function Header({ profile, session, cwd }: { profile: Profile; session: string; cwd: string }) {
  const { color } = useTheme();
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
        </text>
        <text fg={color.muted} wrapMode="none" truncate>
          {profile.name} · {session}
        </text>
        <text fg={color.muted} wrapMode="none" truncate>
          {cwd.replace(homedir(), "~")}
        </text>
      </box>
    </box>
  );
}
