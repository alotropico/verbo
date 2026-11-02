/** A single-flight presentation poller. Event invalidations replace stale in-flight results. */
export function startContextMeterRefresh<Value>(options: {
  read: () => Promise<Value>;
  publish: (value: Value) => void;
  visible: () => boolean;
  events: EventTarget;
  visibilityEvents: EventTarget;
}): () => void {
  let stopped = false;
  let running = false;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const load = async (): Promise<void> => {
    if (stopped || running || !options.visible()) return;
    clearTimeout(timer);
    running = true;
    const startedRevision = revision;
    try {
      const value = await options.read();
      if (!stopped && startedRevision === revision && options.visible()) options.publish(value);
    } catch {
      /* A failed preview leaves the last display intact; the next refresh retries. */
    } finally {
      running = false;
      if (!stopped && options.visible()) {
        if (startedRevision !== revision) void load();
        else timer = setTimeout(() => void load(), 5000);
      }
    }
  };
  const invalidate = (): void => {
    revision++;
    void load();
  };
  const visibility = (): void => {
    clearTimeout(timer);
    invalidate();
  };
  const events = ["verbo:memory-changed", "verbo:settings-changed", "focus"];
  for (const event of events) options.events.addEventListener(event, invalidate);
  options.visibilityEvents.addEventListener("visibilitychange", visibility);
  void load();
  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const event of events) options.events.removeEventListener(event, invalidate);
    options.visibilityEvents.removeEventListener("visibilitychange", visibility);
  };
}
