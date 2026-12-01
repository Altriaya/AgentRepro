import { createHash } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { diagnose } from "../diagnosis/rules.js";
import { InputError, type RunResult } from "../model.js";
import { renderReport } from "../reporting/markdown.js";
import { checkEvidenceReferences, validatePublicRun } from "./public.js";
import type { UnitBudget } from "../policy/budget.js";

const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
export const EVIDENCE_FILES = ["manifest.json", "report.md", "findings.json", "events.redacted.jsonl",
  "environment.redacted.json", "redaction-summary.json", "README.md"] as const;
export const MAX_REPORT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_REPORT_BYTES = 4 * 1024 * 1024;

export function sealBundle(files: Record<string, string>): Record<string, string> {
  const { "checksums.json": _previous, ...contents } = files;
  const hashes = Object.entries(contents).map(([name, content]) => [name, createHash("sha256").update(content).digest("hex")]);
  return { ...contents, "checksums.json": json(Object.fromEntries(hashes)) };
}

const bundleBytes = (files: Record<string, string>): number =>
  Object.values(files).reduce((sum, value) => sum + Buffer.byteLength(value), 0);

function checkSize(files: Record<string, string>): number {
  const bytes = bundleBytes(files);
  if (bytes > MAX_REPORT_BYTES || Object.values(files).some(content => Buffer.byteLength(content) > MAX_REPORT_FILE_BYTES)) {
    throw new InputError("Public report size limit exceeded. No report was written.");
  }
  return bytes;
}

/** Pure rendering and accounting; no target process or filesystem access. */
export function prepareBundle(input: RunResult, budget?: UnitBudget): { run: RunResult; files: Record<string, string>; totalBytes: number } {
  let run: RunResult;
  try {
    // Recompute findings from validated evidence, rather than export supplied prose.
    const validated = validatePublicRun(input);
    run = { ...validated, findings: diagnose(validated.events) };
  } catch { throw new InputError("Public evidence validation failed. No report was written."); }
  checkEvidenceReferences(run);
  const render = (): Record<string, string> => {
    const { events, findings, ...manifest } = run;
    const files: Record<string, string> = {
    "manifest.json": json({ ...manifest, format: "agentrepro-evidence", completeRecipe: false }),
    "report.md": renderReport(run),
    "findings.json": json(findings),
    "events.redacted.jsonl": events.map(event => JSON.stringify(event) + "\n").join(""),
    "environment.redacted.json": json({
      ...(run.runtime ?? { platform: process.platform === "darwin" || process.platform === "linux" ? process.platform : "other",
        architecture: process.arch === "arm64" || process.arch === "x64" ? process.arch : "other", nodeMajor: Number(process.versions.node.split(".")[0]) }),
      configurationFidelity: run.configurationFidelity,
    }),
    "redaction-summary.json": json({
      strategy: "metadata_allowlist", rawLogsPersisted: false,
      notPersisted: ["environment values", "command and arguments", "local paths", "server text", "raw request identifiers", "tool names and schemas", "message bodies", "user configuration files"],
      retained: ["event types", "local request aliases", "byte counts", "monotonic timestamps", "whitelisted error codes", "outcomes",
        ...(run.missingNodeEntrypointIndex !== undefined ? ["missing Node.js entry script argument position"] : []),
        ...(run.filesystemDirectories ? ["Filesystem directory argument positions, statuses, and count"] : [])],
      reviewRequiredBeforeSharing: true,
    }),
    "README.md": [
      "# Reviewing this evidence report", "",
      "Review every file before sharing. No upload is performed by AgentRepro.", "",
      "This is evidence from AgentRepro's own harness, not an observation of a Codex or Claude Code session.", "",
      "To rerun locally, review the original case, restore its executable, arguments, working directory and environment references, then run:", "",
      "```sh", "node dist/src/cli/main.js check --case /path/to/original-case.json", "```", "",
      "Startup needs fresh authorization. This slice does not contain a portable case recipe or implement replay; missing settings must be supplied locally.", "",
      "Checksums cover the other files in this directory and detect changes only. They are not proof of authenticity.", "",
    ].join("\n"),
    };
    return sealBundle(files);
  };
  // The manifest includes its own artifact count. Find the small integer fixed point
  // before charging or writing; failed writes still consume this attempt's bytes.
  let files = render();
  if (budget) {
    const before = budget.snapshot();
    for (let attempt = 0; attempt < 8; attempt++) {
      const bytes = bundleBytes(files);
      run = { ...run, budget: { ...before, used: { ...before.used, artifactsBytes: before.used.artifactsBytes + bytes } } };
      const next = render();
      files = next;
      if (bundleBytes(next) === bytes) break;
      if (attempt === 7) throw new InputError("Cannot finalize artifact accounting.");
    }
  }
  const totalBytes = checkSize(files);
  budget?.recordArtifacts(totalBytes);
  return { run, files, totalBytes };
}

/** Writes a new directory containing a fixed whitelist; never copies target files. */
export async function writeBundle(directory: string, input: RunResult, budget?: UnitBudget): Promise<string> {
  return writeBundleFiles(directory, prepareBundle(input, budget).files);
}

export async function writeBundleFiles(directory: string, files: Record<string, string>): Promise<string> {
  const allowed = new Set<string>([...EVIDENCE_FILES, "checksums.json", "case.json"]);
  if (Object.keys(files).some(name => !allowed.has(name))
    || !Object.hasOwn(files, "checksums.json") || EVIDENCE_FILES.some(name => !Object.hasOwn(files, name))) {
    throw new InputError("Invalid public report file set.");
  }
  checkSize(files);
  try {
    const requested = resolve(directory);
    // The parent must exist; resolving it avoids following a final output symlink.
    if ((await lstat(dirname(requested))).isSymbolicLink()) throw new Error("Symlink parent");
    const parent = await realpath(dirname(requested));
    const destination = join(parent, basename(requested));
    await mkdir(destination, { mode: 0o700 }); // Exclusive: existing directories and symlinks are refused.
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(destination, name), content, { flag: "wx", mode: 0o600 });
    }
    return destination;
  } catch {
    throw new InputError("Cannot write report. Use a new output directory under an existing non-symlink parent. Partial files, if any, are left for local review.");
  }
}
