import { z } from "zod";
import type { ActionResult } from "../../shared/action-contract";
import type { CapabilityRegistry } from "../capabilities/registry";
import type { FolderCard } from "../files/routing-inventory";
import type { BoundCall } from "./routed-commands";

type CatalogOption =
  { call: BoundCall; description: string; resultNames: string[] } | { pair: string; paths: string[]; description: string };

export function literalPaths(request: string, aliases: readonly string[]): string[] {
  // Bind only complete quoted paths. A bare path with spaces could silently
  // resolve to a different, existing file. Ordinary routing handles that form.
  const tokens = [...request.matchAll(/\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"/gu)];
  const references = tokens
    .map((match) => match[1] ?? match[2]!)
    .filter((path) => aliases.some((alias) => path.toLowerCase().startsWith(alias.toLowerCase() + ":/")));
  const mentions = request.match(/[\p{L}\p{N}_-]+:\/(?!\/)/gu) ?? [];
  if (mentions.length !== references.length) return [];
  return [...new Set(references)];
}

/** Commander chooses the direction independently. The plan uses the ordinary
 * command dispatcher, approval policy and receipt renderer. */
export function pairPlan(
  command: string,
  paths: readonly string[],
  request: string,
): (import("./command-plan").CommandPlan & { request: string }) | undefined {
  if (paths.length !== 2 || paths[0] === paths[1]) return;
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  const shared = parent(paths[0]!) === parent(paths[1]!) ? parent(paths[0]!) : "";
  const labels = paths.map((path) => path.slice(shared.length));
  if (labels.some((label) => !label)) return;
  const compact = request.replace(/\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"/gu, (original, backticked, quoted) => {
    const index = paths.indexOf(backticked ?? quoted);
    return index < 0 ? original : JSON.stringify(labels[index]);
  });
  const choice = z.strictObject({ from: z.string().max(1024), to: z.string().max(1024) });
  return {
    request: compact,
    instructions:
      "Fill the " +
      command +
      " arguments from the user's request. Copy both names exactly. " +
      "from is the original file; to is the requested destination. A destination may be mentioned first. " +
      "If the user forbids the operation, asks a hypothetical, or the complete operation is unclear, leave both fields empty.",
    format: z.toJSONSchema(choice),
    parse(content) {
      let raw: unknown;
      try {
        raw = JSON.parse(content);
      } catch {
        return;
      }
      const parsed = choice.safeParse(raw);
      if (!parsed.success) return;
      const from = labels.indexOf(parsed.data.from),
        to = labels.indexOf(parsed.data.to);
      if (from < 0 || to < 0 || from === to)
        return { question: "Which file should I use as the source, and what should its destination be?" };
      return { calls: [{ name: command, args: { from: paths[from]!, to: paths[to]! } }] };
    },
  };
}

/** Only references from the request can become operands. Aliases and schemas come from the owner. */
export async function catalogOptions(
  request: string,
  scope: FolderCard | undefined,
  projects: string[],
  registry: CapabilityRegistry,
  signal: AbortSignal,
): Promise<CatalogOption[]> {
  const words = new Set(request.toLowerCase().match(/[\p{L}\p{N}_-]+/gu));
  const modules = (registry.modelModules ?? []).filter(
    (name) => (scope && name === "files") || (projects.length && (words.has(name) || words.has(name.replace(/s$/u, "")))),
  );
  if (!modules.length) return [];
  const paths = literalPaths(request, scope?.aliases ?? []);
  if (!paths.length && (!projects.length || /[\w-]+:\/(?!\/)/u.test(request))) return [];
  const nodes = registry.nodesAsync ? await registry.nodesAsync(signal) : registry.nodes();
  const ids = nodes
    .filter(
      (node) =>
        modules.includes(node.id.split(".")[0]!) &&
        node.id.includes(".") &&
        [node.id.split(".").at(-1)!, ...node.aliases].some((name) => words.has(name.toLowerCase())),
    )
    .map((n) => n.id);
  if (!ids.length || ids.length > 8) return [];
  const options: CatalogOption[] = [];
  for (const entry of registry.describe(ids).entries) {
    if (!ids.includes(entry.id) || entry.code || !entry.description) continue;
    const schema = z
      .object({ properties: z.record(z.string(), z.unknown()), required: z.array(z.string()).optional() })
      .safeParse(entry.args);
    if (!schema.success) continue;
    const { properties, required = [] } = schema.data;
    if (entry.kind === "mutation" && paths.length === 2 && properties.from && properties.to) {
      options.push({ pair: entry.id, paths, description: entry.description });
    }
    if (entry.kind !== "read") continue;
    const add = (args: BoundCall["args"]) => {
      for (const key of required) {
        if (Object.hasOwn(args, key)) continue;
        const fallback = z.object({ default: z.union([z.string(), z.number(), z.boolean()]) }).safeParse(properties[key]);
        if (!fallback.success) return;
        args[key] = fallback.data.default;
      }
      options.push({
        call: { name: entry.id, args },
        description: entry.description!.slice(0, 180),
        resultNames: [entry.id.split(".").at(-1)!, ...(nodes.find((node) => node.id === entry.id)?.aliases ?? [])],
      });
    };
    if (paths.length && paths.length <= 4 && properties.paths) add({ paths });
    else if (paths.length === 2 && properties.left && properties.right) {
      add({ left: paths[0], right: paths[1] });
    } else if (!paths.length && projects.length <= 4) {
      const key = properties.project ? "project" : properties.host ? "host" : undefined;
      if (key) for (const name of projects) add({ [key]: name });
    }
  }
  return options.length <= 8 ? options : [];
}

export function catalogChoice(options: CatalogOption[]) {
  const keys = options.map((entry, i) => ("call" in entry ? entry.call.name : entry.pair) + (options.length > 1 ? "_" + (i + 1) : ""));
  const field = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/);
  const schema = z.strictObject({
    choice: z.enum(["answer_without_tools", "other", ...keys]),
    fields: options.every((entry) => "pair" in entry) ? z.array(field).max(0) : z.array(field).min(1).max(4),
  });
  const menu = options.map((entry, i) => ({
    choice: keys[i],
    operation: entry.description,
    ...("call" in entry ? { arguments: entry.call.args } : { operands: "the two quoted files" }),
  }));
  return { schema, menu, keys };
}

/** Project only complete, attributable scalars or a bounded text diff. Missing fields use ordinary synthesis. */
export function projectRead(call: BoundCall, result: ActionResult, fields: string[]): string | undefined {
  if (!fields.length || fields.length > 4 || !result.receiptId || result.status !== "success" || result.action !== call.name) return;
  let raw: unknown = result.data;
  if (raw == null && result.detail) {
    try {
      raw = JSON.parse(result.detail);
    } catch {
      return;
    }
  }
  const record = z.record(z.string(), z.unknown());
  const parsed = record.safeParse(raw);
  if (!parsed.success) return;
  const d = parsed.data;
  if (
    d.truncated ||
    d.partial ||
    result.detailsAvailable ||
    (d.errors !== undefined && (!Array.isArray(d.errors) || d.errors.length)) ||
    (d.page !== undefined && !z.object({ hasMore: z.literal(false) }).safeParse(d.page).success)
  )
    return;
  if (Array.isArray(d.items) && d.items.length !== 1) return;
  const item = record.safeParse(Array.isArray(d.items) ? d.items[0] : d);
  if (!item.success) return;
  if (Array.isArray(call.args.paths) && (call.args.paths.length !== 1 || item.data.path !== call.args.paths[0])) return;
  for (const key of ["project", "host"] as const) {
    const asked = call.args[key];
    if (typeof asked !== "string") continue;
    const owner = item.data[key] ?? item.data.alias;
    if (typeof owner !== "string" || owner.toLowerCase() !== asked.toLowerCase()) return;
  }
  if ("left" in call.args && (d.left !== call.args.left || d.right !== call.args.right)) return;
  const normalized = (value: string) => value.replace(/_/gu, "").toLowerCase();
  const outputFields = new Set<string>();
  for (const requested of fields) {
    if (!/^[a-z][a-z0-9_]*$/iu.test(requested)) return;
    if (requested === "synthesize") return;
    let selected = requested;
    if (selected === "primary") {
      if ("left" in call.args && typeof d.match === "boolean") selected = d.match ? "match" : "text";
      else if (
        typeof item.data.algorithm === "string" &&
        call.args.algorithm === item.data.algorithm &&
        Object.hasOwn(item.data, item.data.algorithm)
      )
        selected = item.data.algorithm;
      else if (Object.hasOwn(item.data, "value")) selected = "value";
      else return;
    }
    const matches = Object.keys(item.data).filter((key) => normalized(key) === normalized(selected));
    if (matches.length !== 1) return;
    outputFields.add(matches[0]!);
  }
  // An answer that merely echoes the inputs has supplied no observation.
  // A complete two-sided comparison has a bounded, owner-produced answer.
  if ([...outputFields].every((key) => Object.hasOwn(call.args, key))) {
    if (typeof d.match !== "boolean" || !("left" in call.args)) return;
    outputFields.clear();
    outputFields.add(d.match ? "match" : "text");
  }
  const lines: string[] = [];
  for (const field of outputFields) {
    if (!/^[a-z][a-z0-9_]*$/iu.test(field) || !Object.hasOwn(item.data, field)) return;
    const value = item.data[field];
    if (
      field === "text" &&
      d.match === false &&
      d.left === call.args.left &&
      d.right === call.args.right &&
      typeof value === "string" &&
      value.length <= 1500 &&
      !/[\x60\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f\p{Cf}]/u.test(value)
    ) {
      lines.push("\x60\x60\x60diff\n" + value + "\n\x60\x60\x60");
      continue;
    }
    if (
      typeof value !== "number" &&
      typeof value !== "boolean" &&
      !(typeof value === "string" && value.length > 0 && value.length <= 512 && !/[\x60\p{Cc}\p{Cf}]/u.test(value))
    )
      return;
    const label = field.replace(/([a-z])([A-Z])/gu, "$1 $2");
    if (field === "size" && item.data.type === "file" && typeof value === "number") lines.push("Size: " + value + " bytes");
    else lines.push(label.charAt(0).toUpperCase() + label.slice(1) + ": \x60" + value + "\x60");
  }
  return lines.join("\n\n") || undefined;
}
