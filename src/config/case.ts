import { z } from "zod/v4";
import { InputError, MAX_TARGET_ARGUMENTS, PROTOCOL_VERSION } from "../model.js";

const text = z.string().min(1).max(8192).regex(/^[^\0]+$/);
export const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

export const CaseSchema = z.strictObject({
  schemaVersion: z.literal("1"),
  transport: z.literal("stdio"),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  target: z.strictObject({
    command: text,
    args: z.array(z.string().max(8192).regex(/^[^\0]*$/)).max(MAX_TARGET_ARGUMENTS).default([]),
    cwd: text.optional(),
    env: z.record(envName, z.strictObject({ fromEnv: envName })).default({}),
  }),
  limits: z.strictObject({
    maxWallTimeMs: z.number().int().min(100).max(30000).default(5000),
    maxOutputBytes: z.number().int().min(1024).max(4194304).default(1048576),
  }).default({ maxWallTimeMs: 5000, maxOutputBytes: 1048576 }),
});

export type ReproCase = z.infer<typeof CaseSchema>;

const caseFieldHelp: Readonly<Record<string, string>> = {
  schemaVersion: "Set schemaVersion to \"1\".",
  transport: "Set transport to \"stdio\" for a local MCP process.",
  protocolVersion: "Set protocolVersion to 2025-11-25 for this checker.",
  target: "Provide a target object with a command that starts the MCP server.",
  "target.command": "Set target.command to the executable that starts the MCP server.",
  "target.args": "Set target.args to an array of strings passed to the executable.",
  "target.cwd": "Set target.cwd to the directory where the executable should run.",
  "target.env": "Use a fromEnv reference for each target.env entry and supply those variables in the shell.",
  "limits.maxWallTimeMs": "Set limits.maxWallTimeMs to a whole number between 100 and 30000.",
  "limits.maxOutputBytes": "Set limits.maxOutputBytes to a whole number between 1024 and 4194304.",
};

export function parseCase(value: unknown): ReproCase {
  const parsed = CaseSchema.safeParse(value);
  // Zod errors may contain user input. Do not print or persist them.
  if (!parsed.success) {
    const path = parsed.error.issues[0]?.path.slice(0, 2).map(String).join(".") ?? "";
    const hint = Object.hasOwn(caseFieldHelp, path) ? caseFieldHelp[path] : undefined;
    throw new InputError("Invalid case configuration. " + (hint ?? "Compare the file with examples/healthy.case.json."));
  }
  return parsed.data;
}

export async function readCase(path: string): Promise<ReproCase> {
  try {
    // Bounded read, including for a file that changes after opening.
    const { open } = await import("node:fs/promises");
    const handle = await open(path, "r");
    try {
      if (!(await handle.stat()).isFile()) throw new Error("Not a file");
      const buffer = Buffer.alloc(65537);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > 65536) throw new Error("Too large");
      return parseCase(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total))));
    } finally { await handle.close(); }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("Cannot read case: expected a UTF-8 JSON file of at most 64 KiB.");
  }
}
