// Wallets the owner reported hacked. UniPad will not connect them,
// send to them or list them as anything but compromised. On chain they can still move: $UNIPAD has no blocklist.
// Empty: the two $UNIPAD launch wallets reported on 2026-11-03 were cleared by the owner the same day.
export const COMPROMISED_WALLETS: ReadonlySet<string> = new Set<string>([]);

export const isCompromised = (address?: string | null) => !!address && COMPROMISED_WALLETS.has(address.toLowerCase());
