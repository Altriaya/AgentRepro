import type { ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { UnitBudget } from "../policy/budget.js";

export async function stopProcessGroup(child: ChildProcess | undefined, budget: UnitBudget): Promise<boolean> {
  const pid = child?.pid;
  if (!child || !pid) return true;
  child.stdin?.end();
  let clean = true;
  const alive = (): boolean => {
    try { process.kill(-pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  };
  const signal = (kind: NodeJS.Signals): void => {
    try { process.kill(-pid, kind); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") clean = false; }
  };
  const wait = async (ms: number): Promise<void> => {
    const deadline = performance.now() + Math.min(ms, budget.remainingCleanupMs);
    while (alive() && performance.now() < deadline && budget.remainingCleanupMs > 0) {
      await delay(Math.min(15, budget.remainingCleanupMs));
    }
  };
  signal("SIGTERM");
  await wait(350);
  if (alive()) { signal("SIGKILL"); await wait(1000); }
  if (alive()) clean = false;
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  return clean;
}
