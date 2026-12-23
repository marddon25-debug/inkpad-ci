"use client";
import { InkCrash } from "@/components/inkpad/InkCrash";

/** The frame round INK Launcher's pages broke itself (its header, the price line). */
export default function InkFrameError({ error }: { error: Error & { digest?: string } }) {
  return <InkCrash error={error} bare />;
}
