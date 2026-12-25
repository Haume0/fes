import { SyntaxStyle } from "@opentui/core";
import type { CliRenderer } from "@opentui/core";

export const color = {
  background: "#000000",
  text: "#e8e8e8",
  muted: "#9a9a9a",
  faint: "#757575",
  border: "#3d3d3d",
  accent: "#e5484d", // fez red
  added: "#3ecf8e",
  removed: "#e5735f",
  addedBackground: "#0c2419",
  removedBackground: "#2c1412",
};

const syntaxStyles = new WeakMap<CliRenderer, SyntaxStyle>();

// The styles live in the renderer's native memory, so they are made once per renderer and not up front.
export function syntaxStyleOf(renderer: CliRenderer) {
  const existing = syntaxStyles.get(renderer);
  if (existing) return existing;

  const syntaxStyle = SyntaxStyle.fromStyles(
    {
      default: { fg: color.text },
      "markup.heading": { fg: color.text, bold: true },
      "markup.strong": { fg: color.text, bold: true },
      "markup.italic": { fg: color.text, italic: true },
      "markup.raw": { fg: "#d7a65f" },
      "markup.raw.block": { fg: color.text },
      "markup.quote": { fg: color.muted, italic: true },
      "markup.list": { fg: color.muted },
      "markup.link.label": { fg: "#7fb3e6", underline: true },
      "markup.link.url": { fg: color.muted },
      keyword: { fg: "#d98cb3" },
      string: { fg: "#9ccc8f" },
      number: { fg: "#d7a65f" },
      constant: { fg: "#d7a65f" },
      comment: { fg: color.faint, italic: true },
      function: { fg: "#7fb3e6" },
      type: { fg: "#79c7c5" },
      property: { fg: color.text },
      operator: { fg: color.muted },
      punctuation: { fg: color.muted },
    },
    renderer.nativeScene!,
  );
  syntaxStyles.set(renderer, syntaxStyle);
  return syntaxStyle;
}
