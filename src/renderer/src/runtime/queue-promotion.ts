import type { AttachmentRef } from "@shared/attachments";

type Promotion = {
  threadId: string;
  queueItemId: string;
  text?: string;
  attachmentRefs?: AttachmentRef[];
  event?: unknown;
};

export type PromotedMessage = {
  queueItemId: string;
  text: string;
  attachmentRefs: AttachmentRef[];
};

/** Wait for both run completion and an idle client snapshot before observing the next queued turn. */
export function subscribeQueuePromotions(input: {
  threadId: string;
  getState: () => { isRunning: boolean; isLoading: boolean };
  subscribe: (listener: () => void) => () => void;
  onRunStart: (listener: () => void) => () => void;
  onRunEnd: (listener: () => void) => () => void;
  onStarted: (listener: (payload: Promotion) => void) => () => void;
  append: (message: PromotedMessage) => void;
  onError: (message: PromotedMessage) => void;
}): () => void {
  const pending: PromotedMessage[] = [];
  const seen = new Set<string>();
  let appending = false;
  let disposed = false;
  let running = input.getState().isRunning;
  const drain = (): void => {
    const state = input.getState();
    if (disposed || appending || running || state.isRunning || state.isLoading) return;
    const next = pending.shift();
    if (!next) return;
    appending = true;
    running = true;
    try {
      input.append(next);
    } catch {
      running = false;
      input.onError(next);
    } finally {
      appending = false;
    }
  };
  // Keep the next lease reserved until the appended run has actually ended, even if an idle snapshot arrives early.
  const stopRunStart = input.onRunStart(() => {
    running = true;
  });
  const stopRunEnd = input.onRunEnd(() => {
    running = false;
    queueMicrotask(drain);
  });
  const stopState = input.subscribe(drain);
  const stopStarted = input.onStarted((payload) => {
    if (disposed || payload.event || payload.threadId !== input.threadId || !payload.text || seen.has(payload.queueItemId)) return;
    seen.add(payload.queueItemId);
    pending.push({ queueItemId: payload.queueItemId, text: payload.text, attachmentRefs: payload.attachmentRefs ?? [] });
    drain();
  });
  return () => {
    disposed = true;
    stopStarted();
    stopState();
    stopRunStart();
    stopRunEnd();
  };
}
