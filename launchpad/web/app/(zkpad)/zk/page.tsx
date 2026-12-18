import type { Metadata } from "next";
import { ZkGate } from "@/components/zkpad/ZkGate";
import { ZkDiscover } from "@/components/zkpad/ZkDiscover";
import { ZKPAD } from "@/lib/zkpad/site";

export const metadata: Metadata = { title: { absolute: ZKPAD.title } };

/** ZKPad's home: Discover. */
export default function ZkHome() {
  return <ZkGate><ZkDiscover /></ZkGate>;
}
