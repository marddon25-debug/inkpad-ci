import type { Metadata } from "next";
import { notFound } from "next/navigation";

export const metadata: Metadata = { title: "Page not found" };

/** Where every address that is not a page of this site ends up (next.config.js): one page, so one kept copy, answered with a
 *  404. What it shows is ../not-found.tsx. */
export default function InkLost(): never {
  notFound();
}
