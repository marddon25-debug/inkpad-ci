"use client";
import { useEffect, useState } from "react";

// Live countdown to a unix-seconds target - the marketing hook on the Upcoming board.
export function Countdown({ to, className, live = "LIVE NOW" }: { to: number; className?: string; live?: string }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  const d = Math.max(0, to - now);
  if (to > 0 && d <= 0) return <span className={className}>{live}</span>;
  const days = Math.floor(d / 86400);
  const h = Math.floor((d % 86400) / 3600);
  const m = Math.floor((d % 3600) / 60);
  const s = d % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    <span className={className}>
      {days > 0 ? `${days}d ` : ""}
      {pad(h)}:{pad(m)}:{pad(s)}
    </span>
  );
}
