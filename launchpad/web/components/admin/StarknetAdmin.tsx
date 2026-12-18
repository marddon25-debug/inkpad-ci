"use client";
/**
 * Starknet tab of /dev/admin: STARKPad's own takeover tool (components/starknet/Takeover.tsx,
 * owned by the STARKPad session, mounted here unchanged). Shown to the owner of locker v5 or of
 * the fee locker only, the same rule STARKPad's Tools tab applies. Loaded with next/dynamic from
 * AdminConsole, so no Starknet code reaches the page until this tab opens.
 */
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { V5, V6 } from "@/lib/starknet/v2";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { TakeoverTool } from "@/components/starknet/Takeover";

const sameFelt = (a?: string, b?: string) => {
  try {
    return !!a && !!b && BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

export function StarknetAdmin() {
  const { address } = useStarknetWallet();
  if (!V5 && !V6) return <div className="glass p-4 text-sm text-mut">Gated off: neither STARKPad locker v5 nor the fee locker is deployed, so no launch has an admin path.</div>;
  const owner = !!address && (sameFelt(address, V5?.owner) || sameFelt(address, V6?.owner));
  return (
    <div className="space-y-3">
      <p className="text-xs text-mut">
        Community mode here streams the creator share or tax to whoever holds the token, pro rata, from then on: there is no snapshot or
        proof step. Liquidity stays locked forever (STARKPad&apos;s locker has no function that moves it).
      </p>
      {!address ? (
        <div className="glass space-y-2 p-4 text-sm text-mut">
          <p>Owner only. Connect the STARKPad owner&apos;s Starknet wallet.</p>
          <StarknetConnect />
        </div>
      ) : !owner ? (
        <div className="glass p-4 text-sm text-mut">Owner only. This Starknet wallet owns neither locker v5 nor the fee locker.</div>
      ) : (
        <div className="glass p-4"><TakeoverTool /></div>
      )}
    </div>
  );
}
