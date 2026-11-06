import { DEFAULT_ROLE_PROMPTS, type RolePromptId, type RolePrompts } from "../../shared/role-prompts";
let readSaved: () => RolePrompts = () => ({});
export function configureRolePrompts(reader: () => RolePrompts): void {
  readSaved = reader;
}
export function rolePrompt(id: RolePromptId): string {
  return readSaved()[id] ?? DEFAULT_ROLE_PROMPTS[id];
}
