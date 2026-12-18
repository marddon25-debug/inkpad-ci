import { NextResponse } from "next/server";
import { currentQuote, loadJob, resumeSetup, setupConfig, setupPayTo, startSetup, type SetupRequest } from "@/lib/server/multichain/starknetSetupRunner";
import { publicError, setupStatus } from "@/lib/multichain/starknetSetup";
import { readJsonCapped } from "@/lib/server/apiError";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const NS = { "cache-control": "no-store" };

const kick = (net: "mainnet" | "testnet", home: number, token: string) => {
  void resumeSetup(net, home, token).catch(() => undefined); // the job saves its own progress; the next poll resumes
};

/** `?quote=1&net=&inventoryUsd=&pushDays=`: the all-in cost + where to pay. `?net=&home=&token=`: the job's progress
 *  (and a nudge: a stopped job resumes on every poll). */
export async function GET(req: Request) {
  const u = new URL(req.url);
  const net = u.searchParams.get("net") === "mainnet" ? "mainnet" : "testnet";
  if (u.searchParams.get("quote")) {
    const c = setupConfig(net);
    if (!c.ok) return NextResponse.json({ error: c.why }, { status: 503, headers: NS });
    try {
      const quote = await currentQuote(Number(u.searchParams.get("inventoryUsd")) || undefined, Number(u.searchParams.get("pushDays")) || undefined);
      return NextResponse.json({ quote, payTo: await setupPayTo() }, { headers: NS });
    } catch {
      return NextResponse.json({ error: "No STRK price right now." }, { status: 503, headers: NS });
    }
  }
  const home = Number(u.searchParams.get("home"));
  const token = u.searchParams.get("token") ?? "";
  if (!home || !/^0x[0-9a-fA-F]{40}$/.test(token)) return NextResponse.json({ error: "home and token" }, { status: 400, headers: NS });
  const job = await loadJob(net, home, token);
  if (job && setupStatus(job) !== "done") kick(net, home, token);
  return NextResponse.json({ job }, { headers: NS });
}

/** Start (or resume) the setup after the creator paid. Body: SetupRequest. */
export async function POST(req: Request) {
  let body: SetupRequest;
  try {
    body = (await readJsonCapped(req, 8_192)) as SetupRequest;
  } catch {
    return NextResponse.json({ error: "Bad request" }, { status: 400, headers: NS });
  }
  const r = await startSetup(body).catch((e) => ({ error: publicError(e), status: 500 }));
  if ("error" in r) return NextResponse.json({ error: r.error }, { status: r.status, headers: NS });
  kick(r.job.order.net, r.job.order.home, r.job.order.token);
  return NextResponse.json({ job: r.job }, { headers: NS });
}
