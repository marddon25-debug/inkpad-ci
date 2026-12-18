import Link from "next/link";

/** Navigation only: choosing a studio never switches a wallet or activates a venue. */
export function ArcVenueNav({ active }: { active: "v3" | "v4" }) {
  return <nav aria-label="Arc launch version" className="mb-5 flex flex-wrap items-center gap-2 text-xs">
    <span className="mr-2 text-mut">Launch version</span>
    {([['v3', '/arc/v3', 'Uniswap V3'], ['v4', '/arc/launch', 'Uniswap V4']] as const).map(([version, href, label]) =>
      <Link key={version} href={href} aria-current={active === version ? "page" : undefined}
        className={`rounded-lg border px-4 py-2.5 transition ${active === version ? "border-[rgb(var(--ui-rgb)/0.4)] bg-[rgb(var(--ui-rgb)/0.08)] text-white" : "border-white/10 text-mut hover:text-white"}`}>{label}</Link>)}
    <span className="text-[11px] text-mut">Both unreleased</span>
  </nav>;
}
