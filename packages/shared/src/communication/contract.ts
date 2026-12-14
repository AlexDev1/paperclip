import { z } from "zod";
import { countCommunicationCodePoints } from "./policy.js";

const text = z.string().regex(/\S/u).refine((value) => countCommunicationCodePoints(value) <= 4000);
const id = z.string().regex(/^[A-Z][0-9]{1,3}$/u);
const texts = z.array(text).max(100);

export const workContractV1StructureSchema = z.strictObject({
  version: z.literal(1),
  objective: text,
  constraints: texts,
  steps: z.array(z.strictObject({
    id,
    owner: text,
    action: z.enum(["ANALYZE", "PLAN", "CREATE", "UPDATE", "VERIFY", "REPORT", "REQUEST_APPROVAL"]),
    target: text,
    dependsOn: z.array(id).refine((items) => new Set(items).size === items.length, "Duplicate dependency"),
    expected: text,
    onFailure: z.enum(["STOP", "REPLAN", "ESCALATE"]),
  })).min(1).max(100),
  criteria: z.array(z.strictObject({
    id,
    step: id,
    check: text,
    proof: text,
  })).min(1).max(100),
  rollback: text,
  terms: texts,
});

export const workContractV1Schema = workContractV1StructureSchema.superRefine((contract, context) => {
  const issue = (path: (string | number)[], message: string) =>
    context.addIssue({ code: "custom", path, message });
  const indices = new Map<string, number>();
  const dependencies = new Set<string>();
  contract.steps.forEach(({ id }, index) => {
    if (indices.has(id)) issue(["steps", index, "id"], "Duplicate step ID");
    indices.set(id, index);
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string) {
    if (visited.has(id)) return;
    const index = indices.get(id)!;
    visiting.add(id);
    contract.steps[index]!.dependsOn.forEach((dependency, dependencyIndex) => {
      const path = ["steps", index, "dependsOn", dependencyIndex];
      if (!indices.has(dependency)) issue(path, "Unknown step");
      else if (visiting.has(dependency)) issue(path, "Dependency cycle");
      else visit(dependency);
      dependencies.add(dependency);
    });
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of indices.keys()) visit(id);

  const criterionIds = new Set<string>();
  const covered = new Set<string>();
  contract.criteria.forEach(({ id, step }, index) => {
    if (criterionIds.has(id)) issue(["criteria", index, "id"], "Duplicate criterion ID");
    if (!indices.has(step)) issue(["criteria", index, "step"], "Unknown step");
    criterionIds.add(id);
    covered.add(step);
  });
  for (const [id, index] of indices) {
    if (!dependencies.has(id) && !covered.has(id)) {
      issue(["steps", index, "id"], "Terminal step requires an acceptance criterion");
    }
  }
});

export type WorkContractV1 = z.infer<typeof workContractV1Schema>;
