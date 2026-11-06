import { createUpdateController, type UpdateController } from "./controller";

let controller = createUpdateController({ version: "0.0.0", unavailableReason: "Updates are not initialized." });
export const applicationUpdates = (): UpdateController => controller;
export function configureApplicationUpdates(next: UpdateController): void {
  controller.dispose();
  controller = next;
}
