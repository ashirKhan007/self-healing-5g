import assert from "node:assert/strict";
import test from "node:test";
import { host, linkedGates, parsePhones, parseSessions } from "../src/core.ts";
import { Watcher, type Snapshot, type WatchEvent } from "../src/watcher.ts";

const good = (): Snapshot => ({ phones: [{ supi: "a", connected: true, psis: [1] }], sessions: [{ supi: "a", psi: 1, gate: "10.0.0.1" }], gates: ["10.0.0.1"], coreReady: true });
const moved = (): Snapshot => ({ ...good(), gates: ["10.0.0.2"] });
const forgotten = (): Snapshot => ({ ...good(), sessions: [] });
const gone = (): Snapshot => ({ ...good(), phones: [], sessions: [] });
function setup(opt = {}) {
  const events: WatchEvent[] = [];
  return { events, types: () => events.map((e) => e.type), w: new Watcher((e) => events.push(e), { settleMs: 0, ...opt }) };
}

test("leaves a healthy phone alone", () => {
  const { w, events } = setup();
  for (let t = 0; t < 10; t++) assert.deepEqual(w.step(good(), t * 2000), []);
  assert.equal(events.length, 0);
});

for (const [name, bad] of [["old address", moved], ["forgotten", forgotten]] as const)
  test(`repairs once after three looks: ${name}`, () => {
    const { w, types, events } = setup();
    assert.deepEqual(w.step(bad(), 0), []);
    assert.deepEqual(w.step(bad(), 2000), []);
    assert.deepEqual(w.step(bad(), 4000), ["a"]);
    assert.deepEqual(w.step(bad(), 6000), []);
    assert.deepEqual(w.step(gone(), 8000), []); // rejoining
    w.step(good(), 10000);
    assert.deepEqual(types(), ["fault", "repair", "healed"]);
    assert.equal(events[2].ms, 10000);
  });

test("a blip shorter than three looks is ignored", () => {
  const { w, events } = setup();
  for (const [i, s] of [moved(), moved(), good(), moved(), moved(), good()].entries()) assert.deepEqual(w.step(s, i * 2000), []);
  assert.equal(events.length, 0);
});

test("waits while the core is down, then repairs", () => {
  const { w } = setup();
  for (let t = 0; t < 5; t++) assert.deepEqual(w.step({ ...moved(), coreReady: false }, t * 2000), []);
  assert.equal(w.phones.get("a")!.status, "waiting-for-core");
  assert.deepEqual(w.step(moved(), 10000), ["a"]);
});

test("lets a replaced UPF settle before moving phones to it", () => {
  const { w } = setup({ confirmPolls: 1, settleMs: 15_000 });
  w.step(good(), 0);
  const asked = [];
  for (let t = 20_000; t <= 40_000; t += 2000) if (w.step(moved(), t).length) asked.push(t);
  assert.deepEqual(asked, [36_000]);
});

test("a forgotten phone does not wait for that", () => {
  const { w } = setup({ confirmPolls: 1, settleMs: 15_000 });
  w.step(good(), 0);
  assert.deepEqual(w.step({ ...forgotten(), gates: ["10.0.0.2"] }, 20_000), ["a"]);
});

test("two failed tries, then a person, and no more tries", () => {
  const { w, types } = setup({ confirmPolls: 1 });
  let asked = 0;
  for (let t = 0; t < 300_000; t += 2000) asked += w.step(moved(), t).length;
  assert.equal(asked, 2);
  assert.deepEqual(types(), ["fault", "repair", "repair", "needs-person"]);
  w.step(good(), 300_000);
  assert.equal(w.phones.get("a")!.status, "ok");
});

test("a phone that never returns also ends with a person", () => {
  const { w, types } = setup({ confirmPolls: 1 });
  w.step(moved(), 0);
  for (let t = 2000; t < 300_000; t += 2000) w.step(gone(), t);
  assert.equal(types().at(-1), "needs-person");
});

test("a refused request is retried once, then a person is called", () => {
  const { w, types } = setup({ confirmPolls: 1 });
  assert.deepEqual(w.step(moved(), 0), ["a"]);
  w.refused("a", 100, "HTTP 404");
  assert.deepEqual(w.step(moved(), 2000), []);
  assert.deepEqual(w.step(moved(), 6000), ["a"]);
  w.refused("a", 6100, "HTTP 404");
  assert.equal(types().at(-1), "needs-person");
});

test("reconnects a crowd in small groups", () => {
  const { w } = setup({ confirmPolls: 1, maxInFlight: 5 });
  const phones = Array.from({ length: 12 }, (_, i) => ({ supi: `p${i}`, connected: true, psis: [1] }));
  const crowd: Snapshot = { phones, sessions: [], gates: ["g"], coreReady: true };
  const first = w.step(crowd, 0);
  assert.equal(first.length, 5);
  assert.equal(w.step(crowd, 2000).length, 0);
  crowd.sessions = first.map((supi) => ({ supi, psi: 1, gate: "g" }));
  assert.equal(w.step(crowd, 4000).length + w.step(crowd, 6000).length, 5);
});

test("idle phones and phones with no data session are not touched", () => {
  const { w } = setup({ confirmPolls: 1 });
  const s = moved();
  s.phones = [{ supi: "a", connected: false, psis: [1] }, { supi: "b", connected: true, psis: [] }];
  assert.deepEqual(w.step(s, 0), []);
  assert.equal(w.phones.get("a")!.status, "idle");
  assert.equal(w.phones.get("b")!.status, "ok");
});

test("reads real Open5GS 2.8.0 answers", () => {
  assert.deepEqual(parsePhones([{ supi: "imsi-1", cm_state: "connected", pdu_sessions: [{ psi: 1, dnn: "internet" }] }]), [{ supi: "imsi-1", connected: true, psis: [1] }]);
  assert.deepEqual(parseSessions([{ supi: "imsi-1", pdu: [{ psi: 1, ipv4: "10.45.0.2", n3: { upf: { addr: "[10.244.0.18]:2152" } } }] }]), [{ supi: "imsi-1", psi: 1, gate: "10.244.0.18", ip: "10.45.0.2" }]);
  assert.equal(host("[fd00::1]:2152"), "fd00::1");
  assert.equal(linkedGates("# TYPE pfcp_peers_active gauge\npfcp_peers_active 1\n"), 1);
  assert.equal(linkedGates(""), 0);
});
