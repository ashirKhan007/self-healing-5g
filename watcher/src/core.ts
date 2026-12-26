// Reads the 5G core and asks it to reconnect a phone. Read-only on Kubernetes.
import { connect } from "node:http2";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import type { Phone, Session, Snapshot } from "./watcher.ts";

const env = (k: string, d: string) => process.env[k] ?? d;
const AMF_INFO = env("AMF_INFO", "http://open5gs-amf-metrics:9090");
const SMF_INFO = env("SMF_INFO", "http://open5gs-smf-metrics:9090");
const AMF_SBI = env("AMF_SBI", "http://open5gs-amf-sbi:7777");
const UPF_SELECTOR = env("UPF_SELECTOR", "app.kubernetes.io/name=upf");
const UPF_SERVICE = env("UPF_SERVICE", "open5gs-upf-gtpu");
const SA = "/var/run/secrets/kubernetes.io/serviceaccount";

async function get(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r;
}

/** Open5GS returns at most 100 phones a page. */
async function all(url: string): Promise<any[]> {
  const items: any[] = [];
  for (let page = 0; ; page++) {
    const body: any = await (await get(`${url}?page=${page}&page_size=100`)).json();
    if (body.pager?.truncated) throw new Error(`${url}: answer was cut short`);
    items.push(...(body.items ?? []));
    if (!body.pager?.next) return items;
  }
}

async function kube(path: string): Promise<any> {
  const [token, ca] = await Promise.all([readFile(`${SA}/token`, "utf8"), readFile(`${SA}/ca.crt`)]);
  return new Promise((resolve, reject) => {
    const req = request({ host: "kubernetes.default.svc", path, ca, headers: { authorization: `Bearer ${token.trim()}` }, timeout: 3000 }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () =>
        res.statusCode === 200 ? resolve(JSON.parse(text)) : reject(new Error(`Kubernetes ${path}: HTTP ${res.statusCode}`)));
    });
    req.on("timeout", () => req.destroy(new Error("Kubernetes API timed out"))).on("error", reject).end();
  });
}

/** "[10.0.0.1]:2152" becomes "10.0.0.1". */
export const host = (addr = "") => addr.replace(/^\[?([^\]]*)\]?:\d+$/, "$1");

export const parsePhones = (items: any[]): Phone[] =>
  items.filter((i) => i.supi).map((i) => ({ supi: i.supi, connected: i.cm_state === "connected", psis: (i.pdu_sessions ?? i.pdu ?? []).map((p: any) => p.psi) }));

export const parseSessions = (items: any[]): Session[] =>
  items.flatMap((i) => (i.pdu ?? []).map((p: any) => ({ supi: i.supi, psi: p.psi, gate: host(p.n3?.upf?.addr), ip: p.ipv4 })));

export const linkedGates = (metrics: string) => Number(/^pfcp_peers_active(?:\{[^}]*\})? (\S+)/m.exec(metrics)?.[1] ?? 0);

/** Throws when any source cannot be read: no answer is never taken as "phone is gone". */
export async function look(): Promise<Snapshot> {
  const ns = (await readFile(`${SA}/namespace`, "utf8")).trim();
  const [amf, smf, metrics, pods, svc] = await Promise.all([
    all(`${AMF_INFO}/ue-info`),
    all(`${SMF_INFO}/pdu-info`),
    get(`${SMF_INFO}/metrics`).then((r) => r.text()),
    kube(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(UPF_SELECTOR)}`),
    kube(`/api/v1/namespaces/${ns}/services/${UPF_SERVICE}`),
  ]);
  const ready = pods.items.filter((p: any) => !p.metadata.deletionTimestamp && p.status.conditions?.some((c: any) => c.type === "Ready" && c.status === "True"));
  return {
    phones: parsePhones(amf),
    sessions: parseSessions(smf),
    gates: [...ready.map((p: any) => p.status.podIP), svc.spec.clusterIP],
    coreReady: ready.length > 0 && linkedGates(metrics) > 0,
  };
}

/** The standard notice (3GPP TS 29.503) that makes the AMF tell a phone to register again. */
export function reconnect(supi: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ deregReason: "REREGISTRATION_REQUIRED", accessType: "3GPP_ACCESS" });
    const client = connect(AMF_SBI);
    const fail = (e: Error) => { client.destroy(); reject(e); };
    client.on("error", fail);
    const req = client.request({ ":method": "POST", ":path": `/namf-callback/v1/${encodeURIComponent(supi)}/dereg-notify`, "content-type": "application/json" });
    req.setTimeout(5000, () => fail(new Error("AMF did not answer")));
    req.on("error", fail).on("response", (h) => {
      const code = h[":status"]!;
      client.close();
      req.resume();
      code < 300 ? resolve() : reject(new Error(`AMF answered HTTP ${code}`));
    });
    req.end(body);
  });
}
