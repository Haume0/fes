import { useTheme } from "../theme.tsx";

export function Panel({ children, accent, compact }: { children: React.ReactNode; accent?: boolean; compact?: boolean }) {
  const { color } = useTheme();
  return (
    <box flexDirection="column" border borderColor={accent ? color.accent : color.muted} paddingX={1} gap={compact ? 0 : 1} flexShrink={0}>
      {children}
    </box>
  );
}
