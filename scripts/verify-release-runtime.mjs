import { fileURLToPath } from "node:url";
import { verifyServiceBundle } from "./service-bundle.mjs";

export default async function verifyReleaseRuntime(context) {
  if (context.electronPlatformName === "win32") verifyServiceBundle({ root: fileURLToPath(new URL("..", import.meta.url)) });
}
