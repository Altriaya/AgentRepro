import { lstat, mkdtemp, open, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { posix } from "node:path";
import { z } from "zod/v4";
import { LAB_RESOURCES } from "./plan.js";
import { SELF_CHECK_KERNEL_FILES, SELF_CHECK_KERNEL_FILE_BYTES } from "./self-check-plan.js";

const observedCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();
export const RuntimeEvidenceSchema = z.strictObject({
  kernelReadAttempts: z.number().int().nonnegative().max(SELF_CHECK_KERNEL_FILES),
  kernelReadLimitHit: z.boolean(),
  uid: observedCount,
  gid: observedCount,
  capabilitiesDropped: z.boolean().nullable(),
  noNewPrivileges: z.boolean().nullable(),
  network: z.enum(["loopback_only", "other", "unavailable"]),
  dockerSocketAbsent: z.boolean().nullable(),
  rootMountReadOnly: z.boolean().nullable(),
  appWriteOpen: z.enum(["read_only_error", "opened", "other_error"]),
  tmpfsBytes: observedCount,
  sharedMemoryBytes: observedCount,
  tmpfsMountRestricted: z.boolean().nullable(),
  tmpfsWriteAndCleanup: z.boolean().nullable(),
  cgroup: z.strictObject({
    version: z.enum(["1", "2"]).nullable(),
    cpuQuotaUs: observedCount,
    cpuPeriodUs: observedCount,
    memoryLimitBytes: observedCount,
    memoryAndSwapLimitBytes: observedCount,
    swapLimitBytes: observedCount,
    pidsLimit: observedCount,
  }),
});
export type RuntimeEvidence = z.infer<typeof RuntimeEvidenceSchema>;

export function runtimeChecks(evidence: RuntimeEvidence) {
  const { cgroup } = evidence;
  return {
    kernelReadBudget: !evidence.kernelReadLimitHit,
    unprivileged: `${evidence.uid}:${evidence.gid}` === LAB_RESOURCES.user
      && evidence.capabilitiesDropped === true && evidence.noNewPrivileges === true,
    network: evidence.network === "loopback_only",
    socketAbsent: evidence.dockerSocketAbsent === true,
    readOnlyRoot: evidence.rootMountReadOnly === true && evidence.appWriteOpen === "read_only_error",
    temporaryStorage: evidence.tmpfsBytes === LAB_RESOURCES.tmpfsBytes && evidence.sharedMemoryBytes === LAB_RESOURCES.sharedMemoryBytes
      && evidence.tmpfsMountRestricted === true && evidence.tmpfsWriteAndCleanup === true,
    cpu: cgroup.version !== null && cgroup.cpuPeriodUs !== null && cgroup.cpuPeriodUs > 0
      && cgroup.cpuQuotaUs === cgroup.cpuPeriodUs * LAB_RESOURCES.cpus,
    memoryAndSwap: cgroup.memoryLimitBytes === LAB_RESOURCES.memoryBytes
      && (cgroup.version === "1" ? cgroup.memoryAndSwapLimitBytes === LAB_RESOURCES.memoryBytes
        : cgroup.version === "2" && cgroup.swapLimitBytes === 0),
    pids: cgroup.version !== null && cgroup.pidsLimit === LAB_RESOURCES.maxPids,
  };
}

async function readKernelFile(path: string): Promise<string | null> {
  try {
    const fd = await open(path, "r");
    try {
      const buffer = Buffer.alloc(SELF_CHECK_KERNEL_FILE_BYTES + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, null);
        if (bytesRead === 0) return buffer.toString("utf8", 0, offset).trim();
        offset += bytesRead;
      }
      return null;
    } finally { await fd.close(); }
  } catch { return null; }
}

interface Mount {
  root: string;
  point: string;
  options: string[];
  type: string;
  superOptions: string[];
}
function mountsFrom(text: string | null): Mount[] {
  return (text ?? "").split("\n").flatMap(line => {
    const [mount, filesystem] = line.split(" - ");
    const [, , , root, point, options] = mount?.split(" ") ?? [];
    const [type, , superOptions] = filesystem?.split(" ") ?? [];
    if (!root || !point || !options || !type || !superOptions) return [];
    return [{ root, point, options: options.split(","), type, superOptions: superOptions.split(",") }];
  });
}
function only<T>(values: T[]): T | undefined { return values.length === 1 ? values[0] : undefined; }

const kernelCount = (value: string | null): number | null => {
  if (!value || !/^\d+$/.test(value)) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : null;
};

async function readCgroupLimits(mounts: Mount[], memberships: string | null,
  read: typeof readKernelFile): Promise<RuntimeEvidence["cgroup"]> {
  const evidence: RuntimeEvidence["cgroup"] = {
    version: null, cpuQuotaUs: null, cpuPeriodUs: null, memoryLimitBytes: null,
    memoryAndSwapLimitBytes: null, swapLimitBytes: null, pidsLimit: null,
  };
  const groups = (memberships ?? "").split("\n").flatMap(line => {
    const match = /^\d+:([^:]*):(.+)$/.exec(line);
    return match ? [{ controllers: match[1]!.split(",").filter(Boolean), path: match[2]! }] : [];
  });
  const controllerNames = ["cpu", "memory", "pids"];
  const legacy = groups.some(group => group.controllers.some(controller => controllerNames.includes(controller)));

  async function directory(controller?: string): Promise<string | null> {
    const group = only(groups.filter(value => controller ? value.controllers.includes(controller) : value.controllers.length === 0));
    const mount = only(mounts.filter(value => (value.point === "/sys/fs/cgroup" || value.point.startsWith("/sys/fs/cgroup/"))
      && (controller ? value.type === "cgroup" && value.superOptions.includes(controller) : value.type === "cgroup2")));
    if (!group || !mount || ![group.path, mount.root, mount.point].every(value => value.startsWith("/")
      && posix.normalize(value) === value && !/\\/.test(value))) return null;
    const relative = posix.relative(mount.root, group.path);
    // A private cgroup namespace can report the worker at its root. In either
    // layout require cgroup.procs to confirm this is the worker's own group.
    if (group.path !== "/" && (relative === ".." || relative.startsWith("../"))) return null;
    const path = group.path === "/" ? mount.point : posix.join(mount.point, relative);
    const members = await read(posix.join(path, "cgroup.procs"));
    return members?.split(/\s+/).includes(String(process.pid)) ? path : null;
  }
  const readLimit = async (dir: string | null, file: string): Promise<number | null> =>
    dir === null ? null : kernelCount(await read(posix.join(dir, file)));

  if (legacy) {
    const [cpu, memory, pids] = await Promise.all([directory("cpu"), directory("memory"), directory("pids")]);
    evidence.version = "1";
    [evidence.cpuQuotaUs, evidence.cpuPeriodUs, evidence.memoryLimitBytes, evidence.memoryAndSwapLimitBytes, evidence.pidsLimit] = await Promise.all([
      readLimit(cpu, "cpu.cfs_quota_us"), readLimit(cpu, "cpu.cfs_period_us"),
      readLimit(memory, "memory.limit_in_bytes"), readLimit(memory, "memory.memsw.limit_in_bytes"), readLimit(pids, "pids.max"),
    ]);
  } else {
    const dir = await directory();
    if (dir === null) return evidence;
    evidence.version = "2";
    const cpu = await read(posix.join(dir, "cpu.max"));
    const [quota, period] = cpu?.split(/\s+/) ?? [];
    evidence.cpuQuotaUs = kernelCount(quota ?? null);
    evidence.cpuPeriodUs = kernelCount(period ?? null);
    [evidence.memoryLimitBytes, evidence.swapLimitBytes, evidence.pidsLimit] = await Promise.all([
      readLimit(dir, "memory.max"), readLimit(dir, "memory.swap.max"), readLimit(dir, "pids.max"),
    ]);
  }
  return evidence;
}

async function writeOpenApp(): Promise<RuntimeEvidence["appWriteOpen"]> {
  try {
    // Request a writable handle to an existing file without changing its content.
    const fd = await open("/app/package.json", "r+");
    await fd.close();
    return "opened";
  } catch (error) { return (error as NodeJS.ErrnoException).code === "EROFS" ? "read_only_error" : "other_error"; }
}

async function socketAbsent(path: string): Promise<boolean | null> {
  try { await lstat(path); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? true : null; }
}

async function tmpfsSize(mount: Mount | undefined): Promise<number | null> {
  if (mount?.type !== "tmpfs") return null;
  try {
    const size = await statfs(mount.point, { bigint: true });
    // TMPFS_MAGIC from Linux uapi/linux/magic.h.
    return size.type === 0x01021994n ? kernelCount(String(size.blocks * size.bsize)) : null;
  } catch { return null; }
}

async function checkTempWrite(): Promise<boolean> {
  let directory: string | undefined;
  let matched = false;
  try {
    directory = await mkdtemp("/tmp/agentrepro-self-check-");
    const marker = posix.join(directory, "probe");
    const text = "agentrepro-tmpfs-write-check\n";
    await writeFile(marker, text, { flag: "wx", mode: 0o600 });
    matched = (await readFile(marker, "utf8")) === text;
  } catch { matched = false; }
  if (directory) {
    try { await rm(directory, { recursive: true }); } catch { return false; }
  }
  return matched;
}

export async function observeRuntime(): Promise<RuntimeEvidence> {
  let kernelReadAttempts = 0;
  let kernelReadLimitHit = false;
  const read = async (path: string): Promise<string | null> => {
    if (kernelReadAttempts >= SELF_CHECK_KERNEL_FILES) {
      kernelReadLimitHit = true;
      return null;
    }
    kernelReadAttempts++;
    return readKernelFile(path);
  };
  const [mountInfo, memberships, status, net] = await Promise.all([
    read("/proc/self/mountinfo"), read("/proc/self/cgroup"),
    read("/proc/self/status"), read("/proc/net/dev"),
  ]);
  const mounts = mountsFrom(mountInfo);
  const root = only(mounts.filter(mount => mount.point === "/"));
  const tmp = only(mounts.filter(mount => mount.point === "/tmp"));
  const shm = only(mounts.filter(mount => mount.point === "/dev/shm"));
  const tmpfsMountRestricted = tmp?.type === "tmpfs"
    ? ["rw", "noexec", "nosuid", "nodev"].every(flag => tmp.options.includes(flag)) : null;
  const caps = ["Inh", "Prm", "Eff", "Bnd", "Amb"].map(name => new RegExp(`^Cap${name}:\\s*([0-9a-f]+)$`, "m").exec(status ?? "")?.[1]);
  const noNewPrivileges = /^NoNewPrivs:\s*([01])$/m.exec(status ?? "")?.[1];
  const links = (net ?? "").split("\n").slice(2).map(line => /^\s*([^:]+):/.exec(line)?.[1]?.trim());
  const [cgroup, tmpfsBytes, sharedMemoryBytes, appWriteOpen, runSocket, varRunSocket] = await Promise.all([
    readCgroupLimits(mounts, memberships, read), tmpfsSize(tmp), tmpfsSize(shm), writeOpenApp(),
    socketAbsent("/run/docker.sock"), socketAbsent("/var/run/docker.sock"),
  ]);
  return {
    kernelReadAttempts,
    kernelReadLimitHit,
    uid: process.geteuid?.() ?? null,
    gid: process.getegid?.() ?? null,
    capabilitiesDropped: caps.every(value => value !== undefined) ? caps.every(value => /^0+$/.test(value ?? "")) : null,
    noNewPrivileges: noNewPrivileges === undefined ? null : noNewPrivileges === "1",
    network: links.length === 0 || links.includes(undefined) ? "unavailable"
      : links.length === 1 && links[0] === "lo" ? "loopback_only" : "other",
    dockerSocketAbsent: runSocket === null || varRunSocket === null ? null : runSocket && varRunSocket,
    rootMountReadOnly: root ? root.options.includes("ro") : null,
    appWriteOpen,
    tmpfsBytes,
    sharedMemoryBytes,
    tmpfsMountRestricted,
    tmpfsWriteAndCleanup: tmpfsMountRestricted && tmpfsBytes === LAB_RESOURCES.tmpfsBytes ? await checkTempWrite() : null,
    cgroup,
  };
}
