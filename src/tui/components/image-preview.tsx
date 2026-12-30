import type { ImageRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/react";
import { execFile } from "node:child_process";
import { basename } from "node:path";
import { useRef, useState } from "react";
import { onClick } from "../click.ts";
import { useTheme } from "../theme.tsx";
import { Button } from "./button.tsx";

export function ImagePreview({ source, onExpand }: { source: string | Uint8Array; onExpand?: (source: string | Uint8Array) => void }) {
  const { color } = useTheme();
  const { width, height } = useTerminalDimensions();
  const image = useRef<ImageRenderable>(null);
  const [large, setLarge] = useState(false);
  // Fit the element itself so empty columns beside the image never receive clicks.
  const columns = Math.max(1, Math.min(large ? Math.floor(width * 0.6) : 28, width - 6));
  const rows = large ? Math.max(6, Math.floor(height * 0.6)) : 6;
  const size = image.current?.image ? image.current.getFittedSize(columns, rows) : { width: columns, height: rows };
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [openFailed, setOpenFailed] = useState(false);
  const label = typeof source === "string" ? basename(source) : "Image";
  if (status === "failed") return <text fg={color.faint} paddingLeft={2}>{label} · Preview unavailable</text>;
  return (
    <box marginLeft={2} flexShrink={0} flexDirection="column">
      <image source={source} protocol="auto" fit="fit" ref={image} {...size} maxWidth="100%" alignSelf="flex-start"
        {...onClick(() => status === "ready" && onExpand && setLarge((value) => !value))}
        onLoad={() => setStatus("ready")} onError={() => setStatus("failed")} />
      <box flexDirection="row" flexShrink={0}>
        {status === "loading" ? <text fg={color.accent}>Loading · </text> : onExpand && (
          <>
            <Button fg={color.accent} onPress={() => onExpand(source)}>[Expand]</Button>
            {typeof source === "string" && (
              <Button marginLeft={1} fg={color.accent} onPress={() => {
                // Pass the local path as one argument, even when the filename contains shell syntax.
                const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open";
                execFile(command, [source], (error) => {
                  // Explorer can return 1 when handing the file to an existing instance.
                  setOpenFailed(!!error && !(process.platform === "win32" && error.code === 1));
                });
              }}>[Open]</Button>
            )}
          </>
        )}
        <text marginLeft={1} fg={color.faint} wrapMode="none" truncate>{openFailed && "Open failed · "}{label}</text>
      </box>
    </box>
  );
}

export function FullscreenImage({ source, onClose }: { source: string | Uint8Array; onClose: () => void }) {
  const { color } = useTheme();
  const { height } = useTerminalDimensions();
  return (
    <box flexGrow={1} flexDirection="column" {...onClick(onClose)}>
      <image source={source} fit="fit" width="100%" height={Math.max(1, height - 3)} />
      <text fg={color.muted} wrapMode="none" truncate>
        <span fg={color.accent}>esc or click to close</span> · {typeof source === "string" ? basename(source) : "Image"}
      </text>
    </box>
  );
}
