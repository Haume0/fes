import { TextAttributes } from "@opentui/core";
import { onClick } from "../click.ts";

export function Button({ children, fg, marginLeft, onPress }: { children: React.ReactNode; fg: string; marginLeft?: number; onPress: () => void }) {
  // Inverse can hide the label on terminals with a transparent background.
  return (
    <text fg={fg} marginLeft={marginLeft} alignSelf="flex-start" flexShrink={0} selectable={false} {...onClick(onPress)}
      onMouseOver={function () { this.attributes |= TextAttributes.UNDERLINE; }}
      onMouseOut={function () { this.attributes &= ~TextAttributes.UNDERLINE; }}>
      {children}
    </text>
  );
}
