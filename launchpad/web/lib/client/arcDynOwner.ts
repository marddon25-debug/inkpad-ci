// Owner-only setters on the Arc dynamic-fee launcher + hook, for the /dev owner dashboard. Every
// call SIMULATES first (so a revert is caught before the wallet opens) then sends the write from the
// CONNECTED wallet - this module never holds a key and never signs on its own; the owner's wallet
// signs. Gated on NEXT_PUBLIC_ARC_DYN_FEE (ARC_DYN_FEE_ON).
//
//  - setDefaultPlatformFee(buyBps, sellBps)  launcher  the default platform fee new launches get
//  - setCreationFeeUsdc(amount)              launcher  the flat USDC creation fee (6 dp)
//  - lowerPlatformFees(token, buyBps, sellBps) hook     per-token, LOWER ONLY (reverts NotLower)
//
// Owner wallet: 0xa6274c9b22C127143B201294EDdc51C344444444 (also read live from launcher.owner()).
import { getAddress, type Address, type Hex } from "viem";
import { getAccount, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcV4LauncherFor, requireChain } from "@/lib/chains";
import { arcV4LauncherDynAbi } from "@/lib/generated/arcV4LauncherDyn.abi";
import { arcDynFeeHookAbi } from "@/lib/generated/arcDynFeeHook.abi";
import { ARC_DYN_FEE_ON, ARC_MAX_FEE_BPS_SIDE } from "@/lib/arcDynFee";

/** The on-chain owner of the dyn launcher + hook. */
export const ARC_DYN_OWNER: Address = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444");

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function launcherAddr(chainKey: string): Promise<Address> {
  const s = arcV4LauncherFor(requireChain(chainKey));
  if (!s) throw new Error("Arc launches are not activated in this build.");
  return getAddress(s);
}

/** Connect/switch and return the owner-gated signer, or throw. */
async function ownerSigner(launcher: Address): Promise<Address> {
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect the owner wallet first.");
  const signer = getAddress(acct.address);
  const onChainOwner = (await readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherDynAbi, functionName: "owner" })) as string;
  if (!same(onChainOwner, signer)) throw new Error("Only the launcher's on-chain owner can change these fees.");
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  return signer;
}

function checkSide(buyBps: number, sellBps: number) {
  for (const [k, v] of [["Buy", buyBps], ["Sell", sellBps]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > ARC_MAX_FEE_BPS_SIDE) throw new Error(`${k} fee must be a whole number of bps, 0-${ARC_MAX_FEE_BPS_SIDE}.`);
  }
}

/** launcher.setDefaultPlatformFee(buyBps, sellBps). */
export async function setDefaultPlatformFee(chainKey: string, buyBps: number, sellBps: number): Promise<Hex> {
  if (!ARC_DYN_FEE_ON) throw new Error("The Arc dynamic-fee launcher is not enabled in this build.");
  checkSide(buyBps, sellBps);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const launcher = await launcherAddr(chainKey);
  const account = await ownerSigner(launcher);
  const args = [buyBps, sellBps] as const;
  await simulateContract(wagmiConfig, { chainId, account, address: launcher, abi: arcV4LauncherDynAbi, functionName: "setDefaultPlatformFee", args });
  const hash = await writeContract(wagmiConfig, { chainId, account, address: launcher, abi: arcV4LauncherDynAbi, functionName: "setDefaultPlatformFee", args });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`The transaction reverted: ${hash}`);
  return hash;
}

/** launcher.setCreationFeeUsdc(amount). `usdc` is a whole-or-decimal USDC string (6 dp). */
export async function setCreationFeeUsdc(chainKey: string, usdc: string): Promise<Hex> {
  if (!ARC_DYN_FEE_ON) throw new Error("The Arc dynamic-fee launcher is not enabled in this build.");
  if (!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,6})?$/.test(usdc.trim())) throw new Error("Creation fee must be a USDC amount with at most 6 decimals.");
  const [w, f = ""] = usdc.trim().split(".");
  const amount = BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
  void ARC_MAINNET_USDC;
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const launcher = await launcherAddr(chainKey);
  const account = await ownerSigner(launcher);
  await simulateContract(wagmiConfig, { chainId, account, address: launcher, abi: arcV4LauncherDynAbi, functionName: "setCreationFeeUsdc", args: [amount] });
  const hash = await writeContract(wagmiConfig, { chainId, account, address: launcher, abi: arcV4LauncherDynAbi, functionName: "setCreationFeeUsdc", args: [amount] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`The transaction reverted: ${hash}`);
  return hash;
}

/** hook.lowerPlatformFees(token, buyBps, sellBps) - per-token, LOWER ONLY. The hook is read from
 *  launcher.hook() so no address is trusted from the UI. */
export async function lowerPlatformFees(chainKey: string, token: string, buyBps: number, sellBps: number): Promise<Hex> {
  if (!ARC_DYN_FEE_ON) throw new Error("The Arc dynamic-fee launcher is not enabled in this build.");
  checkSide(buyBps, sellBps);
  const t = getAddress(token);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const launcher = await launcherAddr(chainKey);
  const account = await ownerSigner(launcher);
  const hook = getAddress((await readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherDynAbi, functionName: "hook" })) as string);
  const args = [t, buyBps, sellBps] as const;
  await simulateContract(wagmiConfig, { chainId, account, address: hook, abi: arcDynFeeHookAbi, functionName: "lowerPlatformFees", args }).catch((e) => {
    if (/NotLower/.test(String(e?.shortMessage ?? e?.message ?? e))) throw new Error("Platform fees can only be LOWERED per token; this value is not below the current one.");
    throw e;
  });
  const hash = await writeContract(wagmiConfig, { chainId, account, address: hook, abi: arcDynFeeHookAbi, functionName: "lowerPlatformFees", args });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`The transaction reverted: ${hash}`);
  return hash;
}
