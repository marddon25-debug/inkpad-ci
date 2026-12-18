import type { Metadata } from "next";

// The page is a client component, so this layout carries its metadata.
export const metadata: Metadata = {
  title: "Pro launch",
  description: "Launch with every setting exposed: starting virtual liquidity, anti-snipe, max buy, allowlist and saved presets. Real liquidity is shown next to market cap.",
  alternates: { canonical: "/dev" },
};

export default function DevLayout({ children }: { children: React.ReactNode }) {
  return children;
}
