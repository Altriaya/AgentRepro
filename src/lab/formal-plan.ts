import { z } from "zod/v4";
import { InputError, PROTOCOL_VERSION } from "../model.js";
import { DISCOVERY_LIMITS, INSPECTOR_LOGGING_LIMITS, INSPECTOR_LOGGING_PROFILE } from "../policy/budget.js";
import { CaseComparisonSchema, makeCaseComparePlan } from "./case-plan.js";
import { CaseIdSchema, discoveryRpcAllowance, INSPECTOR_BASELINES, INSPECTOR_WALL_MS } from "./compare-plan.js";
import { INSPECTOR_BASELINE } from "./inspector-pin.js";
import { CONTROL_LIMITS, DigestSchema, LAB_NODE, LAB_RESOURCES, fixedFields, same, sha256 } from "./plan.js";

export const FORMAL_DISCOVERY_REVISION = "e2-discovery-0.1.0";
export const FORMAL_DISCOVERY_LOGGING_REVISION = "e2-discovery-0.1.1";
export const FORMAL_DISCOVERY_LOGGING_SCHEMA = "agentrepro.lab.formal-discovery.v2";
const CASES = 5;
const REPETITIONS = 3;
const UNITS = CASES * REPETITIONS * INSPECTOR_BASELINES.length;
export const FORMAL_DISCOVERY_CAPS = Object.freeze({
  containers: CASES, runUnits: UNITS, processStarts: UNITS, rpcRequests: UNITS * DISCOVERY_LIMITS.maxRpcRequests,
  toolCalls: 0, inspectorStarts: CASES * REPETITIONS, relayConnections: CASES * REPETITIONS,
  unitTimeMs: UNITS * (DISCOVERY_LIMITS.maxWallTimeMs + DISCOVERY_LIMITS.cleanupAllowanceMs),
  containerTimeMs: CASES * INSPECTOR_WALL_MS, managementTimeMs: CASES * CONTROL_LIMITS.maxTotalMs,
});
export const FORMAL_DISCOVERY_LOGGING_CAPS = Object.freeze({ ...FORMAL_DISCOVERY_CAPS,
  rpcRequests: CASES * REPETITIONS * INSPECTOR_BASELINES.reduce((total, baseline) =>
    total + discoveryRpcAllowance(baseline, INSPECTOR_LOGGING_PROFILE), 0),
});

const basePlan = z.strictObject({
  mcpProtocolVersion: z.literal(PROTOCOL_VERSION),
  nodeVersion: z.literal(LAB_NODE), sourceDigest: DigestSchema,
  reviewSha256: DigestSchema, sourcesSha256: DigestSchema, protocolSha256: DigestSchema,
  oracleSha256: DigestSchema, preparationSha256: DigestSchema,
  baselineIds: z.tuple([z.literal("B0"), z.literal("B1"), z.literal("B2")]),
  inspector: fixedFields(INSPECTOR_BASELINE),
  resources: fixedFields(LAB_RESOURCES), controlLimits: fixedFields(CONTROL_LIMITS),
  onIncomplete: z.literal("stop_and_keep_remaining_assignments"), retries: z.literal(0),
});
const caseRow = z.strictObject({
  inputSha256: DigestSchema,
  schedule: z.array(z.strictObject({
    unitId: z.string().max(64), caseId: CaseIdSchema, baselineId: z.enum(INSPECTOR_BASELINES),
    repetition: z.number().int().min(1).max(REPETITIONS),
  })).length(REPETITIONS * INSPECTOR_BASELINES.length),
});
const legacyPlan = basePlan.extend({
  schemaVersion: z.literal("agentrepro.lab.formal-discovery.v1"), protocolRevision: z.literal(FORMAL_DISCOVERY_REVISION),
  profileId: z.literal("P_DISCOVERY"), unitLimits: fixedFields(DISCOVERY_LIMITS), limits: fixedFields(FORMAL_DISCOVERY_CAPS),
  cases: z.array(caseRow.extend({ input: CaseComparisonSchema.omit({ profileId: true }) })).length(CASES),
});
const loggingPlan = basePlan.extend({
  schemaVersion: z.literal(FORMAL_DISCOVERY_LOGGING_SCHEMA), protocolRevision: z.literal(FORMAL_DISCOVERY_LOGGING_REVISION),
  profileId: z.literal(INSPECTOR_LOGGING_PROFILE), unitLimits: fixedFields(INSPECTOR_LOGGING_LIMITS), limits: fixedFields(FORMAL_DISCOVERY_LOGGING_CAPS),
  previousRun: z.strictObject({ planSha256: DigestSchema, acceptanceSha256: DigestSchema,
    observedCaseId: CaseIdSchema, exportedUnits: z.literal(2) }),
  developmentAcceptanceSha256: DigestSchema,
  cases: z.array(caseRow.extend({ input: CaseComparisonSchema.required({ profileId: true }) })).length(CASES),
});
export const FormalDiscoverySchema = z.discriminatedUnion("schemaVersion", [legacyPlan, loggingPlan]);
export type FormalDiscoveryPlan = z.infer<typeof FormalDiscoverySchema>;

export function validateFormalDiscovery(input: unknown): FormalDiscoveryPlan {
  const parsed = FormalDiscoverySchema.safeParse(input);
  if (!parsed.success) throw new InputError("Invalid formal discovery plan or modified resource limits.");
  const plan = parsed.data;
  const caseIds = new Set(plan.cases.map(entry => entry.input.caseId));
  const images = new Set(plan.cases.map(entry => entry.input.imageId));
  if (caseIds.size !== CASES || images.size !== CASES) throw new InputError("Each formal case needs a distinct task ID and image.");
  if (plan.schemaVersion === FORMAL_DISCOVERY_LOGGING_SCHEMA
    && !plan.cases.some(row => row.input.caseId === plan.previousRun.observedCaseId && row.input.expected.kind === "healthy-tools")) {
    throw new InputError("The previously observed control must be a scheduled healthy case.");
  }
  let rpcRequests = 0;
  for (const { input: caseInput, inputSha256, schedule } of plan.cases) {
    const derived = makeCaseComparePlan(caseInput);
    if (caseInput.sourceDigest !== plan.sourceDigest || caseInput.repetitions !== REPETITIONS
      || inputSha256 !== sha256(JSON.stringify(caseInput)) || !same(schedule, derived.schedule) || !same(derived.unitLimits, plan.unitLimits)) {
      throw new InputError("Formal case source, inputs or schedule differ from the validated plan.");
    }
    rpcRequests += derived.batchCaps.rpcRequests;
  }
  if (rpcRequests !== plan.limits.rpcRequests) throw new InputError("The suite RPC cap must match its authorized case allocations.");
  return plan;
}
