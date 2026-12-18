import type { Metadata } from "next";
import { V4Monitor } from "@/components/V4Monitor";

export const metadata: Metadata = {
  title: "V4 monitor",
  description: "Read-only deployment, launch and mainnet-readiness monitor for the UniPad Uniswap v4 stack.",
};

export default function V4Page() {
  return <V4Monitor />;
}
