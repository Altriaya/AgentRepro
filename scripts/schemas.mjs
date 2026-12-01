// Generates contracts from the same validators used at runtime. No target starts.
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod/v4";
import { CaseSchema } from "../dist/src/config/case.js";
import { PublicEventSchema, PublicRunSchema } from "../dist/src/bundle/public.js";
import { LabPlanSchema } from "../dist/src/lab/plan.js";
import { ComparePlanSchema, InspectorComparePlanSchema } from "../dist/src/lab/compare-plan.js";
import { CaseComparisonSchema } from "../dist/src/lab/case-plan.js";
import { FormalDiscoverySchema } from "../dist/src/lab/formal-plan.js";
import { SelfCheckPlanSchema } from "../dist/src/lab/self-check-plan.js";

await mkdir(new URL("../schemas/", import.meta.url), { recursive: true });
for (const [file, validator] of [["case", CaseSchema], ["event", PublicEventSchema], ["run", PublicRunSchema],
  ["lab-plan", LabPlanSchema], ["self-check-plan", SelfCheckPlanSchema], ["compare-plan", ComparePlanSchema],
  ["inspector-compare-plan", InspectorComparePlanSchema], ["case-compare", CaseComparisonSchema],
  ["formal-discovery", FormalDiscoverySchema]]) {
  await writeFile(new URL(`../schemas/${file}.schema.json`, import.meta.url),
    JSON.stringify(z.toJSONSchema(validator, { target: "draft-2020-12", io: "input" }), null, 2) + "\n");
}
