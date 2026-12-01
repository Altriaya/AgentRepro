import { InputError } from "../model.js";
import { assertLabApproval, LAB_RESOURCES, same, validateLabPlan, type LabPlan } from "../lab/plan.js";
import { COMPARE_PLAN_SCHEMA, INSPECTOR_COMPARE_PLAN_SCHEMA, validateComparisonPlan, type ComparePlan, type InspectorComparePlan } from "../lab/compare-plan.js";
import { CASE_COMPARE_SCHEMA, encodeCaseComparison, makeCaseComparePlan, type CaseComparePlan } from "../lab/case-plan.js";
import { SELF_CHECK_SCHEMA, validateSelfCheckPlan, type SelfCheckPlan } from "../lab/self-check-plan.js";

declare const isolationBrand: unique symbol;
export interface IsolationGrant { readonly [isolationBrand]: true }
export type IsolationPlan = LabPlan | SelfCheckPlan | ComparePlan | InspectorComparePlan | CaseComparePlan;
interface ApprovedIsolation { plan: IsolationPlan; digest: string }
const grants = new WeakMap<IsolationGrant, ApprovedIsolation>();

export function authorizeIsolation(plan: IsolationPlan, digest: string, approval: string | undefined, yes: boolean): IsolationGrant {
  const validated = plan.schemaVersion === CASE_COMPARE_SCHEMA ? makeCaseComparePlan(plan.caseInput)
    : plan.schemaVersion === SELF_CHECK_SCHEMA ? validateSelfCheckPlan(plan)
    : plan.schemaVersion === COMPARE_PLAN_SCHEMA || plan.schemaVersion === INSPECTOR_COMPARE_PLAN_SCHEMA
      ? validateComparisonPlan(plan) : validateLabPlan(plan);
  if (validated.schemaVersion === CASE_COMPARE_SCHEMA) {
    if (!same(validated, plan)) throw new InputError("The case comparison uses fixed limits and schedule.");
    // A shareable case has no authorization field. Approve its exact bytes on each invocation.
    assertLabApproval({ imageId: validated.imageId, executionAuthorized: yes }, digest, approval, yes, true);
  } else {
    const ready = validated.schemaVersion === SELF_CHECK_SCHEMA || Object.values(validated.readiness).every(value => value);
    assertLabApproval(validated, digest, approval, yes, ready);
  }
  const grant = Object.freeze({}) as IsolationGrant;
  grants.set(grant, { plan: structuredClone(validated), digest });
  return grant;
}
export function consumeIsolation(grant: IsolationGrant): ApprovedIsolation {
  const approved = grants.get(grant);
  if (!approved) throw new InputError("Isolated execution authorization is missing or already consumed.");
  grants.delete(grant);
  return approved;
}
export function workerArgs(digest: string, sourceDigest: string, selfCheck = false): string[] {
  const args = ["/app/dist/src/lab/worker-main.js", digest, sourceDigest];
  if (selfCheck) args.push("self-check");
  return args;
}
function plannedWorkerArgs(plan: IsolationPlan, digest: string): string[] {
  const args = workerArgs(digest, plan.sourceDigest, plan.schemaVersion === SELF_CHECK_SCHEMA);
  if (plan.schemaVersion === COMPARE_PLAN_SCHEMA) args.push("compare");
  if (plan.schemaVersion === INSPECTOR_COMPARE_PLAN_SCHEMA) args.push("compare-inspector");
  if (plan.schemaVersion === CASE_COMPARE_SCHEMA) args.push("compare-case", encodeCaseComparison(plan.caseInput));
  return args;
}
export function containerCreateArgs(plan: IsolationPlan, digest: string, nonce: string): string[] {
  if (!plan.imageId || !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9-]{36}$/.test(nonce)) throw new InputError("Invalid container identity.");
  return ["container", "create", "--name", `agentrepro-${nonce}`, "--label", `org.agentrepro.run=${nonce}`,
    "--pull=never", "--platform=linux/amd64", "--read-only", "--network=none", "--user", LAB_RESOURCES.user,
    "--cpus=1", `--memory=${LAB_RESOURCES.memoryBytes}`, `--memory-swap=${LAB_RESOURCES.memoryBytes}`,
    `--pids-limit=${LAB_RESOURCES.maxPids}`, "--cap-drop=ALL", "--security-opt=no-new-privileges:true",
    "--cgroupns=private", "--ipc=private", "--init", "--restart=no", "--no-healthcheck", "--log-driver=none",
    `--shm-size=${LAB_RESOURCES.sharedMemoryBytes}`,
    "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=${LAB_RESOURCES.tmpfsBytes},mode=1777`,
    "--workdir=/app", "--env", "AGENTREPRO_LAB_WORKER=1", "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp",
    "--entrypoint=/usr/local/bin/node", plan.imageId, ...plannedWorkerArgs(plan, digest)];
}
type RecordValue = Record<string, unknown>;
const obj = (value: unknown): RecordValue => value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
const empty = (value: unknown): boolean => value === null || value === undefined || (Array.isArray(value) ? value.length === 0 : Object.keys(obj(value)).length === 0);
const check = (ok: boolean): void => { if (!ok) throw new InputError("Container preflight did not establish the required isolation. No worker will be started."); };
export function inspectedObject(raw: string): RecordValue {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw new InputError("Invalid container inspection response; raw details omitted."); }
  if (!Array.isArray(input) || input.length !== 1 || !input[0] || typeof input[0] !== "object") throw new InputError("Expected one inspected object.");
  return obj(input[0]);
}
export function verifyDaemon(raw: string): "1" | "2" {
  let info: RecordValue;
  try { info = obj(JSON.parse(raw)); } catch { throw new InputError("Cannot validate Docker resource support."); }
  const cgroupVersion = String(info.CgroupVersion);
  check(info.OSType === "linux" && ["x86_64", "amd64"].includes(String(info.Architecture))
    && info.MemoryLimit === true && info.SwapLimit === true && info.PidsLimit === true
    && info.CpuCfsQuota === true && info.CpuCfsPeriod === true && ["1", "2"].includes(cgroupVersion));
  return cgroupVersion as "1" | "2";
}
export function verifyImage(raw: string, plan: IsolationPlan): void {
  const image = inspectedObject(raw), config = obj(image.Config);
  const labels = obj(config.Labels);
  check(image.Id === plan.imageId && image.Os === "linux" && image.Architecture === "amd64"
    && labels["org.agentrepro.source-sha256"] === plan.sourceDigest && empty(config.Volumes));
  if (plan.schemaVersion === INSPECTOR_COMPARE_PLAN_SCHEMA || plan.schemaVersion === CASE_COMPARE_SCHEMA) {
    check(labels["org.agentrepro.inspector-version"] === plan.inspector.version
      && labels["org.agentrepro.inspector-lock-sha256"] === plan.inspector.dependencyLockSha256);
  }
  if (plan.schemaVersion === CASE_COMPARE_SCHEMA) {
    check(labels["org.agentrepro.case-entry-sha256"] === plan.caseInput.target.sha256);
  }
  const allowed = new Set(["PATH", "NODE_VERSION", "YARN_VERSION", "HOME", "TMPDIR", "NODE_ENV"]);
  check(Array.isArray(config.Env) && config.Env.every(value => typeof value === "string" && allowed.has(value.split("=", 1)[0]!)));
}
export function ownsContainer(info: RecordValue, nonce: string): boolean {
  return info.Name === `/agentrepro-${nonce}` && obj(obj(info.Config).Labels)["org.agentrepro.run"] === nonce;
}
export function verifyContainer(raw: string, plan: IsolationPlan, digest: string, nonce: string): string {
  const info = inspectedObject(raw), config = obj(info.Config), host = obj(info.HostConfig);
  check(ownsContainer(info, nonce) && info.Image === plan.imageId && obj(info.State).Status === "created"
    && typeof info.Id === "string" && /^[a-f0-9]{64}$/.test(info.Id));
  check(config.User === LAB_RESOURCES.user && config.WorkingDir === "/app" && config.Tty === false
    && same(config.Entrypoint, ["/usr/local/bin/node"])
    && same(config.Cmd, plannedWorkerArgs(plan, digest))
    && same(obj(config.Healthcheck).Test, ["NONE"]) && empty(config.Volumes));
  const allowedEnvironment = new Set(["PATH", "NODE_VERSION", "YARN_VERSION", "HOME", "TMPDIR", "NODE_ENV", "AGENTREPRO_LAB_WORKER"]);
  check(Array.isArray(config.Env) && config.Env.every(value => typeof value === "string" && allowedEnvironment.has(value.split("=", 1)[0]!))
    && config.Env.includes("AGENTREPRO_LAB_WORKER=1") && config.Env.includes("HOME=/tmp") && config.Env.includes("TMPDIR=/tmp"));
  check(host.ReadonlyRootfs === true && host.NetworkMode === "none" && host.Privileged === false && host.Init === true
    && host.Memory === LAB_RESOURCES.memoryBytes && host.MemorySwap === LAB_RESOURCES.memoryBytes
    && host.NanoCpus === 1000000000 && host.PidsLimit === LAB_RESOURCES.maxPids
    && host.ShmSize === LAB_RESOURCES.sharedMemoryBytes && host.CgroupnsMode === "private"
    && host.IpcMode === "private" && !host.PidMode && !host.UTSMode
    && obj(host.RestartPolicy).Name === "no" && obj(host.LogConfig).Type === "none"
    && host.PublishAllPorts === false && empty(host.PortBindings) && empty(host.Binds) && empty(host.Mounts)
    && empty(host.VolumesFrom) && empty(host.Devices) && empty(host.DeviceRequests) && empty(host.CapAdd)
    && same(host.CapDrop, ["ALL"]) && same(host.SecurityOpt, ["no-new-privileges:true"]));
  check(same(host.Tmpfs, { "/tmp": `rw,noexec,nosuid,nodev,size=${LAB_RESOURCES.tmpfsBytes},mode=1777` })
    && (Array.isArray(info.Mounts) && info.Mounts.every(mount => obj(mount).Type === "tmpfs" && obj(mount).Destination === "/tmp")));
  return info.Id as string;
}
