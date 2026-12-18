import { encodeFunctionData, type Abi, type Address, type Hex } from "viem";
import { launchpadAbi } from "./generated/launchpad.abi";

/**
 * WHICH `getLaunch` A PAD ANSWERS WITH, and why the app has to ask.
 *
 * The v2 graduation venue added a `gradV2` flag to `Launchpad.LaunchView`, in the MIDDLE of
 * the struct - between `graduated` and `pool`. Every member of that struct is a static type,
 * so the struct encodes INLINE as a flat run of words: a pad with the field returns 17 of
 * them and a pad without it returns 16.
 *
 * Both mismatches break, and neither says what is wrong:
 *
 *   • NEW pad decoded with the OLD ABI -> every field from `pool` on is read one slot early.
 *     `pool` becomes the gradV2 bool (0x…00 / 0x…01) and the pool ADDRESS lands in the
 *     `tickLower` int24 slot, where viem gives up with `Number "1180603550…" is not in safe
 *     integer range` - an error that names nothing in this codebase. Measured against a real
 *     pad on a fork, not feared: `contracts/script/prove-pad-shape.mjs`. And it is worse than
 *     a plain failure, because the zero struct a NON-launch returns decodes cleanly under both
 *     shapes: the app would answer "not a launch" for every address it was asked about and
 *     throw for every real one.
 *   • OLD pad decoded with the NEW ABI -> a decode error, on every read, including the probe.
 *
 * So the app cannot pick one ABI and be right. It has to ask the pad, once, and remember.
 *
 * ── THE PROBE MEASURES THE WIDTH. IT USED TO INFER IT. ───────────────────────────────────
 * This module used to send the probe TWICE, once decoded with each ABI, and take "the wide
 * one threw, the narrow one did not" as proof of a narrow pad. Both probes are the same
 * `eth_call` - byte-identical calldata, `getLaunch(address(0))` - and only the DECODE
 * differs, so that inference had no way to tell a narrow pad from a pad that never answered.
 * A rate limit is a window, not a coin flip: four consecutive failures (one read plus viem's
 * three retries, about 700ms) are the ordinary shape of one, and the fall-through then landed
 * on the narrow shape, which SUCCEEDS against a modern pad because the probe's struct is all
 * zeroes and viem ignores the trailing word. That answer was cached for a chain id and never
 * expired: measured at 4 dropped attempts, /api/token-info and /api/tokenlist served 0 tokens
 * where they had served 9, until the process restarted, with `x-tokenlist-partial` silent
 * because the chain had not errored - it had answered "no tokens".
 *
 * So the probe now asks for the RETURNDATA and counts the words, which is what "measure the
 * width" means and what the paragraph above always claimed it was doing. A decode cannot say
 * how many words it was given; `eth_call` returns them. One round trip instead of two, and
 * three outcomes instead of two:
 *
 *   17 words -> modern      16 words -> legacy      anything else -> NOTHING IS LEARNED
 *
 * The third case includes a transport failure, an empty answer (no code at that address), a
 * revert and a truncated body. It returns the modern ABI so the real call surfaces the real
 * error, and it REMEMBERS NOTHING, so the next call re-probes. That was already the discipline
 * of the both-probes-failed branch; the bug was that the branch above it could not tell it had
 * the same problem.
 *
 * The answer is cached per chain id + pad address and never expires, because a pad's ABI is
 * its bytecode and the address is pinned in the chain config. The address is load-bearing:
 * a chain may expose both a current pad and an older pad with the other struct width.
 * One eth_call per configured pad per process, worst case.
 *
 * This is not permanent compatibility furniture. It exists because deployed pads on the
 * testnet chains predate `gradV2` and are still live; when every chain in `lib/generated`
 * has been redeployed, `legacyLaunchpadAbi` and this whole module can go, and the day it
 * does the app gets a decode error rather than a wrong number, which is the right failure.
 */

/** The generated ABI with `gradV2` filtered back out of `getLaunch`. Derived rather than
 *  copied, so it cannot drift from the real one in any other field. */
export const legacyLaunchpadAbi = (launchpadAbi as unknown as any[]).map((e) => {
  if (e.type !== "function" || e.name !== "getLaunch") return e;
  const out = e.outputs?.[0];
  if (!out?.components) return e;
  return { ...e, outputs: [{ ...out, components: out.components.filter((c: any) => c.name !== "gradV2") }] };
}) as unknown as Abi;

/** True when this build's generated ABI still carries the field. Guards against a
 *  regeneration that drops it: without the field, `legacyLaunchpadAbi` would equal
 *  `launchpadAbi` and the probe would "succeed" against a new pad while reading it wrong. */
export const GENERATED_ABI_HAS_GRAD_V2 = (launchpadAbi as unknown as any[]).some(
  (e) => e.type === "function" && e.name === "getLaunch"
    && e.outputs?.[0]?.components?.some((c: any) => c.name === "gradV2"),
);

/** Every member of `LaunchView` is a static single-word type, which is the ONLY reason the
 *  struct encodes as a flat run of words and the only reason its width can be counted. A
 *  regeneration that adds a `string`, a `bytes` or an array breaks that: the answer would
 *  carry an offset and a tail, the count would mean nothing, and this measurement has to stop
 *  rather than produce a plausible number. `0` = the width is not measurable from the ABI. */
const MODERN_WORDS = (() => {
  const comps = (launchpadAbi as unknown as any[]).find(
    (e) => e.type === "function" && e.name === "getLaunch",
  )?.outputs?.[0]?.components as { type: string }[] | undefined;
  if (!comps?.length) return 0;
  const staticWord = /^(address|bool|uint(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)?|int(8|16|24|32|40|48|56|64|72|80|88|96|104|112|120|128|136|144|152|160|168|176|184|192|200|208|216|224|232|240|248|256)?|bytes([1-9]|[12][0-9]|3[0-2]))$/;
  return comps.every((c) => staticWord.test(c.type)) ? comps.length : 0;
})();

/**
 * THE WIDTH THIS MODULE KNOWS HOW TO TELL APART, pinned as a number.
 *
 * `MODERN_WORDS` is derived from the generated ABI, which is right for catching a struct that
 * stopped being a flat run of words - and blind to the one change that breaks the CLASSIFIER
 * rather than the count. `legacyLaunchpadAbi` is not "some older shape": it is exactly this
 * build's `LaunchView` with `gradV2` filtered out, so "one word narrower than modern" is only
 * a description of a real deployed pad while modern is the 17-word struct those pads predate.
 *
 * Add an 18th static field and every derived quantity still agrees with itself: `MODERN_WORDS`
 * becomes 18, `GENERATED_ABI_HAS_GRAD_V2` is still true, `legacyLaunchpadAbi` is still modern
 * minus `gradV2`. And the deployed pads that DO carry `gradV2` answer in 17 words, which is
 * now `MODERN_WORDS - 1`, so every one of them is classified LEGACY and decoded with an ABI
 * that has the new field and not `gradV2` - the identical silent shift this whole module
 * exists to stop, with the guard above it reporting all clear.
 *
 * So the pair is pinned. A regeneration that changes either number stops the measurement
 * dead (below) instead of producing a plausible one, and says so once, loudly.
 */
const MODERN_WORDS_EXPECTED = 17;
const LEGACY_WORDS_EXPECTED = 16;

/** True when the generated ABI is still the shape whose two widths this module can name.
 *  False after a struct change, and then nothing here classifies anything. */
export const PAD_SHAPE_MEASURABLE =
  GENERATED_ABI_HAS_GRAD_V2 && MODERN_WORDS === MODERN_WORDS_EXPECTED && MODERN_WORDS - 1 === LEGACY_WORDS_EXPECTED;

let warned = false;
/** Said ONCE per process: this is a build-time fact, so it cannot be fixed at runtime and
 *  repeating it per request would bury it. */
function warnUnmeasurable(): void {
  if (warned) return;
  warned = true;
  console.error(
    `[padShape] LaunchView is ${MODERN_WORDS || "not"} static words, expected ${MODERN_WORDS_EXPECTED}` +
      ` (gradV2 present: ${GENERATED_ABI_HAS_GRAD_V2}). The legacy/modern widths can no longer be told apart,` +
      ` so every pad is read with the generated ABI. If pre-gradV2 pads are still deployed, update` +
      ` lib/padShape.ts - a ${MODERN_WORDS_EXPECTED}-word pad would otherwise decode as legacy and shift every field after gradV2.`,
  );
}

type Shape = "modern" | "legacy";
/** Keyed on chain id + pad identity with NO TTL, which is correct because a pad's ABI is its
 *  bytecode and the address is pinned in the chain config - the shape cannot change under a
 *  running process. `padAbiFor` keeps its old chain-only default for generic probes/tests;
 *  real clients always pass the pad address through `padAbiForClient`. */
const shapeByPad = new Map<string, Shape>();

/** `getLaunch(address(0))`, encoded once. A non-launch address is answered with a zeroed
 *  struct rather than a revert, so no field can be out of range and the only thing the answer
 *  varies in is its WIDTH - which is the thing being measured. */
const PROBE_CALLDATA: Hex = encodeFunctionData({
  abi: launchpadAbi as unknown as Abi,
  functionName: "getLaunch",
  args: ["0x0000000000000000000000000000000000000000"],
});

/** How many 32-byte words this answer carries, or -1 for anything that is not a whole
 *  number of words (an empty answer, a truncated body, junk). */
function wordCount(data: Hex | null | undefined): number {
  if (typeof data !== "string" || !data.startsWith("0x")) return -1;
  const body = data.length - 2;
  if (body === 0 || body % 64 !== 0) return -1;
  return body / 64;
}

/**
 * The `getLaunch` ABI to use on `chainId`, resolved once and cached.
 *
 * @param probe runs ONE raw `eth_call` of the given calldata against the pad and resolves
 * with its returndata (or throws). Raw rather than decoded because a decode cannot report a
 * width, and the width is the whole question - see the note above. Supplied by the caller
 * because the server calls through a viem `PublicClient` and the browser through wagmi, and
 * neither should be imported here.
 *
 * A chain that answers neither width - an RPC outage, a wrong address, a pad with no code -
 * is deliberately NOT cached: the modern ABI is returned so the real call surfaces the real
 * error, and the next call re-probes.
 */
export async function padAbiFor(chainId: number, probe: RawProbe, padIdentity?: string): Promise<Abi> {
  const cacheKey = `${chainId}:${(padIdentity ?? "default").toLowerCase()}`;
  const hit = shapeByPad.get(cacheKey);
  if (hit) return hit === "modern" ? (launchpadAbi as unknown as Abi) : legacyLaunchpadAbi;
  // Nothing to tell apart (a regeneration dropped the field), the struct is no longer a flat
  // run of words, or it is a WIDTH THIS MODULE CANNOT NAME (an 18th field - see above).
  // Either way: do not guess, and say why once.
  if (!PAD_SHAPE_MEASURABLE) {
    warnUnmeasurable();
    return launchpadAbi as unknown as Abi;
  }
  let words = -1;
  try {
    words = wordCount(await probe(PROBE_CALLDATA));
  } catch {
    // A transport failure, a revert, a node that refuses the method. NOT evidence about the
    // pad's shape, and the branch that used to treat it as evidence is the defect this
    // measurement replaces. Fall through to "learn nothing".
  }
  if (words === MODERN_WORDS) {
    shapeByPad.set(cacheKey, "modern");
    return launchpadAbi as unknown as Abi;
  }
  if (words === MODERN_WORDS - 1) {
    shapeByPad.set(cacheKey, "legacy");
    return legacyLaunchpadAbi;
  }
  return launchpadAbi as unknown as Abi; // remember nothing; the next call asks again
}

/** What `padAbiFor` needs of a transport: one raw call, one answer. */
export type RawProbe = (calldata: Hex) => Promise<Hex | null | undefined>;

/** The zero address, which is the probe's argument: no launch is recorded for it, so both
 *  shapes answer with a zeroed struct of their own width. */
export const PROBE_TOKEN = "0x0000000000000000000000000000000000000000" as Address;

/** `padAbiFor` for anything with viem's `call` - the server's `PublicClient`. Typed
 *  structurally so this module imports no client. */
export function padAbiForClient(
  client: { call: (args: any) => Promise<{ data?: Hex }> },
  chainId: number,
  launchpad: Address,
): Promise<Abi> {
  return padAbiFor(chainId, async (data) => (await client.call({ to: launchpad, data })).data, launchpad);
}
