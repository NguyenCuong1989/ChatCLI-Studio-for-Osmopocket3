/**
 * CHAT-CLI Turn Orchestrator
 *
 * Enforces EVERY specification invariant:
 *  - TURN_REGISTRY[turn_id] = AbortController
 *  - active(session_id) <= 1 (SESSION_BUSY rejection, no implicit queue)
 *  - Idempotent client_request_id deduplication
 *  - SINGLE persist order:
 *      R(n) without tools: BEGIN persist R(n) + model.response -> COMMIT -> notify
 *      R(n) with tools:    BEGIN persist R(n) + started records + tool.started -> COMMIT -> notify
 *                          -> Dispatch (parallel read_only / sequential write+exec+shared_state)
 *                          -> BEGIN completed record + tool.completed -> COMMIT -> notify
 *  - Post-response budget check (iterations AND tokens AND cost);
 *    compensates EVERY unrun call with ToolResult(is_error=true, code=BUDGET_EXCEEDED).
 *  - NormalizeDisposition(R):
 *      continue + tool_calls=[] -> failed(INVALID_CONTINUE)
 *      final    + tool_calls!=[] -> disposition = continue
 *  - Terminal states immutable; abort on terminal is idempotent no-op.
 *  - Startup crash recovery marks dangling turns INTERRUPTED_BY_RESTART
 *    and started-without-completed tools unknown_after_crash.
 */
import type { ChatCLIAttachments } from './attachments.ts';
import type {
  AbortResult,
  BudgetConfig,
  ModelResponse,
  Plan,
  ToolCall,
  ToolResult,
  TurnHandle,
  TurnInput,
  TurnResult,
} from './contracts.ts';
import { isTerminalState } from './contracts.ts';
import type { ChatCLIEventBus } from './events.ts';
import { LLMAdapterRegistry, resolveBackend } from './llm.ts';
import type { ChatCLIStore } from './store.ts';
import { resolveCapabilities } from './tools/notes.ts';
import type { ChatCLIToolRegistry } from './tools/registry.ts';

export class ChatCLIOrchestrator {
  private store: ChatCLIStore;
  private events: ChatCLIEventBus;
  private llm = new LLMAdapterRegistry();
  private tools: ChatCLIToolRegistry;
  private attachments: ChatCLIAttachments;
  private turnRegistry = new Map<string, AbortController>();

  constructor(
    store: ChatCLIStore,
    events: ChatCLIEventBus,
    tools: ChatCLIToolRegistry,
    attachments: ChatCLIAttachments
  ) {
    this.store = store;
    this.events = events;
    this.tools = tools;
    this.attachments = attachments;

    // Startup crash recovery (runs once when core boots)
    const report = this.store.markInterruptedOnStartup(new Set());
    if (report.interruptedTurns.length > 0 || report.unknownToolCalls.length > 0) {
      // Marked safely; never blindly auto-retries non-idempotent tools.
    }
  }

  async runTurn(input: TurnInput): Promise<TurnHandle> {
    if (!input.session_id || !input.client_request_id) {
      throw new Error('TurnInput requires session_id and client_request_id');
    }

    // 1. Idempotency check: duplicate client_request_id returns existing TurnHandle
    const existing = this.store.findTurnByClientRequestId(
      input.session_id,
      input.client_request_id
    );
    if (existing) {
      return {
        turn_id: existing.turn_id,
        session_id: existing.session_id,
        state: existing.state,
        events_ref: `/sessions/${existing.session_id}/events`,
        deduplicated: true,
      };
    }

    // 2. Reject busy session immediately (active_turn_count <= 1)
    const session = this.store.getSession(input.session_id);
    if (!session) throw new Error(`Session not found: ${input.session_id}`);
    if (session.active_turn_id) {
      const err = new Error('SESSION_BUSY: Session already has an active turn.');
      (err as Error & { code?: string }).code = 'SESSION_BUSY';
      throw err;
    }

    // 3. Create & atomically claim turn
    const created = this.store.createTurn(input.session_id, input.client_request_id);
    this.events.notifyCommitted(created.events);
    const turn = created.value;

    const claimed = this.store.claimTurn(input.session_id, turn.turn_id);
    if (!claimed.value.claimed) {
      const err = new Error(`${claimed.value.reason}: Failed to claim session lock.`);
      (err as Error & { code?: string }).code = claimed.value.reason;
      throw err;
    }
    this.events.notifyCommitted(claimed.events);

    const controller = new AbortController();
    this.turnRegistry.set(turn.turn_id, controller);

    // Fire-and-forget async loop so runTurn immediately returns TurnHandle (HTTP 202 semantics)
    void this.executeTurnLoop(input, turn.turn_id, controller.signal);

    return {
      turn_id: turn.turn_id,
      session_id: input.session_id,
      state: 'running',
      events_ref: `/sessions/${input.session_id}/events`,
      deduplicated: false,
    };
  }

  getTurn(turn_id: string): TurnResult | null {
    const turn = this.store.getTurn(turn_id);
    if (!turn) return null;
    const records = this.store.getToolRecordsForTurn(turn_id);
    const execution_results: ToolResult[] = records
      .filter((r) => r.result !== null)
      .map((r) => r.result!);
    return {
      turn_id: turn.turn_id,
      state: turn.state,
      terminal_state: turn.terminal_state,
      response: turn.response,
      execution_results,
      usage: { ...turn.usage },
      error: turn.error,
    };
  }

  async abortTurn(turn_id: string): Promise<AbortResult> {
    const turn = this.store.getTurn(turn_id);
    if (!turn) {
      throw new Error(`Turn not found: ${turn_id}`);
    }
    if (isTerminalState(turn.state)) {
      // Idempotent no-op on terminal turn
      return {
        turn_id,
        state: turn.state,
        aborted: false,
        already_terminal: true,
      };
    }
    const ctrl = this.turnRegistry.get(turn_id);
    ctrl?.abort();
    const committed = this.store.transitionTurn(turn_id, 'aborted');
    this.events.flushToolOutputs(turn_id);
    this.events.notifyCommitted(committed.events);
    this.turnRegistry.delete(turn_id);
    return {
      turn_id,
      state: 'aborted',
      aborted: true,
      already_terminal: false,
    };
  }

  private isWithinBudget(
    iterations: number,
    tokens: number,
    cost: number,
    budget: BudgetConfig
  ): boolean {
    return (
      iterations < budget.max_iterations &&
      tokens < budget.max_tokens &&
      cost < budget.max_cost
    );
  }

  private normalizeDisposition(response: ModelResponse): ModelResponse {
    if (response.disposition === 'final' && response.tool_calls.length > 0) {
      return { ...response, disposition: 'continue' };
    }
    return response;
  }

  private async executeTurnLoop(
    input: TurnInput,
    turn_id: string,
    signal: AbortSignal
  ): Promise<void> {
    let currentPlan: Plan | null = null;
    try {
      const ctx = this.store.loadContext(input.session_id);
      currentPlan = ctx.latestPlan;

      // Persist user message with canonical attachment blocks (no raw binary inline)
      const blocks = input.attachments?.length
        ? this.attachments.mapToModel(input.attachments)
        : undefined;
      this.store.appendMessage({
        session_id: input.session_id,
        role: 'user',
        content: input.content,
        blocks,
        turn_id,
      });

      const activeDomain = ctx.session.domain || 'media';
      const relevantCaps = resolveCapabilities(input.content, undefined, undefined, activeDomain);
      const settingsPrivate = this.store.loadSettingsPrivate();
      const backend = resolveBackend(settingsPrivate);
      const adapter = this.llm.get(backend.provider);
      const budget = settingsPrivate.budget;
      const toolDefs = this.tools.listDefinitions();
      const effectMap = this.tools.getEffectMap();

      const systemPrompt = [
        `ChatCLI-Studio Core Runtime [domain=${activeDomain}].`,
        `Relevant capabilities: ${relevantCaps.map((c) => c.name).join(', ') || 'general'}.`,
      ].join(' ');

      let iteration = 0;

      while (true) {
        if (signal.aborted) {
          this.finalizeTurn(turn_id, 'aborted');
          return;
        }

        const freshMessages = this.store.loadSessionMessages(input.session_id);
        const rawResponse = await adapter.createMessage(backend, {
          system: systemPrompt,
          messages: freshMessages,
          tools: toolDefs,
          relevantCapabilities: relevantCaps,
          iteration,
          domain: activeDomain,
          signal,
          onEvent: (ev) => {
            if (ev.kind === 'text_delta') {
              this.events.emitDelta(input.session_id, turn_id, ev.delta);
            }
          },
        });

        if (signal.aborted) {
          this.finalizeTurn(turn_id, 'aborted');
          return;
        }

        const response = this.normalizeDisposition(rawResponse);
        iteration += 1;

        // Invalid continue without tool_calls -> failed(INVALID_CONTINUE)
        if (response.disposition === 'continue' && response.tool_calls.length === 0) {
          const persisted = this.store.persistModelResponse(
            input.session_id,
            turn_id,
            response,
            iteration
          );
          this.events.notifyCommitted(persisted.events);
          this.finalizeTurn(turn_id, 'failed', {
            code: 'INVALID_CONTINUE',
            stage: 'llm',
            message: 'Model returned continue disposition with empty tool_calls.',
          });
          return;
        }

        // Branch A: No tool_calls -> persist R(n) + model.response -> COMMIT -> notify -> completed
        if (response.tool_calls.length === 0) {
          const persisted = this.store.persistModelResponse(
            input.session_id,
            turn_id,
            response,
            iteration
          );
          this.events.notifyCommitted(persisted.events);
          this.finalizeTurn(turn_id, 'completed');
          return;
        }

        // Branch B: Has tool_calls -> SINGLE persist order:
        // BEGIN persist R(n) + started records + tool.started -> COMMIT -> notify BEFORE dispatch!
        const started = this.store.recordToolsStarted(
          input.session_id,
          turn_id,
          response,
          response.tool_calls,
          effectMap,
          iteration
        );
        this.events.notifyCommitted(started.events);

        // Post-response budget check BEFORE dispatching any call
        const turnNow = this.store.getTurn(turn_id)!;
        const totalTokens = turnNow.usage.input_tokens + turnNow.usage.output_tokens;
        if (!this.isWithinBudget(iteration - 1, totalTokens, turnNow.usage.cost, budget)) {
          // Compensate EVERY unrun call so zero tool calls are ever left orphaned!
          for (const call of response.tool_calls) {
            const compensated: ToolResult = {
              call_id: call.call_id,
              content: `Budget exceeded (iter ${iteration}/${budget.max_iterations}, tokens ${totalTokens}/${budget.max_tokens}, cost $${turnNow.usage.cost.toFixed(4)}/$${budget.max_cost})`,
              is_error: true,
              code: 'BUDGET_EXCEEDED',
              stage: 'orchestrator',
            };
            const done = this.store.recordToolCompleted(input.session_id, turn_id, call, compensated);
            this.events.notifyCommitted(done.events);
          }
          this.finalizeTurn(turn_id, 'failed', {
            code: 'BUDGET_EXCEEDED',
            stage: 'orchestrator',
            message: 'Execution exceeded post-response turn budget.',
          });
          return;
        }

        // Parallel policy: independent read_only run in parallel; write/exec/shared_state sequential
        const orderedResults = await this.dispatchWithPolicy(
          input.session_id,
          turn_id,
          response.tool_calls,
          effectMap,
          signal,
          () => currentPlan,
          (nextPlan) => {
            currentPlan = nextPlan;
            this.events.publish({
              type: 'plan.updated',
              session_id: input.session_id,
              turn_id,
              payload: nextPlan as unknown as Record<string, unknown>,
            });
          }
        );

        // Persist completed records strictly in original call order
        this.events.flushToolOutputs(turn_id);
        for (let i = 0; i < response.tool_calls.length; i++) {
          const call = response.tool_calls[i];
          const res = orderedResults[i];
          const completed = this.store.recordToolCompleted(input.session_id, turn_id, call, res);
          this.events.notifyCommitted(completed.events);
        }

        if (signal.aborted) {
          this.finalizeTurn(turn_id, 'aborted');
          return;
        }
      }
    } catch (err) {
      this.events.flushToolOutputs(turn_id);
      const maybeCode = (err as { code?: string } | null)?.code;
      this.finalizeTurn(turn_id, 'failed', {
        code: maybeCode === 'PROVIDER_ERROR' ? 'PROVIDER_ERROR' : 'TOOL_EXCEPTION',
        stage: maybeCode === 'PROVIDER_ERROR' ? 'llm' : 'orchestrator',
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.turnRegistry.delete(turn_id);
    }
  }

  private async dispatchWithPolicy(
    session_id: string,
    turn_id: string,
    calls: ToolCall[],
    effectMap: Record<string, { effect: string; idempotent: boolean }>,
    signal: AbortSignal,
    getCurrentPlan: () => Plan | null,
    onPlanUpdated: (plan: Plan) => void
  ): Promise<ToolResult[]> {
    const results: ToolResult[] = new Array(calls.length);
    const readOnlyIndices: number[] = [];
    const sequentialIndices: number[] = [];

    for (let i = 0; i < calls.length; i++) {
      const eff = effectMap[calls[i].name]?.effect ?? 'shared_state';
      if (eff === 'read_only') readOnlyIndices.push(i);
      else sequentialIndices.push(i);
    }

    const makeCtx = () => ({
      session_id,
      turn_id,
      signal,
      getCurrentPlan,
      onPlanUpdated,
      onOutput: (channel: 'stdout' | 'stderr', chunk: string) => {
        this.events.publishToolOutput(session_id, turn_id, 'stream', channel, chunk);
      },
    });

    // Run independent read_only tools in parallel
    if (readOnlyIndices.length > 0) {
      await Promise.all(
        readOnlyIndices.map(async (idx) => {
          results[idx] = await this.tools.dispatch(calls[idx], makeCtx());
        })
      );
    }

    // Run write / exec / shared_state tools sequentially
    for (const idx of sequentialIndices) {
      results[idx] = await this.tools.dispatch(calls[idx], makeCtx());
    }

    return results;
  }

  private finalizeTurn(
    turn_id: string,
    state: 'completed' | 'failed' | 'aborted',
    error?: {
      code: NonNullable<ReturnType<ChatCLIStore['getTurn']>>['error'] extends undefined
        ? never
        : NonNullable<NonNullable<ReturnType<ChatCLIStore['getTurn']>>['error']>['code'];
      stage?: 'orchestrator' | 'llm' | 'tool' | 'ui_bridge' | 'external_module';
      message: string;
    }
  ): void {
    const committed = this.store.transitionTurn(turn_id, state, error ? { error } : undefined);
    this.events.flushToolOutputs(turn_id);
    this.events.notifyCommitted(committed.events);
  }
}
