export const STATS_RANGES = [7, 30, 90] as const;
export type StatsRange = (typeof STATS_RANGES)[number];
export const GOAL_MS = 5000;
export const LATENCY_LIMITS = [2000, GOAL_MS, 10000, 30000] as const;

export type TimingStats = {
  samples: number;
  median: number | null;
  p95: number | null;
  underGoal: number;
};

export type ChatStats = {
  replies: number;
  chats: number;
  fallbacks: number;
  outcomes: { success: number; warning: number; error: number; stopped: number };
  daily: { date: number; replies: number }[];
  timing: TimingStats;
  distribution: number[];
  stages: { label: string; timing: TimingStats }[];
  slowest: { threadId: string; at: number; ms: number }[];
};
