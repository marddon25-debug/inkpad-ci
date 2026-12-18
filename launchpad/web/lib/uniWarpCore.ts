// Pure route-address math for UniWarpFactory (no wagmi, unit-tested in scripts/uniwarp.test.mjs). A route's router on
// each chain is CREATE2(factory, keccak(abi.encode(token, name, symbol, decimals)), router code ++ constructor args) -
// the same computation the contract does in routerAddress(), so the app finds every chain's router without a call.
import { encodeAbiParameters, getContractAddress, keccak256, type Address, type Hex } from "viem";

export interface WarpChainCfg { chainId: number; domain: number; mailbox: string }
export interface WarpTokenMeta { address: Address; name: string; symbol: string; decimals: number }

export function warpSalt(t: WarpTokenMeta): Hex {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "string" }, { type: "string" }, { type: "uint8" }], [t.address, t.name, t.symbol, t.decimals]));
}

export function warpRouterAddresses(
  t: WarpTokenMeta, chains: readonly WarpChainCfg[], home: number, factory: Address, collateralCode: string, syntheticCode: string,
): Record<number, Address> {
  const salt = warpSalt(t);
  const out: Record<number, Address> = {};
  for (const c of chains) {
    const args = c.domain === home
      ? encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }], [t.address, 1n, 1n, c.mailbox as Address])
      : encodeAbiParameters([{ type: "uint8" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }], [t.decimals, 1n, 1n, c.mailbox as Address]);
    const init = `${c.domain === home ? collateralCode : syntheticCode}${args.slice(2)}` as Hex;
    out[c.chainId] = getContractAddress({ from: factory, salt, bytecode: init, opcode: "CREATE2" });
  }
  return out;
}
