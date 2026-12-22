// The dev's own launches (owner 2026-12-21: "30% airdrop only for dev"). On a pad that carries the rule
// (contracts/src/lib/PadLaunchArm.sol), a pool launch sent straight from the dev's wallet keeps 30% of the supply in that
// wallet, in the launch transaction. The pad that has been live since 2026-12-18 does not carry it, so nothing here shows
// or counts while the site launches there. Tested offline in scripts/inkpad-launch.test.mjs.
import { parseAbi, parseEventLogs, type Log } from "viem";

export const INK_DEV_WALLET = "0xa6274c9b22C127143B201294EDdc51C344444444";
export const INK_DEV_SHARE_BPS = 3000;

/** The pads that were deployed without the rule. */
const WITHOUT: readonly string[] = ["0xd920a16306b13b6c745b0bb61bdd24f3956305f2"];
const EVENT = parseAbi(["event DevSupplyTaken(address indexed token, address indexed to, uint256 amount)"]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Does this pad keep a share of the dev's own launches for the dev? */
export const inkPadKeepsDevShare = (pad: string | null | undefined): boolean =>
  !!pad && /^0x[0-9a-fA-F]{40}$/.test(pad) && !/^0x0{40}$/.test(pad) && !WITHOUT.includes(pad.toLowerCase());

/** What a pool launch by this wallet on this pad keeps for it, in bps of the supply: 0 for everybody but the dev. */
export const inkDevShareBps = (pad: string | null | undefined, wallet: string | null | undefined): number =>
  inkPadKeepsDevShare(pad) && !!wallet && same(wallet, INK_DEV_WALLET) ? INK_DEV_SHARE_BPS : 0;

/** What a launch really kept for `wallet`, from the launch transaction's own events. Only the pad's own word counts. */
export function inkDevTaken(logs: readonly Log[], pad: string, token: string, wallet: string): bigint {
  return parseEventLogs({ abi: EVENT, eventName: "DevSupplyTaken", logs: [...logs] })
    .filter((l) => same(l.address, pad) && same(l.args.token, token) && same(l.args.to, wallet))
    .reduce((sum, l) => sum + l.args.amount, 0n);
}
