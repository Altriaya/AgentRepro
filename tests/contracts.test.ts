import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { parseCase } from "../src/config/case.js";
import { inspectCodexServer } from "../src/config/codex.js";
import { authorizePlan, consumeGrant, describePlan, preparePlan, type ExecutionGrant } from "../src/policy/plan.js";
import { runAuthorized } from "../src/runner/run.js";
import { root, testCase } from "./helpers.js";

test("strict cases reject shell launchers, inline credentials, unknown transports, and unsupported versions", () => {
  const valid = testCase("hang");
  for (const invalid of [
    { ...valid, transport: "http" }, { ...valid, protocolVersion: "2026-07-28" },
    { ...valid, target: { ...valid.target, shell: true } },
    { ...valid, target: { ...valid.target, env: { API_KEY: "inline-secret" } } },
    { ...valid, target: { ...valid.target, args: ["has\0null"] } },
    { ...valid, limits: { ...valid.limits, maxWallTimeMs: 30001 } },
  ]) assert.throws(() => parseCase(invalid));
});

test("static planning and missing authorization cannot start a target", async () => {
  const plan = await preparePlan(testCase("hang"), root, {});
  assert.equal(plan.maxToolCalls, 0);
  assert.equal(plan.maxProcessStarts, 1);
  await assert.rejects(runAuthorized({} as ExecutionGrant), /authorization/);
  assert.throws(() => consumeGrant({} as ExecutionGrant), /authorization/);
});

test("authorization is bound to an immutable plan and can only be consumed once", async () => {
  const input = testCase("hang");
  const plan = await preparePlan(input, root, {});
  input.target.args.push("mutated-after-plan");
  assert(!plan.args.includes("mutated-after-plan"));
  assert(Object.isFrozen(plan));
  assert(Object.isFrozen(plan.args));
  assert.throws(() => authorizePlan({ ...plan }, "explicit_cli_yes"));
  const grant = authorizePlan(plan, "explicit_cli_yes");
  assert.equal(consumeGrant(grant).executable, process.execPath);
  await assert.rejects(runAuthorized(grant), /already consumed/);
});

test("only PATH and explicitly referenced environment values enter a launch specification", async () => {
  const input = testCase("hang", { env: { API_KEY: { fromEnv: "LOCAL_KEY" } } });
  const environment = { PATH: "/usr/bin", LOCAL_KEY: "snapshot-secret", UNLISTED_SECRET: "excluded" };
  const plan = await preparePlan(input, root, environment);
  environment.LOCAL_KEY = "changed-after-plan";
  const spec = consumeGrant(authorizePlan(plan, "explicit_cli_yes"));
  assert.deepEqual(spec.env, { PATH: "/usr/bin", API_KEY: "snapshot-secret" });
  assert(!JSON.stringify(plan).includes("snapshot-secret"));
  spec.env.API_KEY = "mutation-of-consumed-spec";
  const second = consumeGrant(authorizePlan(plan, "explicit_cli_yes"));
  assert.equal(second.env.API_KEY, "snapshot-secret");
});

test("a Codex plan keeps inline values in its authorized launch and records their source without values", async () => {
  const environment = { PATH: "/usr/bin", TOKEN: "shell-canary", FORWARDED: "forwarded-canary", EXTRA: "excluded-canary" };
  const assessed = await inspectCodexServer({
    command: process.execPath,
    env: { TOKEN: "configured-canary", EMPTY: "" },
    env_vars: ["TOKEN", "FORWARDED", "MISSING"],
  }, "en", environment, root);
  assert.equal(assessed.status, "ready");
  assert.deepEqual(assessed.missingEnv, ["MISSING"]);
  assert.equal(assessed.plan.environmentSources.TOKEN, "selected Codex config.toml");
  assert.equal(assessed.plan.environmentSources.FORWARDED, "parent environment variable FORWARDED");
  assert.doesNotMatch(describePlan(assessed.plan), /-canary/);
  assert.doesNotMatch(JSON.stringify(assessed.plan), /-canary/);
  const spec = consumeGrant(authorizePlan(assessed.plan, "explicit_cli_yes"));
  assert.deepEqual(spec.env, { PATH: "/usr/bin", TOKEN: "configured-canary", FORWARDED: "forwarded-canary", EMPTY: "" });
  assert.equal(environment.TOKEN, "shell-canary");
});

test("missing credentials and working directories fail during static planning", async () => {
  await assert.rejects(preparePlan(testCase("hang", { env: { API_KEY: { fromEnv: "MISSING" } } }), root, {}), /Required environment variable MISSING is missing/);
  const input = testCase("hang");
  input.target.cwd = join(root, "directory-that-does-not-exist");
  await assert.rejects(preparePlan(input, root, {}), /Working directory/);
});
