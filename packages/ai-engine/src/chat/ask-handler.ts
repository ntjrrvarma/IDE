import {
  type AskRequest,
  LocalProviderIdSchema,
  type TurnTelemetry,
  TurnTelemetrySchema,
} from '@ide/ai-protocol';
import {
  type FileAttachment,
  resolveFileMentions,
} from '../context/file-context.js';
import {
  type ChatMessage,
  type StreamChunk,
  estimateCostUsd,
  getModelContextWindow,
} from '../providers/index.js';
import { ModelRouter } from '../router/model-router.js';

const LOCAL_PROVIDER_SET = new Set<string>(LocalProviderIdSchema.options);

const ASK_SYSTEM_PROMPT =
  'You are an AI coding assistant in Ask mode. Answer concisely and accurately using any attached @file context when relevant.';

export interface AskEmit {
  onDelta(text: string): void;
  onWarning(msg: string): void;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('Request aborted', 'AbortError');
}

function formatFileAttachment(attachment: FileAttachment): string {
  return `@file ${attachment.relativePath}\n\`\`\`\n${attachment.content}\n\`\`\``;
}

function buildAskMessages(
  prompt: string,
  attachments: FileAttachment[]
): ChatMessage[] {
  const userContent =
    attachments.length > 0
      ? `${attachments.map(formatFileAttachment).join('\n\n')}\n\n${prompt}`
      : prompt;

  return [
    { role: 'system', content: ASK_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ];
}

async function nextChunkWithAbort(
  iterator: AsyncIterator<StreamChunk>,
  signal?: AbortSignal
): Promise<IteratorResult<StreamChunk>> {
  if (!signal) {
    return iterator.next();
  }
  if (signal.aborted) {
    await iterator.return?.().catch(() => {});
    throw createAbortError(signal);
  }

  let removeAbortListener: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => {
      signal.removeEventListener('abort', onAbort);
    };
  });

  const nextPromise = iterator.next();
  nextPromise.catch(() => {});

  try {
    return await Promise.race([nextPromise, abortPromise]);
  } catch (err) {
    if (signal.aborted) {
      await iterator.return?.().catch(() => {});
    }
    throw err;
  } finally {
    removeAbortListener?.();
  }
}

/**
 * Orchestrates Ask-mode chat turns: resolves workspace-jailed `@file` context,
 * routes to the configured model, streams text deltas, and returns turn telemetry.
 */
export class AskHandler {
  readonly #router: ModelRouter;

  constructor(router: ModelRouter) {
    this.#router = router;
  }

  async runAsk(
    input: AskRequest,
    emit: AskEmit,
    signal?: AbortSignal
  ): Promise<TurnTelemetry> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const startedAt = Date.now();
    const { attachments, warnings } = await resolveFileMentions(
      input.workspaceRoot,
      input.fileMentions
    );
    for (const warning of warnings) {
      emit.onWarning(warning);
    }

    if (signal?.aborted) {
      throw createAbortError(signal);
    }

    const resolved = this.#router.resolveModelForRole(input.role ?? 'agent');
    const messages = buildAskMessages(input.prompt, attachments);
    const inputChars = messages.reduce(
      (sum, message) => sum + message.content.length,
      0
    );

    let outputChars = 0;
    let usage: { inputTokens: number; outputTokens: number } | undefined;

    const iterator = resolved.adapter
      .streamChat({
        modelId: resolved.modelId,
        messages,
        auth: resolved.auth,
        signal,
      })
      [Symbol.asyncIterator]();

    while (true) {
      const step = await nextChunkWithAbort(iterator, signal);
      if (step.done) {
        break;
      }

      const chunk = step.value;
      if ('textDelta' in chunk) {
        if (chunk.textDelta.length > 0) {
          outputChars += chunk.textDelta.length;
          emit.onDelta(chunk.textDelta);
        }
      } else if ('usage' in chunk) {
        usage = chunk.usage;
      }
    }

    const inputTokens =
      usage !== undefined
        ? Math.max(0, Math.round(usage.inputTokens))
        : Math.ceil(inputChars / 4);
    const outputTokens =
      usage !== undefined
        ? Math.max(0, Math.round(usage.outputTokens))
        : Math.ceil(outputChars / 4);
    const isLocal = LOCAL_PROVIDER_SET.has(resolved.provider);
    const estimatedCostUsd = isLocal
      ? 0
      : estimateCostUsd(
          resolved.provider,
          resolved.modelId,
          inputTokens,
          outputTokens
        );
    const contextWindow = getModelContextWindow(
      resolved.provider,
      resolved.modelId
    );
    const latencyMs = Math.max(0, Math.round(Date.now() - startedAt));

    return TurnTelemetrySchema.parse({
      provider: resolved.provider,
      modelId: resolved.modelId,
      inputTokens,
      outputTokens,
      contextWindow,
      estimatedCostUsd,
      latencyMs,
      isLocal,
    });
  }
}
