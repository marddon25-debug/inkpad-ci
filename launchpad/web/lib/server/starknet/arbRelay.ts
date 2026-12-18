// Stock route B fast buy leg, the relayer (docs/STOCK_ROUTE_B_GO.md, "Speed-up via Arbitrum"). After the user's
// Starknet burn (lib/server/starknet/cctpFastBuy.ts), Circle attests the message (~20 s, fast finality) and this job
// submits it to ArbDollarForwarder.relay on Arbitrum, which mints and hands the USDC to Across in the same transaction.
// relay() is open to anyone and every outcome is fixed by the signed burn, so the relayer key holds no power: the worst
// a broken relayer can do is not relay (the user can then relay it themselves, or the burn waits; it is never lost).
// NOT wired into the order loop yet: route B is not deployed (lib/starknet/stockRouteB.json route = null).
// The pure part (which Circle message to relay, and whether it is ours) is tested in
// scripts/stock-route-b-arb-relay.test.mjs; the I/O part takes its clients as arguments.

export const ARB_FORWARDER = "0xc927a7ec2ac32e28192886d486e50bc4e3148e06"; // deployed + verified 2026-12-12
export const IRIS = "https://iris-api.circle.com";
export const STARKNET_DOMAIN = 25;
export const ARBITRUM_DOMAIN = 3;

export type IrisMessage = { message: string; attestation: string; status: string; eventNonce?: string; decodedMessage?: unknown };
export type Relayable = { message: `0x${string}`; attestation: `0x${string}`; nonce: `0x${string}`; amount6: bigint; feeExecuted6: bigint };
export type Pick = { ok: true; relay: Relayable } | { ok: false; wait: boolean; why: string };

const HEX = /^0x[0-9a-fA-F]*$/;
const word = (hex: string, byteOff: number) => BigInt("0x" + hex.slice(2 + byteOff * 2, 2 + (byteOff + 32) * 2));

/**
 * From Circle's answer for one Starknet transaction, the single message that is a burn to THIS forwarder on Arbitrum
 * with THIS forwarder as the only allowed caller. Anything else is refused (never relayed): a transaction can only be
 * relayed for the order it was built for.
 */
export function pickRelayable(json: unknown, forwarder = ARB_FORWARDER): Pick {
  const list = (json as { messages?: unknown })?.messages;
  if (!Array.isArray(list) || !list.length) return { ok: false, wait: true, why: "Circle has not seen the burn yet" };
  const fwd = BigInt(forwarder);
  const ours = list.filter((m): m is IrisMessage => {
    const x = m as IrisMessage;
    if (typeof x?.message !== "string" || !HEX.test(x.message) || x.message.length < 2 + (148 + 228) * 2) return false;
    const h = x.message;
    const src = Number(BigInt("0x" + h.slice(2 + 8, 2 + 16)));
    const dst = Number(BigInt("0x" + h.slice(2 + 16, 2 + 24)));
    const caller = word(h, 108);
    const recipient = word(h, 148 + 36);
    return src === STARKNET_DOMAIN && dst === ARBITRUM_DOMAIN && caller === fwd && recipient === fwd;
  });
  if (ours.length === 0) return { ok: false, wait: false, why: "no burn to the forwarder in this transaction" };
  if (ours.length > 1) return { ok: false, wait: false, why: "more than one burn to the forwarder in one transaction" };
  const m = ours[0];
  if (m.status !== "complete" || typeof m.attestation !== "string" || !HEX.test(m.attestation) || m.attestation.length < 2 + 130)
    return { ok: false, wait: true, why: "Circle is still attesting" };
  const h = m.message as `0x${string}`;
  return {
    ok: true,
    relay: {
      message: h,
      attestation: m.attestation as `0x${string}`,
      nonce: ("0x" + h.slice(2 + 24, 2 + 88)) as `0x${string}`,
      amount6: word(h, 148 + 68),
      feeExecuted6: word(h, 148 + 164),
    },
  };
}

export const irisUrl = (snTx: string) => {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(snTx)) throw new Error("bad Starknet transaction hash");
  return `${IRIS}/v2/messages/${STARKNET_DOMAIN}?transactionHash=${snTx}`;
};

export const forwarderAbi = [
  { type: "function", name: "relay", stateMutability: "nonpayable", inputs: [{ name: "message", type: "bytes" }, { name: "attestation", type: "bytes" }], outputs: [] },
] as const;
export const transmitterAbi = [
  { type: "function", name: "usedNonces", stateMutability: "view", inputs: [{ name: "nonce", type: "bytes32" }], outputs: [{ type: "uint256" }] },
] as const;
export const ARB_TRANSMITTER = "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64";

export type RelayIo = {
  fetchJson(url: string): Promise<{ status: number; json: unknown }>;
  nonceUsed(nonce: `0x${string}`): Promise<boolean>;
  /** simulate then send relay(message, attestation); returns the Arbitrum tx hash */
  sendRelay(r: Relayable): Promise<`0x${string}`>;
};

export type RelayStep =
  | { state: "waiting"; why: string }
  | { state: "done-elsewhere"; nonce: string }
  | { state: "sent"; tx: string; nonce: string; amount6: bigint }
  | { state: "refused"; why: string };

/** One pass for one Starknet burn transaction. Idempotent: run it until it leaves "waiting". */
export async function relayStep(snTx: string, io: RelayIo, forwarder = ARB_FORWARDER): Promise<RelayStep> {
  const r = await io.fetchJson(irisUrl(snTx));
  if (r.status === 404) return { state: "waiting", why: "Circle has not seen the burn yet" };
  if (r.status === 429) return { state: "waiting", why: "Circle rate limit" };
  if (r.status !== 200) return { state: "waiting", why: `Circle answered ${r.status}` };
  const p = pickRelayable(r.json, forwarder);
  if (!p.ok) return p.wait ? { state: "waiting", why: p.why } : { state: "refused", why: p.why };
  if (await io.nonceUsed(p.relay.nonce)) return { state: "done-elsewhere", nonce: p.relay.nonce };
  const tx = await io.sendRelay(p.relay);
  return { state: "sent", tx, nonce: p.relay.nonce, amount6: p.relay.amount6 };
}
