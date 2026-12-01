import { z } from "zod/v4";
import { InputError } from "../model.js";
import { DISCOVERY_LIMITS, INSPECTOR_LOGGING_LIMITS, INSPECTOR_LOGGING_PROFILE } from "../policy/budget.js";
import { LAB_BATCH, LAB_CASES, LAB_EXPORT_METADATA_BYTES, LAB_SMOKE_ID, LAB_WALL_MS,
  LabPlanSchema, caseCaps, fixedFields, makeLabPlan, same, smokeSchedule } from "./plan.js";
import { INSPECTOR_BASELINE } from "./inspector-pin.js";

export const COMPARE_PLAN_SCHEMA = "agentrepro.lab.compare-plan.v1";
export const COMPARE_BATCH_ID = "BATCH_DEV_COMPARE_M1";
export const COMPARE_BASELINES = ["B0", "B2"] as const;
export const COMPARE_WALL_MS = 60000;
const unitCount = LAB_CASES.length * COMPARE_BASELINES.length;
const caps = caseCaps(unitCount);
const compareCaps = Object.freeze({ ...caps, artifactsBytes: caps.artifactsBytes + LAB_EXPORT_METADATA_BYTES });

export const INSPECTOR_COMPARE_PLAN_SCHEMA = "agentrepro.lab.inspector-compare-plan.v1";
export const INSPECTOR_BATCH_ID = "BATCH_DEV_COMPARE_INSPECTOR_M1";
export const INSPECTOR_WALL_MS = 75000;
export const INSPECTOR_BASELINES = ["B0", "B1", "B2"] as const;
export const CaseIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);
export const CASE_COMPARE_BATCH_ID = "BATCH_DEV_CASE_M2";
const inspectorUnitCount = LAB_CASES.length * INSPECTOR_BASELINES.length;
const inspectorUnitCaps = caseCaps(inspectorUnitCount);
const inspectorCaps = Object.freeze({ ...inspectorUnitCaps, artifactsBytes: inspectorUnitCaps.artifactsBytes + LAB_EXPORT_METADATA_BYTES });

const CompareUnitSchema = z.strictObject({ unitId: z.string().max(64), caseId: z.enum(LAB_CASES),
  baselineId: z.enum(COMPARE_BASELINES), repetition: z.literal(1) });
const InspectorUnitSchema = CompareUnitSchema.extend({ baselineId: z.enum(INSPECTOR_BASELINES) });

export function compareSchedule(): z.infer<typeof CompareUnitSchema>[] {
  return LAB_CASES.flatMap((caseId, index) => {
    const order = index % 2 === 0 ? COMPARE_BASELINES : [...COMPARE_BASELINES].reverse();
    return order.map(baselineId => ({ unitId: `${caseId}-${baselineId.toLowerCase()}`, caseId, baselineId, repetition: 1 }));
  });
}

export const ComparePlanSchema = LabPlanSchema.omit({ baselineId: true }).extend({
  schemaVersion: z.literal(COMPARE_PLAN_SCHEMA), batchId: z.literal(COMPARE_BATCH_ID),
  baselineIds: z.tuple([z.literal("B0"), z.literal("B2")]),
  schedule: z.array(CompareUnitSchema).length(unitCount), batchCaps: fixedFields(compareCaps),
  maxBatchWallTimeMs: z.literal(COMPARE_WALL_MS),
});
export function inspectorSchedule(): z.infer<typeof InspectorUnitSchema>[] {
  return LAB_CASES.flatMap((caseId, index) => {
    return rotateBaselines(index).map(baselineId => ({ unitId: `${caseId}-${baselineId.toLowerCase()}`, caseId, baselineId, repetition: 1 }));
  });
}

function rotateBaselines(index: number) {
  return [...INSPECTOR_BASELINES.slice(index), ...INSPECTOR_BASELINES.slice(0, index)];
}

export const InspectorComparePlanSchema = ComparePlanSchema.extend({
  schemaVersion: z.literal(INSPECTOR_COMPARE_PLAN_SCHEMA), batchId: z.literal(INSPECTOR_BATCH_ID),
  baselineIds: z.tuple([z.literal("B0"), z.literal("B1"), z.literal("B2")]),
  schedule: z.array(InspectorUnitSchema).length(inspectorUnitCount), batchCaps: fixedFields(inspectorCaps),
  maxBatchWallTimeMs: z.literal(INSPECTOR_WALL_MS), inspector: fixedFields(INSPECTOR_BASELINE),
});

export type ComparePlan = z.infer<typeof ComparePlanSchema>;
export type InspectorComparePlan = z.infer<typeof InspectorComparePlanSchema>;
export type FixtureBatchMode = "smoke" | "compare" | "compare-inspector" | "compare-case";

export function discoveryRpcAllowance(baselineId: typeof INSPECTOR_BASELINES[number], profileId?: typeof INSPECTOR_LOGGING_PROFILE): number {
  return baselineId === "B1" && profileId === INSPECTOR_LOGGING_PROFILE
    ? INSPECTOR_LOGGING_LIMITS.maxRpcRequests : DISCOVERY_LIMITS.maxRpcRequests;
}

export function fixtureBatch(mode: FixtureBatchMode, caseId?: string, repetitions = 1, profileId?: typeof INSPECTOR_LOGGING_PROFILE) {
  if (profileId && mode !== "compare-case") throw new InputError("A discovery profile requires an explicit case comparison.");
  if (mode === "compare-case") {
    const id = CaseIdSchema.safeParse(caseId);
    if (!id.success || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 3) {
      throw new InputError("A fixed case identifier and repetition count are required.");
    }
    const unitLimits = profileId === INSPECTOR_LOGGING_PROFILE ? INSPECTOR_LOGGING_LIMITS : DISCOVERY_LIMITS;
    const totalRpcRequests = INSPECTOR_BASELINES.reduce((n, baselineId) => n + discoveryRpcAllowance(baselineId, profileId), 0) * repetitions;
    const limits = { ...caseCaps(INSPECTOR_BASELINES.length * repetitions, unitLimits), rpcRequests: totalRpcRequests };
    const schedule = Array.from({ length: repetitions }, (_, index) => rotateBaselines(index).map(baselineId =>
      ({ unitId: repetitions === 1 ? `${id.data}-${baselineId.toLowerCase()}` : `${id.data}-r${index + 1}-${baselineId.toLowerCase()}`,
        caseId: id.data, baselineId, repetition: index + 1 }))).flat();
    return { id: CASE_COMPARE_BATCH_ID, schedule, caps: { ...limits, artifactsBytes: limits.artifactsBytes + LAB_EXPORT_METADATA_BYTES },
      caseCaps: limits, wallMs: INSPECTOR_WALL_MS, unitLimits };
  }
  if (mode === "compare-inspector") {
    return { id: INSPECTOR_BATCH_ID, schedule: inspectorSchedule(), caps: inspectorCaps, caseCaps: caseCaps(3), wallMs: INSPECTOR_WALL_MS,
      unitLimits: DISCOVERY_LIMITS };
  }
  return mode === "compare"
    ? { id: COMPARE_BATCH_ID, schedule: compareSchedule(), caps: compareCaps, caseCaps: caseCaps(2), wallMs: COMPARE_WALL_MS,
      unitLimits: DISCOVERY_LIMITS }
    : { id: LAB_SMOKE_ID, schedule: smokeSchedule(), caps: LAB_BATCH, caseCaps: caseCaps(), wallMs: LAB_WALL_MS,
      unitLimits: DISCOVERY_LIMITS };
}

export function validateComparePlan(input: unknown): ComparePlan {
  const parsed = ComparePlanSchema.safeParse(input);
  if (!parsed.success || !same(parsed.data.schedule, compareSchedule())) {
    throw new InputError("Invalid development comparison plan or modified schedule and limits.");
  }
  return parsed.data;
}

export function makeComparePlan(sourceDigest: string): ComparePlan {
  const { baselineId: _baseline, ...draft } = makeLabPlan(sourceDigest);
  return validateComparePlan({ ...draft, schemaVersion: COMPARE_PLAN_SCHEMA, batchId: COMPARE_BATCH_ID,
    baselineIds: COMPARE_BASELINES, schedule: compareSchedule(), batchCaps: compareCaps, maxBatchWallTimeMs: COMPARE_WALL_MS });
}

export function validateInspectorComparePlan(input: unknown): InspectorComparePlan {
  const parsed = InspectorComparePlanSchema.safeParse(input);
  if (!parsed.success || !same(parsed.data.schedule, inspectorSchedule())) {
    throw new InputError("Invalid Inspector comparison plan or modified schedule and limits.");
  }
  return parsed.data;
}

export function validateComparisonPlan(input: unknown): ComparePlan | InspectorComparePlan {
  if (input && typeof input === "object" && "schemaVersion" in input && input.schemaVersion === INSPECTOR_COMPARE_PLAN_SCHEMA) {
    return validateInspectorComparePlan(input);
  }
  return validateComparePlan(input);
}

export function makeInspectorComparePlan(sourceDigest: string): InspectorComparePlan {
  return validateInspectorComparePlan({ ...makeComparePlan(sourceDigest), schemaVersion: INSPECTOR_COMPARE_PLAN_SCHEMA,
    batchId: INSPECTOR_BATCH_ID, baselineIds: INSPECTOR_BASELINES, schedule: inspectorSchedule(), batchCaps: inspectorCaps,
    maxBatchWallTimeMs: INSPECTOR_WALL_MS, inspector: INSPECTOR_BASELINE });
}
