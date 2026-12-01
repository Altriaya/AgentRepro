import { performance } from "node:perf_hooks";
import { InputError } from "../model.js";

export const COUNTERS = ["runUnits", "processStarts", "toolCalls", "rpcRequests", "controlMessages", "serverRequests", "outputBytes", "events", "artifactsBytes", "unitTimeMs"] as const;
export type Counter = typeof COUNTERS[number];
export type Counts = Record<Counter, number>;
export type BudgetReason = Counter | "concurrency" | "lineBytes" | "wallTime" | "phase";
export interface UnitLimits {
  maxProcessStarts: number; maxToolCalls: number; maxRpcRequests: number;
  maxControlMessages: number; maxServerRequests: number; maxConcurrency: number;
  maxOutputBytes: number; maxLineBytes: number; maxEvents: number; maxArtifactsBytes: number;
  maxWallTimeMs: number; cleanupAllowanceMs: number;
}
export interface PoolSnapshot { id: string; caps: Counts; used: Counts; reserved: Counts; elapsedMs: number; maxWallTimeMs: number }
export interface BudgetSnapshot {
  schemaVersion: "agentrepro.budget.v1";
  phase: "execution" | "cleanup" | "complete" | "closed";
  limits: UnitLimits; used: Counts;
  processStartsSucceeded: number; rpcRequestsWritten: number; toolCallsWritten: number;
  peakConcurrency: number; observedOutputBytes: number;
  executionMs: number; cleanupMs: number; totalMs: number;
  denied: BudgetReason[];
}

export const zeroCounts = (): Counts => Object.fromEntries(COUNTERS.map(key => [key, 0])) as Counts;
const integer = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;
const limitFields: readonly (keyof UnitLimits)[] = ["maxProcessStarts", "maxToolCalls", "maxRpcRequests", "maxControlMessages", "maxServerRequests",
  "maxConcurrency", "maxOutputBytes", "maxLineBytes", "maxEvents", "maxArtifactsBytes", "maxWallTimeMs", "cleanupAllowanceMs"];
export const DISCOVERY_LIMITS: Readonly<UnitLimits> = Object.freeze({
  maxProcessStarts: 1, maxToolCalls: 0, maxRpcRequests: 2, maxControlMessages: 64,
  maxServerRequests: 8, maxConcurrency: 1, maxOutputBytes: 1048576,
  maxLineBytes: 262144, maxEvents: 2048, maxArtifactsBytes: 4194304,
  maxWallTimeMs: 5000, cleanupAllowanceMs: 1500,
});
export const INSPECTOR_LOGGING_PROFILE = "P_DISCOVERY_LOGGING";
export const INSPECTOR_LOGGING_LIMITS: Readonly<UnitLimits> = Object.freeze({ ...DISCOVERY_LIMITS, maxRpcRequests: 3 });

export function allocation(limits: UnitLimits, rpcAllowance = limits.maxRpcRequests): Counts {
  if (Object.keys(limits).length !== limitFields.length || limitFields.some(key => !integer(limits[key])) || limits.maxWallTimeMs < 1
    || !integer(limits.maxWallTimeMs + limits.cleanupAllowanceMs)
    || !integer(rpcAllowance) || rpcAllowance > limits.maxRpcRequests
    || limits.maxLineBytes > limits.maxOutputBytes || limits.maxEvents < 16) {
    throw new InputError("Invalid budget limits.");
  }
  return { runUnits: 1, processStarts: limits.maxProcessStarts, toolCalls: limits.maxToolCalls,
    rpcRequests: rpcAllowance, controlMessages: limits.maxControlMessages,
    serverRequests: limits.maxServerRequests, outputBytes: limits.maxOutputBytes,
    events: limits.maxEvents, artifactsBytes: limits.maxArtifactsBytes,
    unitTimeMs: limits.maxWallTimeMs + limits.cleanupAllowanceMs };
}

export class BudgetExceeded extends Error {
  constructor(readonly reason: BudgetReason) { super(`Budget exhausted: ${reason}.`); }
}

/** A pool is a case or a batch. Opening a unit reserves its entire worst case.
 * All pools are checked before any mutation. Used attempts are never refunded.
 */
export class BudgetLedger {
  private readonly used = zeroCounts();
  private readonly reserved = zeroCounts();
  private readonly started: number;
  readonly caps: Readonly<Counts>;
  constructor(readonly id: string, caps: Counts, readonly maxWallTimeMs: number,
    private readonly clock: () => number = () => performance.now()) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id) || Object.keys(caps).length !== COUNTERS.length || COUNTERS.some(key => !integer(caps[key])) || !integer(maxWallTimeMs)) throw new InputError("Invalid ledger configuration.");
    this.caps = Object.freeze({ ...caps });
    this.started = clock();
  }
  get remainingMs(): number { return Math.max(0, this.maxWallTimeMs - (this.clock() - this.started)); }
  snapshot(): PoolSnapshot {
    return { id: this.id, caps: { ...this.caps }, used: { ...this.used }, reserved: { ...this.reserved },
      elapsedMs: Math.ceil(this.clock() - this.started), maxWallTimeMs: this.maxWallTimeMs };
  }
  openUnit(limits: UnitLimits, caseLedger?: BudgetLedger, rpcAllowance = limits.maxRpcRequests): UnitBudget {
    // Reserve the requests authorized for this slot under its shared ceiling.
    const amount = allocation(limits, rpcAllowance);
    const pools = caseLedger && caseLedger !== this ? [this, caseLedger] : [this];
    for (const pool of pools) {
      for (const key of COUNTERS) if (pool.used[key] + pool.reserved[key] + amount[key] > pool.caps[key]) throw new BudgetExceeded(key);
      if (pool.remainingMs < amount.unitTimeMs) throw new BudgetExceeded("wallTime");
    }
    for (const pool of pools) for (const key of COUNTERS) pool.reserved[key] += amount[key];
    return new UnitBudget(limits, this.clock, pools.map(pool => ({
      remainingMs: () => pool.remainingMs,
      debit: (key, n) => { pool.reserved[key] -= n; pool.used[key] += n; },
      release: unused => { for (const key of COUNTERS) pool.reserved[key] -= unused[key]; },
      // Observed time can overrun on a stalled event loop. Record it, don't hide it.
      overrun: n => { pool.used.unitTimeMs += n; },
    })), rpcAllowance);
  }
}

interface Reservation {
  remainingMs(): number;
  debit(key: Counter, n: number): void;
  release(unused: Counts): void;
  overrun(n: number): void;
}

export class UnitBudget {
  readonly limits: Readonly<UnitLimits>;
  private readonly cap: Counts;
  private readonly used = zeroCounts();
  private readonly started: number;
  private cleanupStarted: number | undefined;
  private completed: number | undefined;
  private phase: BudgetSnapshot["phase"] = "execution";
  private requests = new Set<string | number>();
  private startsSucceeded = 0;
  private written = 0;
  private toolsWritten = 0;
  private peak = 0;
  private observed = 0;
  private denied = new Set<BudgetReason>();
  constructor(limits: UnitLimits, private readonly clock: () => number = () => performance.now(),
    private readonly reservations: Reservation[] = [], rpcAllowance = limits.maxRpcRequests) {
    this.limits = Object.freeze({ ...limits });
    this.cap = allocation(limits, rpcAllowance);
    this.started = clock();
    this.debit({ runUnits: 1 });
  }
  private reject(reason: BudgetReason): never { this.denied.add(reason); throw new BudgetExceeded(reason); }
  recordLimit(reason: BudgetReason): void { this.denied.add(reason); }
  private debit(charges: Partial<Counts>): void {
    for (const key of COUNTERS) {
      const n = charges[key] ?? 0;
      if (!integer(n)) throw new InputError("Invalid budget charge.");
      if (this.used[key] + n > this.cap[key]) this.reject(key);
    }
    for (const key of COUNTERS) {
      const n = charges[key] ?? 0;
      this.used[key] += n;
      for (const reservation of this.reservations) reservation.debit(key, n);
    }
  }
  get remainingExecutionMs(): number {
    if (this.phase !== "execution") return 0;
    return Math.max(0, Math.min(this.limits.maxWallTimeMs - (this.clock() - this.started),
      ...this.reservations.map(pool => pool.remainingMs() - this.limits.cleanupAllowanceMs)));
  }
  get remainingCleanupMs(): number {
    if (this.phase !== "cleanup" || this.cleanupStarted === undefined) return 0;
    return Math.max(0, Math.min(this.limits.cleanupAllowanceMs - (this.clock() - this.cleanupStarted),
      ...this.reservations.map(pool => pool.remainingMs())));
  }
  private executing(): void {
    if (this.phase !== "execution") this.reject("phase");
    if (this.remainingExecutionMs <= 0) this.reject("wallTime");
  }
  beforeProcessStart(): void { this.executing(); this.debit({ processStarts: 1 }); }
  processStarted(): void {
    if (this.startsSucceeded >= this.used.processStarts) throw new InputError("Process accounting is inconsistent.");
    this.startsSucceeded++;
  }
  beforeRequest(id: string | number, toolCall = false): void {
    this.executing();
    if (this.requests.has(id)) throw new InputError("Duplicate active request identifier.");
    if (this.requests.size >= this.limits.maxConcurrency) this.reject("concurrency");
    this.debit({ rpcRequests: 1, toolCalls: toolCall ? 1 : 0 });
    this.requests.add(id);
    this.peak = Math.max(this.peak, this.requests.size);
  }
  requestWritten(toolCall = false): void {
    if (this.written >= this.used.rpcRequests || (toolCall && this.toolsWritten >= this.used.toolCalls)) throw new InputError("Request accounting is inconsistent.");
    this.written++; if (toolCall) this.toolsWritten++;
  }
  settleRequest(id: string | number): void { this.requests.delete(id); }
  beforeControlMessage(): void { this.executing(); this.debit({ controlMessages: 1 }); }
  beforeServerRequest(): void { this.executing(); this.debit({ serverRequests: 1 }); }
  observeOutput(bytes: number): void {
    if (!integer(bytes)) throw new InputError("Invalid byte count.");
    this.observed += bytes; // May exceed the cap by the last received OS chunk.
    this.executing();
    const accepted = Math.min(bytes, this.cap.outputBytes - this.used.outputBytes);
    this.debit({ outputBytes: accepted });
    if (accepted !== bytes) this.reject("outputBytes");
  }
  checkLine(bytes: number): void { if (bytes > this.limits.maxLineBytes) this.reject("lineBytes"); }
  get eventsFull(): boolean { return this.used.events >= this.limits.maxEvents - 16; }
  recordEvent(terminal = false): boolean {
    if (this.phase === "closed" || this.used.events >= this.limits.maxEvents || (!terminal && (this.eventsFull || this.phase !== "execution"))) return false;
    this.debit({ events: 1 }); return true;
  }
  beginCleanup(): void {
    if (this.phase !== "execution") return;
    this.phase = "cleanup"; this.cleanupStarted = this.clock();
    this.requests.clear();
  }
  completeExecution(): void {
    if (this.completed !== undefined) return;
    this.beginCleanup();
    this.completed = this.clock(); this.phase = "complete";
    const elapsed = Math.ceil(this.completed - this.started);
    if (this.cleanupStarted! - this.started > this.limits.maxWallTimeMs || this.completed - this.cleanupStarted! > this.limits.cleanupAllowanceMs) this.denied.add("wallTime");
    this.debit({ unitTimeMs: Math.min(elapsed, this.cap.unitTimeMs) });
    if (elapsed > this.cap.unitTimeMs) {
      this.denied.add("wallTime");
      for (const pool of this.reservations) pool.overrun(elapsed - this.cap.unitTimeMs);
      this.used.unitTimeMs = elapsed;
    }
  }
  recordArtifacts(bytes: number): void {
    if (this.phase !== "complete") this.reject("phase");
    this.debit({ artifactsBytes: bytes });
  }
  close(): void {
    if (this.phase === "closed") return;
    this.completeExecution();
    const unused = zeroCounts();
    for (const key of COUNTERS) unused[key] = Math.max(0, this.cap[key] - this.used[key]);
    for (const pool of this.reservations) pool.release(unused);
    this.phase = "closed";
  }
  snapshot(): BudgetSnapshot {
    const end = this.completed ?? this.clock();
    const cleanup = this.cleanupStarted ?? end;
    return { schemaVersion: "agentrepro.budget.v1", phase: this.phase,
      limits: { ...this.limits }, used: { ...this.used },
      processStartsSucceeded: this.startsSucceeded, rpcRequestsWritten: this.written, toolCallsWritten: this.toolsWritten,
      peakConcurrency: this.peak, observedOutputBytes: this.observed,
      executionMs: Math.ceil(cleanup - this.started), cleanupMs: Math.ceil(end - cleanup), totalMs: Math.ceil(end - this.started),
      denied: [...this.denied] };
  }
}

export function standaloneBudget(limits: UnitLimits): UnitBudget {
  return new UnitBudget(limits);
}
