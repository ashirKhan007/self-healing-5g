// Turns the log of one drill into the small recording the 3D screen plays.
// Usage: node drill/pack.ts < job.log > screen/recordings/name.json
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const log = readFileSync(0, "utf8").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "");
const result = JSON.parse(/^\{\n  "kill"[\s\S]*?^\}$/m.exec(log)![0]);
const packed = /^== recording .*\n([\s\S]*?)^== end recording/m.exec(log)![1];
const frames: any[] = JSON.parse(gunzipSync(Buffer.from(packed.replace(/\s/g, ""), "base64")).toString());

const zero = result.killed_at;
const before = frames.filter((f) => f.at < zero && f.gates).at(-1);
const known = new Set(before.gates);
let back = false; // the killed parts are running again: a new gate is up and linked
let last = "";
const steps: object[] = [];
for (const f of frames) {
  const t = f.at - zero;
  if (t < -6000) continue;
  if (t > 0 && f.coreReady && f.gates.some((g: string) => !known.has(g))) back = true;
  const step = {
    core: t < 0 || back ? "up" : "down",
    blind: Boolean(f.blind),
    phones: f.phones.map((p: any) => ({ id: p.supi.slice(-1), status: p.status, fault: p.fault, attempts: p.attempts })).sort((a: any, b: any) => a.id.localeCompare(b.id)),
    events: f.events.map((e: any) => ({ id: e.supi.slice(-1), type: e.type, fault: e.fault, attempt: e.attempt })),
  };
  const key = JSON.stringify(step);
  if (key !== last || step.events.length) steps.push({ t, ...step });
  last = key;
}
const { kill, address, repair, run, watched_ms, back_online_ms, phones } = result;
console.log(JSON.stringify({ kill, address, repair, run, date: new Date(zero).toISOString().slice(0, 10), watched_ms, back_online_ms, traffic: phones.map((p: any) => ({ t: p.at, on: p.state === "on" })), steps }));
