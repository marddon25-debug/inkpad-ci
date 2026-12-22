import type { Metadata } from "next";
import Link from "next/link";
import { InkPageHead } from "@/components/inkpad/InkPageHead";

export const metadata: Metadata = { title: "Page not found" };

/** INK Launcher's own "not found". */
export default function InkNotFound() {
  return (
    <div className="mx-auto max-w-3xl" data-ink-lost>
      <InkPageHead icon="compass" title="Nothing" accent="here.">
        <div className="mt-5 flex flex-wrap gap-2.5">
          <Link href="/ink" prefetch={false} className="btn-primary min-h-[46px] px-5 text-[14.5px]">Discover tokens</Link>
          <Link href="/ink/launch" prefetch={false} className="btn-ghost min-h-[46px] px-5 text-[14.5px]">Launch a token</Link>
        </div>
      </InkPageHead>
    </div>
  );
}
