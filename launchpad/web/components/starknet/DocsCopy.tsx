"use client";
// Copy button for one address on STARKPad's docs page (the address itself is server-rendered next to it).
import { useState } from "react";

export function DocsCopy({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); };
  return (
    <button type="button" onClick={copy} aria-label={`Copy the ${label} address`} className="shrink-0 rounded-md border border-white/[0.1] px-1.5 py-0.5 text-[11px] font-semibold text-fg hover:border-[#EC796B]/60 hover:text-[#EC796B]">
      {copied ? "copied" : "copy"}
    </button>
  );
}
