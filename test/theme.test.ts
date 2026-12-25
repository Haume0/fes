import { expect, test } from "bun:test";
import { contrast, createColors } from "../src/tui/theme.tsx";

test("colors are readable on any terminal background", () => {
  for (const [background, foreground] of [["#000000", "#e8e8e8"], ["#282a36", "#f8f8f2"], ["#ffffff", "#1f1f1f"], ["#777777", "#ffffff"], ["#fdf6e3", "#657b83"]] as const) {
    const color = createColors(background, foreground);
    const text = contrast(foreground, background);
    for (const hue of [color.accent, color.added, color.removed]) expect(contrast(hue, background)).toBeGreaterThanOrEqual(Math.min(4.5, contrast("#000000", background)));
    expect(contrast(color.muted, background)).toBeLessThan(text);
    expect(contrast(color.faint, background)).toBeLessThan(contrast(color.muted, background));
    expect(contrast(color.border, background)).toBeLessThan(contrast(color.faint, background));
  }
});
