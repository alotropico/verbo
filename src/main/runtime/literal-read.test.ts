import { describe, expect, it } from "vitest";
import type { CapabilityRegistry } from "../capabilities/registry";
import type { FolderCard } from "../files/routing-inventory";
import type { ActionResult } from "../../shared/action-contract";
import { pairPlan, literalPaths, catalogOptions, projectRead } from "./literal-read";

const scope = { aliases: ["demo"] } as FolderCard;
const paths = ["demo:/one file.txt", "demo:/two.txt"];
const call = { name: "files.measure", args: { paths: [paths[0]!] } };
const receipt = (data: ActionResult["data"]): ActionResult => ({
  action: call.name,
  status: "success",
  receiptId: "owner-id",
  summary: "Complete",
  data,
});
const registry = {
  modelModules: ["files"],
  nodes: () => [
    { id: "files.measure", aliases: ["weigh"] },
    { id: "files.change", aliases: ["weigh"] },
    { id: "private.read", aliases: ["weigh"] },
  ],
  describe: (ids: string[]) => ({
    entries: ids.map((id) => ({
      id,
      description: id,
      kind: id === "files.change" ? "mutation" : "read",
      args: { properties: { paths: {}, units: { default: "bytes" } }, required: ["paths", "units"] },
    })),
    truncated: false,
  }),
} as unknown as CapabilityRegistry;

describe("catalog-backed literal operands", () => {
  it("requires exact registered references and never binds part of a bare path", () => {
    expect(literalPaths('move "demo:/one file.txt" to "demo:/two.txt"', ["demo"])).toEqual(paths);
    expect(literalPaths('move demo:/one file.txt to "demo:/two.txt"', ["demo"])).toEqual([]);
    expect(literalPaths('move "else:/one" to "demo:/two.txt"', ["demo"])).toEqual([]);
    expect(literalPaths('move "demo:/one" to "demo:/one"', ["demo"])).toHaveLength(1);
  });
  it("only offers owner-declared reads in admitted modules and uses the declared default", async () => {
    expect(await catalogOptions('weigh "demo:/one file.txt"', scope, [], registry, new AbortController().signal)).toEqual([
      { call: { name: call.name, args: { ...call.args, units: "bytes" } }, description: call.name, resultNames: ["measure", "weigh"] },
    ]);
  });
  it("expands only an explicit direction for two operands", () => {
    const plan = pairPlan("files.change", paths, 'Use "demo:/one file.txt" as destination for "demo:/two.txt"')!;
    expect(plan.request).toBe('Use "one file.txt" as destination for "two.txt"');
    expect(plan.parse('{"from":"two.txt","to":"one file.txt"}')).toEqual({
      calls: [{ name: "files.change", args: { from: paths[1], to: paths[0] } }],
    });
    expect(plan.parse('{"from":"two.txt","to":"else:/other"}')).not.toHaveProperty("calls");
    expect(plan.parse('{"from":"two.txt","to":"two.txt"}')).not.toHaveProperty("calls");
    expect(plan.parse('{"from":"","to":""}')).not.toHaveProperty("calls");
    expect(plan.parse('{"from":"two.txt","to":"one file.txt","extra":true}')).toBeUndefined();
  });
});

describe("compact read answers", () => {
  const item = { path: paths[0]!, type: "file", size: 17, ownerVersion: "3.1" };
  const result = receipt({ items: [item], errors: [] });
  it("shows the verified scalar, including units, and accepts unambiguous key spelling", () => {
    expect(projectRead(call, result, ["size"])).toBe("Size: 17 bytes");
    expect(projectRead(call, result, ["owner_version"])).toContain("3.1");
  });
  it("requires a complete, matching, successful receipt and a displayable value", () => {
    for (const invalid of [
      { ...result, status: "denied" as const },
      { ...result, action: "other.read" },
      { ...result, receiptId: undefined },
      { ...result, detailsAvailable: true },
      receipt({ items: [{ ...item, path: paths[1]! }] }),
      receipt({ items: [item, item] }),
      receipt({ items: [item], page: { hasMore: true } }),
      receipt({ items: [item], errors: ["missing"] }),
      receipt({ items: [item], truncated: true }),
      receipt({ items: [{ ...item, ownerVersion: "a\nb" }] }),
    ])
      expect(projectRead(call, invalid, ["ownerVersion"])).toBeUndefined();
    expect(projectRead(call, result, ["missing"])).toBeUndefined();
    expect(projectRead(call, result, [])).toBeUndefined();
    expect(projectRead(call, result, ["synthesize"])).toBeUndefined();
    expect(projectRead(call, receipt({ items: [item], errors: "bad data" }), ["size"])).toBeUndefined();
    expect(projectRead(call, receipt({ items: [item], page: {} }), ["size"])).toBeUndefined();
    expect(projectRead(call, receipt({ items: [{ ...item, owner_version: "1" }] }), ["owner_version"])).toBeUndefined();
  });
  it("uses the owner's comparison in the requested order and rejects mismatched operands", () => {
    const args = { left: paths[0]!, right: paths[1]! };
    const comparison = { name: "files.compare", args };
    const result = { ...receipt({ ...args, match: false, text: "-old\n+new" }), action: comparison.name };
    expect(projectRead(comparison, result, ["left", "right"])).toContain("-old\n+new");
    expect(projectRead({ ...comparison, args: { left: args.right, right: args.left } }, result, ["text"])).toBeUndefined();
  });
  it("derives a primary result from the actual algorithm and matching owner response", () => {
    const bound = { ...call, args: { ...call.args, algorithm: "custom" } };
    const data = receipt({ items: [{ ...item, algorithm: "custom", custom: "verified" }] });
    expect(projectRead(bound, data, ["primary"])).toContain("verified");
    expect(projectRead({ ...bound, args: { ...call.args, algorithm: "different" } }, data, ["primary"])).toBeUndefined();
  });
  it("requires the registered alias in a project receipt", () => {
    const project = { name: "projects.inspect", args: { project: "example" } };
    expect(projectRead(project, { ...receipt({ alias: "unrelated", path: "somewhere" }), action: project.name }, ["path"])).toBeUndefined();
  });
});
