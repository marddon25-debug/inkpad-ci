import type { Metadata } from "next";
import Link from "next/link";
import { InkGate } from "@/components/inkpad/InkGate";
import { INKPAD } from "@/lib/inkpad/site";

export const metadata: Metadata = { title: "Tools" };

/** INK Launcher's tools: the bundler, and the multisender when its contract is named in the build. */
export default function InkToolsRoute() {
  const airdropOn = /^0x[0-9a-fA-F]{40}$/.test(String(process.env.NEXT_PUBLIC_INK_AIRDROP ?? "").trim());
  const tools = [
    { href: "/ink/bundle", name: "Bundler", what: "Buy and sell one token from many wallets" },
    ...(airdropOn ? [{ href: "/ink/airdrop", name: "Multisender", what: "Send a token to many wallets at once" }] : []),
  ];
  return (
    <InkGate>
      <div className="mx-auto max-w-3xl space-y-5" data-ink-tools>
        <h1 className="font-display text-[26px] font-bold tracking-tight text-fg">Tools</h1>
        <div className="grid gap-4 sm:grid-cols-2">
          {tools.map((t) => (
            <Link key={t.href} href={t.href} prefetch={false} className="ink-card flex min-h-[96px] flex-col justify-center rounded-[20px] p-5" data-ink-tool={t.name}>
              <span className="font-display text-[18px] font-semibold text-fg">{t.name}</span>
              <span className="mt-1 text-[13px] text-mut">{t.what} on {INKPAD.chainLabel}</span>
            </Link>
          ))}
        </div>
      </div>
    </InkGate>
  );
}
