// Planning a RESUMED fund (pure; node-tested): the hub - a bundle wallet that received the deposit but never paid it on
// (a relay restart, a reload) - splits what it holds now, less the disperse's own gas, evenly between itself and every
// wallet still below `minEach`. Wallets already funded are left alone, so pressing it twice never double-pays.
export interface ResumeInput {
  hubBalance: bigint;
  /** every OTHER bundle wallet with its current native balance */
  wallets: readonly { address: `0x${string}`; balance: bigint }[];
  /** a wallet holding at least this is already funded (and the least worth sending) */
  minEach: bigint;
  gasPerRecipient: bigint;
  gasBase: bigint;
  maxFeePerGas: bigint;
}
export interface ResumePlan { pays: { to: `0x${string}`; amount: bigint }[]; each: bigint; gasReserve: bigint; reason?: string }

export function planResume(i: ResumeInput): ResumePlan {
  const empty = i.wallets.filter((w) => w.balance < i.minEach);
  if (!empty.length) return { pays: [], each: 0n, gasReserve: 0n, reason: "Every wallet is already funded." };
  // gas of the disperse, +30% and twice the fee cap of now (the relay posts within seconds), kept by the hub
  const gasReserve = ((i.gasBase + i.gasPerRecipient * BigInt(empty.length)) * i.maxFeePerGas * 13n * 2n) / 10n;
  const avail = i.hubBalance - gasReserve;
  // the hub keeps one share for itself (it is a bundle wallet too)
  const each = avail > 0n ? avail / BigInt(empty.length + 1) : 0n;
  if (each < i.minEach) return { pays: [], each, gasReserve, reason: "The first wallet doesn't hold enough to fund the rest." };
  return { pays: empty.map((w) => ({ to: w.address, amount: each })), each, gasReserve };
}
