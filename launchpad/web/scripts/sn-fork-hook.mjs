// The Starknet fork harness's resolve hook (scripts/starknet-desk-fork.mjs): sn-server-hook.mjs plus stubs for the
// browser-only modules the bundle adapter imports, wired to the harness's globals, and next/server for route handlers.
import * as base from "./sn-server-hook.mjs";
const stub = (src) => ({ url: "data:text/javascript," + encodeURIComponent(src), shortCircuit: true });
const STUBS = {
  "@/lib/client/communityWallets": "export async function executeStarknet(c, calls) { return globalThis.__ownerExec(calls); } export async function signCommunity() { throw new Error('stub'); }",
  "@/lib/client/starknetWallet": "export const currentStarknetConnection = () => globalThis.__conn ?? null; export const useStarknetWallet = () => ({});",
  "@/lib/client/liveTrades": "export const kickTrades = () => {}; export const postOptimisticTrades = () => {}; export const dropOptimisticTx = () => {};",
};
export async function resolve(spec, ctx, next) {
  if (STUBS[spec]) return stub(STUBS[spec]);
  if (spec === "next/server") return next("next/server.js", ctx);
  return base.resolve(spec, ctx, next);
}
export const load = base.load;
