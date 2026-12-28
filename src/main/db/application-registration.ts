import { aloData } from "../alo/data-client";
import { effectiveProjectScope } from "../files/project-access";
import { createScopeStore } from "./scopes";

import type { DatabaseSync } from "node:sqlite";

import {
  type EntitySaveResult,
  type EntitySettings,
  type RegisteredProject,
} from "../../shared/application-registration";

type RegisteredEntities = Omit<EntitySettings, "projects"> & { projects: RegisteredProject[] };

export function readRegisteredEntities(): RegisteredEntities {
  return aloData<RegisteredEntities>("settings.entities.read");
}

export function readEntitySettings(database: DatabaseSync): EntitySettings {
  const settings = readRegisteredEntities();
  const scopes = settings.projects.length ? createScopeStore(database).list() : [];
  return {
    ...settings,
    projects: settings.projects.map((project) => ({
      ...project,
      write: effectiveProjectScope(project.path, scopes)?.write ?? false,
    })),
  };
}

export function saveApplicationRegistration(
  _database: DatabaseSync,
  input: unknown,
): EntitySaveResult {
  return aloData("settings.applications.save", input);
}

export function saveProjectPreferences(
  _database: DatabaseSync,
  input: unknown,
): EntitySaveResult {
  return aloData("settings.project-preferences.save", input);
}

export function removeApplicationRegistration(
  _database: DatabaseSync,
  id: string,
): EntitySaveResult {
  return aloData("settings.applications.remove", { id });
}
