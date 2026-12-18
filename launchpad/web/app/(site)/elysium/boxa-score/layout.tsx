import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Boxa score tracker",
  description: "Where $ELYSPAD stands in Boxa's Trending list, factor by factor, refreshed every minute.",
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}
