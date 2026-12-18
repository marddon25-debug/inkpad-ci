import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PRODUCTS, productBySlug } from "@/lib/seo/products";
import { JsonLd, OG_IMAGES, breadcrumbLd, faqLd, productLd } from "@/lib/seo/jsonld";

// One product, in plain words: definition, how it works in three steps, FAQ, and a link to the app page.
// The FAQ on the page and in the FAQPage JSON-LD are the same strings, as search engines require.
export const dynamicParams = false;
export const generateStaticParams = () => PRODUCTS.map((p) => ({ slug: p.slug }));

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const p = productBySlug((await params).slug);
  if (!p) return {};
  return {
    title: p.name,
    description: p.oneLine,
    keywords: p.queries,
    alternates: { canonical: `/products/${p.slug}` },
    openGraph: { title: `${p.name} - UniPad`, description: p.oneLine, type: "website", images: OG_IMAGES, url: `/products/${p.slug}` },
    twitter: { card: "summary_large_image", title: `${p.name} - UniPad`, description: p.oneLine, images: ["/unipad-og.png"] },
  };
}

export default async function ProductPage({ params }: { params: Promise<{ slug: string }> }) {
  const p = productBySlug((await params).slug);
  if (!p) notFound();
  const others = PRODUCTS.filter((o) => o.slug !== p.slug);
  return (
    <article className="mx-auto max-w-3xl">
      <JsonLd graph={[productLd(p), faqLd(p.faq), breadcrumbLd([["UniPad", "/"], ["Products", "/products"], [p.name, `/products/${p.slug}`]])]} />
      <nav className="text-xs text-mut"><Link href="/products" className="hover:underline">Products</Link> / {p.name}</nav>
      <h1 className="mt-2 font-display text-3xl font-extrabold tracking-tight">{p.name}</h1>
      <p className="mt-2 text-base leading-relaxed">{p.oneLine}</p>
      <p className="mt-3 text-sm leading-relaxed text-mut">{p.summary}</p>
      <p className="mt-3 text-xs text-mut">Chains: {p.chains} · Price: {p.price}</p>
      <Link href={p.href} className="btn-primary mt-4 inline-block rounded-xl px-4 py-2 text-sm font-semibold">Open {p.name}</Link>

      <h2 className="mt-8 font-display text-xl font-bold">How it works</h2>
      <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm leading-relaxed">
        {p.steps.map((s) => <li key={s}>{s}</li>)}
      </ol>

      <h2 className="mt-8 font-display text-xl font-bold">FAQ</h2>
      <dl className="mt-2 space-y-3">
        {p.faq.map(([q, a]) => (
          <div key={q}>
            <dt className="text-sm font-semibold">{q}</dt>
            <dd className="mt-0.5 text-sm leading-relaxed text-mut">{a}</dd>
          </div>
        ))}
      </dl>

      <h2 className="mt-8 font-display text-xl font-bold">More from UniPad</h2>
      <ul className="mt-2 flex flex-wrap gap-2 text-sm">
        {others.map((o) => <li key={o.slug}><Link href={`/products/${o.slug}`} className="underline">{o.name}</Link></li>)}
      </ul>
      <p className="mt-6 text-xs text-mut">
        Nothing here is investment advice. Fees and contracts: <Link href="/whitepaper" className="underline">whitepaper</Link>; risks: <Link href="/terms" className="underline">terms</Link>.
      </p>
    </article>
  );
}
