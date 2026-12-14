import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import { workContractV1StructureSchema } from "@paperclipai/shared";

function fixture(name: string): unknown {
  const path = `../../../packages/shared/src/communication/__fixtures__/${name}`;
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

it("matches the reference JSON Schema for valid and invalid work contract structures", () => {
  const example = workContractV1StructureSchema.parse(fixture("contract.example.json"));
  const validate = new Ajv2020().compile(fixture("contract.schema.json") as object);
  const first = example.steps[0]!;
  const cases: [unknown, boolean][] = [
    [example, true],
    [{ ...example, objective: "😀".repeat(4000) }, true],
    [{ ...example, objective: "😀".repeat(4001) }, false],
    [{ ...example, objective: " \t\n" }, false],
    [{ ...example, version: 2 }, false],
    [{ ...example, terms: undefined }, false],
    [{ ...example, extra: true }, false],
    [{ ...example, steps: [] }, false],
    [{ ...example, steps: [{ ...first, action: "EXECUTE" }] }, false],
    [{ ...example, steps: [{ ...first, dependsOn: ["A1", "A1"] }] }, false],
    [{ ...example, steps: [{ ...first, id: "step-one" }] }, false],
    [{ ...example, steps: Array.from({ length: 101 }, () => first) }, false],
    [{ ...example, criteria: [] }, false],
  ];
  for (const [input, accepted] of cases) {
    expect(validate(input)).toBe(accepted);
    expect(workContractV1StructureSchema.safeParse(input).success).toBe(accepted);
  }
});
