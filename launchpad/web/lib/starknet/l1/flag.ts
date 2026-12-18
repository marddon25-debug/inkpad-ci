// Starknet L1 explorer prototype (pages /starknet/l1/*, API /api/starknet/l1): DARK unless NEXT_PUBLIC_STARKNET_L1=1.
// The node it reads is server-side only: STARKNET_L1_RPC_URL, a starknet-l1 node's ".../v0" (no public node exists yet).
export const STARKNET_L1 = process.env.NEXT_PUBLIC_STARKNET_L1 === "1";

/** The site path of the explorer. */
export const L1_BASE = "/starknet/l1";

export const l1BlockHref = (id: string | number) => `${L1_BASE}/block/${id}`;
export const l1TxHref = (hash: string) => `${L1_BASE}/tx/${hash}`;
export const l1AccountHref = (address: string) => `${L1_BASE}/account/${address}`;
