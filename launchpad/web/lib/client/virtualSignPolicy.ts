// The contracts and fee wallets the STARKPad account's signing guard (lib/starknet/signPolicy.ts) knows, from the app's
// own constants and the build-time public env (next.config.js `env`), never from a server answer at run time.
import { hash } from "starknet";
import { EKUBO, UDC } from "@/lib/starknet/constants";
import { AVNU_EXCHANGE } from "@/lib/starknet/avnu";
import { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } from "@/lib/starknet/curvePad";
import { STARKPAD_LOCKERS, V2 } from "@/lib/starknet/v2";
import { V7 } from "@/lib/starknet/v7";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { LAYERSWAP_SN_DEPOSIT_WALLETS, LAYERSWAP_SN_WATCHDOG } from "@/lib/starknet/layerswap";
import { LAUNCHY_FACTORY } from "@/lib/starknet/launchyFactory";
import { QUBYT_LAUNCHERS } from "@/lib/starknet/qubytSource";
import { MIGRATION_CONFIG } from "@/lib/starknet/migration/config";
import { STARKPAD_MIGRATE } from "@/lib/starknet/migration/flag";
import { takeVirtualArrivals } from "./virtualArrivals";
import type { ContractRole, SignPolicy } from "@/lib/starknet/signPolicy";

const isFelt = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a.trim()) && BigInt(a.trim()) !== 0n;

/** Circle CCTP V2 on Starknet (the same addresses as lib/server/starknet/cctpOut.ts SN_TOKEN_MESSENGER and
 *  lib/server/starknet/cctp.ts SN_MESSAGE_TRANSMITTER; pinned equal by scripts/starknet-sign-policy.test.mjs). */
export const SN_CCTP_TOKEN_MESSENGER = "0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a";
export const SN_CCTP_MESSAGE_TRANSMITTER = "0x02ebb5777b6dd8b26ea11d68fdf1d2c85cd2099335328be845a28c77a8aef183";

/** Where the Universal Deployer puts deploy_contract(class, salt, unique, calldata): with `unique` the caller is mixed
 *  into the salt and the UDC is the deployer (lib/server/starknet/launch.ts predictTokenAddress). */
export function udcDeployAddress(d: readonly string[], caller: string): string {
  const n = Number(BigInt(d[3]));
  const ctor = d.slice(4, 4 + n);
  if (ctor.length !== n) return "";
  const unique = BigInt(d[2]) !== 0n;
  return hash.calculateContractAddressFromHash(unique ? hash.computePedersenHash(caller, d[1]) : d[1], d[0], ctor, unique ? UDC : 0);
}


export function starkpadSignPolicy(self: string, linked: readonly string[] = [], feeLike: readonly string[] = []): SignPolicy {
  const contracts: Record<string, ContractRole> = {};
  const add = (a: unknown, role: ContractRole) => { if (isFelt(a)) contracts[a.trim()] = role; };
  add(EKUBO.router, "ekuboRouter");
  add(AVNU_EXCHANGE, "avnu");
  add(V2.avnuExchange, "avnu");
  add(process.env.NEXT_PUBLIC_STARKPAD_ROUTER, "router");
  add(CURVE.pad, "curvePad");
  add(CURVE_V2?.pad, "curvePad");
  add(CURVE_V3?.pad, "curvePad");
  add(CURVE_V4?.pad, "curvePad");
  // Layerswap's Starknet deposit: auto-signed only as its pair (transfer to the deposit wallet + watch on the watchdog)
  for (const w of LAYERSWAP_SN_DEPOSIT_WALLETS) add(w, "layerswapDeposit");
  add(LAYERSWAP_SN_WATCHDOG, "layerswapWatchdog");
  add(SN_CCTP_TOKEN_MESSENGER, "cctpMessenger");
  add(SN_CCTP_MESSAGE_TRANSMITTER, "cctpTransmitter");
  // the launch (UDC deploy of a STARKPad token + the fee locker's launch), the lockers' fee collection and claims
  add(UDC, "udc");
  for (const l of STARKPAD_LOCKERS) add(l, "launchLocker");
  add(EKUBO.positions, "ekuboPositions");
  add(process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK, "lpLock");
  add(V2.vault, "vault");
  add(LAUNCHY_FACTORY, "creatorFees");
  for (const q of QUBYT_LAUNCHERS) add(q, "creatorFees");
  // the $STARKPAD migration v3: only behind its flag and once config.json names the deployed contract
  if (STARKPAD_MIGRATE && MIGRATION_CONFIG.deployed) add(MIGRATION_CONFIG.migration, "migration");
  // STARKPad launcher v8: only behind NEXT_PUBLIC_STARKPAD_V8 and once lib/starknet/v8.json names the contracts
  if (V8) add(V8.locker, "lockerV8");
  const feeRecipients = [process.env.NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT, V2.platformRecipient, CURVE.feeRecipient, ...feeLike].filter(isFelt).map((a) => a.trim());
  const tokenClasses = [V2.tokenClass, V7?.tokenClass, V8?.tokenClass].filter(isFelt).map((a) => a.trim());
  return { self, linked, feeRecipients, contracts, tokenClasses, deployAddress: udcDeployAddress, arrivals: takeVirtualArrivals() };
}
