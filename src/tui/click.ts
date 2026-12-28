import type { MouseEvent, Renderable } from "@opentui/core";

let pressed: Renderable | undefined;

// A click counts when the button is let go, so that moving away before takes it back. The press has to be on the same
// element, or a text selection that ends on "Allow" would allow it.
export const onClick = (run: () => void) => ({
  onMouseDown(this: Renderable, event: MouseEvent) {
    pressed = event.button === 0 ? this : undefined;
  },
  onMouseUp(this: Renderable, event: MouseEvent) {
    if (event.button !== 0) return;
    const isClick = pressed === this;
    pressed = undefined;
    if (isClick) run();
  },
});
