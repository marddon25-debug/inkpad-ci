// "Not effectively locked" (live-contract audit H-1): a launch whose locked LP range doesn't hold the pool's price
// (lib/starknet/lockState.ts). Shown on every board and on the token page; nothing for locked or unread launches.
export function LockPill({ lock, className = "" }: { lock?: string | null; className?: string }) {
  if (lock !== "not-effective") return null;
  return (
    <span title="The locked liquidity sits outside the pool's price: trades run on liquidity that is NOT locked and can be pulled" className={`shrink-0 rounded bg-red-500/20 px-1 text-[9px] font-bold uppercase text-red-300 ${className}`} data-lp-not-locked>
      Not effectively locked
    </span>
  );
}
