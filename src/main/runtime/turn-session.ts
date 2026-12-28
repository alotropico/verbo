import type { ChatEvent } from "../../shared/chat-ipc";

export type LiveTurn = {
  turnId: string;
  threadId: string;
  queueItemId: string | null;
  assistantMessageId: string;
  userMessageId?: string;
  userText: string;
  operationId: string | null;
  abort: AbortController;
  finalizing?: boolean;
};

type Session = {
  live: LiveTurn;
  titleHint?: string;
  events: ChatEvent[];
  listeners: Set<(event: ChatEvent) => void>;
};

const sessions = new Map<string, Session>();
const byThread = new Map<string, string>();
export function liveTurnIds(): string[] { return [...sessions.keys()]; }
const eventListeners = new Set<(turnId: string, event: ChatEvent) => void>();
let cancelHandler: ((turnId: string) => void) | null = null;

/** Observes new events across all turns, including turns detached from the UI. */
export function subscribeTurnEvents(
  listener: (turnId: string, event: ChatEvent) => void,
): () => void {
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

export function setTurnCancelHandler(
  handler: ((turnId: string) => void) | null,
): void {
  cancelHandler = handler;
}

export function openLiveTurn(live: LiveTurn): void {
  const previous = byThread.get(live.threadId);
  if (previous && previous !== live.turnId) sessions.delete(previous);
  sessions.set(live.turnId, { live, events: [], listeners: new Set() });
  byThread.set(live.threadId, live.turnId);
}

export function publishLive(turnId: string, event: ChatEvent): void {
  const session = sessions.get(turnId);
  if (!session) return;
  const sequence = session.events.length + 1;
  const delivered: ChatEvent = {
    ...event,
    deliveryId: `${turnId}:${sequence}`,
    sequence,
  };
  session.events.push(delivered);
  for (const listener of eventListeners) {
    try {
      listener(turnId, delivered);
    } catch {
      // Optional observers must never interrupt turn execution or delivery.
    }
  }
  for (const listener of session.listeners) {
    try {
      listener(delivered);
    } catch {
      session.listeners.delete(listener);
    }
  }
}

export function liveEvents(turnId: string): readonly ChatEvent[] {
  return sessions.get(turnId)?.events ?? [];
}

export function subscribeLive(
  turnId: string,
  listener: (event: ChatEvent) => void,
): () => void {
  const session = sessions.get(turnId);
  if (!session) return () => undefined;
  session.listeners.add(listener);
  return () => session.listeners.delete(listener);
}

export function liveTurnForThread(threadId: string): LiveTurn | null {
  const turnId = byThread.get(threadId);
  if (!turnId) return null;
  return sessions.get(turnId)?.live ?? null;
}

/** A display hint lives only for this turn and is never used to authorize a write. */
export function suggestTurnTitle(turnId: string, title: string): void {
  const session = sessions.get(turnId);
  if (session) session.titleHint = title;
}

/** The new-thread title IPC and foreground admission can arrive in either order.
 * Never hold the model gate while waiting for the matching first turn. */
export async function firstTurnTitle(threadId: string, text: string): Promise<string | undefined> {
  let live = liveTurnForThread(threadId);
  if (!live) {
    live = await new Promise<LiveTurn | null>((resolve) => {
      const stop = subscribeTurnEvents((id, event) => {
        if (event.type !== "turn_identity" || event.threadId !== threadId) return;
        clearTimeout(timer);
        stop();
        resolve(liveById(id));
      });
      const timer = setTimeout(() => { stop(); resolve(null); }, 250);
    });
  }
  if (!live || live.userText.trim() !== text || live.abort.signal.aborted) return;
  const session = sessions.get(live.turnId);
  if (!session || session.titleHint || live.finalizing) return session?.titleHint;
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      stop();
      session.live.abort.signal.removeEventListener("abort", finish);
      resolve(session.titleHint);
    };
    const stop = subscribeLive(session.live.turnId, (event) => {
      if (session.titleHint || event.type === "done") finish();
    });
    // Paused or unusually long turns should still get a regular background title.
    const timer = setTimeout(finish, 10_000);
    session.live.abort.signal.addEventListener("abort", finish, { once: true });
  });
}

export function noteLiveOperation(turnId: string, operationId: string): void {
  const session = sessions.get(turnId);
  if (session) session.live.operationId = operationId;
}

export function closeLiveTurn(turnId: string): void {
  const session = sessions.get(turnId);
  if (!session) return;
  sessions.delete(turnId);
  if (byThread.get(session.live.threadId) === turnId) {
    byThread.delete(session.live.threadId);
  }
}

export function liveById(turnId: string): LiveTurn | null {
  return sessions.get(turnId)?.live ?? null;
}

export function requestTurnCancel(turnId?: string): boolean {
  const id =
    turnId ??
    [...sessions.keys()].find((key) => {
      const phase = sessions.get(key)?.live;
      return phase !== undefined;
    });
  const session = id ? sessions.get(id) : undefined;
  if (!id || !session) return false;
  if (session.live.finalizing) return false;
  session.live.abort.abort();
  cancelHandler?.(id);
  return true;
}
