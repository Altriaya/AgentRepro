import { lstat } from "node:fs/promises";
import { join, posix } from "node:path";
import { z } from "zod/v4";
import { DigestSchema, ImageIdSchema, same, sha256 } from "../lab/plan.js";
import { InputError } from "../model.js";
import { BudgetSnapshotSchema, PublicRunSchema } from "./public.js";
import { asText, readArtifact, readEvidence } from "./read.js";

const modes = ["before", "after"] as const;
type TrialMode = typeof modes[number];
const count = z.number().int().nonnegative();
const directoryName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const containerLimits = z.object({
  network: z.literal("none"), readOnlyRoot: z.literal(true), user: z.string().regex(/^[1-9][0-9]*:[1-9][0-9]*$/),
  cpu: z.number().positive(), memoryBytes: count, memoryAndSwapBytes: count, pids: count, sharedMemoryBytes: count,
});
const planSchema = z.object({
  schemaVersion: z.literal("agentrepro.research.filesystem-directory-repair.execution.v1"),
  executionAuthorized: z.literal(true), draftSha256: DigestSchema,
  target: z.object({ executionImageId: ImageIdSchema, package: z.literal("@modelcontextprotocol/server-filesystem") }),
  config: z.object({
    path: z.literal("config.toml"), sha256: DigestSchema, cwd: z.string().max(512),
    args: z.tuple([z.string().max(512), directoryName, directoryName]),
  }),
  conditions: z.object({
    alwaysPresent: z.string().max(512), changedPath: z.string().max(512), directoryMode: z.literal("0700"),
    directoryOwner: z.string().regex(/^[1-9][0-9]*:[1-9][0-9]*$/),
    trials: z.tuple([
      z.object({
        id: z.literal("before"), present: z.literal(false),
        expected: z.object({ kind: z.literal("nonzero-exit-before-handshake"), exitCode: z.number().int().positive() }),
      }),
      z.object({
        id: z.literal("after"), present: z.literal(true),
        expected: z.object({ kind: z.literal("handshake-and-discovery"), minTools: z.number().int().positive() }),
      }),
    ]),
  }),
  isolation: containerLimits.extend({ freshContainerPerTrial: z.literal(true), incomingHostMounts: z.literal(0) }),
  budget: z.object({
    sequentialTrials: z.literal(2), targetStarts: z.literal(2), maxRpcRequests: z.literal(4),
    maxToolCalls: z.literal(0), wallTimeMsPerTarget: count, cleanupMsPerTarget: count, retries: z.literal(0),
  }),
});
type RepairPlan = z.infer<typeof planSchema>;

const trialSchema = z.object({
  status: z.literal("recorded"), trial: z.enum(modes), condition: z.unknown(),
  launchPlanSha256: DigestSchema, configSha256: DigestSchema, draftSha256: DigestSchema,
  observation: z.object({ budget: BudgetSnapshotSchema, outcome: PublicRunSchema.shape.outcome }),
});
const comparisonSchema = z.object({
  schemaVersion: z.literal("agentrepro.research.filesystem-directory-repair.result.v1"),
  planSha256: DigestSchema, imageId: ImageIdSchema, trials: z.array(trialSchema).max(2),
});
const containerSchema = containerLimits.extend({
  imageId: ImageIdSchema, containerId: DigestSchema, hostMounts: z.literal(false),
  init: z.literal(true), privileged: z.literal(false), autoRemove: z.literal(true),
});
const executionSchema = z.object({
  trial: z.enum(modes), containerId: DigestSchema, startAttempts: count, retries: count,
  startedUtc: z.iso.datetime(), finishedUtc: z.iso.datetime(),
  dockerExitCode: count, timedOut: z.boolean(), manualCleanup: z.boolean(),
});
const containerEventSchema = z.object({
  Type: z.literal("container"), Action: z.string().max(32), Actor: z.object({ ID: DigestSchema }),
});

async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

const readRecord = async (file: string): Promise<unknown> =>
  JSON.parse(asText(await readArtifact(file, 65536)));

async function requireDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new InputError("Repair evidence must use regular directories.");
}

async function readTrial(root: string, mode: TrialMode, plan: RepairPlan, archived: z.infer<typeof trialSchema>) {
  const directory = join(root, mode);
  await requireDirectory(directory);
  const record = trialSchema.parse(await readRecord(join(directory, "observation.json")));
  if (record.trial !== mode || !same(record, archived) || record.configSha256 !== plan.config.sha256
    || record.draftSha256 !== plan.draftSha256) {
    throw new InputError("Repair trial records do not match the plan and comparison.");
  }
  const { run } = await readEvidence(join(directory, "report"));
  const { budget } = record.observation;
  if (record.observation.outcome !== run.outcome || !same(budget, run.budget)) {
    throw new InputError("Repair trial records do not match the saved evidence.");
  }
  const container = containerSchema.parse(await readRecord(join(directory, "container-settings.json")));
  const execution = executionSchema.parse(await readRecord(join(directory, "execution-status.json")));
  if (execution.trial !== mode || execution.containerId !== container.containerId) {
    throw new InputError("Repair trial container records are inconsistent.");
  }
  const lifecycle = asText(await readArtifact(join(directory, "container-events.jsonl"), 65536))
    .trimEnd().split("\n", 17).map(line => containerEventSchema.parse(JSON.parse(line)));
  const containerRemoved = lifecycle.every(event => event.Actor.ID === container.containerId)
    && same(lifecycle.map(event => event.Action), ["create", "attach", "start", "die", "destroy"]);

  const { conditions, isolation, config } = plan;
  const [uid, gid] = conditions.directoryOwner.split(":").map(Number);
  const directoryState = { present: true, uid, gid, mode: conditions.directoryMode, empty: true };
  const matchedConditions = same(record.condition, {
    cwd: config.cwd,
    available: { path: conditions.alwaysPresent, ...directoryState },
    unavailable: { path: conditions.changedPath, ...(mode === "after" ? directoryState : { present: false }) },
  });
  const rpc = run.events.filter(event => event.type === "message_sent" && event.data.messageKind === "request");
  const { used, limits } = budget;
  const maxRpcPerTrial = plan.budget.maxRpcRequests / plan.budget.sequentialTrials;
  const budgetAndCleanup = containerRemoved && execution.startAttempts === 1 && execution.retries === plan.budget.retries
    && execution.dockerExitCode === 0 && !execution.timedOut && !execution.manualCleanup
    && budget.phase === "complete" && budget.denied.length === 0 && used.runUnits === 1
    && limits.maxProcessStarts === 1 && used.processStarts === 1 && budget.processStartsSucceeded === 1
    && limits.maxRpcRequests === maxRpcPerTrial && budget.rpcRequestsWritten === rpc.length
    && used.rpcRequests === rpc.length && rpc.length <= maxRpcPerTrial
    && limits.maxToolCalls === plan.budget.maxToolCalls && used.toolCalls === 0 && budget.toolCallsWritten === 0
    && limits.maxWallTimeMs === plan.budget.wallTimeMsPerTarget && budget.executionMs <= limits.maxWallTimeMs
    && limits.cleanupAllowanceMs === plan.budget.cleanupMsPerTarget && budget.cleanupMs <= limits.cleanupAllowanceMs
    && run.events.at(-1)?.type === "cleanup_completed"
    && !run.events.some(event => event.type === "cleanup_failed");
  const matchedImageAndLimits = container.imageId === plan.target.executionImageId
    && same(containerLimits.parse(container), containerLimits.parse(isolation));
  return { run, used, rpcMethods: rpc.map(event => event.data.method), matchedConditions, matchedImageAndLimits,
    budgetAndCleanup, launchPlanSha256: record.launchPlanSha256, execution };
}

/** Reads the archived Filesystem repair format. The recorded verdict is deliberately ignored. */
export async function readFilesystemRepair(directory: string) {
  if (await present(join(directory, "manifest.json")) || !await present(join(directory, "comparison.json"))) return undefined;
  try {
    await requireDirectory(directory);
    const comparison = comparisonSchema.parse(await readRecord(join(directory, "comparison.json")));
    const rawPlan = await readArtifact(join(directory, "authorized.plan.json"), 65536);
    const plan = planSchema.parse(JSON.parse(asText(rawPlan)));
    const { cwd, args: [, available, changed] } = plan.config;
    if (sha256(rawPlan) !== comparison.planSha256 || plan.target.executionImageId !== comparison.imageId
      || !posix.isAbsolute(cwd) || available === changed || plan.conditions.directoryOwner !== plan.isolation.user
      || posix.join(cwd, available) !== plan.conditions.alwaysPresent
      || posix.join(cwd, changed) !== plan.conditions.changedPath) {
      throw new InputError("The saved repair plan is inconsistent.");
    }
    const context = join(directory, "context");
    const trialContext = join(context, "trial");
    await requireDirectory(context);
    await requireDirectory(trialContext);
    if (sha256(await readArtifact(join(trialContext, plan.config.path), 65536)) !== plan.config.sha256) {
      throw new InputError("The saved repair configuration does not match the plan.");
    }
    if (comparison.trials.length < 2) return { complete: false } as const;
    const [before, after] = await Promise.all([
      readTrial(directory, "before", plan, comparison.trials[0]!),
      readTrial(directory, "after", plan, comparison.trials[1]!),
    ]);
    const sameConfiguration = before.matchedImageAndLimits && after.matchedImageAndLimits
      && before.launchPlanSha256 === after.launchPlanSha256 && same(before.run.runtime, after.run.runtime)
      && before.run.sessionId !== after.run.sessionId && before.execution.containerId !== after.execution.containerId;
    const budgetAndCleanup = before.budgetAndCleanup && after.budgetAndCleanup
      && Date.parse(before.execution.startedUtc) <= Date.parse(before.execution.finishedUtc)
      && Date.parse(before.execution.finishedUtc) <= Date.parse(after.execution.startedUtc)
      && Date.parse(after.execution.startedUtc) <= Date.parse(after.execution.finishedUtc);
    const [beforeTrial, afterTrial] = plan.conditions.trials;
    return { complete: true, before, after, changed, sameConfiguration, budgetAndCleanup,
      matchedConditions: before.matchedConditions && after.matchedConditions,
      expectedExitCode: beforeTrial.expected.exitCode, minTools: afterTrial.expected.minTools } as const;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Cannot read a valid Filesystem repair archive.");
  }
}
