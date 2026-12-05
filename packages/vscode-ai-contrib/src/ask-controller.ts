import crypto from 'node:crypto';
import {
  type RpcNotification,
  type TaskRole,
  type TurnTelemetry,
} from '@ide/ai-protocol';
import { type SidecarClientLike } from './sidecar-supervisor.js';

export interface AskTurn {
  requestId: string;
  prompt: string;
  fileMentions: string[];
  responseText: string;
  warnings: string[];
  error?: string;
  status: 'streaming' | 'done' | 'error' | 'cancelled';
  telemetry?: TurnTelemetry;
}

export interface AskSessionTotals {
  totalTokens: number;
  totalCostUsd: number;
  contextFillRatio: number;
}

function cloneTurn(turn: AskTurn): AskTurn {
  return {
    requestId: turn.requestId,
    prompt: turn.prompt,
    fileMentions: [...turn.fileMentions],
    responseText: turn.responseText,
    warnings: [...turn.warnings],
    ...(turn.error !== undefined ? { error: turn.error } : {}),
    status: turn.status,
    ...(turn.telemetry ? { telemetry: { ...turn.telemetry } } : {}),
  };
}

/**
 * Manages Ask-mode chat turns, streaming sidecar notifications,
 * cancellation, and cumulative session token/cost/context telemetry.
 */
export class AskController {
  readonly #sidecar: SidecarClientLike;
  readonly #turns: AskTurn[] = [];
  readonly #turnsById = new Map<string, AskTurn>();
  readonly #listeners = new Set<() => void>();
  #unsubscribeNotifications: (() => void) | null;
  #disposed = false;

  constructor(sidecar: SidecarClientLike) {
    this.#sidecar = sidecar;
    this.#unsubscribeNotifications = sidecar.onNotification((notification) => {
      this.#handleNotification(notification);
    });
  }

  async sendPrompt(input: {
    workspaceRoot: string;
    prompt: string;
    fileMentions: string[];
    role?: TaskRole;
  }): Promise<string> {
    if (this.#disposed) {
      throw new Error('AskController has been disposed');
    }

    const requestId = crypto.randomUUID();
    const turn: AskTurn = {
      requestId,
      prompt: input.prompt,
      fileMentions: [...input.fileMentions],
      responseText: '',
      warnings: [],
      status: 'streaming',
    };

    this.#turns.push(turn);
    this.#turnsById.set(requestId, turn);
    this.#emitChange();

    try {
      await this.#sidecar.request('chat.ask', {
        requestId,
        workspaceRoot: input.workspaceRoot,
        prompt: input.prompt,
        fileMentions: [...input.fileMentions],
        ...(input.role !== undefined ? { role: input.role } : {}),
      });
    } catch (err) {
      if (turn.status === 'streaming') {
        turn.status = 'error';
        turn.error = err instanceof Error ? err.message : String(err);
        this.#emitChange();
      }
      throw err;
    }

    return requestId;
  }

  async cancelActive(): Promise<void> {
    if (this.#disposed) {
      return;
    }
    const activeTurn = this.#findActiveTurn();
    if (!activeTurn) {
      return;
    }

    await this.#sidecar.request('chat.cancel', {
      requestId: activeTurn.requestId,
    });

    if (this.#disposed) {
      return;
    }

    if (activeTurn.status === 'streaming') {
      activeTurn.status = 'cancelled';
      this.#emitChange();
    }
  }

  getTranscript(): AskTurn[] {
    return this.#turns.map(cloneTurn);
  }

  getSessionTotals(): AskSessionTotals {
    let totalTokens = 0;
    let totalCostUsd = 0;
    let latestTelemetry: TurnTelemetry | undefined;

    for (const turn of this.#turns) {
      if (!turn.telemetry) {
        continue;
      }
      totalTokens += turn.telemetry.inputTokens + turn.telemetry.outputTokens;
      totalCostUsd += turn.telemetry.estimatedCostUsd;
      latestTelemetry = turn.telemetry;
    }

    const contextFillRatio =
      latestTelemetry && latestTelemetry.contextWindow > 0
        ? Math.min(
            1,
            (latestTelemetry.inputTokens + latestTelemetry.outputTokens) /
              latestTelemetry.contextWindow
          )
        : 0;

    return {
      totalTokens,
      totalCostUsd,
      contextFillRatio,
    };
  }

  onDidChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#unsubscribeNotifications?.();
    this.#unsubscribeNotifications = null;
    this.#listeners.clear();
  }

  #findActiveTurn(): AskTurn | undefined {
    for (let i = this.#turns.length - 1; i >= 0; i -= 1) {
      if (this.#turns[i].status === 'streaming') {
        return this.#turns[i];
      }
    }
    return undefined;
  }

  #handleNotification(notification: RpcNotification): void {
    if (this.#disposed) {
      return;
    }
    const turn = this.#turnsById.get(notification.params.requestId);
    if (!turn || turn.status !== 'streaming') {
      return;
    }

    switch (notification.method) {
      case 'chat.delta':
        turn.responseText += notification.params.textDelta;
        this.#emitChange();
        return;

      case 'chat.warning':
        turn.warnings.push(notification.params.message);
        this.#emitChange();
        return;

      case 'chat.done':
        turn.status = 'done';
        turn.telemetry = { ...notification.params.telemetry };
        this.#emitChange();
        return;

      case 'chat.error':
        turn.status = 'error';
        turn.error = notification.params.message;
        this.#emitChange();
        return;
    }
  }

  #emitChange(): void {
    for (const listener of Array.from(this.#listeners)) {
      try {
        listener();
      } catch {
        // Isolate listener failures
      }
    }
  }
}
