"use client";
// The EVM / Solana wallets behind Starknet holder rows, from the STARKPad accounts this browser opened
// (lib/client/knownAccounts.ts: public addresses only). See lib/starknet/holderFind.ts.
import { useEffect, useMemo, useState } from "react";
import { subscribeKnown } from "./knownAccounts";
import { linksByStarknet, parseKnownLinks, type WalletLink } from "@/lib/starknet/holderFind";

const KNOWN_KEY = "starkpad:sn-account:known:v1"; // (knownAccounts.ts's key: read only here)
function read(): WalletLink[] {
  try { return parseKnownLinks(JSON.parse(localStorage.getItem(KNOWN_KEY) || "{}")); } catch { return []; }
}
export function useHolderLinks(): { links: WalletLink[]; byStarknet: Map<string, WalletLink[]> } {
  const [links, setLinks] = useState<WalletLink[]>([]);
  useEffect(() => { setLinks(read()); return subscribeKnown(() => setLinks(read())); }, []);
  const byStarknet = useMemo(() => linksByStarknet(links), [links]);
  return { links, byStarknet };
}
