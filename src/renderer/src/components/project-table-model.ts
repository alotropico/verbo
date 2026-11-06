import {
  projectPreferencesSchema,
  type ProjectPreferences,
  type ProjectSettings,
  type RegisteredApplication,
} from "@shared/application-registration";

export type ApplicationOption = {
  value: string;
  label: string;
  disabled?: boolean;
};

export function projectFormValues(project: ProjectSettings): ProjectPreferences {
  return {
    id: project.id,
    ...(project.developmentProcesses ? { developmentProcesses: project.developmentProcesses } : {}),
    ...(project.description !== undefined ? { description: project.description } : {}),
    name: project.name,
    aliases: project.aliases.filter((alias) => alias !== project.alias),
    enabled: project.enabled,
    defaultApplicationId: project.defaultApplicationId,
    favoriteApplicationIds: project.favoriteApplicationIds,
  };
}

export function isLaunchableApplication(app: RegisteredApplication): boolean {
  return app.enabled && app.supportedTargets.includes("folder");
}

/** Launchable applications, then any selected reference that is no longer launchable, shown disabled rather than dropped. */
export function applicationOptions(applications: RegisteredApplication[], selectedIds: readonly string[]): ApplicationOption[] {
  const options: ApplicationOption[] = applications.filter(isLaunchableApplication).map((app) => ({ value: app.id, label: app.name }));
  const known = new Set(options.map((option) => option.value));
  for (const id of selectedIds) {
    if (known.has(id)) continue;
    known.add(id);
    const app = applications.find((candidate) => candidate.id === id);
    options.push({
      value: id,
      label: app ? `${app.name} (unavailable)` : "Removed application (unavailable)",
      disabled: true,
    });
  }
  return options;
}

export function validateProjectDraft(values: unknown): { ok: true; data: ProjectPreferences } | { ok: false; message: string } {
  const parsed = projectPreferencesSchema.safeParse(values);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, message: parsed.error.issues[0]?.message ?? "Check project settings." };
}
