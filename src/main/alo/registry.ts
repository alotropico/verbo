import { app } from "electron";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { actionResultSchema, type ActionResult } from "../../shared/action-contract";
import { commandNodeSchema, type CommandSettings } from "../../shared/commands";
import { AGENT_PROFILES } from "../agents/profiles";
import { activeInvocation, bindApprovalInvocation, withInvocation } from "../agents/policy";
import type { CapabilityRegistry } from "../capabilities/registry";
import { createAssetStore } from "../files/asset-store";
import { modelSupportsVision } from "../runtime/model-vision";
import { loadSettings } from "../services/settings-store";
import { aloCall, aloCallSync, reportAloFailure } from "./client";
import { aloContext } from "./context";
import { captureCommand, recordCommandResolution } from "../runtime/model-exchange";

type Settings = Pick<CommandSettings, "metadata" | "nodes" | "defaults" | "entries">;
const admissionSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    name: z.string(),
    args: z.record(z.string(), z.unknown()),
    kind: z.enum(["read", "mutation"]),
    effect: z.string().optional(),
  }),
  z.object({ ok: z.literal(false), result: actionResultSchema }),
]);

const settingsSchema = z.object({
  metadata: z.array(z.unknown()),
  nodes: z.array(commandNodeSchema),
  defaults: z.array(commandNodeSchema),
  entries: z.array(z.object({ id: z.string() }).passthrough()),
});
function readCommandSettings(): Settings {
  return settingsSchema.parse(
    aloCallSync({
      method: "settings.read",
      context: { actor: "ui", threadId: "alo-settings" },
    }),
  ) as Settings;
}

/**
 * One coherent owner read for the Settings screen. The two-registry form it replaces cost two
 * synchronous Alo processes per load; the result has the same shape and contents.
 */
export function readCommandSettingsSnapshot(): Settings {
  return commandSettingsSnapshot(readCommandSettings());
}

export function commandSettingsSnapshot(raw: unknown): Settings {
  const settings = settingsSchema.parse(raw) as Settings;
  return {
    metadata: settings.metadata,
    nodes: settings.nodes,
    defaults: settings.defaults,
    entries: settings.nodes.flatMap((node) => settings.entries.filter((entry) => entry.id === node.id).slice(0, 1)),
  };
}

/** Thin owner client; Verbo retains workflow admission and presentation. */
export function createAloRegistry(
  database?: DatabaseSync,
  defaultsOnly = false,
  /** Attachment store directory; production resolves it from Electron userData, tests/benchmarks pass an isolated one. */
  attachmentsDir?: string,
): CapabilityRegistry {
  let cachedSettings: Settings | undefined;
  const settings = (): Settings => (cachedSettings ??= readCommandSettings());
  // Only a per-read human snapshot. Every new settings/catalog read constructs a fresh registry.
  const catalog = (operation: string, args: Record<string, unknown> = {}): unknown =>
    aloCallSync({
      method: "catalog",
      args: { operation, ...args },
      context: aloContext(),
    });
  const registry: CapabilityRegistry = {
    // Alo enforces the current catalog at discovery and dispatch. No UI catalog read for tool selection.
    modelModules: AGENT_PROFILES.commander.grants.modules,
    nodes: () =>
      activeInvocation()
        ? (catalog("nodes") as ReturnType<CapabilityRegistry["nodes"]>)
        : defaultsOnly
          ? settings().defaults
          : settings().nodes,
    nodesAsync: async (signal) => {
      // The workflow only needs the current node list. settings.read also
      // builds the defaults registry and describes every command in detail.
      if (!activeInvocation()) {
        if (cachedSettings) return defaultsOnly ? cachedSettings.defaults : cachedSettings.nodes;
        if (defaultsOnly) {
          const snapshot = await aloCall({ method: "settings.read", context: aloContext() }, signal);
          return settingsSchema.parse(snapshot).defaults;
        }
      }
      const nodes = await aloCall({ method: "catalog", args: { operation: "nodes" }, context: aloContext() }, signal);
      return z.array(commandNodeSchema).parse(nodes);
    },
    metadata: () =>
      activeInvocation() ? (catalog("metadata") as ReturnType<NonNullable<CapabilityRegistry["metadata"]>>) : settings().metadata,
    resolve: (name) => catalog("resolve", { name }) as ReturnType<CapabilityRegistry["resolve"]>,
    normalizeAsync: async (name, args, signal) => {
      const result = await aloCall({
        method: "catalog", args: { operation: "normalize", name, args }, context: aloContext(),
      }, signal);
      return z.object({ name: z.string(), args: z.record(z.string(), z.unknown()) }).parse(result);
    },
    normalize: (name, args) =>
      catalog("normalize", { name, args }) as {
        name: string;
        args: Record<string, unknown>;
      },
    list: (name) => catalog("list", { name }) as ReturnType<CapabilityRegistry["list"]>,
    search: (query) => catalog("search", { query }) as ReturnType<CapabilityRegistry["search"]>,
    describe: (ids) =>
      !activeInvocation() && ids.every((id) => settings().entries.some((entry) => entry.id === id))
        ? {
            entries: ids.slice(0, 8).map((id) => settings().entries.find((entry) => entry.id === id)!),
            truncated: ids.length > 8,
          }
        : (catalog("describe", { ids }) as ReturnType<CapabilityRegistry["describe"]>),
    invoke: (name, args, context) =>
      withInvocation(context.invocation, () =>
        captureCommand(name, args, async (): Promise<ActionResult> => {
          if (context.signal?.aborted)
            return {
              action: name,
              status: "cancelled",
              summary: "Operation cancelled.",
            };
          let admitted: z.infer<typeof admissionSchema>;
          try {
            admitted = admissionSchema.parse(
              await aloCall(
                { method: "catalog", args: { operation: "admit", name, args }, context: aloContext(context, database, args) },
                context.signal,
              ),
            );
          } catch (error) {
            reportAloFailure(error);
            return {
              action: name,
              status: "error",
              code: "alo_unavailable",
              summary: "Alo could not validate the command. No effect was dispatched.",
            };
          }
          recordCommandResolution({
            toolCallId: context.toolCallId,
            submitted: { name, args },
            ...(admitted.ok ? { resolved: { name: admitted.name, args: admitted.args } } : { deniedCode: admitted.result.code }),
          });
          if (!admitted.ok) return admitted.result;
          // Only a referenced, verified app upload crosses the ownership boundary.
          if (database && typeof admitted.args.contentRef === "string") {
            const ref = admitted.args.contentRef;
            const upload = database.prepare("SELECT name FROM attachments WHERE id=? AND thread_id=?").get(ref, context.threadId);
            if (upload) {
              try {
                const text = createAssetStore(database, attachmentsDir ?? join(app.getPath("userData"), "attachments")).text(
                  context.threadId,
                  ref,
                );
                if (text === null)
                  return {
                    action: admitted.name,
                    status: "error",
                    code: "missing_content",
                    summary: "The referenced upload is unavailable.",
                  };
                // Reuse the live bridge for the draft instead of starting a process per upload.
                await aloCall(
                  {
                    method: "assets.put",
                    args: { id: ref, name: String(upload.name), text },
                    context: { actor: "ui", threadId: context.threadId },
                  },
                  context.signal,
                );
              } catch (error) {
                if (context.signal?.aborted) return { action: admitted.name, status: "cancelled", summary: "Operation cancelled." };
                reportAloFailure(error);
                return {
                  action: admitted.name,
                  status: "error",
                  code: "content_transfer_failed",
                  summary: "The referenced upload could not be transferred. No effect was dispatched.",
                };
              }
            }
          }
          const policy = activeInvocation();
          const ledger = context.parentReceiptId || context.derivedDispatch ? undefined : policy?.ledger;
          let claim: ReturnType<NonNullable<typeof ledger>["before"]> | undefined;
          try {
            const processMutation =
              admitted.name === "projects.cli" &&
              admitted.args.tier === "process-control" &&
              ["start", "stop"].includes(String(admitted.args.processAction ?? "start"));
            claim = ledger?.before(
              admitted.name,
              admitted.args,
              processMutation ? "mutation" : admitted.kind,
              // Keep owner canonicalization for replay, using the same live bridge as admission.
              z.object({ args: z.record(z.string(), z.unknown()) }).parse(
                await aloCall(
                  { method: "catalog", args: { operation: "normalize", name: admitted.name, args: admitted.args }, context: aloContext() },
                  context.signal,
                ),
              ).args,
            );
          } catch (error) {
            const failure = error as { code?: string; message?: string };
            return {
              action: admitted.name,
              status: "error",
              code: failure.code ?? "workflow_admission_failed",
              summary: failure.message ?? "The workflow could not admit this command. No effect was dispatched.",
            };
          }
          if (claim?.replay) return claim.replay;
          const receiptId = claim?.receiptId ?? context.receiptId ?? randomUUID();
          const attribution = context.attribution ?? policy?.attribution;
          // Web readiness is acquired lazily for an admitted web action only; denied actions, discovery and
          // ordinary conversation never start a service. Only the validated binding crosses to Alo.
          let webBinding = context.webBinding;
          if (
            (admitted.name === "web.search" || admitted.name === "web.next" || admitted.name === "web.read") &&
            context.resolveWebBinding
          ) {
            const resolved = await context.resolveWebBinding(context.signal);
            if (!resolved.ok) {
              const unavailable: ActionResult = {
                action: admitted.name,
                receiptId,
                status: resolved.code === "cancelled" ? "cancelled" : "error",
                code: resolved.code,
                summary: `${resolved.summary} No search was dispatched.`,
              };
              try {
                if (claim) ledger?.after(claim, unavailable);
              } catch {
                return { ...unavailable, code: "receipt_failed", summary: "Workflow settlement failed. No search was dispatched." };
              }
              return unavailable;
            }
            webBinding = resolved.binding;
          }
          const bound = {
            ...context,
            ...(webBinding ? { webBinding } : {}),
            receiptId,
            ...(attribution
              ? {
                  attribution: {
                    ...attribution,
                    ...(claim ? { attemptId: claim.id } : {}),
                  },
                }
              : {}),
          };
          let result: ActionResult;
          try {
            const trusted = aloContext(bound, database, admitted.args);
            if (admitted.name === "files.inspect_image") {
              try {
                trusted.visionSupported = modelSupportsVision(loadSettings().model);
              } catch {
                trusted.visionSupported = false;
              }
            }
            result = actionResultSchema.parse(
              await aloCall(
                {
                  method: "invoke",
                  name: admitted.name,
                  args: admitted.args,
                  context: trusted,
                },
                context.signal,
              ),
            );
          } catch (error) {
            reportAloFailure(error);
            const uncertain = admitted.kind === "mutation" || admitted.effect === "launch" || admitted.effect === "process";
            result = {
              action: admitted.name,
              receiptId,
              status: uncertain ? "partial" : context.signal?.aborted ? "cancelled" : "error",
              code: uncertain ? "effect_uncertain" : context.signal?.aborted ? "cancelled" : "alo_unavailable",
              summary: uncertain
                ? "Alo did not return a final receipt. Effects may be partial. Inspect the known receipt before any retry."
                : "Alo could not complete the command. No local fallback or retry was attempted.",
            };
          }
          if (result.status === "requires_confirmation" && result.operationId) {
            bindApprovalInvocation(result.operationId, context.threadId);
            // The approval card decides through the owning thread; Alo's result does not name it.
            result = { ...result, detail: JSON.stringify({ threadId: context.threadId }) };
          }
          try {
            if (claim) ledger?.after(claim, result);
          } catch {
            return {
              ...result,
              status: "error",
              code: "receipt_failed",
              summary: "Workflow settlement failed. Recorded effects must not be replayed.",
            };
          }
          return result;
        }),
      ),
    forwardModelTool: async (name, args, context) => {
      if (name === "actions.invoke") {
        const parsed = z
          .object({
            name: z.string().min(1).max(128),
            args: z.record(z.string(), z.unknown()).default({}),
          })
          .strict()
          .safeParse(args ?? {});
        if (parsed.success) return registry.invoke(parsed.data.name, parsed.data.args, context);
      }
      // Unified public retrieval uses the same lazy service binding as an explicit web action.
      // Admission happens first so discovery cannot start a service outside the step's grants.
      // The tool frame goes to dispatchModelTool in Alo's src/engine/registry.ts.
      // @see [src/engine/registry.ts](../../../resources/alo/app/node_modules/alo/dist/engine/registry.js)
      if (
        name === "capabilities.search" &&
        args &&
        typeof args === "object" &&
        "target" in args &&
        args.target === "web" &&
        context.resolveWebBinding
      ) {
        const search = z
          .object({
            query: z.string().min(2).max(128),
            cursor: z.string().optional(),
            scope: z.never().optional(),
            research: z.boolean().optional(),
          })
          .passthrough()
          .safeParse(args);
        if (search.success) {
          const action = search.data.cursor ? "web.next" : "web.search";
          const webArgs = search.data.cursor
            ? { cursor: search.data.cursor }
            : { query: search.data.query, ...(search.data.research ? { research: true } : {}) };
          const admitted = admissionSchema.parse(
            await aloCall(
              { method: "catalog", args: { operation: "admit", name: action, args: webArgs }, context: aloContext(context, database) },
              context.signal,
            ),
          );
          if (!admitted.ok) return admitted.result;
          const resolved = await context.resolveWebBinding(context.signal);
          if (!resolved.ok)
            return {
              action,
              status: resolved.code === "cancelled" ? "cancelled" : "error",
              code: resolved.code,
              summary: resolved.summary,
            };
          context = { ...context, webBinding: resolved.binding };
        }
      }
      return aloCall({ method: "tool", name, args, context: aloContext(context, database) }, context.signal)
        .then((result) => actionResultSchema.parse(result))
        .catch(() => ({
          action: name,
          status: "error" as const,
          code: "alo_unavailable",
          summary: "Alo discovery is unavailable.",
        }));
    },
  };
  return registry;
}
