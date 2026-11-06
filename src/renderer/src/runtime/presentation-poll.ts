/** Poll only visible presentation, with no overlapping requests or late unmount publications. */
export function startPresentationPoll<Value>(options: {
  read: () => Promise<Value>;
  publish: (value: Value) => void;
  visible: () => boolean;
  visibilityEvents: EventTarget;
  intervalMs: number;
  onError?: () => void;
}): () => void {
  let stopped = false;
  let running = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const load = async (): Promise<void> => {
    if (stopped || running || !options.visible()) return;
    clearTimeout(timer);
    running = true;
    const started = revision;
    try {
      const value = await options.read();
      if (!stopped && started === revision && options.visible()) options.publish(value);
    } catch {
      if (!stopped && started === revision && options.visible()) options.onError?.();
    } finally {
      running = false;
      if (!stopped && options.visible()) {
        if (started !== revision) void load();
        else timer = setTimeout(() => void load(), options.intervalMs);
      }
    }
  };
  const visibility = (): void => {
    revision++;
    clearTimeout(timer);
    void load();
  };
  options.visibilityEvents.addEventListener("visibilitychange", visibility);
  void load();
  return () => {
    stopped = true;
    clearTimeout(timer);
    options.visibilityEvents.removeEventListener("visibilitychange", visibility);
  };
}
