import { RGBA, SyntaxStyle } from "@opentui/core";
import { useRenderer } from "@opentui/react";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

const channels = (hex: string) => [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));

const mix = (from: string, to: string, amount: number) => {
  const target = channels(to);
  return `#${channels(from)
    .map((value, index) => Math.round(value + (target[index]! - value) * amount).toString(16).padStart(2, "0"))
    .join("")}`;
};

// Relative luminance and contrast as WCAG defines them: 4.5 is readable text.
const luminance = (hex: string) => {
  const [red, green, blue] = channels(hex).map((value) => (value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
};
export const contrast = (a: string, b: string) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light! + 0.05) / (dark! + 0.05);
};

// Fes draws on the terminal's own background, which can be any color. So the colors are not fixed:
// each one moves away from the background until it has the contrast it needs.
export function createColors(background: string, foreground: string) {
  const furthest = contrast("#ffffff", background) > contrast("#000000", background) ? "#ffffff" : "#000000";
  const readable = (color: string, needed: number) => {
    for (let amount = 0; amount < 1; amount += 0.02) {
      if (contrast(mix(color, furthest, amount), background) >= needed) return mix(color, furthest, amount);
    }
    return furthest;
  };
  // Some themes have a soft text color, and secondary text must stay behind it.
  const textContrast = contrast(foreground, background);
  // The colors of the figures in the header. OpenCode's logo has none, so it takes the text color.
  const agents: Record<string, string> = { claude: readable("#d97757", 4.5), codex: readable("#6f7bf7", 4.5), opencode: foreground, antigravity: readable("#34a853", 4.5) };

  return {
    text: RGBA.defaultForeground(foreground),
    muted: readable(background, Math.min(7.3, textContrast * 0.8)),
    faint: readable(background, Math.min(4.6, textContrast * 0.65)),
    border: readable(background, 1.9),
    tag: readable(background, 1.25),
    accent: readable("#e5484d", 4.5), // fez red
    added: readable("#3ecf8e", 4.5),
    removed: readable("#e5735f", 4.5),
    addedBackground: mix(background, "#3ecf8e", 0.15),
    removedBackground: mix(background, "#e5735f", 0.18),
    pink: readable("#d98cb3", 4.5),
    green: readable("#9ccc8f", 4.5),
    yellow: readable("#d7a65f", 4.5),
    blue: readable("#7fb3e6", 4.5),
    teal: readable("#79c7c5", 4.5),
    // An extra account is named after its agent, like claude-2, and has the same color.
    agent: (profile: string, isActive = true) => mix(background, agents[profile.split("-")[0]!]!, isActive ? 1 : 0.45),
  };
}

const ThemeContext = createContext<{ color: ReturnType<typeof createColors>; syntaxStyle: SyntaxStyle } | undefined>(undefined);
export const useTheme = () => useContext(ThemeContext)!;

export function ThemeProvider({ children }: { children: ReactNode }) {
  const renderer = useRenderer();
  // Used until the terminal answers, and for one that never does.
  const [color, setColor] = useState(() => createColors("#000000", "#e8e8e8"));

  useEffect(() => {
    const read = async () => {
      const { defaultBackground, defaultForeground } = await renderer.getPalette({ timeout: 1000 });
      if (defaultBackground && defaultForeground) setColor(createColors(defaultBackground, defaultForeground));
    };
    // Reading fails when Fes closes in the meantime, and then there is nothing left to color.
    const update = () => void read().catch(() => {});
    update();
    renderer.on("theme_mode", update);
    return () => void renderer.off("theme_mode", update);
  }, [renderer]);

  const syntaxStyle = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          default: { fg: color.text },
          "markup.heading": { fg: color.text, bold: true },
          "markup.strong": { fg: color.text, bold: true },
          "markup.italic": { fg: color.text, italic: true },
          "markup.raw": { fg: color.yellow },
          "markup.raw.block": { fg: color.text },
          "markup.quote": { fg: color.muted, italic: true },
          "markup.list": { fg: color.muted },
          "markup.link.label": { fg: color.blue, underline: true },
          "markup.link.url": { fg: color.muted },
          keyword: { fg: color.pink },
          skill: { fg: color.accent },
          string: { fg: color.green },
          number: { fg: color.yellow },
          constant: { fg: color.yellow },
          comment: { fg: color.faint, italic: true },
          function: { fg: color.blue },
          type: { fg: color.teal },
          property: { fg: color.text },
          operator: { fg: color.muted },
          punctuation: { fg: color.muted },
        },
        renderer.nativeScene!,
      ),
    [color, renderer],
  );

  return <ThemeContext value={{ color, syntaxStyle }}>{children}</ThemeContext>;
}
