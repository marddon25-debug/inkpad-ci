// INK Launcher buyback and burn: one PadBurner per launch (contracts/src/inkpad/PadBurner.sol). The launch's rewards
// contract pays its marketing share to the burner; each run buys the token back with `burnBps` of that and burns it,
// and forwards the rest to the creator's marketing wallet. Pure and client-safe; tested in scripts/inkpad-burn.test.mjs.

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;

/** The burner factory on Ink, from the build's environment. Null until it is deployed: the panel stays hidden. */
export function inkBurnerFactory(v: string | undefined = process.env.NEXT_PUBLIC_INK_BURNER_FACTORY): `0x${string}` | null {
  const a = String(v ?? "").trim();
  return ADDR.test(a) && !ZERO.test(a) ? (a as `0x${string}`) : null;
}

/** The salt a token's burner is created with from its page: the token's own address, so the address is the same every
 *  time it is asked for. */
export function inkBurnSalt(token: string): `0x${string}` | null {
  return ADDR.test(token) ? (`0x${"0".repeat(24)}${token.slice(2).toLowerCase()}` as `0x${string}`) : null;
}

/** A typed percent (0 to 100, at most two decimals) as basis points. Null for anything else. */
export function inkBurnBps(text: string): number | null {
  const t = String(text ?? "").trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  const bps = Math.round(Number(t) * 100);
  return bps >= 0 && bps <= 10_000 ? bps : null;
}

/** Why the settings cannot be sent, or null. A share that is not burned needs a wallet to go to. */
export function inkBurnProblem(p: { burnBps: number | null; wallet: string; burner?: string }): string | null {
  if (p.burnBps === null) return "Enter the share to burn, from 0 to 100.";
  if (p.burnBps < 10_000) {
    if (!ADDR.test(p.wallet) || ZERO.test(p.wallet)) return "Enter the wallet that receives the part that is not burned.";
    if (/^0x0{36}dead$/i.test(p.wallet)) return "That is the burn address. Set the share to 100 to burn everything.";
    if (p.burner && p.wallet.toLowerCase() === p.burner.toLowerCase()) return "That is the burner itself. Enter your own wallet.";
  }
  return null;
}

/** The pair coin the next run spends on the buyback: the carried burn share whole, plus `burnBps` of what arrived
 *  since (PadBurner.run). */
export function inkBurnSpend(balance: bigint, carry: bigint, burnBps: number): bigint {
  if (burnBps <= 0 || balance <= 0n) return 0n;
  const c = carry > balance ? balance : carry < 0n ? 0n : carry;
  return c + ((balance - c) * BigInt(burnBps)) / 10_000n;
}

/** The least tokens a buyback of `spend` must burn: the amount at the current price, less `tolerancePct` for the
 *  fees, the tax and the price moving. Null when the price is not known (the run is not offered then: a buyback with
 *  no floor can be sandwiched). Tokens launched here have 18 decimals. */
export function inkBurnFloor(spend: bigint, quoteDecimals: number, priceBase: number, tolerancePct: number): bigint | null {
  if (spend <= 0n) return 0n;
  if (!Number.isFinite(priceBase) || priceBase <= 0 || !Number.isFinite(tolerancePct) || tolerancePct < 0 || tolerancePct >= 100) return null;
  if (!Number.isInteger(quoteDecimals) || quoteDecimals < 0 || quoteDecimals > 36) return null;
  // price as a 1e18 fixed-point number of pair coin per token
  const priceE18 = BigInt(Math.round(priceBase * 1e18));
  if (priceE18 <= 0n) return null;
  const tokens = (spend * 10n ** BigInt(36 - quoteDecimals)) / priceE18; // raw token units (18 decimals)
  const floor = (tokens * BigInt(Math.round((100 - tolerancePct) * 100))) / 10_000n;
  return floor > 0n ? floor : null;
}

export const INK_BURNER_FACTORY_ABI = [
  { type: "function", name: "burnerOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "predict", stateMutability: "view", inputs: [{ name: "creator", type: "address" }, { name: "salt", type: "bytes32" }], outputs: [{ type: "address" }] },
  { type: "function", name: "create", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "salt", type: "bytes32" }, { name: "marketingWallet", type: "address" }, { name: "burnBps", type: "uint16" }, { name: "autoOn", type: "bool" }], outputs: [{ type: "address" }] },
] as const;

export const INK_BURNER_ABI = [
  { type: "function", name: "burnBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "auto_", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "marketingWallet", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "burnedTotal", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "quoteSpentTotal", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "burnCarry", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "lastRun", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
  { type: "function", name: "quote", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "configure", stateMutability: "nonpayable", inputs: [{ name: "marketingWallet", type: "address" }, { name: "burnBps", type: "uint16" }, { name: "autoOn", type: "bool" }], outputs: [] },
  { type: "function", name: "run", stateMutability: "nonpayable", inputs: [{ name: "minOut", type: "uint256" }], outputs: [{ type: "uint256" }, { type: "uint256" }] },
] as const;

export const INK_BURN_VAULT_ABI = [
  { type: "function", name: "creator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "marketing", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "marketingBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "setMarketing", stateMutability: "nonpayable", inputs: [{ name: "m", type: "address" }], outputs: [] },
] as const;
