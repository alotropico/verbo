import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type FixtureRow = { title: string; url: string; snippet: string; engine: string };
export type PythonWebHost = {
  port: number;
  baseUrl: string;
  token: string;
  tokenPath: string;
  directory: string;
  /** Verified through authenticated GET /v1/health on the real service. */
  instanceId: string;
  /** Adapter search calls observed by the real service (engines, timeout, category). */
  calls: () => Record<string, unknown>[];
  stop: () => Promise<void>;
};

const root = resolve(__dirname, "../../../web-service");
export const pythonPath = join(root, ".venv", "Scripts", "python.exe");
export const pythonAvailable = existsSync(pythonPath);

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

/** The real FastAPI web service over loopback with a controlled search adapter. */
export async function startPythonWebHost(
  options: { results?: FixtureRow[]; failures?: { engine: string; error: string }[]; token?: string; live?: boolean } = {},
): Promise<PythonWebHost> {
  const directory = mkdtempSync(join(tmpdir(), "verbo-web-host-"));
  const token = options.token ?? "contract-token-0123456789abcdef0123456789abcdef";
  const tokenPath = join(directory, "token");
  writeFileSync(tokenPath, token);
  const log = join(directory, "calls.jsonl");
  const port = await freePort();
  const child: ChildProcess = spawn(pythonPath, options.live ? ["-m", "web_service"] : ["-I", join(root, "tests", "fixture_host.py")], {
    cwd: root,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      VERBO_WEB_PORT: String(port),
      VERBO_WEB_TOKEN: token,
      VERBO_WEB_RUNTIME_DIR: join(directory, "runtime"),
      VERBO_FIXTURE_LOG: log,
      ...(options.results ? { VERBO_FIXTURE_RESULTS: JSON.stringify(options.results) } : {}),
      ...(options.failures ? { VERBO_FIXTURE_FAILURES: JSON.stringify(options.failures) } : {}),
    },
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  let instanceId = "";
  for (;;) {
    try {
      const health = await fetch(`${baseUrl}/v1/health`, { headers: { Authorization: `Bearer ${token}` } });
      if (health.ok) {
        instanceId = String(((await health.json()) as { instanceId?: string }).instanceId ?? "");
        break;
      }
    } catch {
      /* not ready yet */
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error("The web host did not start.");
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    port,
    baseUrl,
    token,
    tokenPath,
    directory,
    instanceId,
    calls: () => {
      try {
        return readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>);
      } catch {
        return [];
      }
    },
    stop: async () => {
      child.kill();
      await new Promise((r) => setTimeout(r, 100));
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
