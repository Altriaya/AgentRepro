import { z } from "zod/v4";
import { InputError } from "../model.js";
import { INSPECTOR_LOGGING_PROFILE } from "../policy/budget.js";
import { CONTROL_LIMITS, DigestSchema, ImageIdSchema, LAB_RESOURCES } from "./plan.js";
import { CaseIdSchema, fixtureBatch } from "./compare-plan.js";
import { INSPECTOR_BASELINE } from "./inspector-pin.js";

export const CASE_COMPARE_SCHEMA = "agentrepro.lab.case-compare.v1";
export const CASE_TARGET_ROOT = "/opt/agentrepro-case";
const MAX_CASE_PAYLOAD_BYTES = 16384;
const imagePath = z.string().min(1).max(384).regex(/^(?:[A-Za-z0-9_@-]+(?:\.[A-Za-z0-9_@-]+)*\/)*[A-Za-z0-9_@-]+(?:\.[A-Za-z0-9_@-]+)*$/);
const spawnReason = z.enum(["ENOENT", "EACCES", "ENOTDIR"]);
const target = z.strictObject({
  entrypoint: imagePath, sha256: DigestSchema, cwd: imagePath,
  args: z.array(z.string().max(512).regex(/^[^\x00-\x1f\x7f]*$/)).max(16),
});
const expected = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("spawn-error"), reason: spawnReason }),
  z.strictObject({ kind: z.literal("nonzero-exit-before-handshake"), exitCode: z.number().int().min(1).max(255) }),
  z.strictObject({ kind: z.literal("invalid-stdout-before-handshake"), minBytes: z.number().int().positive().max(262144) }),
  z.strictObject({ kind: z.literal("discovery-error"), errorCode: z.number().int().min(-2147483648).max(2147483647) }),
  z.strictObject({ kind: z.literal("healthy-tools"), toolCount: z.number().int().nonnegative().max(1024) }),
]);

export const CaseComparisonSchema = z.strictObject({
  schemaVersion: z.literal(CASE_COMPARE_SCHEMA), caseId: CaseIdSchema, sourceDigest: DigestSchema, imageId: ImageIdSchema,
  repetitions: z.number().int().min(1).max(3).default(1),
  profileId: z.literal(INSPECTOR_LOGGING_PROFILE).optional(),
  target: z.union([
    target.extend({ runtime: z.literal("node").default("node"), entrypoint: imagePath.regex(/\.(?:js|mjs|cjs)$/) }),
    target.extend({ runtime: z.literal("native") }),
    target.extend({ runtime: z.literal("python"), entrypoint: imagePath.regex(/\.py$/),
      interpreter: imagePath, interpreterSha256: DigestSchema }),
  ]),
  expected,
});
export type CaseComparison = z.infer<typeof CaseComparisonSchema>;
const WorkerCaseSchema = CaseComparisonSchema.pick({ caseId: true, sourceDigest: true, target: true, repetitions: true, profileId: true });
export type WorkerCase = z.infer<typeof WorkerCaseSchema>;

export function validateCaseComparison(input: unknown): CaseComparison {
  const result = CaseComparisonSchema.safeParse(input);
  if (!result.success || Buffer.byteLength(JSON.stringify(result.data)) > MAX_CASE_PAYLOAD_BYTES) {
    throw new InputError("Invalid isolated case comparison or oversized payload.");
  }
  return result.data;
}

export function makeCaseComparePlan(input: unknown) {
  const caseInput = validateCaseComparison(input);
  const batch = fixtureBatch("compare-case", caseInput.caseId, caseInput.repetitions, caseInput.profileId);
  return { schemaVersion: CASE_COMPARE_SCHEMA, caseInput, sourceDigest: caseInput.sourceDigest, imageId: caseInput.imageId,
    batchId: batch.id, schedule: batch.schedule, batchCaps: batch.caps, maxBatchWallTimeMs: batch.wallMs, unitLimits: batch.unitLimits,
    resources: LAB_RESOURCES, controlLimits: CONTROL_LIMITS, inspector: INSPECTOR_BASELINE } as const;
}
export type CaseComparePlan = ReturnType<typeof makeCaseComparePlan>;

// Transfer the inputs needed for startup without mounting the host or exposing the expected result.
export function encodeCaseComparison(input: CaseComparison): string {
  const { caseId, sourceDigest, target, repetitions, profileId } = input;
  return Buffer.from(JSON.stringify({ caseId, sourceDigest, target, repetitions, profileId })).toString("base64url");
}

export function decodeCaseComparison(payload: string): WorkerCase {
  if (payload.length > Math.ceil(MAX_CASE_PAYLOAD_BYTES * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(payload)) {
    throw new InputError("Invalid isolated case payload.");
  }
  const bytes = Buffer.from(payload, "base64url");
  const result = WorkerCaseSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (!result.success) throw new InputError("Invalid isolated case payload.");
  return result.data;
}
