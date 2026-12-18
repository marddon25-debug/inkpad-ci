// TEK applications (owner 2026-12-08: "a way for other developers to apply"): the form a project's team sends from the
// TEK section, and the rules for showing a TEK project's links. An application is a note to STARKPad's owner and
// nothing else: it is stored in the owner's review queue (lib/server/starknet/tekApply.ts), read only by the owner
// account, and NEVER published. A project appears on TEK only when the owner adds it to Soon (a signed owner write,
// lib/server/starknet/tek.ts setSoon) or vets its token.
// Everything an applicant types is untrusted: control characters and angle brackets are stripped, lengths are capped,
// links must be http(s) with a real host and no credentials, and the UI renders all of it as plain text.
// Pure, shared by the browser (the form) and the server (the route): scripts/starknet-tek-apply.test.mjs.

export const APPLY_LIMITS = { name: 60, description: 140, url: 200, launch: 280, contact: 64, vetting: 500 } as const;
/** Largest body the route reads (the fields above, JSON-encoded, with room to spare). */
export const APPLY_BODY_MAX = 4_000;
/** Applications kept waiting at once; past it the route refuses until the owner clears some. */
export const APPLY_QUEUE_MAX = 200;
export const APPLY_LINK_KEYS = ["website", "x", "telegram", "docs"] as const;
export type ApplyLinkKey = (typeof APPLY_LINK_KEYS)[number];
export const LINK_LABEL: Record<ApplyLinkKey, string> = { website: "Website", x: "X", telegram: "Telegram", docs: "Docs" };

export interface TekApplication {
  name: string;
  /** one line: what the project is */
  description: string;
  website: string; x: string; telegram: string; docs: string;
  /** the token / contract address if it exists, "" otherwise (0x + hex, as typed, lowercased) */
  contract: string;
  /** planned launch details (date, pair, supply...) */
  launch: string;
  /** the team's contact handle (Telegram, X or email) */
  contact: string;
  /** what they want vetted */
  vetting: string;
}
export interface StoredApplication extends TekApplication { id: string; /** ms */ at: number }

const bad = (m: string) => Object.assign(new Error(m), { status: 400, expose: true });
/** Plain single-line text: no control characters, no angle brackets, collapsed spaces, capped. */
export const applyText = (v: unknown, max: number) => (typeof v === "string" ? v : "").replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

/** An http(s) link safe to put in an href, or "": a real dotted host, no credentials, no other scheme (javascript:,
 *  data:, ...), capped length. Returns the URL parser's own spelling. */
export function safeHttpUrl(v: unknown, max: number = APPLY_LIMITS.url): string {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > max || /[\s<>"'`\\\u0000-\u001f\u007f]/.test(s)) return "";
  try {
    const u = new URL(s);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return "";
    if (!/^[a-z0-9.-]+\.[a-z]{2,24}$/i.test(u.hostname)) return "";
    const out = u.toString();
    return out.length <= max ? out : "";
  } catch { return ""; }
}

/** A link field as typed: "" stays "", an @handle becomes its X / Telegram link, a bare host gets https://. Throws on
 *  anything that isn't a safe http(s) link. */
function linkField(k: ApplyLinkKey, v: unknown): string {
  const raw = typeof v === "string" ? v.trim() : "";
  if (!raw) return "";
  if (raw.length > APPLY_LIMITS.url) throw bad(`${LINK_LABEL[k]}: keep it under ${APPLY_LIMITS.url} characters`);
  const handle = raw.replace(/^@/, "");
  if (k === "x" && /^[A-Za-z0-9_]{1,15}$/.test(handle)) return `https://x.com/${handle}`;
  if (k === "telegram" && /^[A-Za-z0-9_]{4,32}$/.test(handle)) return `https://t.me/${handle}`;
  const url = safeHttpUrl(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  if (!url) throw bad(`${LINK_LABEL[k]}: not a valid http(s) link`);
  return url;
}

/** The canonical application (what is stored); throws a 400 on anything malformed. Unknown keys are dropped. */
export function cleanApplication(o: unknown): TekApplication {
  if (!o || typeof o !== "object" || Array.isArray(o)) throw bad("application: expected a form");
  const r = o as Record<string, unknown>;
  for (const k of ["name", "description", "website", "x", "telegram", "docs", "contract", "launch", "contact", "vetting"]) {
    if (r[k] !== undefined && r[k] !== null && typeof r[k] !== "string") throw bad(`${k}: text only`);
  }
  const over = (k: keyof typeof APPLY_LIMITS, label: string) => { if (typeof r[k] === "string" && (r[k] as string).length > APPLY_LIMITS[k] * 2) throw bad(`${label}: keep it under ${APPLY_LIMITS[k]} characters`); };
  over("name", "Project name"); over("description", "Description"); over("launch", "Launch details"); over("contact", "Contact"); over("vetting", "What to vet");
  const name = applyText(r.name, APPLY_LIMITS.name);
  if (name.length < 2) throw bad("Project name: required");
  const links = { website: linkField("website", r.website), x: linkField("x", r.x), telegram: linkField("telegram", r.telegram), docs: linkField("docs", r.docs) };
  if (!APPLY_LINK_KEYS.some((k) => links[k])) throw bad("Links: add at least one (website, X, Telegram or docs)");
  const rawC = typeof r.contract === "string" ? r.contract.trim() : "";
  if (rawC && !/^0x[0-9a-fA-F]{1,64}$/.test(rawC)) throw bad("Contract: a Starknet address (0x...) or leave it empty");
  const launch = applyText(r.launch, APPLY_LIMITS.launch);
  if (!rawC && !launch) throw bad("Add the contract address or your planned launch details");
  const contact = applyText(r.contact, APPLY_LIMITS.contact);
  if (contact.length < 3) throw bad("Team contact: a Telegram or X handle, or an email");
  const vetting = applyText(r.vetting, APPLY_LIMITS.vetting);
  if (vetting.length < 10) throw bad("What you want vetted: a sentence or two");
  return { name, description: applyText(r.description, APPLY_LIMITS.description), ...links, contract: rawC.toLowerCase(), launch, contact, vetting };
}

/** The links of a stored TEK record that exist and are safe to open, in a fixed order. Never invents one: a missing,
 *  empty or unsafe value is simply absent. */
export function projectLinks(p: Partial<Record<ApplyLinkKey, unknown>> | null | undefined): { k: ApplyLinkKey; label: string; href: string }[] {
  const out: { k: ApplyLinkKey; label: string; href: string }[] = [];
  for (const k of APPLY_LINK_KEYS) {
    const href = safeHttpUrl(p?.[k]);
    if (href) out.push({ k, label: LINK_LABEL[k], href });
  }
  return out;
}
/** rel for every link out to a project's own pages. */
export const UNTRUSTED_REL = "noopener noreferrer nofollow";
