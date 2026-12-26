// The decisions, with no network calls, so every rule can be tested.

export type Phone = { supi: string; connected: boolean; psis: number[] };
export type Session = { supi: string; psi: number; gate: string; ip?: string };
export type Snapshot = {
  phones: Phone[]; // what the AMF believes
  sessions: Session[]; // what the SMF believes
  gates: string[]; // addresses the running UPF really answers on
  coreReady: boolean; // SMF is up and linked to a ready UPF
};

export type Fault = "forgotten" | "old-address";
export type Status = "ok" | "suspect" | "waiting-for-core" | "idle" | "repairing" | "needs-person";
export type PhoneState = {
  status: Status;
  fault?: Fault;
  seen: number; // polls in a row that showed the fault
  attempts: number;
  since: number; // when the fault was first seen
  askedAt?: number;
};
export type WatchEvent = { at: number; supi: string; type: "fault" | "repair" | "healed" | "needs-person"; fault?: Fault; attempt?: number; ms?: number; note?: string };
export type Options = { confirmPolls: number; verifyMs: number; maxAttempts: number; maxInFlight: number; settleMs: number };

export const defaults: Options = { confirmPolls: 3, verifyMs: 40_000, maxAttempts: 2, maxInFlight: 20, settleMs: 15_000 };

/** Returns what is wrong with a phone, or undefined when its records agree. */
export function diagnose(phone: Phone, snap: Snapshot): Fault | undefined {
  for (const psi of phone.psis) {
    const s = snap.sessions.find((x) => x.supi === phone.supi && x.psi === psi);
    if (!s) return "forgotten";
    if (!snap.gates.includes(s.gate)) return "old-address";
  }
}

export class Watcher {
  readonly phones = new Map<string, PhoneState>();
  private readonly opt: Options;
  private gates = "";
  private gatesSince = 0;
  private readonly emit: (e: WatchEvent) => void;

  constructor(emit: (e: WatchEvent) => void, opt: Partial<Options> = {}) {
    this.emit = emit;
    this.opt = { ...defaults, ...opt };
  }

  /** Takes one look at the network and returns the phones to reconnect now. */
  step(snap: Snapshot, now: number): string[] {
    const ask: string[] = [];
    const gates = snap.coreReady ? [...snap.gates].sort().join() : "";
    if (gates !== this.gates) { this.gates = gates; this.gatesSince = now; }
    let inFlight = [...this.phones.values()].filter((p) => p.status === "repairing").length;
    const listed = new Map(snap.phones.map((p) => [p.supi, p]));

    // A phone that left on its own is not ours to chase. One we asked to rejoin is gone for a moment.
    for (const [supi, st] of this.phones)
      if (!listed.has(supi) && st.status !== "repairing" && st.status !== "needs-person") this.phones.delete(supi);

    for (const supi of new Set([...listed.keys(), ...this.phones.keys()])) {
      const phone = listed.get(supi);
      const st = this.phones.get(supi) ?? { status: "ok", seen: 0, attempts: 0, since: now };
      this.phones.set(supi, st);
      const fault = phone && diagnose(phone, snap);
      const online = phone !== undefined && phone.psis.length > 0 && !fault;

      if (online) {
        if (st.attempts > 0) this.emit({ at: now, supi, type: "healed", fault: st.fault, attempt: st.attempts, ms: now - st.since });
        this.phones.set(supi, { status: "ok", seen: 0, attempts: 0, since: now });
        continue;
      }
      if (st.status === "needs-person") continue;

      if (st.status === "repairing") {
        if (now - st.askedAt! < this.opt.verifyMs) continue;
        inFlight--;
        if (st.attempts >= this.opt.maxAttempts) {
          this.giveUp(supi, now, `still offline after ${st.attempts} tries`);
          continue;
        }
      } else {
        if (!fault) { // registered, but has no data session: nothing to repair
          this.phones.set(supi, { status: "ok", seen: 0, attempts: 0, since: now });
          continue;
        }
        if (st.seen === 0) st.since = now;
        st.seen++;
        st.fault = fault;
        if (st.seen === this.opt.confirmPolls) this.emit({ at: now, supi, type: "fault", fault });
        st.status = "suspect";
        if (st.seen < this.opt.confirmPolls) continue;
      }

      // Reconnecting a phone to a core that is still down would only fail and add load.
      if (!snap.coreReady) { st.status = "waiting-for-core"; continue; }
      // After a UPF is replaced the SMF still counts the old link for a while, then restores its sessions.
      // A phone that rejoins during that gets a session with no path (seen in 8 of 8 drills).
      // A forgotten phone has nothing to restore, so it need not wait.
      if (st.fault === "old-address" && now - this.gatesSince < this.opt.settleMs) { st.status = "waiting-for-core"; continue; }
      // Open5GS cannot page an idle phone for this. It gets a fresh check when it wakes up.
      if (phone && !phone.connected) { st.status = "idle"; continue; }
      if (inFlight >= this.opt.maxInFlight) { st.status = "suspect"; continue; }

      inFlight++;
      st.attempts++;
      st.status = "repairing";
      st.askedAt = now;
      this.emit({ at: now, supi, type: "repair", fault: st.fault, attempt: st.attempts });
      ask.push(supi);
    }
    return ask;
  }

  /** The core refused the request, so waiting for the phone is pointless. */
  refused(supi: string, now: number, note: string) {
    const st = this.phones.get(supi);
    if (!st || st.status !== "repairing") return;
    if (st.attempts >= this.opt.maxAttempts) this.giveUp(supi, now, note);
    else st.askedAt = now - this.opt.verifyMs + 5_000; // try again in five seconds
  }

  private giveUp(supi: string, now: number, note: string) {
    const st = this.phones.get(supi)!;
    st.status = "needs-person";
    this.emit({ at: now, supi, type: "needs-person", fault: st.fault, attempt: st.attempts, ms: now - st.since, note });
  }
}
