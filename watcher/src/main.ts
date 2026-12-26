import { createServer, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { look, reconnect } from "./core.ts";
import { Watcher, type Snapshot, type WatchEvent } from "./watcher.ts";

const POLL_MS = Number(process.env.POLL_MS ?? 2000);
const REPAIR = process.env.REPAIR !== "off"; // off: watch and report, touch nothing
const KEEP = 5000;

type Frame = { at: number; blind?: string; coreReady?: boolean; gates?: string[]; phones: object[]; events: WatchEvent[] };
const frames: Frame[] = [];
const viewers = new Set<ServerResponse>();
const totals: Record<string, number> = { fault: 0, repair: 0, healed: 0, "needs-person": 0 };
let pending: WatchEvent[] = [];

const watcher = new Watcher((e) => {
  pending.push(e);
  totals[e.type]++;
  console.log(JSON.stringify(e));
}, { maxInFlight: REPAIR ? Number(process.env.MAX_IN_FLIGHT ?? 20) : 0 });

function publish(snap?: Snapshot, blind?: string) {
  const phones = [...watcher.phones].map(([supi, st]) => ({ supi, ...st, sessions: snap?.sessions.filter((s) => s.supi === supi) }));
  const frame: Frame = { at: Date.now(), blind, coreReady: snap?.coreReady, gates: snap?.gates, phones, events: pending };
  pending = [];
  frames.push(frame);
  if (frames.length > KEEP) frames.shift();
  for (const v of viewers) v.write(`data: ${JSON.stringify(frame)}\n\n`);
}

let wasBlind = "";
async function tick() {
  try {
    const snap = await look();
    for (const supi of watcher.step(snap, Date.now()))
      reconnect(supi).catch((e) => watcher.refused(supi, Date.now(), e.message));
    if (wasBlind) console.log(JSON.stringify({ at: Date.now(), type: "sees-again" }));
    wasBlind = "";
    publish(snap);
  } catch (e) {
    const why = (e as Error).message;
    if (!wasBlind) console.log(JSON.stringify({ at: Date.now(), type: "blind", why }));
    wasBlind = why;
    publish(undefined, why);
  }
  setTimeout(tick, POLL_MS);
}

createServer((req, res) => {
  const json = (x: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(x));
  if (req.url === "/healthz") {
    const alive = frames.length > 0 && Date.now() - frames.at(-1)!.at < 30_000;
    res.writeHead(alive ? 200 : 503).end();
  } else if (req.url === "/state") json(frames.at(-1) ?? {});
  else if (req.url === "/history") json(frames);
  else if (req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    viewers.add(res);
    req.on("close", () => viewers.delete(res));
  } else if (req.url === "/metrics") {
    const by = (s: string) => [...watcher.phones.values()].filter((p) => p.status === s).length;
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end([
      ...Object.entries(totals).map(([k, v]) => `phone_watcher_events_total{type="${k}"} ${v}`),
      ...["ok", "suspect", "waiting-for-core", "idle", "repairing", "needs-person"].map((s) => `phone_watcher_phones{status="${s}"} ${by(s)}`),
      `phone_watcher_blind ${wasBlind ? 1 : 0}`, "",
    ].join("\n"));
  } else if (req.url === "/" || req.url?.startsWith("/?")) {
    if (req.url === "/") res.writeHead(302, { location: "?live" }).end();
    else readFile(new URL("../screen/index.html", import.meta.url)).then((html) => res.writeHead(200, { "content-type": "text/html" }).end(html), () => res.writeHead(404).end());
  } else res.writeHead(404).end();
}).listen(8080);

process.on("SIGTERM", () => process.exit(0));
tick();
