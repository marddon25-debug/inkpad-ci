"use client";
// What a launch on Ink asks the chain before the wallet opens. lib/client/launchGuard.ts checks the answers, in its own order and
// its own words; asked one after the other they took four seconds, eight on a phone's line. Here they are asked all at once, and
// ahead of the press: the answers are good for a minute. Whose wallet it is, and on which network, is asked at every press.
// And the chain's own time: a device whose clock was half a minute off could not launch at all.
// Tested in scripts/inkpad-launchfix.test.mjs.
import { launchQuestions, type LaunchGuardReader, type LaunchGuardTarget } from "@/lib/client/launchGuard";
import { witnesses } from "./swap/ask";

const KEEP_MS = 60_000;
let had = { at: -Infinity, said: new Map<string, Promise<unknown>>() };
let off = 0; // how far this device's clock is behind the chain's, in seconds

/** The time of Ink's newest block, as far as two of its nodes know it (or all that answer at all). 0n: none answered. */
async function newest(): Promise<bigint> {
  const times: bigint[] = [];
  await new Promise<void>((go) => {
    const nodes = witnesses();
    let left = nodes.length;
    for (const w of nodes) void w.ask("eth_getBlockByNumber", ["latest", false]).then((b) => { times.push(BigInt((b as { timestamp: string }).timestamp)); }).catch(() => {}).then(() => { if (!--left || times.length > 1) go(); });
    setTimeout(go, 3_000);
  });
  const t = times.reduce((m, x) => (x > m ? x : m), 0n);
  if (t) off = Number(t) - Date.now() / 1000;
  return t;
}
/** Now, by the chain's clock once a launch has looked at it: for deadlines. */
export const inkNow = (): number => Math.floor(Date.now() / 1000 + off);

/** The guard's reader with every answer asked for ahead. A question that failed is asked again the next time. */
export function inkAhead(reader: LaunchGuardReader, target: LaunchGuardTarget): LaunchGuardReader {
  if (Date.now() - had.at > KEEP_MS) had = { at: Date.now(), said: new Map() };
  const { said } = had;
  const once = <T>(what: string, ask: () => Promise<T>): Promise<T> => {
    const name = what.toLowerCase(), before = said.get(name) as Promise<T> | undefined;
    if (before) return before;
    const now = ask();
    said.set(name, now);
    now.catch(() => { if (said.get(name) === now) said.delete(name); });
    return now;
  };
  const block = () => once("block", () => reader.block());
  const asked: LaunchGuardReader = {
    ...reader, block,
    rpcChainId: () => once("chain", () => reader.rpcChainId()),
    // (a node behind the others is found out; the others being behind is no fault of this one)
    now: () => once("now", async () => { const [t, b] = await Promise.all([newest(), block()]); return t > b.timestamp ? t : b.timestamp; }),
    code: (address, n) => once(`code ${address}`, () => reader.code(address, n)),
    read: (q) => once(`${q.address} ${q.functionName} ${q.args ?? ""}`, () => reader.read(q)),
  };
  void Promise.all([asked.rpcChainId(), asked.now?.(), block().then(async ({ number }) => {
    if (number === null) return;
    const q = launchQuestions(target);
    await Promise.all([...q.code.map((a) => asked.code(a, number)), ...q.read.map(async (r) => {
      const v = await asked.read({ ...r, blockNumber: number });
      if (q.codeOf.includes(r.functionName) && /^0x[0-9a-f]{40}$/i.test(String(v))) await asked.code(v as `0x${string}`, number);
    })]);
  })]).catch(() => { /* the guard asks again, and says what is wrong */ });
  return asked;
}
