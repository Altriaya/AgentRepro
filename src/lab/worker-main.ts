import { once } from "node:events";
import { LAB_NODE } from "./plan.js";
import { runFixtureBatch } from "./worker.js";
import { SELF_CHECK_WORKER_OUTPUT_BYTES } from "./self-check-plan.js";
import { runSelfCheck } from "./self-check-worker.js";
import { verifyInspectorArtifacts } from "./inspector.js";
import { decodeCaseComparison } from "./case-plan.js";

// These checks catch invocation mistakes. Only the host's verified container
// settings provide isolation; an environment marker is not proof of isolation.
const [planDigest, sourceDigest, mode, casePayload] = process.argv.slice(2);
const selfCheck = mode === "self-check" && process.argv.length === 5;
const compare = mode === "compare" && process.argv.length === 5;
const inspector = mode === "compare-inspector" && process.argv.length === 5;
const externalCase = mode === "compare-case" && process.argv.length === 6 && casePayload !== undefined;
if (process.env.AGENTREPRO_LAB_WORKER !== "1" || process.platform !== "linux" || process.arch !== "x64"
  || process.versions.node !== LAB_NODE || !/^[a-f0-9]{64}$/.test(planDigest ?? "") || !/^[a-f0-9]{64}$/.test(sourceDigest ?? "")
  || (process.argv.length !== 4 && !selfCheck && !compare && !inspector && !externalCase)) process.exitCode = 64;
else {
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  try {
    const emit = async (record: unknown): Promise<void> => {
      const text = JSON.stringify(record) + "\n";
      if (selfCheck && Buffer.byteLength(text) > SELF_CHECK_WORKER_OUTPUT_BYTES) throw new Error("Self-check record too large.");
      if (!process.stdout.write(text)) await once(process.stdout, "drain");
    };
    if (selfCheck) await emit(await runSelfCheck(planDigest!, sourceDigest!, controller.signal));
    else {
      const caseInput = externalCase ? decodeCaseComparison(casePayload) : undefined;
      if (caseInput && caseInput.sourceDigest !== sourceDigest) throw new Error("Case source mismatch.");
      if (inspector || externalCase) await verifyInspectorArtifacts();
      const batchMode = externalCase ? "compare-case" : inspector ? "compare-inspector" : compare ? "compare" : "smoke";
      await runFixtureBatch(batchMode, planDigest!, sourceDigest!, emit, controller.signal, caseInput);
    }
  } catch { process.stderr.write("AgentRepro lab worker stopped; raw details omitted.\n"); process.exitCode = 2; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
