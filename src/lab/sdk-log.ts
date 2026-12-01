import { PublicRunSchema } from "../bundle/public.js";
import type { EvidenceEvent } from "../model.js";
import type { UnitBudget } from "../policy/budget.js";
import type { ExecutionGrant } from "../policy/plan.js";
import { observeAuthorized } from "../runner/observe.js";

export const SdkLogSchema = PublicRunSchema.omit({ outcome: true, findings: true }).required({ budget: true });

export function renderSdkLog(events: readonly EvidenceEvent[]): string {
  return events.map(event => JSON.stringify(event) + "\n").join("");
}

/** B0 uses the common official SDK session and records its allowlisted observations. */
export async function runSdkLog(grant: ExecutionGrant, budget: UnitBudget, signal: AbortSignal, cleanTemporaryDirectory: () => Promise<void>) {
  const observation = SdkLogSchema.parse(await observeAuthorized(grant, { budget, signal, isolation: "container_candidate", cleanTemporaryDirectory }));
  const artifactBytes = Buffer.byteLength(renderSdkLog(observation.events));
  budget.recordArtifacts(artifactBytes);
  return { run: { ...observation, budget: budget.snapshot() }, artifactBytes };
}
