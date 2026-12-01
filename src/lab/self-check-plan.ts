import { z } from "zod/v4";
import { InputError } from "../model.js";
import { allocation, DISCOVERY_LIMITS, type Counts } from "../policy/budget.js";
import { CONTROL_LIMITS, DigestSchema, ImageIdSchema, LAB_NODE, LAB_RESOURCES, fixedFields } from "./plan.js";

export const SELF_CHECK_ID = "ISOLATION_SELF_CHECK_M1";
export const SELF_CHECK_SCHEMA = "agentrepro.lab.self-check-plan.v1";
export const SELF_CHECK_PROBES = ["deadline", "cancel"] as const;
export const SELF_CHECK_WALL_MS = 25000;
export const SELF_CHECK_WORKER_MS = 15000;
export const SELF_CHECK_KERNEL_FILES = 12;
export const SELF_CHECK_KERNEL_FILE_BYTES = 65536;
export const SELF_CHECK_WORKER_OUTPUT_BYTES = 262144;
export const SELF_CHECK_SUMMARY_BYTES = 32768;

export const SELF_CHECK_LIMITS = Object.freeze({
  ...DISCOVERY_LIMITS,
  maxWallTimeMs: 3000,
  maxRpcRequests: 1,
  maxControlMessages: 0,
  maxServerRequests: 0,
  maxOutputBytes: 8192,
  maxLineBytes: 8192,
  maxEvents: 64,
  maxArtifactsBytes: 65536,
});
const unitCaps = allocation(SELF_CHECK_LIMITS);
export const SELF_CHECK_CAPS = Object.freeze(Object.fromEntries(
  Object.entries(unitCaps).map(([key, cap]) => [key, cap * SELF_CHECK_PROBES.length]),
) as Counts);
export const SELF_CHECK_CONTROL = Object.freeze({ ...CONTROL_LIMITS, maxOutputBytes: 2097152 });

const limits = {
  maxContainers: 1,
  maxParallelContainers: 1,
  maxParallelTargets: 1,
  maxKernelFiles: SELF_CHECK_KERNEL_FILES,
  maxKernelFileBytes: SELF_CHECK_KERNEL_FILE_BYTES,
  maxWorkerWallTimeMs: SELF_CHECK_WORKER_MS,
  maxWorkerOutputBytes: SELF_CHECK_WORKER_OUTPUT_BYTES,
  maxSummaryBytes: SELF_CHECK_SUMMARY_BYTES,
  maxTotalArtifactBytes: SELF_CHECK_CAPS.artifactsBytes + SELF_CHECK_SUMMARY_BYTES,
  retries: 0,
};

export const SelfCheckPlanSchema = z.strictObject({
  schemaVersion: z.literal(SELF_CHECK_SCHEMA),
  checkId: z.literal(SELF_CHECK_ID),
  executionAuthorized: z.boolean(),
  sourceDigest: DigestSchema,
  imageId: ImageIdSchema.nullable(),
  nodeVersion: z.literal(LAB_NODE),
  schedule: z.tuple([z.literal("runtime"), z.literal("deadline"), z.literal("cancel")]),
  unitLimits: fixedFields({ ...SELF_CHECK_LIMITS }),
  batchCaps: fixedFields({ ...SELF_CHECK_CAPS }),
  maxBatchWallTimeMs: z.literal(SELF_CHECK_WALL_MS),
  resources: fixedFields({ ...LAB_RESOURCES }),
  controlLimits: fixedFields({ ...SELF_CHECK_CONTROL }),
  selfCheckLimits: fixedFields(limits),
});

export type SelfCheckPlan = z.infer<typeof SelfCheckPlanSchema>;

export function validateSelfCheckPlan(input: unknown): SelfCheckPlan {
  const parsed = SelfCheckPlanSchema.safeParse(input);
  if (!parsed.success) throw new InputError("Invalid isolation self-check plan or modified limits.");
  return parsed.data;
}

export function makeSelfCheckPlan(sourceDigest: string): SelfCheckPlan {
  return validateSelfCheckPlan({
    schemaVersion: SELF_CHECK_SCHEMA,
    checkId: SELF_CHECK_ID,
    executionAuthorized: false,
    sourceDigest,
    imageId: null,
    nodeVersion: LAB_NODE,
    schedule: ["runtime", ...SELF_CHECK_PROBES],
    unitLimits: SELF_CHECK_LIMITS,
    batchCaps: SELF_CHECK_CAPS,
    maxBatchWallTimeMs: SELF_CHECK_WALL_MS,
    resources: LAB_RESOURCES,
    controlLimits: SELF_CHECK_CONTROL,
    selfCheckLimits: limits,
  });
}

export const PROBE_ENV_NAME = "AGENTREPRO_SELF_CHECK_MARKER";
export const PROBE_ENV_MARKER = "agentrepro-isolation-env-marker-93ac4e";
export const PROBE_ARG_MARKER = "agentrepro-isolation-arg-marker-56b27c";
export const PROBE_STDERR_BYTES = Buffer.byteLength(`${PROBE_ARG_MARKER}\n${PROBE_ENV_MARKER}\n`);
