import { setTimeout as delay } from "node:timers/promises";
import koffi from "koffi";

// Verbo can run under different profiles in the same desktop session. Windows
// releases the mutex on process death, so a crashed instance cannot block retries.
export async function acquireImageSlot(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  if (process.platform !== "win32") return () => {};
  const kernel = koffi.load("kernel32.dll");
  const create = kernel.func("void * __stdcall CreateMutexW(void *attributes, bool initialOwner, str16 name)");
  const wait = kernel.func("uint32 __stdcall WaitForSingleObject(void *handle, uint32 millis)");
  const release = kernel.func("bool __stdcall ReleaseMutex(void *handle)");
  const close = kernel.func("bool __stdcall CloseHandle(void *handle)");
  const handle = create(null, false, "Local\\Verbo.ChatMiniature") as bigint;
  if (!handle) throw new Error("Cannot coordinate miniature workers.");
  try {
    for (;;) {
      // These synchronous zero-timeout calls stay on Electron's main thread.
      const status = wait(handle, 0);
      if (status === 0 || status === 0x80) {
        // acquired or abandoned
        return () => {
          release(handle);
          close(handle);
        };
      }
      if (status !== 0x102) throw new Error("Cannot wait for the miniature worker.");
      await delay(1000, undefined, { signal });
    }
  } catch (error) {
    close(handle);
    throw error;
  }
}
