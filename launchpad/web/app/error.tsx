"use client";
import { InkLast } from "@/components/inkpad/InkLast";

/** INK Launcher's copy of the app: INK's own crash page (app/(inkpad)/error.tsx) could not be drawn either. */
export default function ErrorPage({ error }: { error: Error & { digest?: string } }) {
  return <InkLast error={error} />;
}
