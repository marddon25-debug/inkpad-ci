// Every chain's bundle spec, registered once. A chain group adds its spec here (and its client adapter in
// lib/client/bundle/) when its stage lands; scripts/bundle-adapter.test.mjs then holds it to the contract.
import { registerSpec } from "@/lib/bundle/adapter";
import { arcSpec } from "@/lib/bundle/specs/arc";
import { EVM_SPECS } from "@/lib/bundle/specs/evm";
import { solanaSpec } from "@/lib/bundle/specs/solana";
import { starknetSpec } from "@/lib/bundle/specs/starknet";
import { suiSpec } from "@/lib/bundle/specs/sui";
import { aptosSpec } from "@/lib/bundle/specs/aptos";
import { tonSpec } from "@/lib/bundle/specs/ton";
import { elysiumSpec } from "@/lib/bundle/specs/elysium";

export const BUNDLE_SPECS = [arcSpec, solanaSpec, starknetSpec, suiSpec, aptosSpec, tonSpec, ...EVM_SPECS, elysiumSpec];
for (const s of BUNDLE_SPECS) registerSpec(s);
