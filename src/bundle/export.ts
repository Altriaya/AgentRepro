import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod/v4";
import { CaseComparisonSchema, makeCaseComparePlan } from "../lab/case-plan.js";
import { CaseIdSchema, INSPECTOR_BASELINES } from "../lab/compare-plan.js";
import { DigestSchema, ImageIdSchema, same, sha256 } from "../lab/plan.js";
import { caseEvidence } from "../lab/results.js";
import { InputError, type RunResult } from "../model.js";
import { asText, readArtifact, readEvidence } from "./read.js";
import { MAX_REPORT_FILE_BYTES, prepareBundle, sealBundle, writeBundleFiles } from "./write.js";

const CaseBatchSchema = z.object({
  schemaVersion: z.literal("agentrepro.lab.export.v1"),
  status: z.literal("completed"),
  planDigest: DigestSchema,
  sourceDigest: DigestSchema,
  unitReports: z.array(z.object({
    unitId: z.string().max(64), caseId: CaseIdSchema, baselineId: z.enum(INSPECTOR_BASELINES),
    repetition: z.number().int().min(1).max(3), sessionId: z.uuid(),
  })).min(3).max(9),
  reproduction: z.object({
    caseId: CaseIdSchema, caseSha256: DigestSchema, imageId: ImageIdSchema, expected: CaseComparisonSchema.shape.expected,
    units: z.array(z.object({
      unitId: z.string().max(64), matched: z.boolean(), evidenceId: z.string().regex(/^E[0-9]{4}$/).nullable(),
    })).min(3).max(9),
  }),
});

const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

async function fixedImageRecipe(reportDirectory: string, run: RunResult, caseFile: string) {
  const rawCase = await readArtifact(resolve(caseFile), 65536);
  const replayPlan = makeCaseComparePlan(JSON.parse(asText(rawCase)));
  const recipe = replayPlan.caseInput;
  const rawBatch = await readArtifact(join(dirname(reportDirectory), "batch.json"), MAX_REPORT_FILE_BYTES);
  const batch = CaseBatchSchema.parse(JSON.parse(asText(rawBatch)));
  const unitId = basename(reportDirectory);
  const unit = batch.unitReports.find(row => row.unitId === unitId);
  const observed = batch.reproduction.units.find(row => row.unitId === unitId);
  const repetitions = batch.unitReports.length / INSPECTOR_BASELINES.length;
  const capturePlan = makeCaseComparePlan({ ...recipe, repetitions });
  // A standalone capture hashes its exact input bytes. Formal captures hash the validated case object.
  const matchesCapture = batch.planDigest === sha256(JSON.stringify(capturePlan.caseInput))
    || (repetitions === recipe.repetitions && batch.planDigest === sha256(rawCase));
  const capturedSlots = batch.unitReports.map(({ sessionId: _session, ...slot }) => slot);
  const matched = caseEvidence(recipe.expected, run);
  if (recipe.repetitions > repetitions || !matchesCapture || batch.planDigest !== batch.reproduction.caseSha256
    || batch.reproduction.caseId !== recipe.caseId || batch.reproduction.imageId !== recipe.imageId
    || batch.sourceDigest !== recipe.sourceDigest || !same(batch.reproduction.expected, recipe.expected)
    || !same(capturedSlots, capturePlan.schedule) || !same(batch.reproduction.units.map(row => row.unitId), capturedSlots.map(row => row.unitId))
    || new Set(batch.unitReports.map(row => row.sessionId)).size !== capturedSlots.length
    || unit?.baselineId !== "B2" || unit.sessionId !== run.sessionId || run.isolation !== "container_candidate"
    || run.runtime?.platform !== "linux" || run.runtime.architecture !== "x64"
    || !observed || observed.matched !== (matched !== undefined) || observed.evidenceId !== (matched?.id ?? null)) {
    throw new InputError("The supplied case does not match this report and its captured comparison batch.");
  }

  const caseJson = json(recipe);
  const caseSha256 = sha256(caseJson);
  const { runUnits, rpcRequests, toolCalls } = replayPlan.batchCaps;
  const replay = {
    kind: "fixed_image_case",
    caseSha256,
    imageId: recipe.imageId,
    sourceDigest: recipe.sourceDigest,
    capture: { unitId, caseSha256: batch.planDigest, repetitions, matched: observed.matched, evidenceId: observed.evidenceId },
    limits: { serialUnits: runUnits, maxRpcRequests: rpcRequests, maxToolCalls: toolCalls, maxWallTimeMs: replayPlan.maxBatchWallTimeMs },
  };
  const lines = [
    "# Re-run the captured MCP case", "",
    "Read the [diagnosis](report.md) and find its evidence IDs in [events.redacted.jsonl](events.redacted.jsonl).",
    "Use [checksums.json](checksums.json) to check file integrity before reviewing or sharing the package.", "",
    "## Fixed case", "",
    "The [case recipe](case.json) includes the reviewed target parameters and expected result.",
    "Expected result `" + JSON.stringify(recipe.expected) + "`.",
    "The captured unit was `" + unitId + "`.",
    ...(observed.evidenceId ? ["The expected result matched evidence `" + observed.evidenceId + "`."] : ["The captured unit did not meet the expected result."]),
    "", "## Prerequisites", "",
    "- A Linux amd64 Docker daemon with image `" + recipe.imageId + "` already available.",
    "- A compiled AgentRepro checkout with source fingerprint `" + recipe.sourceDigest + "`.",
    "- Absolute paths to the package, Docker executable and socket, and a fresh report directory.", "",
    "Obtain the image and matching checkout from the capture owner. Review the case, including its arguments, before sharing or authorizing execution.",
    "Review the replay budget of " + runUnits + " serial units, up to " + rpcRequests + " RPC requests and " + toolCalls + " tool calls.", "",
    "```sh",
    "node /absolute/agentrepro/dist/src/cli/main.js lab compare \\",
    "  --case /absolute/bundle/case.json --approve-plan " + caseSha256 + " --yes \\",
    "  --docker /absolute/docker --socket /absolute/docker.sock --out /absolute/new-report",
    "```", "",
    "Check `batch.json` for `reproduction.status` and the per-unit evidence IDs.", "",
  ];
  return { caseJson, replay, readme: lines.join("\n") };
}

export async function exportPublicReport(directory: string, destination: string, caseFile?: string): Promise<{ path: string; includesCase: boolean }> {
  const source = resolve(directory);
  const saved = await readEvidence(source);
  if (saved.completeRecipe) throw new InputError("Use the original AgentRepro evidence report for public export.");
  const { run, files } = prepareBundle(saved.run);
  if (caseFile === undefined) return { path: await writeBundleFiles(destination, files), includesCase: false };

  let recipe;
  try {
    recipe = await fixedImageRecipe(source, run, caseFile);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Fixed-image export requires a valid case and its completed comparison batch.");
  }
  const manifest = JSON.parse(files["manifest.json"]!);
  const redaction = JSON.parse(files["redaction-summary.json"]!);
  const exported = sealBundle({
    ...files,
    "manifest.json": json({ ...manifest, completeRecipe: true, replay: recipe.replay }),
    "redaction-summary.json": json({ ...redaction, caseSource: "explicit_reviewed_fixed_image", reviewCaseArguments: true }),
    "README.md": recipe.readme,
    "case.json": recipe.caseJson,
  });
  return { path: await writeBundleFiles(destination, exported), includesCase: true };
}
