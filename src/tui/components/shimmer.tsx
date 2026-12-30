import { useEffect, useState } from "react";
import { useTheme } from "../theme.tsx";

// A light that moves over the text while the agent works.
export function Shimmer({ text }: { text: string }) {
  const { color } = useTheme();
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setStep((value) => value + 1), 80);
    return () => clearInterval(timer);
  }, []);
  // It starts before the text and rests a moment after it.
  const start = (step % (text.length + 12)) - 3;
  const [from, to] = [Math.max(0, start), Math.max(0, start + 3)];
  return (
    <>
      <span fg={color.muted}>{text.slice(0, from)}</span>
      <span fg={color.text}>{text.slice(from, to)}</span>
      <span fg={color.muted}>{text.slice(to)}</span>
    </>
  );
}
