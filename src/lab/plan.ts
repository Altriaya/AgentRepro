import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";
import { InputError } from "../model.js";
import { allocation, DISCOVERY_LIMITS, type Counts } from "../policy/budget.js";

export const LAB_CASES = ["healthy", "stdout-noise", "stderr-log"] as const;
export const LAB_SMOKE_ID = "BATCH_SMOKE_M1";
export const LAB_NODE = "22.23.4";
export const LAB_RESOURCES = Object.freeze({ cpus: 1, memoryBytes: 536870912, maxPids: 64,
  temporaryBytes: 134217728, tmpfsBytes: 117440512, sharedMemoryBytes: 16777216,
  readOnlyRoot: true, network: "none", user: "10001:10001", hostMounts: false });
export const LAB_BATCH = Object.freeze({ runUnits: 15, processStarts: 15, toolCalls: 0, rpcRequests: 30,
  controlMessages: 960, serverRequests: 120, outputBytes: 15728640, events: 30720,
  artifactsBytes: 134217728, unitTimeMs: 97500 } satisfies Counts);
export const LAB_WALL_MS = 120000;
export const LAB_EXPORT_METADATA_BYTES = 65536;
// Preparation/control commands are separate from target-start attempts. No retries.
export const CONTROL_LIMITS = Object.freeze({ maxCommands: 9, maxCommandMs: 5000,
  maxTotalMs: 30000, maxOutputBytes: 67108864, cleanupMs: 5000 });

export function smokeSchedule(): { unitId: string; caseId: typeof LAB_CASES[number]; repetition: number }[] {
  return Array.from({ length: 5 }, (_, i) => LAB_CASES.map(caseId => ({ unitId: `${caseId}-${i + 1}`, caseId, repetition: i + 1 }))).flat();
}
export const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const ImageIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export function fixedFields<Fields extends Record<string, string | number | boolean>>(value: Fields) {
  const shape = Object.fromEntries(Object.entries(value).map(([key, field]) => [key, z.literal(field)]));
  return z.strictObject(shape as { [Key in keyof Fields]: z.ZodLiteral<Fields[Key]> });
}
export const LabPlanSchema = z.strictObject({
  schemaVersion: z.literal("agentrepro.lab.plan.v1"), protocolRevision: z.literal("m0-0.1.0"),
  batchId: z.literal(LAB_SMOKE_ID), baselineId: z.literal("B2"), profileId: z.literal("P_DISCOVERY"),
  executionAuthorized: z.boolean(), sourceDigest: DigestSchema,
  imageId: ImageIdSchema.nullable(), nodeVersion: z.literal(LAB_NODE),
  readiness: z.strictObject({ environmentReviewed: z.boolean(), fixtureLabelsReviewed: z.boolean(),
    runtimeArtifactsFrozen: z.boolean(), resourceEnforcementReviewed: z.boolean() }),
  schedule: z.array(z.strictObject({ unitId: z.string().max(64), caseId: z.enum(LAB_CASES), repetition: z.number().int().min(1).max(5) })).length(15),
  unitLimits: fixedFields({ ...DISCOVERY_LIMITS }), batchCaps: fixedFields({ ...LAB_BATCH }), maxBatchWallTimeMs: z.literal(LAB_WALL_MS),
  resources: fixedFields({ ...LAB_RESOURCES }), controlLimits: fixedFields({ ...CONTROL_LIMITS }),
});
export interface LabPlan {
  schemaVersion: "agentrepro.lab.plan.v1"; protocolRevision: "m0-0.1.0";
  batchId: typeof LAB_SMOKE_ID; baselineId: "B2"; profileId: "P_DISCOVERY";
  executionAuthorized: boolean; sourceDigest: string; imageId: string | null; nodeVersion: typeof LAB_NODE;
  readiness: { environmentReviewed: boolean; fixtureLabelsReviewed: boolean; runtimeArtifactsFrozen: boolean; resourceEnforcementReviewed: boolean };
  schedule: ReturnType<typeof smokeSchedule>; unitLimits: typeof DISCOVERY_LIMITS;
  batchCaps: typeof LAB_BATCH; maxBatchWallTimeMs: typeof LAB_WALL_MS;
  resources: typeof LAB_RESOURCES; controlLimits: typeof CONTROL_LIMITS;
}
export function makeLabPlan(sourceDigest: string): LabPlan {
  return validateLabPlan({ schemaVersion: "agentrepro.lab.plan.v1", protocolRevision: "m0-0.1.0",
    batchId: LAB_SMOKE_ID, baselineId: "B2", profileId: "P_DISCOVERY",
    executionAuthorized: false, sourceDigest, imageId: null, nodeVersion: LAB_NODE,
    readiness: { environmentReviewed: false, fixtureLabelsReviewed: false, runtimeArtifactsFrozen: false, resourceEnforcementReviewed: false },
    schedule: smokeSchedule(), unitLimits: DISCOVERY_LIMITS, batchCaps: LAB_BATCH, maxBatchWallTimeMs: LAB_WALL_MS,
    resources: LAB_RESOURCES, controlLimits: CONTROL_LIMITS });
}
export function validateLabPlan(input: unknown): LabPlan {
  const result = LabPlanSchema.safeParse(input);
  if (!result.success) throw new InputError("Invalid isolated execution plan.");
  const plan = result.data;
  for (const [actual, expected] of [[plan.schedule, smokeSchedule()], [plan.unitLimits, DISCOVERY_LIMITS],
    [plan.batchCaps, LAB_BATCH], [plan.resources, LAB_RESOURCES], [plan.controlLimits, CONTROL_LIMITS]]) {
    // Compare structure without relying on JSON object key order.
    if (!same(actual, expected)) throw new InputError("M1 only accepts the frozen smoke schedule and limits; edit the protocol before expanding scope.");
  }
  return plan as LabPlan;
}
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => same(value, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
    return Object.keys(x).length === Object.keys(y).length && Object.keys(x).every(key => Object.hasOwn(y, key) && same(x[key], y[key]));
  }
  return false;
}
export const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** Allowlisted source fingerprint, never read user config, .env, node_modules or home. */
export async function sourceDigest(root: string): Promise<string> {
  const paths = ["package.json", "package-lock.json", "tsconfig.json", ".dockerignore", "container/Dockerfile", "fixtures/mcp-server.mjs",
    "container/Inspector.Dockerfile", "container/inspector/package.json", "container/inspector/package-lock.json"];
  async function collect(relative: string): Promise<void> {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new InputError("Source symlinks are not supported in the lab image.");
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await collect(next);
      else if (entry.isFile() && entry.name.endsWith(".ts")) paths.push(next);
    }
  }
  const source = await lstat(join(root, "src"));
  if (!source.isDirectory() || source.isSymbolicLink()) throw new InputError("Lab source root must be a real directory.");
  await collect("src");
  if (paths.length > 256) throw new InputError("Lab source manifest is too large.");
  const rows = [];
  for (const path of paths.sort()) {
    const info = await lstat(join(root, path));
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4194304) throw new InputError("Invalid lab source file.");
    rows.push({ path, sha256: sha256(await readFile(join(root, path))) });
  }
  return sha256(JSON.stringify(rows));
}
export async function readPlanFile<T>(path: string, validate: (input: unknown) => T): Promise<{ plan: T; digest: string }> {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 65536) throw new InputError("Plan must be a regular JSON file of at most 64 KiB.");
  try {
    const raw = await readFile(path);
    if (raw.length > 65536) throw new Error("oversized");
    return { plan: validate(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))), digest: sha256(raw) };
  } catch { throw new InputError("Cannot read a valid isolated execution plan."); }
}

export function readLabPlan(path: string): Promise<{ plan: LabPlan; digest: string }> {
  return readPlanFile(path, validateLabPlan);
}

export function assertLabApproval(plan: { executionAuthorized: boolean; imageId: string | null }, digest: string,
  approval: string | undefined, yes: boolean, ready: boolean): void {
  if (!DigestSchema.safeParse(digest).success || !yes || approval !== digest || !plan.executionAuthorized || !plan.imageId || !ready) {
    throw new InputError("Isolated execution is not authorized/ready. Review the exact plan, freeze the local image, complete readiness, then explicitly approve its SHA-256. No Docker command was started.");
  }
}
export function caseCaps(units = 5, unitLimits = DISCOVERY_LIMITS): Counts {
  return Object.fromEntries(Object.entries(allocation(unitLimits)).map(([key, n]) => [key, n * units])) as Counts;
}
