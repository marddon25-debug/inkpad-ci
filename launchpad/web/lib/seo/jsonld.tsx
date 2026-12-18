// Structured data (schema.org JSON-LD) for search engines and AI answer engines. Absolute URLs are always
// UniPad's canonical host, so other hosts serving the same build never claim the pages as their own.
import { withBase } from "@/lib/basePath";
import { UNIPAD } from "@/lib/site";
import { PRODUCTS, SITE_SUMMARY, type Product } from "@/lib/seo/products";

/** Absolute canonical URL on unipad.club for an app path ("/bundle", "/tools?tool=locker"). */
export const canonicalUrl = (path = "/"): string => {
  const p = withBase(path); // "/" -> "/launchpad/" under the basePath: the home keeps no trailing slash, like siteUrl
  return `${UNIPAD.origin}${p === "/" ? "/" : p.replace(/\/$/, "")}`;
};

/** Site card for openGraph.images: a page's own openGraph replaces the root layout's whole object, image included. */
export const OG_IMAGES = [{ url: "/unipad-og.png", width: 1200, height: 630, alt: "UniPad" }];

const ORG_ID = `${UNIPAD.origin}/#org`;

export const organizationLd = () => ({
  "@type": "Organization",
  "@id": ORG_ID,
  name: UNIPAD.name,
  url: canonicalUrl("/"),
  logo: canonicalUrl("/unipad-512.png"),
  description: SITE_SUMMARY,
});

export const websiteLd = () => ({
  "@type": "WebSite",
  "@id": `${UNIPAD.origin}/#site`,
  name: UNIPAD.name,
  url: canonicalUrl("/"),
  publisher: { "@id": ORG_ID },
});

export const productLd = (p: Product) => ({
  "@type": "SoftwareApplication",
  name: `${UNIPAD.name} ${p.name}`,
  description: p.oneLine,
  url: canonicalUrl(p.href),
  applicationCategory: p.category,
  operatingSystem: "Web browser",
  publisher: { "@id": ORG_ID },
});

export const faqLd = (faq: [string, string][]) => ({
  "@type": "FAQPage",
  mainEntity: faq.map(([q, a]) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
});

export const breadcrumbLd = (items: [string, string][]) => ({
  "@type": "BreadcrumbList",
  itemListElement: items.map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: canonicalUrl(path) })),
});

export const productListLd = () => ({
  "@type": "ItemList",
  itemListElement: PRODUCTS.map((p, i) => ({ "@type": "ListItem", position: i + 1, name: p.name, url: canonicalUrl(`/products/${p.slug}`) })),
});

/** One <script type="application/ld+json"> holding a @graph. `<` is escaped so no string can close the tag. */
export function JsonLd({ graph }: { graph: object[] }) {
  const json = JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(/</g, "\\u003c");
  return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} />;
}
