"use client";
// $UNIPAD on Elysium: every one is the owner's (owner 2026-11-06: "all of the ones on boxa, on elysium .. unipad and
// elyspad .. i have 2 unipad", then the Boxa links 0x1a47…811e and 0x7b2f…3cdc): one launched on ElysPad/UniPad
// (lib/elysium/market.ts UNIPAD_ELYSIUM_TOKEN) and two launched on Boxa. All are native to Elysium (18 dp, 1B supply),
// none is a bridged copy of Arc's $UNIPAD, so Arc's $UNIPAD page lists them instead of mirroring the Arc token there.
import { UNIPAD_ELYSIUM_TOKEN, UNIPAD_VOLTA_TOKEN } from "@/lib/elysium/market";
import { withBase } from "@/lib/basePath";

const ARC_UNIPAD = "0xc2ffbcfb814163d7e237d93449e32a04f6ab6c5c";
export const ELYSIUM_UNIPADS = [
  { address: UNIPAD_ELYSIUM_TOKEN, where: "Main $UNIPAD" },
  { address: UNIPAD_VOLTA_TOKEN, where: "$UNIPAD on Volta" },
  { address: "0x779214368dc921ee5203a7285c14692b0c0a1020", where: "$UNIPAD" },
  { address: "0x7b2fb16b2abb6b56e67e13ef39a3cd9884623cdc", where: "$UNIPAD" },
] as const;

export function UnipadOnElysium({ token }: { token: string }) {
  if (token.toLowerCase() !== ARC_UNIPAD) return null;
  return (
    <div className="card space-y-2 p-4">
      <div className="text-[13px] font-semibold">$UNIPAD on Elysium</div>
      {ELYSIUM_UNIPADS.map((u) => (
        <div key={u.address} className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[12px] text-mut">{u.where}</div>
            <div className="truncate font-mono text-[11px] text-mut">{u.address}</div>
          </div>
          <a href={withBase(`/token/${u.address}?chain=elysium-mainnet`)} className="btn-ghost btn-sm">Trade</a>
        </div>
      ))}
    </div>
  );
}
