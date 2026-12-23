"use client";
// Sent, and Ink has not answered yet: said beside the button that stays shut until it has, with the way to look for oneself.
import { ExternalLink } from "@/components/icons";
import { INK_LATE } from "@/lib/inkpad/sent";
import { inkChain, inkTxUrl } from "./inkChain";

export function InkLate({ hash, className = "" }: { hash: string | null | undefined; className?: string }) {
  if (!hash) return null;
  return (
    <p className={`text-[12.5px] text-fg/90 ${className}`} role="status" data-ink-late>
      {INK_LATE}{" "}
      <a href={inkTxUrl(inkChain(), hash)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 underline">View transaction <ExternalLink className="h-3.5 w-3.5" /></a>
    </p>
  );
}
