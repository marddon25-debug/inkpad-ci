// FAST LANE into Starknet: deliver an Arc (or Robinhood) -> Starknet Hyperlane message OURSELVES the moment both origin
// validators have signed it, instead of waiting for Hyperlane's relayer (measured 2026-11-03: the 2nd signature lands
// 3-42 s after the send, Hyperlane's relayer delivers ~25 s after that). Anyone may call Mailbox.process with valid
// metadata: this changes who pays Starknet's gas, never what is checked (UniPad's ISM verifies both signatures exactly
// as for Hyperlane's relayer; a message is delivered once whoever comes first).
// Pure: message parsing, checkpoint locations, metadata + calldata. The server part is lib/server/multichain/starknetRelay.ts.
import { encodePacked, keccak256, recoverMessageAddress, type Hex } from "viem";
import { u256 } from "@/lib/starknet/encode";

/** Origins whose validator signatures the fast lane reads: the 2/2 set UniPad's ISM checks (the same two keys sign Arc and
 *  Robinhood), in the ISM's order, and where each publishes its checkpoints (ValidatorAnnounce on Arc, 2026-11-03). */
export const FAST_ORIGINS: Record<number, { name: string; validators: readonly string[]; buckets: readonly string[] }> = {
  5042: {
    name: "Arc",
    validators: ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03"],
    buckets: ["https://hyperlane-validator-signatures-arc.s3.ap-northeast-2.amazonaws.com", "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/arc"],
  },
  4663: {
    name: "Robinhood Chain",
    validators: ["0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03"],
    buckets: ["https://hyperlane-validator-signatures-robinhood.s3.ap-northeast-2.amazonaws.com", "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/robinhood"],
  },
};

export interface HypMessage { version: number; nonce: number; origin: number; sender: Hex; destination: number; recipient: Hex; body: Hex }

const hx = (n: bigint | number, bytes: number) => BigInt(n).toString(16).padStart(bytes * 2, "0");

/** Hyperlane's packed message (v3): version u8 | nonce u32 | origin u32 | sender b32 | destination u32 | recipient b32 | body. */
export function decodeMessage(m: Hex): HypMessage {
  const s = m.slice(2);
  if (s.length < 77 * 2) throw new Error("Not a Hyperlane message.");
  const at = (o: number, n: number) => s.slice(o * 2, (o + n) * 2);
  return {
    version: parseInt(at(0, 1), 16), nonce: parseInt(at(1, 4), 16), origin: parseInt(at(5, 4), 16),
    sender: `0x${at(9, 32)}`, destination: parseInt(at(41, 4), 16), recipient: `0x${at(45, 32)}`, body: `0x${s.slice(77 * 2)}`,
  };
}
export const encodeMessage = (m: HypMessage): Hex =>
  `0x${hx(m.version, 1)}${hx(m.nonce, 4)}${hx(m.origin, 4)}${hx(BigInt(m.sender), 32)}${hx(m.destination, 4)}${hx(BigInt(m.recipient), 32)}${m.body.slice(2)}`;
export const messageId = (m: HypMessage): Hex => keccak256(encodeMessage(m));

export const checkpointUrls = (origin: number, index: number) => (FAST_ORIGINS[origin]?.buckets ?? []).map((b) => `${b}/checkpoint_${index}_with_id.json`);

/** One validator's signed checkpoint, as the buckets serve it. */
export interface SignedCheckpoint {
  value: { checkpoint: { merkle_tree_hook_address: Hex; mailbox_domain: number; root: Hex; index: number }; message_id: Hex };
  serialized_signature: Hex;
}

/** Message-id multisig metadata wrapped for UniPad's 2/2 aggregation ISM [multisig, pausable], exactly as Hyperlane's
 *  relayer builds it (proven on a mainnet fork with real Arc/RH signatures, scripts/multichain-starknet-ism-fork.mjs).
 *  Throws unless every validator of the set signed THIS message's checkpoint. */
export async function fastMetadata(m: HypMessage, cps: SignedCheckpoint[]): Promise<Hex> {
  const set = FAST_ORIGINS[m.origin];
  if (!set) throw new Error(`No fast lane from origin ${m.origin}.`);
  const id = messageId(m);
  const signed: { by: string; sig: string; cp: SignedCheckpoint["value"] }[] = [];
  for (const c of cps) {
    const cp = c.value;
    if (cp.message_id.toLowerCase() !== id.toLowerCase() || cp.checkpoint.mailbox_domain !== m.origin) continue;
    const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [cp.checkpoint.mailbox_domain, cp.checkpoint.merkle_tree_hook_address, "HYPERLANE"]));
    const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, cp.checkpoint.root, cp.checkpoint.index, cp.message_id]));
    const by = (await recoverMessageAddress({ message: { raw: digest }, signature: c.serialized_signature })).toLowerCase();
    signed.push({ by, sig: c.serialized_signature.slice(2), cp });
  }
  const ordered = set.validators.map((v) => signed.find((s) => s.by === v.toLowerCase()));
  if (ordered.some((s) => !s)) throw new Error("Not signed by every validator yet.");
  // every signature must be over the same checkpoint (root + index): the multisig checks one digest
  const c0 = ordered[0]!.cp.checkpoint;
  if (ordered.some((s) => s!.cp.checkpoint.root.toLowerCase() !== c0.root.toLowerCase() || s!.cp.checkpoint.index !== c0.index)) throw new Error("The validators signed different checkpoints.");
  const meta = c0.merkle_tree_hook_address.slice(2).padStart(64, "0") + c0.root.slice(2) + hx(c0.index, 4) + ordered.map((s) => s!.sig).join("");
  // aggregation: per module a (start u32, end u32) range into the bytes after the 16-byte header; pausable = empty
  const start = 16, end = start + meta.length / 2;
  return `0x${hx(start, 4)}${hx(end, 4)}${hx(end, 4)}${hx(end, 4)}${meta}`;
}

/** Hyperlane's Cairo Bytes: (size, word count, 16-byte big-endian words, the last one RIGHT-padded). */
export function cairoBytes(h: Hex): string[] {
  const s = h.slice(2);
  const words: string[] = [];
  for (let i = 0; i < s.length; i += 32) words.push("0x" + s.slice(i, i + 32).padEnd(32, "0"));
  return [String(s.length / 2), String(words.length), ...words];
}

/** Calldata of Starknet Mailbox.process(metadata: Bytes, message: Message). */
export function processCalldata(metadata: Hex, m: HypMessage): string[] {
  return [
    ...cairoBytes(metadata),
    String(m.version), String(m.nonce), String(m.origin), ...u256(BigInt(m.sender)), String(m.destination), ...u256(BigInt(m.recipient)), ...cairoBytes(m.body),
  ];
}
