import type { ProjectProcessBinding } from "../../shared/project-process";

let provider: (() => Promise<ProjectProcessBinding>) | undefined;
let started = false;
export function configureProcessOwner(value?: () => Promise<ProjectProcessBinding>): void {
  provider = value;
  started = false;
}
export function processOwnerBinding(start = false): Promise<ProjectProcessBinding | undefined> {
  if (start) started = true;
  return provider && started ? provider() : Promise.resolve(undefined);
}
