import { diagnose } from "../diagnosis/rules.js";
import type { RunResult } from "../model.js";
import type { ExecutionGrant } from "../policy/plan.js";
import { observeAuthorized, type ObservationOptions } from "./observe.js";

export async function runAuthorized(grant: ExecutionGrant, options: ObservationOptions = {}): Promise<RunResult> {
  const observation = await observeAuthorized(grant, options);
  const findings = diagnose(observation.events);
  const cancelled = observation.events.some(event => event.type === "cancelled");
  const established = observation.events.some(event => event.type === "protocol_established");
  const outcome = cancelled ? "cancelled" : findings.some(finding => finding.verdict === "confirmed") ? "failed"
    : findings.length || !established ? "inconclusive" : "healthy";
  return { ...observation, outcome, findings };
}
