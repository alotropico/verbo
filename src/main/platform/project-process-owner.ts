import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { executableIdentity } from "../../shared/verified-executable";
import { processRequestSchema, type ProjectProcessBinding, type ProjectProcessRequest } from "../../shared/project-process";
import type { ActionResult } from "../../shared/action-contract";
import { ownBrowserProcessTree } from "./process-tree";

const ACTION = "projects.cli";
const LIMIT = 3200;
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Run = {
  handle: string;
  project: string;
  script: string;
  thread: string;
  receipt: string;
  pid: number | null;
  state: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
};
type Owned = { child: ChildProcess; closeTree: () => void };
type ProcessPlan = {
  fingerprint: string;
  summary: string;
  run?: Run;
  root?: string;
  executable?: string;
  argv?: string[];
};
export type ProjectProcessOwner = {
  request: (raw: unknown) => Promise<unknown>;
  binding: () => Promise<ProjectProcessBinding>;
  shutdown: () => Promise<void>;
};

export function createProjectProcessOwner({
  directory,
  ownTree = ownBrowserProcessTree,
}: {
  directory: string;
  ownTree?: (pid: number) => () => void;
}): ProjectProcessOwner {
  mkdirSync(directory, { recursive: true });
  // The app holds its userData single-instance lock before creating an owner.
  for (const name of readdirSync(directory)) if (/^process-owner-[0-9a-f-]{36}\.token$/u.test(name)) unlinkSync(join(directory, name));
  const db = new DatabaseSync(join(directory, "project-processes.sqlite"));
  db.exec(`CREATE TABLE IF NOT EXISTS runs (handle TEXT PRIMARY KEY, project TEXT NOT NULL, script TEXT NOT NULL,
    thread TEXT NOT NULL, receipt TEXT NOT NULL UNIQUE, pid INTEGER, state TEXT NOT NULL,
    stdout TEXT NOT NULL DEFAULT '', stderr TEXT NOT NULL DEFAULT '', exitCode INTEGER);
    UPDATE runs SET state='interrupted' WHERE state IN ('starting','running','stopping');`);
  const owned = new Map<string, Owned>();
  const pending = new Set<Promise<unknown>>();
  const outputFlushes = new Map<string, () => void>();
  let shuttingDown = false;
  let closed = false;
  const get = (handle: string): Run | undefined => {
    outputFlushes.get(handle)?.();
    return db.prepare("SELECT * FROM runs WHERE handle=?").get(handle) as Run | undefined;
  };
  const failure = (code: string, summary: string): ActionResult => ({ action: ACTION, status: "denied", code, summary });
  const view = (run: Run): ActionResult => ({
    action: ACTION,
    status:
      run.state === "uncertain" || run.state === "interrupted" || run.state === "starting"
        ? "partial"
        : run.state === "failed" || (run.state === "exited" && run.exitCode !== 0)
          ? "error"
          : "success",
    ...(run.state === "uncertain"
      ? { code: "effect_uncertain" }
      : run.state === "interrupted"
        ? { code: "owner_restarted" }
        : run.state === "starting"
          ? { code: "process_starting" }
          : run.state === "failed" || (run.state === "exited" && run.exitCode !== 0)
            ? { code: "process_exit_error" }
            : {}),
    summary: `${run.script}: ${run.state}.`,
    data: {
      tier: "process-control",
      handleId: run.handle,
      script: run.script,
      pid: run.pid,
      state: run.state,
      exitCode: run.exitCode,
      stdout: run.stdout,
      stderr: run.stderr,
    },
  });

  function plan(request: ProjectProcessRequest): ProcessPlan {
    if (request.action !== "start") {
      if (request.script) throw new Error("Only start accepts a configured script name.");
      if (request.action === "list")
        return {
          fingerprint: digest({ project: request.project.id, thread: request.threadId }),
          summary: "List this chat's owned project processes.",
        };
      if (!request.handleId) throw new Error("Select the handle returned by the start receipt.");
      const run = get(request.handleId);
      if (!run || run.project !== request.project.id || run.thread !== request.threadId)
        throw new Error("That process handle is not owned by this project and chat.");
      return {
        fingerprint: digest({ handle: run.handle, project: run.project, thread: run.thread }),
        summary: `${request.action} ${run.script} (${run.state}).`,
        run,
      };
    }
    if (request.handleId || !request.script) throw new Error("Start requires only a configured script name.");
    const configured = request.configured.filter((item) => item.name === request.script);
    if (configured.length !== 1) throw new Error("That development script is not configured. Configure it in project settings first.");
    const script = configured[0]!;
    const root = realpathSync(request.project.path);
    if (!statSync(root).isDirectory()) throw new Error("The registered project root is unavailable.");
    const executable = executableIdentity(script.executable);
    // Direct native Node entrypoints: no shell, package-manager shim, eval/import preload, or model-selected program.
    if (basename(executable.path).toLowerCase() !== "node.exe")
      throw new Error("Configure a direct node.exe development entrypoint; shell launchers are not supported.");
    if (script.argv.some((arg) => /[&|;`$><%\r\n\0"^!]/u.test(arg))) throw new Error("Shell expansion and operators are forbidden.");
    const entry = script.argv[0]!;
    if (entry.startsWith("-") || isAbsolute(entry)) throw new Error("Use a project-relative JavaScript entrypoint.");
    const path = realpathSync(resolve(root, entry));
    const within = relative(root, path);
    if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within) || !/\.[cm]?js$/iu.test(path) || !statSync(path).isFile())
      throw new Error("The development entrypoint must be a JavaScript file inside the registered project.");
    const identity = statSync(path);
    if (identity.size > 8 * 1024 * 1024) throw new Error("The configured development entrypoint exceeds the 8 MiB admission limit.");
    const fingerprint = digest({
      root,
      executable,
      argv: script.argv,
      entry: {
        path,
        ino: identity.ino,
        size: identity.size,
        mtime: identity.mtimeMs,
        sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
      },
      script: script.name,
    });
    return {
      fingerprint,
      summary: `Start configured ${script.name} in ${request.project.alias}.`,
      root,
      executable: executable.path,
      argv: script.argv,
    };
  }

  async function performRequest(raw: unknown): Promise<unknown> {
    const parsed = processRequestSchema.safeParse(raw);
    if (!parsed.success) return failure("invalid_process_request", "The process request is invalid.");
    const input = parsed.data;
    if (shuttingDown) return failure("owner_stopping", "Project process ownership is shutting down.");
    let launchedHandle: string | undefined;
    let launchedChild: ChildProcess | undefined;
    try {
      const prepared = plan(input);
      if (input.phase === "prepare")
        return {
          snapshot: { fingerprint: prepared.fingerprint },
          summary: prepared.summary,
          details: JSON.stringify(
            input.action === "start"
              ? { cwd: prepared.root, executable: prepared.executable, argv: prepared.argv }
              : {
                  project: input.project.alias,
                  action: input.action,
                  ...(prepared.run ? { handleId: prepared.run.handle, pid: prepared.run.pid, state: prepared.run.state } : {}),
                },
            null,
            2,
          ),
          automatic: ["list", "status"].includes(input.action),
          ...(["list", "status"].includes(input.action) ? { readOnly: true } : {}),
          risks: input.action === "start" ? ["Runs the configured project code. Its output is bounded and it will stop with Verbo."] : [],
        };
      if (input.snapshot !== prepared.fingerprint)
        return failure("process_plan_changed", "The configured process changed after approval. Nothing was started or stopped.");
      if (input.action === "list")
        return {
          action: ACTION,
          status: "success",
          summary: "Listed this chat's project processes.",
          data: {
            processes: db
              .prepare(
                "SELECT handle AS handleId,script,state,pid,exitCode FROM runs WHERE project=? AND thread=? ORDER BY rowid DESC LIMIT 16",
              )
              .all(input.project.id, input.threadId),
          },
        };
      if (input.action === "status") return view(prepared.run!);
      if (input.action === "stop") {
        const run = prepared.run!;
        const live = owned.get(run.handle);
        if (!live) return view(run); // Never kill a persisted PID after restart or terminal exit.
        db.prepare("UPDATE runs SET state='stopping' WHERE handle=?").run(run.handle);
        live.closeTree();
        if (process.platform !== "win32") live.child.kill();
        await new Promise<void>((resolveExit) => {
          if (live.child.exitCode !== null || live.child.signalCode !== null) resolveExit();
          else live.child.once("exit", () => resolveExit());
        });
        return view(get(run.handle)!);
      }
      const replay = db.prepare("SELECT * FROM runs WHERE receipt=?").get(input.receiptId) as Run | undefined;
      if (replay)
        return replay.project === input.project.id && replay.thread === input.threadId
          ? view(replay)
          : failure("receipt_conflict", "The process receipt belongs to another request.");
      const active = db
        .prepare("SELECT handle FROM runs WHERE project=? AND script=? AND state IN ('starting','running','stopping','uncertain')")
        .get(input.project.id, input.script!);
      if (active)
        return failure(
          "process_already_running",
          "That configured process is active or has an unresolved uncertain effect; inspect its existing handle before any new launch.",
        );
      const admitted = db.prepare("SELECT count(*) AS total FROM runs WHERE state IN ('starting','running','stopping','uncertain')").get()!;
      if (Number(admitted.total) >= 8) return failure("process_limit", "The owned process limit has been reached.");
      const handle = randomUUID();
      db.prepare("INSERT INTO runs(handle,project,script,thread,receipt,state) VALUES(?,?,?,?,?,'starting')").run(
        handle,
        input.project.id,
        input.script!,
        input.threadId,
        input.receiptId,
      );
      const child = spawn(prepared.executable!, prepared.argv!, {
        cwd: prepared.root!,
        shell: false,
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          TEMP: process.env.TEMP,
          TMP: process.env.TMP,
          PATH: process.env.PATH,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (child.pid !== undefined) launchedHandle = handle;
      launchedChild = child;
      let closeTree = (): void => {};
      const settle = (state: string, code: number | null): void => {
        closeTree();
        owned.delete(handle);
        if (closed) return;
        db.prepare("UPDATE runs SET state=?,exitCode=? WHERE handle=?").run(
          get(handle)?.state === "uncertain" ? "uncertain" : state,
          code,
          handle,
        );
      };
      child.once("error", () => settle("failed", null));
      child.once("exit", (code) => settle(get(handle)?.state === "stopping" ? "stopped" : "exited", code));
      const output = { stdout: "", stderr: "" };
      let outputTimer: ReturnType<typeof setTimeout> | undefined;
      let dirty = false;
      const flushOutput = (): void => {
        clearTimeout(outputTimer);
        outputTimer = undefined;
        if (closed || !dirty) return;
        db.prepare("UPDATE runs SET stdout=?,stderr=? WHERE handle=?").run(output.stdout, output.stderr, handle);
        dirty = false;
      };
      outputFlushes.set(handle, flushOutput);
      for (const [stream, column] of [
        [child.stdout, "stdout"],
        [child.stderr, "stderr"],
      ] as const) {
        const decoder = new StringDecoder("utf8");
        stream?.on("data", (chunk: Buffer) => {
          if (closed) return;
          output[column] = (output[column] + decoder.write(chunk)).slice(-LIMIT);
          dirty = true;
          outputTimer ??= setTimeout(flushOutput, 100);
        });
        stream?.once("end", () => {
          output[column] = (output[column] + decoder.end()).slice(-LIMIT);
          dirty = true;
          flushOutput();
        });
      }
      child.once("close", () => {
        flushOutput();
        outputFlushes.delete(handle);
      });
      await new Promise<void>((resolveSpawn, reject) => {
        child.once("spawn", resolveSpawn);
        child.once("error", reject);
      });
      try {
        closeTree = ownTree(child.pid!);
      } catch (error) {
        child.kill();
        await new Promise<void>((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null) resolveExit();
          else child.once("exit", () => resolveExit());
        });
        throw error;
      }
      owned.set(handle, { child, closeTree });
      db.prepare("UPDATE runs SET state='running',pid=? WHERE handle=?").run(child.pid!, handle);
      return view(get(handle)!);
    } catch (error) {
      if (launchedHandle) {
        const live = owned.get(launchedHandle);
        if (live) live.closeTree();
        else if (launchedChild?.exitCode === null && launchedChild.signalCode === null) launchedChild.kill();
        db.prepare("UPDATE runs SET state='uncertain' WHERE handle=?").run(launchedHandle);
        return {
          action: ACTION,
          status: "partial",
          code: "effect_uncertain",
          summary:
            "A configured child was dispatched but final ownership could not be confirmed. Stop was requested; project code may have run. Inspect this receipt before any new launch.",
          data: { handleId: launchedHandle, state: get(launchedHandle)?.state ?? "unknown" },
        };
      }
      return failure("process_admission_failed", error instanceof Error ? error.message : "Process admission failed.");
    }
  }

  function request(raw: unknown): Promise<unknown> {
    const operation = performRequest(raw);
    pending.add(operation);
    void operation.then(
      () => pending.delete(operation),
      () => pending.delete(operation),
    );
    return operation;
  }

  const instanceId = randomUUID(),
    token = randomUUID();
  const tokenPath = join(directory, `process-owner-${instanceId}.token`);
  writeFileSync(tokenPath, token, { mode: 0o600 });
  const server = createServer(async (req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? ""),
      expected = Buffer.from(`Bearer ${token}`);
    if (req.method !== "POST" || req.url !== "/process" || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(403).end();
      return;
    }
    let body = "";
    try {
      for await (const chunk of req) {
        body += String(chunk);
        if (body.length > 65536) throw new Error("Request too large");
      }
      const result = await request(JSON.parse(body));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ instanceId, result }));
    } catch {
      res.writeHead(400).end();
    }
  });
  let binding: Promise<ProjectProcessBinding> | undefined;
  return {
    request,
    binding: (): Promise<ProjectProcessBinding> =>
      (binding ??= new Promise((resolveBinding, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (!address || typeof address === "string") {
            reject(new Error("Process owner did not bind"));
            return;
          }
          server.unref();
          resolveBinding({ baseUrl: `http://127.0.0.1:${address.port}`, instanceId, tokenPath });
        });
      })),
    shutdown: async (): Promise<void> => {
      shuttingDown = true;
      await Promise.allSettled([...pending]);
      for (const [handle, live] of owned) {
        db.prepare("UPDATE runs SET state='stopping' WHERE handle=?").run(handle);
        live.closeTree();
        if (process.platform !== "win32") live.child.kill();
      }
      await Promise.all(
        [...owned.values()].map(
          (live) =>
            new Promise<void>((resolveExit) => {
              live.child.once("close", () => resolveExit());
            }),
        ),
      );
      server.close();
      for (const flush of outputFlushes.values()) flush();
      outputFlushes.clear();
      closed = true;
      db.close();
      unlinkSync(tokenPath);
    },
  };
}
