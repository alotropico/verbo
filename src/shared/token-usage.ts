export type TokenUsage = {
  input: number;
  output: number;
  estimatedInput: boolean;
  estimatedOutput: boolean;
  estimatedTotal: boolean;
};

export type ModelUsage = TokenUsage & {
  model: string;
  remoteFamily?: string;
  calls: number;
  titleCalls: number;
};

export type ChatMetadata = {
  title: string;
  createdAt: number;
  messages: number;
  replies: number;
  trackedReplies: number;
  models: ModelUsage[];
};
