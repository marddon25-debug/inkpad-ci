import { inkSiteCard } from "@/components/inkpad/inkCard";
import { inkOwnHost } from "@/lib/inkpad/site";

export const dynamic = "force-dynamic";

/** GET /ink/card.png: the site's own link-preview card. */
export function GET() {
  return inkSiteCard(inkOwnHost());
}
