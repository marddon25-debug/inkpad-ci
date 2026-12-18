// The contracts STARKPad's public docs page (/starknet/docs) lists for listing reviewers (DefiLlama, CoinGecko,
// DexScreener, the Starknet ecosystem sites). Every address comes from the repo's config: curvePad.json, v2.json
// (through v2.ts), the $STARKPAD constant, and the public build env for the router. Nothing is typed in here, so the
// page can never drift from what the app signs against (scripts/starkpad-docs.test.mjs pins it).
import { CURVE } from "./curvePad";
import { V2, V5, V6 } from "./v2";
import { STARKPAD_TOKEN } from "./featuredScrub";
import { EKUBO, STRK } from "./constants";

export const VOYAGER_ORIGIN = "https://voyager.online";
export const voyagerContract = (a: string) => `${VOYAGER_ORIGIN}/contract/${a}`;
export const voyagerClass = (h: string) => `${VOYAGER_ORIGIN}/class/${h}`;

export interface DocsContract {
  key: string;
  label: string;
  /** The address, or "" when the config has none (the page then shows "-"). */
  address: string;
  note: string;
}

/** The StarkPad Router: its only config is the public build env (fly/starkpad.build.env, inlined at build). */
export const routerAddress = (): string => (process.env.NEXT_PUBLIC_STARKPAD_ROUTER ?? "").trim();

/** STARKPad's own live contracts and wallets, most important first. Pure apart from the build env. */
export function starkpadContracts(): DocsContract[] {
  const out: DocsContract[] = [
    { key: "token", label: "STARKPAD token", address: STARKPAD_TOKEN, note: "The platform token, 1,000,000,000 supply, traded on Ekubo." },
    { key: "curvePad", label: "Curve pad", address: CURVE.deployed ? CURVE.pad : "", note: `Bonding-curve launches: creates each token, runs its curve and graduates it to Ekubo. Deployed at block ${CURVE.deployBlock.toLocaleString("en-US")}.` },
    { key: "router", label: "StarkPad Router", address: routerAddress(), note: "Swap aggregator: splits one swap across Ekubo, AVNU, Nostra, JediSwap and 10KSwap. No owner, no upgrade path." },
    { key: "feeWallet", label: "Fee wallet", address: CURVE.feeRecipient, note: "Receives the platform's fees; also the owner of the curve pad and the lockers." },
  ];
  if (V6) out.push({ key: "feeLocker", label: "Fee locker", address: V6.locker, note: "Direct pool launches: the Ekubo extension and only liquidity of each launch pool, locked forever; splits the pool fee on chain." });
  if (V5) {
    out.push({ key: "lockerV5", label: "Locker v5", address: V5.locker, note: "Direct pool launches: holds each launch's liquidity forever; only fees can be collected." });
    out.push({ key: "taxPoolV5", label: "Tax pool v5", address: V5.taxPool, note: "Ekubo extension that applies a launch's creator tax (locker v5 launches)." });
  }
  out.push({ key: "lockerV4", label: "Locker v4", address: V2.locker, note: "Earlier direct pool launches: liquidity held forever; only fees can be collected." });
  out.push({ key: "taxPoolV4", label: "Tax pool v4", address: V2.taxPool, note: "Ekubo extension that applies a launch's creator tax (locker v4 launches)." });
  out.push({ key: "vault", label: "Vault", address: V2.vault, note: "Personal token and LP locks made in Tools; each unlocks on its own date." });
  return out;
}

/** Class hashes of the curve pad and of every token it creates (for verifying the source on Voyager). */
export const starkpadClasses = (): DocsContract[] => [
  { key: "padClass", label: "Curve pad class", address: CURVE.padClass, note: "Class hash of the curve pad contract." },
  { key: "tokenClass", label: "Curve token class", address: CURVE.tokenClass, note: "Class hash of every token the curve pad creates." },
];

/** Third-party contracts STARKPad calls (not ours; listed so reviewers can trace every transaction). */
export const thirdPartyContracts = (): DocsContract[] => [
  { key: "strk", label: "STRK", address: STRK.address, note: "The quote asset every curve trades against." },
  { key: "ekuboCore", label: "Ekubo Core", address: EKUBO.core, note: "Graduated pools and direct pool launches trade here." },
  { key: "ekuboPositions", label: "Ekubo Positions", address: V2.ekubo.positions, note: "Ekubo's position manager." },
  { key: "ekuboRouter", label: "Ekubo Router", address: V2.ekubo.router, note: "Ekubo's router, used for swaps and split routes." },
  { key: "avnu", label: "AVNU Exchange", address: V2.avnuExchange, note: "AVNU's aggregator, one of the swap venues." },
];
