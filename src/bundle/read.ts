import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v4";
import { diagnose } from "../diagnosis/rules.js";
import { DigestSchema, same, sha256 } from "../lab/plan.js";
import { InputError, type RunResult } from "../model.js";
import { checkEvidenceReferences, PublicRunSchema, validatePublicRun } from "./public.js";
import { EVIDENCE_FILES, MAX_REPORT_BYTES, MAX_REPORT_FILE_BYTES } from "./write.js";

const ChecksumSchema = z.strictObject(Object.fromEntries(EVIDENCE_FILES.map(name => [name, DigestSchema])))
  .extend({ "case.json": DigestSchema.optional() });
const EnvironmentSchema = PublicRunSchema.shape.runtime.unwrap().extend({
  configurationFidelity: PublicRunSchema.shape.configurationFidelity,
});
const RecipeSchema = z.object({ kind: z.literal("fixed_image_case"), caseSha256: DigestSchema });

export const asText = (bytes: Buffer): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

export async function readArtifact(path: string, limit: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new InputError("Report inputs must be bounded regular files.");
    const buffer = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw new InputError("A report input changed during reading.");
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function readEvidence(directory: string): Promise<{ run: RunResult; completeRecipe: boolean }> {
  try {
    if (!(await lstat(directory)).isDirectory()) throw new InputError("Provide an AgentRepro report directory.");
    const checksumFile = await readArtifact(join(directory, "checksums.json"), 8192);
    const hashes = ChecksumSchema.parse(JSON.parse(asText(checksumFile)));
    const hasCase = hashes["case.json"] !== undefined;
    const names = hasCase ? [...EVIDENCE_FILES, "case.json" as const] : EVIDENCE_FILES;
    const files = new Map<string, Buffer>();
    let totalBytes = checksumFile.length;
    for (const name of names) {
      const content = await readArtifact(join(directory, name), MAX_REPORT_FILE_BYTES);
      totalBytes += content.length;
      if (totalBytes > MAX_REPORT_BYTES) throw new InputError("Source report size limit exceeded.");
      if (sha256(content) !== hashes[name]) throw new InputError("Source report checksum mismatch.");
      files.set(name, content);
    }
    const { format, completeRecipe, replay, ...manifest } = JSON.parse(asText(files.get("manifest.json")!));
    if (format !== "agentrepro-evidence" || completeRecipe !== hasCase
      || (hasCase ? RecipeSchema.parse(replay).caseSha256 !== hashes["case.json"] : replay !== undefined)) {
      throw new InputError("The saved report manifest and its file list do not match.");
    }
    const lines = asText(files.get("events.redacted.jsonl")!).trimEnd();
    const events = lines ? lines.split("\n", 2049).map(line => JSON.parse(line)) : [];
    const run = validatePublicRun({ ...manifest, events, findings: [] });
    const { configurationFidelity, ...runtime } = EnvironmentSchema.parse(JSON.parse(asText(files.get("environment.redacted.json")!)));
    if (configurationFidelity !== run.configurationFidelity || (run.runtime && !same(run.runtime, runtime))) {
      throw new InputError("Source report environment is inconsistent.");
    }
    if (run.budget && (run.budget.used.toolCalls || run.budget.toolCallsWritten || run.budget.limits.maxToolCalls)) {
      throw new InputError("The report must cover startup and discovery with zero tool calls.");
    }
    const result = { ...run, runtime, findings: diagnose(run.events) };
    checkEvidenceReferences(result);
    return { run: result, completeRecipe: hasCase };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Cannot read a valid AgentRepro report. Use the directory containing manifest.json and checksums.json.");
  }
}
