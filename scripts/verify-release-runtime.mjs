import { fileURLToPath } from "node:url";
import verifyAlo from "./verify-alo.mjs";
import { verifyServiceBundle } from "./service-bundle.mjs";

export default async function verifyReleaseRuntime(context) {
  await verifyAlo(context);
  if (context.electronPlatformName === "win32") verifyServiceBundle({ root: fileURLToPath(new URL("..", import.meta.url)) });
}
