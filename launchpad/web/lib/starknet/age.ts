// A token's age as a short label ("5m", "3h", "12d", "4mo"); unknown (0) reads "-". Pure: the market grid and list
// import it from here, so they do not pull components/starknet/DiscoverSections.tsx into Discover's first load.
export function ageOf(ms: number, now = Date.now()): string {
  if (!ms) return "-";
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 60) return `${Math.floor(s / 86400)}d`;
  return `${Math.floor(s / 86400 / 30)}mo`;
}
