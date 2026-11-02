import { createContext, useContext, useState, type ReactNode } from "react";
import { createStoryInspectorStore, type StoryInspectorStore } from "@/runtime/execution-story-view";

const StoryInspectorContext = createContext<StoryInspectorStore | null>(null);

export function StoryInspectorProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createStoryInspectorStore);
  return <StoryInspectorContext.Provider value={store}>{children}</StoryInspectorContext.Provider>;
}

export function useStoryInspectorStore(): StoryInspectorStore {
  const store = useContext(StoryInspectorContext);
  if (!store) throw new Error("useStoryInspectorStore requires StoryInspectorProvider");
  return store;
}
