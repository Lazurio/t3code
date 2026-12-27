// @effect-diagnostics-next-line nodeBuiltinImport:off - lists toolkit folders once at module load.
import * as NodeFS from "node:fs";

import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";

it("advertises a tuple as one items schema, since Gemini needs items and rejects prefixItems", () => {
  const tool = Tool.make("example", {
    parameters: Schema.Struct({
      points: Schema.Array(
        Schema.Tuple([Schema.Union([Schema.Number, Schema.String]), Schema.Number]),
      ),
      pair: Schema.Tuple([Schema.String, Schema.String]),
    }),
  });

  const { properties } = advertisedJsonSchema(tool) as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(properties.pair).toMatchObject({
    type: "array",
    items: { type: "string" },
    minItems: 2,
    maxItems: 2,
  });
  expect(properties.pair).not.toHaveProperty("prefixItems");
  const point = (properties.points!.items ?? {}) as Record<string, unknown>;
  expect(point).not.toHaveProperty("prefixItems");
  expect(point).toMatchObject({ type: "array", minItems: 2, maxItems: 2 });
  const branches = (point.items as { anyOf: Array<{ type: string }> }).anyOf;
  expect(new Set(branches.map((branch) => branch.type))).toEqual(new Set(["number", "string"]));
  expect(branches.length).toBe(new Set(branches.map((branch) => JSON.stringify(branch))).size);
});

// Every toolkit T3 Code serves over MCP, including the Lazurio Control Plane.
const toolModules: ReadonlyArray<Record<string, unknown>> = await Promise.all([
  ...NodeFS.readdirSync(new URL("../mcp/toolkits/", import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => import(`../mcp/toolkits/${entry.name}/tools.ts`)),
  import("./controlPlaneTool.ts"),
]);
const everyTool = toolModules.flatMap((module) =>
  Object.values(module).flatMap((exported) => {
    const tools = (exported as { tools?: unknown } | undefined)?.tools;
    return tools !== null && typeof tools === "object"
      ? (Object.values(tools) as Array<Tool.Any>)
      : [];
  }),
);

/** What Gemini's function declarations reject: an array whose items lack a type, `prefixItems`, a non-string enum. */
const geminiProblems = (node: unknown, path: string): Array<string> => {
  if (Array.isArray(node))
    return node.flatMap((item, index) => geminiProblems(item, `${path}[${index}]`));
  if (typeof node !== "object" || node === null) return [];
  const schema = node as Record<string, unknown>;
  const problems: Array<string> = [];
  if (schema.type === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    if (
      typeof items !== "object" ||
      items === null ||
      (items.type === undefined && items.anyOf === undefined)
    )
      problems.push(`${path}: array items without a type`);
  }
  if ("prefixItems" in schema) problems.push(`${path}: prefixItems`);
  if (Array.isArray(schema.enum) && schema.enum.some((value) => typeof value !== "string"))
    problems.push(`${path}: non-string enum`);
  for (const [key, value] of Object.entries(schema))
    problems.push(...geminiProblems(value, path ? `${path}.${key}` : key));
  return problems;
};

it("advertises every T3 Code tool with a schema Gemini accepts", () => {
  expect(everyTool.map((tool) => tool.name)).toContain("control_plane_publish");
  expect(everyTool.length).toBeGreaterThan(50);
  const problems = everyTool.flatMap((tool) =>
    geminiProblems(advertisedJsonSchema(tool), "").map((problem) => `${tool.name} ${problem}`),
  );
  expect(problems).toEqual([]);
});

// Some clients never show the model a schema's bounds, so the description carries them.
it("says t3_thread_search's limit range as its schema enforces it, and that it has no pagination", () => {
  const search = everyTool.find((tool) => tool.name === "t3_thread_search")!;
  const { limit } = (
    advertisedJsonSchema(search) as { properties: Record<string, Record<string, unknown>> }
  ).properties;
  expect(limit).toMatchObject({ minimum: 1, maximum: 50 });
  expect(search.description).toContain(
    `\`limit\`: ${limit!.minimum}-${limit!.maximum} per call, no pagination. Not exhaustive.`,
  );
});
