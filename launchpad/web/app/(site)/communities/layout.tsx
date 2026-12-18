import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Communities",
  description: "Token communities on every chain the terminal serves: join with your wallet (one signature, no gas), see member counts, and get buy alerts.",
  alternates: { canonical: "/communities" },
};

export default function CommunitiesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
