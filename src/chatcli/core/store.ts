/**
 * CHAT-CLI Persistent Transactional Store (σ)
 *
 * IMPORT RULE: Store MUST NOT import any other module in core (only contracts).
 * Browser-native ultra-lightweight backing: localStorage + atomic in-memory WAL transactions.
 * Security invariant: apiKey is stored in a dedicated obfuscated vault key and
 * NEVER enters SettingsPublic, ModelContext, Events, SSE, Logs, or Exports.
 */
import {
  generateId,
  isTerminalState,
  type AttachmentDTO,
  type BudgetConfig,
  type DurableEvent,
  type EventDraft,
  type LoadContextResult,
  type MessageRecord,
  type ModelResponse,
  type Plan,
  type SessionDTO,
  type SettingsPrivate,
  type SettingsPublic,
  type SettingsWriteDTO,
  type StorageRef,
  type StoreBackupPayload,
  type ToolCall,
  type ToolCallRecord,
  type ToolEffect,
  type ToolResult,
  type TurnRecord,
  type TurnState,
  type Usage,
} from './contracts.ts';

const STORE_KEY = 'chatcli_core_store_v1';
const VAULT_KEY = 'chatcli_core_secret_vault_v1';

interface StoreSchema {
  sessions: Record<string, SessionDTO>;
  messages: MessageRecord[];
  turns: Record<string, TurnRecord>;
  toolCalls: Record<string, ToolCallRecord>;
  events: DurableEvent[];
  attachments: Record<string, AttachmentDTO>;
  attachmentBlobs: Record<string, StorageRef>;
  sessionSeq: Record<string, number>;
  settingsMeta: {
    provider: SettingsPrivate['provider'];
    model: string;
    baseUrl?: string;
    autoFallbackToLocal: boolean;
    budget: BudgetConfig;
  };
}

export interface RecoveryReport {
  interruptedTurns: string[];
  unknownToolCalls: string[];
}

export interface CommitResult<T = unknown> {
  value: T;
  events: DurableEvent[];
}

const DEFAULT_BUDGET: BudgetConfig = {
  max_iterations: 8,
  max_tokens: 16000,
  max_cost: 0.5,
};

function encodeSecret(raw: string): string {
  // Lightweight vault encoding (browser has no OS Keychain; separates secrets from public state).
  // Never store plaintext apiKey inside StoreSchema or SettingsPublic.
  if (!raw) return '';
  const bytes = new TextEncoder().encode(raw);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += String.fromCharCode(bytes[i] ^ 0x5a);
  }
  return `v1:${btoa(out)}`;
}

function decodeSecret(encoded: string): string {
  if (!encoded || !encoded.startsWith('v1:')) return '';
  try {
    const bin = atob(encoded.slice(3));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i) ^ 0x5a;
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return '';
  }
}

export class ChatCLIStore {
  private data: StoreSchema;
  private secretCache = '';
  private txActive = false;
  private readonly ephemeral: boolean;

  constructor(options: { ephemeral?: boolean } = {}) {
    this.ephemeral = Boolean(options.ephemeral);
    this.data = this.ephemeral ? this.emptySchema() : this.load();
    this.secretCache = this.ephemeral ? '' : this.loadVaultSecret();
    if (Object.keys(this.data.sessions).length === 0) {
      this.createSession({ title: 'Osmo Pocket 3 — Studio', domain: 'media' });
    }
  }

  private emptySchema(): StoreSchema {
    return {
      sessions: {},
      messages: [],
      turns: {},
      toolCalls: {},
      events: [],
      attachments: {},
      attachmentBlobs: {},
      sessionSeq: {},
      settingsMeta: {
        provider: 'local',
        model: 'chatcli-studio-router',
        baseUrl: '',
        autoFallbackToLocal: true,
        budget: { ...DEFAULT_BUDGET },
      },
    };
  }

  private load(): StoreSchema {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<StoreSchema>;
        return {
          ...this.emptySchema(),
          ...parsed,
          settingsMeta: {
            ...this.emptySchema().settingsMeta,
            ...parsed.settingsMeta,
            budget: {
              ...DEFAULT_BUDGET,
              ...parsed.settingsMeta?.budget,
            },
          },
        };
      }
    } catch {
      // Fallback to empty schema if storage is corrupt.
    }
    return this.emptySchema();
  }

  private loadVaultSecret(): string {
    try {
      return decodeSecret(localStorage.getItem(VAULT_KEY) || '');
    } catch {
      return '';
    }
  }

  private saveVaultSecret(secret: string) {
    this.secretCache = secret;
    if (this.ephemeral) return;
    try {
      if (!secret) localStorage.removeItem(VAULT_KEY);
      else localStorage.setItem(VAULT_KEY, encodeSecret(secret));
    } catch {
      // Ignore storage quota issues.
    }
  }

  private flush() {
    if (this.ephemeral) return;
    try {
      // Keep event & message footprints ultra-lightweight in browser storage
      if (this.data.events.length > 600) {
        this.data.events = this.data.events.slice(-600);
      }
      if (this.data.messages.length > 300) {
        this.data.messages = this.data.messages.slice(-300);
      }
      localStorage.setItem(STORE_KEY, JSON.stringify(this.data));
    } catch {
      // Ignore storage quota issues.
    }
  }

  /**
   * Synchronous atomic transaction with snapshot rollback on error.
   * Mirrors SQLite BEGIN -> writes -> COMMIT / ROLLBACK semantics.
   */
  runTransaction<T>(fn: () => T): T {
    if (this.txActive) {
      return fn();
    }
    this.txActive = true;
    const backup = JSON.stringify(this.data);
    try {
      const result = fn();
      this.flush();
      return result;
    } catch (err) {
      this.data = JSON.parse(backup) as StoreSchema;
      throw err;
    } finally {
      this.txActive = false;
    }
  }

  // =========================================================================
  // SESSIONS
  // =========================================================================
  listSessions(): SessionDTO[] {
    return Object.values(this.data.sessions).sort((a, b) =>
      b.updated_at.localeCompare(a.updated_at)
    );
  }

  getSession(session_id: string): SessionDTO | null {
    return this.data.sessions[session_id] ?? null;
  }

  createSession(metadata: { title?: string; domain?: string; [k: string]: unknown } = {}): SessionDTO {
    const now = new Date().toISOString();
    const session_id = generateId('ses');
    const session: SessionDTO = {
      session_id,
      title: String(metadata.title || `Session ${Object.keys(this.data.sessions).length + 1}`),
      domain: String(metadata.domain || 'media'),
      metadata,
      created_at: now,
      updated_at: now,
      active_turn_id: null,
      last_seq: 0,
    };
    this.runTransaction(() => {
      this.data.sessions[session_id] = session;
      this.data.sessionSeq[session_id] = 0;
    });
    return session;
  }

  loadSessionMessages(session_id: string): MessageRecord[] {
    return this.data.messages.filter((m) => m.session_id === session_id);
  }

  appendMessage(msg: Omit<MessageRecord, 'message_id' | 'timestamp'>): MessageRecord {
    const record: MessageRecord = {
      ...msg,
      message_id: generateId('msg'),
      timestamp: new Date().toISOString(),
    };
    this.runTransaction(() => {
      this.data.messages.push(record);
      const ses = this.data.sessions[msg.session_id];
      if (ses) ses.updated_at = record.timestamp;
    });
    return record;
  }

  loadContext(session_id: string): LoadContextResult {
    const session = this.data.sessions[session_id];
    if (!session) throw new Error(`Session not found: ${session_id}`);
    const messages = this.loadSessionMessages(session_id);
    const settingsPublic = this.loadSettingsPublic();
    const attachments = Object.values(this.data.attachments).filter(
      (a) => a.session_id === session_id
    );
    const latestPlan = this.getLatestPlan(session_id);
    return { session, messages, settingsPublic, attachments, latestPlan };
  }

  private getLatestPlan(session_id: string): Plan | null {
    for (let i = this.data.events.length - 1; i >= 0; i--) {
      const ev = this.data.events[i];
      if (ev.session_id === session_id && ev.type === 'plan.updated') {
        return ev.payload as unknown as Plan;
      }
    }
    return null;
  }

  // =========================================================================
  // SETTINGS (apiKey write-only, strictly isolated from SettingsPublic)
  // =========================================================================
  /** INTERNAL — ONLY LLM path may call this! */
  loadSettingsPrivate(): SettingsPrivate {
    return {
      provider: this.data.settingsMeta.provider,
      model: this.data.settingsMeta.model,
      baseUrl: this.data.settingsMeta.baseUrl,
      autoFallbackToLocal: this.data.settingsMeta.autoFallbackToLocal !== false,
      apiKey: this.secretCache,
      budget: { ...this.data.settingsMeta.budget },
    };
  }

  loadSettingsPublic(): SettingsPublic {
    const key = this.secretCache;
    return {
      provider: this.data.settingsMeta.provider,
      model: this.data.settingsMeta.model,
      baseUrl: this.data.settingsMeta.baseUrl,
      autoFallbackToLocal: this.data.settingsMeta.autoFallbackToLocal !== false,
      hasApiKey: key.length > 0,
      apiKeyLast4: key.length >= 4 ? key.slice(-4) : key ? '****' : '',
      budget: { ...this.data.settingsMeta.budget },
    };
  }

  saveSettings(dto: SettingsWriteDTO): SettingsPublic {
    this.runTransaction(() => {
      if (dto.provider) this.data.settingsMeta.provider = dto.provider;
      if (dto.model !== undefined && dto.model.trim()) {
        this.data.settingsMeta.model = dto.model.trim();
      }
      if (dto.baseUrl !== undefined) {
        this.data.settingsMeta.baseUrl = dto.baseUrl.trim();
      }
      if (typeof dto.autoFallbackToLocal === 'boolean') {
        this.data.settingsMeta.autoFallbackToLocal = dto.autoFallbackToLocal;
      }
      if (dto.budget) {
        this.data.settingsMeta.budget = {
          max_iterations: Math.max(
            1,
            Math.min(20, Number(dto.budget.max_iterations ?? this.data.settingsMeta.budget.max_iterations))
          ),
          max_tokens: Math.max(
            500,
            Math.min(200000, Number(dto.budget.max_tokens ?? this.data.settingsMeta.budget.max_tokens))
          ),
          max_cost: Math.max(
            0.01,
            Math.min(50, Number(dto.budget.max_cost ?? this.data.settingsMeta.budget.max_cost))
          ),
        };
      }
    });
    if (dto.clearApiKey) {
      this.saveVaultSecret('');
    } else if (typeof dto.apiKey === 'string' && dto.apiKey.trim().length > 0) {
      this.saveVaultSecret(dto.apiKey.trim());
    }
    return this.loadSettingsPublic();
  }

  updateSessionDomain(session_id: string, domain: string): SessionDTO | null {
    const ses = this.data.sessions[session_id];
    if (!ses) return null;
    this.runTransaction(() => {
      ses.domain = domain;
      ses.updated_at = new Date().toISOString();
    });
    return ses;
  }

  // =========================================================================
  // SECRET-FREE JSON BACKUP EXPORT / IMPORT (localStorage portability)
  // =========================================================================
  exportBackup(): StoreBackupPayload {
    const clone = JSON.parse(JSON.stringify(this.data)) as StoreSchema;
    // Belt-and-suspenders: never export any apiKey field even if injected
    const safeMeta = {
      provider: clone.settingsMeta.provider,
      model: clone.settingsMeta.model,
      baseUrl: clone.settingsMeta.baseUrl ?? '',
      autoFallbackToLocal: clone.settingsMeta.autoFallbackToLocal !== false,
      budget: { ...DEFAULT_BUDGET, ...clone.settingsMeta.budget },
    };
    return {
      version: 1,
      exported_at: new Date().toISOString(),
      sessions: clone.sessions,
      messages: clone.messages,
      turns: clone.turns,
      toolCalls: clone.toolCalls,
      events: clone.events,
      attachments: clone.attachments,
      attachmentBlobs: clone.attachmentBlobs,
      sessionSeq: clone.sessionSeq,
      settingsMeta: safeMeta,
    };
  }

  importBackup(raw: unknown): { sessions: number; messages: number; events: number } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid backup JSON: expected object root.');
    }
    const obj = raw as Record<string, unknown>;
    if (obj.version !== 1) {
      throw new Error(`Unsupported backup version: ${String(obj.version ?? 'missing')}`);
    }
    if (!obj.sessions || typeof obj.sessions !== 'object' || Array.isArray(obj.sessions)) {
      throw new Error('Invalid backup JSON: missing sessions map.');
    }
    const empty = this.emptySchema();
    const incomingMeta = (obj.settingsMeta && typeof obj.settingsMeta === 'object'
      ? (obj.settingsMeta as Record<string, unknown>)
      : {}) as Partial<StoreSchema['settingsMeta']>;

    const nextData: StoreSchema = {
      sessions: obj.sessions as Record<string, SessionDTO>,
      messages: Array.isArray(obj.messages) ? (obj.messages as MessageRecord[]) : [],
      turns: obj.turns && typeof obj.turns === 'object' && !Array.isArray(obj.turns)
        ? (obj.turns as Record<string, TurnRecord>)
        : {},
      toolCalls: obj.toolCalls && typeof obj.toolCalls === 'object' && !Array.isArray(obj.toolCalls)
        ? (obj.toolCalls as Record<string, ToolCallRecord>)
        : {},
      events: Array.isArray(obj.events) ? (obj.events as DurableEvent[]) : [],
      attachments: obj.attachments && typeof obj.attachments === 'object' && !Array.isArray(obj.attachments)
        ? (obj.attachments as Record<string, AttachmentDTO>)
        : {},
      attachmentBlobs: obj.attachmentBlobs && typeof obj.attachmentBlobs === 'object' && !Array.isArray(obj.attachmentBlobs)
        ? (obj.attachmentBlobs as Record<string, StorageRef>)
        : {},
      sessionSeq: obj.sessionSeq && typeof obj.sessionSeq === 'object' && !Array.isArray(obj.sessionSeq)
        ? (obj.sessionSeq as Record<string, number>)
        : {},
      settingsMeta: {
        provider: incomingMeta.provider ?? empty.settingsMeta.provider,
        model: typeof incomingMeta.model === 'string' && incomingMeta.model.trim()
          ? incomingMeta.model.trim()
          : empty.settingsMeta.model,
        baseUrl: typeof incomingMeta.baseUrl === 'string' ? incomingMeta.baseUrl.trim() : '',
        autoFallbackToLocal: incomingMeta.autoFallbackToLocal !== false,
        budget: {
          ...DEFAULT_BUDGET,
          ...(incomingMeta.budget && typeof incomingMeta.budget === 'object' ? incomingMeta.budget : {}),
        },
      },
    };

    if (Object.keys(nextData.sessions).length === 0) {
      throw new Error('Backup contains zero sessions.');
    }

    this.runTransaction(() => {
      this.data = nextData;
    });

    return {
      sessions: Object.keys(this.data.sessions).length,
      messages: this.data.messages.length,
      events: this.data.events.length,
    };
  }

  // =========================================================================
  // ATTACHMENTS
  // =========================================================================
  saveAttachment(dto: AttachmentDTO, ref: StorageRef): CommitResult<AttachmentDTO> {
    return this.runTransaction(() => {
      this.data.attachments[dto.id] = dto;
      this.data.attachmentBlobs[dto.id] = ref;
      const ev = this.appendEvent({
        type: 'attachment.created',
        session_id: dto.session_id,
        turn_id: 'system',
        payload: { ...dto },
      });
      return { value: dto, events: [ev] };
    });
  }

  resolveAttachment(id: string): StorageRef | null {
    return this.data.attachmentBlobs[id] ?? null;
  }

  getAttachment(id: string): AttachmentDTO | null {
    return this.data.attachments[id] ?? null;
  }

  // =========================================================================
  // TURNS & ATOMIC CLAIM / IDEMPOTENCY
  // =========================================================================
  findTurnByClientRequestId(session_id: string, client_request_id: string): TurnRecord | null {
    return (
      Object.values(this.data.turns).find(
        (t) => t.session_id === session_id && t.client_request_id === client_request_id
      ) ?? null
    );
  }

  getTurn(turn_id: string): TurnRecord | null {
    return this.data.turns[turn_id] ?? null;
  }

  getTurnsForSession(session_id: string): TurnRecord[] {
    return Object.values(this.data.turns)
      .filter((t) => t.session_id === session_id)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  createTurn(session_id: string, client_request_id: string): CommitResult<TurnRecord> {
    return this.runTransaction(() => {
      const existing = this.findTurnByClientRequestId(session_id, client_request_id);
      if (existing) {
        return { value: existing, events: [] };
      }
      const now = new Date().toISOString();
      const turn: TurnRecord = {
        turn_id: generateId('turn'),
        session_id,
        client_request_id,
        state: 'created',
        terminal_state: null,
        response: '',
        usage: { input_tokens: 0, output_tokens: 0, cost: 0 },
        iterations: 0,
        created_at: now,
        updated_at: now,
      };
      this.data.turns[turn.turn_id] = turn;
      const ev = this.appendEvent({
        type: 'turn.created',
        session_id,
        turn_id: turn.turn_id,
        payload: { turn_id: turn.turn_id, client_request_id, state: 'created' },
      });
      return { value: turn, events: [ev] };
    });
  }

  claimTurn(session_id: string, turn_id: string): CommitResult<{ claimed: boolean; reason?: string }> {
    return this.runTransaction(() => {
      const session = this.data.sessions[session_id];
      const turn = this.data.turns[turn_id];
      if (!session || !turn) return { value: { claimed: false, reason: 'NOT_FOUND' }, events: [] };
      if (session.active_turn_id && session.active_turn_id !== turn_id) {
        return { value: { claimed: false, reason: 'SESSION_BUSY' }, events: [] };
      }
      session.active_turn_id = turn_id;
      session.updated_at = new Date().toISOString();
      turn.state = 'running';
      turn.updated_at = session.updated_at;
      const ev = this.appendEvent({
        type: 'turn.running',
        session_id,
        turn_id,
        payload: { turn_id, state: 'running' },
      });
      return { value: { claimed: true }, events: [ev] };
    });
  }

  transitionTurn(
    turn_id: string,
    state: TurnState,
    extra?: { error?: NonNullable<TurnRecord['error']>; usage?: Usage; iterations?: number }
  ): CommitResult<TurnRecord> {
    return this.runTransaction(() => {
      const turn = this.data.turns[turn_id];
      if (!turn) throw new Error(`Turn not found: ${turn_id}`);

      // Invariant: Terminal state is immutable; transition is idempotent.
      if (isTerminalState(turn.state)) {
        return { value: turn, events: [] };
      }

      turn.state = state;
      turn.updated_at = new Date().toISOString();
      if (extra?.usage) turn.usage = { ...extra.usage };
      if (extra?.iterations !== undefined) turn.iterations = extra.iterations;
      if (extra?.error) turn.error = extra.error;

      const events: DurableEvent[] = [];
      if (isTerminalState(state)) {
        turn.terminal_state = state;
        const ses = this.data.sessions[turn.session_id];
        if (ses && ses.active_turn_id === turn_id) {
          ses.active_turn_id = null;
          ses.updated_at = turn.updated_at;
        }
        events.push(
          this.appendEvent({
            type: `turn.${state}`,
            session_id: turn.session_id,
            turn_id,
            payload: {
              turn_id,
              state,
              terminal_state: state,
              usage: turn.usage,
              iterations: turn.iterations,
              error: turn.error ?? null,
            },
          })
        );
      }
      return { value: turn, events };
    });
  }

  // =========================================================================
  // PERSIST ORDER: ModelResponse / ToolStarted / ToolCompleted
  // =========================================================================
  persistModelResponse(
    session_id: string,
    turn_id: string,
    response: ModelResponse,
    iterations: number
  ): CommitResult<TurnRecord> {
    return this.runTransaction(() => {
      const turn = this.data.turns[turn_id];
      if (!turn) throw new Error(`Turn not found: ${turn_id}`);
      turn.usage = {
        input_tokens: turn.usage.input_tokens + response.usage.input_tokens,
        output_tokens: turn.usage.output_tokens + response.usage.output_tokens,
        cost: Number((turn.usage.cost + response.usage.cost).toFixed(6)),
      };
      turn.iterations = iterations;
      if (response.text) {
        turn.response = turn.response
          ? `${turn.response}\n${response.text}`.trim()
          : response.text;
        this.data.messages.push({
          message_id: generateId('msg'),
          session_id,
          role: 'assistant',
          content: response.text,
          turn_id,
          timestamp: new Date().toISOString(),
        });
      }
      const ev = this.appendEvent({
        type: 'model.response',
        session_id,
        turn_id,
        payload: {
          text: response.text,
          disposition: response.disposition,
          usage: response.usage,
          total_usage: turn.usage,
          tool_call_count: response.tool_calls.length,
        },
      });
      return { value: turn, events: [ev] };
    });
  }

  /**
   * SINGLE transaction: persist R(n) + ToolCallRecord(started) for every call + tool.started events.
   * Must COMMIT before Orchestrator dispatches any tool!
   */
  recordToolsStarted(
    session_id: string,
    turn_id: string,
    response: ModelResponse,
    calls: ToolCall[],
    effects: Record<string, { effect: ToolEffect; idempotent: boolean }>,
    iterations: number
  ): CommitResult<ToolCallRecord[]> {
    return this.runTransaction(() => {
      const events: DurableEvent[] = [];
      const turn = this.data.turns[turn_id];
      if (!turn) throw new Error(`Turn not found: ${turn_id}`);

      turn.usage = {
        input_tokens: turn.usage.input_tokens + response.usage.input_tokens,
        output_tokens: turn.usage.output_tokens + response.usage.output_tokens,
        cost: Number((turn.usage.cost + response.usage.cost).toFixed(6)),
      };
      turn.iterations = iterations;

      if (response.text) {
        turn.response = turn.response
          ? `${turn.response}\n${response.text}`.trim()
          : response.text;
      }

      this.data.messages.push({
        message_id: generateId('msg'),
        session_id,
        role: 'assistant',
        content: response.text || '',
        tool_calls: calls,
        turn_id,
        timestamp: new Date().toISOString(),
      });

      events.push(
        this.appendEvent({
          type: 'model.response',
          session_id,
          turn_id,
          payload: {
            text: response.text,
            disposition: response.disposition,
            usage: response.usage,
            total_usage: turn.usage,
            tool_call_count: calls.length,
          },
        })
      );

      const startedRecords: ToolCallRecord[] = [];
      const now = new Date().toISOString();
      for (const call of calls) {
        const meta = effects[call.name] ?? { effect: 'shared_state', idempotent: false };
        const rec: ToolCallRecord = {
          call_id: call.call_id,
          turn_id,
          session_id,
          tool_name: call.name,
          arguments: call.arguments,
          effect: meta.effect,
          idempotent: meta.idempotent,
          status: 'started',
          started_at: now,
          completed_at: null,
          result: null,
          error: null,
        };
        this.data.toolCalls[call.call_id] = rec;
        startedRecords.push(rec);
        events.push(
          this.appendEvent({
            type: 'tool.started',
            session_id,
            turn_id,
            payload: {
              call_id: call.call_id,
              tool_name: call.name,
              arguments: call.arguments,
              effect: rec.effect,
            },
          })
        );
      }
      return { value: startedRecords, events };
    });
  }

  recordToolCompleted(
    session_id: string,
    turn_id: string,
    call: ToolCall,
    result: ToolResult
  ): CommitResult<ToolCallRecord> {
    return this.runTransaction(() => {
      const rec = this.data.toolCalls[call.call_id];
      const now = new Date().toISOString();
      if (rec) {
        rec.status = 'completed';
        rec.completed_at = now;
        rec.result = result;
        rec.error = result.is_error ? result.content : null;
      }
      this.data.messages.push({
        message_id: generateId('msg'),
        session_id,
        role: 'tool',
        content: result.content,
        tool_call_id: call.call_id,
        tool_name: call.name,
        is_error: result.is_error,
        error_code: result.code,
        stage: result.stage,
        module_slot: result.module_slot,
        raw_data: result.data,
        turn_id,
        timestamp: now,
      });
      const ev = this.appendEvent({
        type: 'tool.completed',
        session_id,
        turn_id,
        payload: {
          call_id: call.call_id,
          tool_name: call.name,
          is_error: result.is_error,
          code: result.code ?? null,
          stage: result.stage ?? null,
          module_slot: result.module_slot ?? null,
          content: result.content,
        },
      });
      return {
        value: rec ?? {
          call_id: call.call_id,
          turn_id,
          session_id,
          tool_name: call.name,
          arguments: call.arguments,
          effect: 'shared_state',
          idempotent: false,
          status: 'completed',
          started_at: now,
          completed_at: now,
          result,
          error: result.is_error ? result.content : null,
        },
        events: [ev],
      };
    });
  }

  getToolRecordsForTurn(turn_id: string): ToolCallRecord[] {
    return Object.values(this.data.toolCalls).filter((r) => r.turn_id === turn_id);
  }

  getToolRecordsForSession(session_id: string): ToolCallRecord[] {
    return Object.values(this.data.toolCalls).filter((r) => r.session_id === session_id);
  }

  // =========================================================================
  // EVENTS (Atomic monotonic seq allocation per session)
  // =========================================================================
  appendEvent(draft: EventDraft): DurableEvent {
    const nextSeq = (this.data.sessionSeq[draft.session_id] ?? 0) + 1;
    const event: DurableEvent = {
      seq: nextSeq,
      type: draft.type,
      session_id: draft.session_id,
      turn_id: draft.turn_id,
      payload: draft.payload,
      timestamp: new Date().toISOString(),
    };
    this.runTransaction(() => {
      this.data.sessionSeq[draft.session_id] = nextSeq;
      this.data.events.push(event);
      const ses = this.data.sessions[draft.session_id];
      if (ses) {
        ses.last_seq = nextSeq;
        ses.updated_at = event.timestamp;
      }
    });
    return event;
  }

  replayEvents(session_id: string, from_seq = 0): DurableEvent[] {
    return this.data.events
      .filter((e) => e.session_id === session_id && e.seq > from_seq)
      .sort((a, b) => a.seq - b.seq);
  }

  getLatestSeq(session_id: string): number {
    return this.data.sessionSeq[session_id] ?? 0;
  }

  // =========================================================================
  // STARTUP CRASH RECOVERY
  // =========================================================================
  markInterruptedOnStartup(activeTurnIds: Set<string>): RecoveryReport {
    const interruptedTurns: string[] = [];
    const unknownToolCalls: string[] = [];

    this.runTransaction(() => {
      const now = new Date().toISOString();
      for (const turn of Object.values(this.data.turns)) {
        if ((turn.state === 'created' || turn.state === 'running') && !activeTurnIds.has(turn.turn_id)) {
          turn.state = 'failed';
          turn.terminal_state = 'failed';
          turn.error = {
            code: 'INTERRUPTED_BY_RESTART',
            message: 'Turn was interrupted by application restart.',
          };
          turn.updated_at = now;
          const ses = this.data.sessions[turn.session_id];
          if (ses && ses.active_turn_id === turn.turn_id) {
            ses.active_turn_id = null;
          }
          this.appendEvent({
            type: 'turn.failed',
            session_id: turn.session_id,
            turn_id: turn.turn_id,
            payload: {
              turn_id: turn.turn_id,
              state: 'failed',
              error: turn.error,
            },
          });
          interruptedTurns.push(turn.turn_id);
        }
      }

      for (const rec of Object.values(this.data.toolCalls)) {
        if (rec.status === 'started') {
          rec.status = 'unknown_after_crash';
          rec.completed_at = now;
          rec.error = 'Process restarted before tool completion was persisted.';
          unknownToolCalls.push(rec.call_id);
        }
      }
    });

    return { interruptedTurns, unknownToolCalls };
  }
}
