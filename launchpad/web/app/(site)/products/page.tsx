import type { Metadata } from "next";
import Link from "next/link";
import { PRODUCTS, SITE_SUMMARY } from "@/lib/seo/products";
import { JsonLd, OG_IMAGES, breadcrumbLd, organizationLd, productListLd, websiteLd } from "@/lib/seo/jsonld";

// Crawlable index of UniPad's products: one plain page per product (definition, three steps, FAQ), separate from
// the app pages so their UIs stay lean. Static: no per-request work.
const DESCRIPTION =
  "What UniPad does, product by product: Arc token launchpad, token bundler, multisender, token and LP locker, airdrop pool, bridge, swap, Uni stocks, OTC desk, pump.fun copytrade and launch simulator.";

export const metadata: Metadata = {
  title: "Products: launchpad, bundler, multisender, locker and more",
  description: DESCRIPTION,
  alternates: { canonical: "/products" },
  openGraph: { title: "UniPad products", description: DESCRIPTION, type: "website", images: OG_IMAGES, url: "/products" },
};

export default function ProductsPage() {
  return (
    <div className="mx-auto max-w-3xl">
      <JsonLd graph={[organizationLd(), websiteLd(), productListLd(), breadcrumbLd([["UniPad", "/"], ["Products", "/products"]])]} />
      <h1 className="font-display text-3xl font-extrabold tracking-tight">UniPad products</h1>
      <p className="mt-2 text-sm leading-relaxed text-mut">{SITE_SUMMARY}</p>
      <ul className="mt-6 grid gap-3 sm:grid-cols-2">
        {PRODUCTS.map((p) => (
          <li key={p.slug} className="glass rounded-2xl p-4">
            <h2 className="font-display text-base font-bold">
              <Link href={`/products/${p.slug}`} className="hover:underline">{p.name}</Link>
            </h2>
            <p className="mt-1 text-sm leading-relaxed text-mut">{p.oneLine}</p>
            <p className="mt-2 text-xs text-mut">{p.chains} · {p.price}</p>
          </li>
        ))}
      </ul>
      <p className="mt-6 text-sm text-mut">
        Fees and contract addresses: <Link href="/whitepaper" className="underline">whitepaper</Link>. Risks: <Link href="/terms" className="underline">terms and disclosures</Link>.
      </p>
    </div>
  );
}
