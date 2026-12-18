// Sectors are a browse-level classification stored in token metadata (off-chain,
// in the metadataURI JSON). The on-chain tax `category` is derived from the
// sector: "meme" → meme tier (<=2% tax), everything else → utility tier (<=6%).
// Utility sectors surface a live/offline status + a link to the actual product.

export type SectorId = "meme" | "ai" | "ai-agents" | "games" | "rwa" | "defi" | "depin" | "social" | "infra";

export interface Sector {
  id: SectorId;
  label: string;
  utility: boolean; // utility sectors expect a project link + live status
  blurb: string;
}

export const SECTORS: Sector[] = [
  { id: "meme", label: "Meme", utility: false, blurb: "Pure culture. No utility claimed." },
  { id: "ai", label: "AI", utility: true, blurb: "AI models, tooling, or infra." },
  { id: "ai-agents", label: "AI Agents", utility: true, blurb: "Autonomous on-chain agents." },
  { id: "games", label: "Games", utility: true, blurb: "Playable games & game economies." },
  { id: "rwa", label: "RWA", utility: true, blurb: "Real-world assets on-chain." },
  { id: "defi", label: "DeFi", utility: true, blurb: "Protocols, yield, trading." },
  { id: "depin", label: "DePIN", utility: true, blurb: "Decentralized physical infra." },
  { id: "social", label: "Social", utility: true, blurb: "Social apps & networks." },
  { id: "infra", label: "Infra", utility: true, blurb: "Chains, tooling, middleware." },
];

export function getSector(id: string | undefined | null): Sector {
  return SECTORS.find((s) => s.id === id) ?? SECTORS[0];
}

export function isUtilitySector(id: string | undefined | null): boolean {
  return getSector(id).utility;
}

/** The on-chain tax category implied by a sector. */
export function sectorCategory(id: string | undefined | null): "meme" | "utility" {
  return getSector(id).utility ? "utility" : "meme";
}
