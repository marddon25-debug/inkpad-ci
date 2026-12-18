#!/usr/bin/env node

/**
 * Read-only production smoke test for the public launchpad shell and critical APIs.
 * It never connects a wallet, signs a message, reads a key, or sends a transaction.
 */

import { pathToFileURL } from "node:url";

const DEFAULT_ORIGIN = "http://localhost:3100";

const pages = [
  "/",
  "/create",
  "/swap",
  "/rh",
  "/arc",
  "/arc/markets",
  "/arc/v3",
  "/arc/v3/markets",
  "/chains",
  "/terminal",
  "/portfolio",
  "/scan",
  "/simulate",
  "/v4",
  "/upcoming",
  "/feed",
  "/dapps",
  "/bridge",
  "/dao",
  "/kol",
  "/kol/apply",
  "/referrals",
  "/owner",
  "/admin",
  "/board",
  "/leaderboard",
  "/lock",
  "/terms",
];

export function normalizeSiteBase(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Site URL must be HTTP(S), without credentials, query, or fragment");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function parseArgs(argv, env = process.env) {
  let origin = env.SITE_ORIGIN || DEFAULT_ORIGIN;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--origin") origin = argv[++i] || "";
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(`Usage: npm run site:smoke -- --origin ${DEFAULT_ORIGIN}`);
      process.exit(0);
    } else throw new Error(`Unknown option: ${argv[i]}`);
  }
  if (!origin) throw new Error("--origin requires a URL");
  return normalizeSiteBase(origin);
}

export function siteUrl(origin, path) {
  // A leading slash passed directly to new URL would erase /launchpad (or any
  // other deployment prefix), quietly testing a different app at the host root.
  return new URL(`${normalizeSiteBase(origin)}${path}`);
}

async function request(origin, path, expectedType, fetcher) {
  let response;
  try { response = await fetcher(siteUrl(origin, path), {
    headers: { accept: expectedType === "json" ? "application/json" : "text/html" },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  }); } catch {
    throw new Error(`${path} could not be reached within the request deadline`);
  }
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes(expectedType === "json" ? "application/json" : "text/html")) {
    throw new Error(`${path} returned ${contentType || "no content type"}`);
  }
  return expectedType === "json" ? response.json() : response.text();
}

function arrayAt(value, key, path) {
  if (!Array.isArray(value?.[key])) throw new Error(`${path} is missing ${key}[]`);
  return value[key];
}

export async function runSmoke(origin, { fetcher = fetch, log = console.log } = {}) {
  origin = normalizeSiteBase(origin);
  const get = (path, type) => request(origin, path, type, fetcher);

  for (const path of pages) {
    const html = await get(path, "html");
    if (!html.includes("Pad")) throw new Error(`${path} is missing the Pad product shell`);
  }

  const chainsPayload = await get("/api/chains", "json");
  const chains = arrayAt(chainsPayload, "chains", "/api/chains");
  if (chains.length === 0) throw new Error("/api/chains returned no configured networks");

  const venuesPayload = await get("/api/venues", "json");
  arrayAt(venuesPayload, "chains", "/api/venues");
  arrayAt(venuesPayload, "upcomingMainnets", "/api/venues");

  const preflightPayload = await get("/api/preflight", "json");
  arrayAt(preflightPayload, "targets", "/api/preflight");

  const feePayload = await get("/api/fee-model?chain=all", "json");
  arrayAt(feePayload, "models", "/api/fee-model");

  const firstChain = chains[0]?.key;
  if (typeof firstChain !== "string" || !firstChain) throw new Error("/api/chains returned an invalid first network");
  const tokenPayload = await get(`/api/tokens?chain=${encodeURIComponent(firstChain)}`, "json");
  arrayAt(tokenPayload, "tokens", "/api/tokens");

  log(`site-smoke: ${pages.length} pages and 5 critical API contracts passed at ${origin}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runSmoke(parseArgs(process.argv.slice(2))).catch((error) => {
    console.error(`site-smoke: ${error.message}`);
    process.exitCode = 1;
  });
}
