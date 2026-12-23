"use client";
import { InkCrash } from "@/components/inkpad/InkCrash";

/** A page of INK Launcher that broke: the site's header, tab bar and look stay round it. */
export default function InkPageError({ error }: { error: Error & { digest?: string } }) {
  return <InkCrash error={error} />;
}
