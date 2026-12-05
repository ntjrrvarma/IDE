import type { ModelDescriptor, ProviderId } from '@ide/ai-protocol';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AdapterAuth {
  apiKey?: string;
  baseUrl?: string;
}

export interface StreamChatInput {
  modelId: string;
  messages: ChatMessage[];
  auth: AdapterAuth;
  signal?: AbortSignal;
}

export type StreamChunk =
  | { textDelta: string }
  | { usage: { inputTokens: number; outputTokens: number } };

export interface TestConnectionResult {
  ok: boolean;
  models: ModelDescriptor[];
  error?: string;
}

export interface ProviderAdapter {
  readonly provider: ProviderId;
  testConnection(auth: AdapterAuth): Promise<TestConnectionResult>;
  streamChat(input: StreamChatInput): AsyncIterable<StreamChunk>;
}
