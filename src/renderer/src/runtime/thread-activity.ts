export function timestampMs(value: unknown): number {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : 0;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const time = Date.parse(value);
    return Number.isFinite(time) ? time : 0;
  }
  return 0;
}

type Activity = {
  at: number;
  count: number;
  replyStatus?: "success" | "warning" | "error";
  fallbackFamily?: string;
};

const activity = new Map<string, Activity>();
const listeners = new Set<() => void>();

export function noteThreadActivity(
  threadId: string,
  at: number,
  count: number,
): void {
  const current = activity.get(threadId);
  if (current?.at === at && current.count === count) return;
  activity.set(threadId, { ...current, at, count });
  listeners.forEach((listener) => listener());
}

export async function refreshReplyStatus(threadId: string): Promise<void> {
  // Also refresh replies that finish while a different thread is selected.
  const saved = await window.verbo.storage.fetch(threadId);
  const current = activity.get(threadId);
  activity.set(threadId, {
    at: Math.max(saved.lastMessageAt ?? 0, current?.at ?? 0),
    count: Math.max(saved.messageCount ?? 0, current?.count ?? 0),
    replyStatus: saved.replyStatus, fallbackFamily: saved.fallbackFamily,
  });
  listeners.forEach((listener) => listener());
}

export function threadActivity(threadId: string): Activity | undefined {
  return activity.get(threadId);
}

export function subscribeThreadActivity(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
