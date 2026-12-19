/**
 * CHAT-CLI Canonical Contracts (Specification Baseline — Fixed)
 * Vendor-specific types MUST stay inside llm.ts and never appear here.
 */

export type TurnState = 'created' | 'running' | 'completed' | 'failed' | 'aborted';
export type TerminalTurnState = 'completed' | 'failed' | 'aborted';
export type ToolStatus = 'started' | 'completed' | 'unknown_after_crash';
export type ToolEffect = 'read_only' | 'write' | 'exec' | 'shared_state';
export type Disposition = 'final' | 'continue';
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
export type ProviderId = 'local' | 'openai' | 'anthropic' | 'google';
export type RiskLevel = 'low' | 'medium' | 'high';

export type PipelineStage =
  | 'orchestrator'
  | 'llm'
  | 'tool'
  | 'ui_bridge'
  | 'external_module';

export type ErrorCode =
  | 'SESSION_BUSY'
  | 'INVALID_CONTINUE'
  | 'BUDGET_EXCEEDED'
  | 'INTERRUPTED_BY_RESTART'
  | 'INVALID_SCHEMA'
  | 'UNKNOWN_TOOL'
  | 'TOOL_EXCEPTION'
  | 'MODULE_NOT_IMPORTED'
  | 'NOT_CONNECTED'
  | 'CANCELLED'
  | 'ATTACHMENT_INVALID'
  | 'NOT_FOUND'
  | 'PROVIDER_ERROR';

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cost: number;
}

export interface BudgetConfig {
  max_iterations: number;
  max_tokens: number;
  max_cost: number;
}

export interface ToolCall {
  call_id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolResult {
  call_id: string;
  content: string;
  is_error: boolean;
  code?: ErrorCode;
  stage?: PipelineStage;
  module_slot?: string;
  data?: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, string>;
  effect: ToolEffect;
  risk_level: RiskLevel;
  idempotent: boolean;
}

export interface ModelResponse {
  text: string;
  tool_calls: ToolCall[];
  disposition: Disposition;
  usage: Usage;
}

export type ModelEvent =
  | { kind: 'text_delta'; delta: string }
  | { kind: 'tool_call_delta'; call_id: string; name?: string; delta: string }
  | { kind: 'usage_updated'; usage: Usage }
  | { kind: 'response_completed'; response: ModelResponse };

export type CanonicalContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment_id: string; mime_type: string; filename: string; preview_url?: string }
  | { type: 'document'; attachment_id: string; mime_type: string; filename: string; size: number }
  | { type: 'file_ref'; attachment_id: string; filename: string; mime_type: string; size: number };

export interface MessageRecord {
  message_id: string;
  session_id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  blocks?: CanonicalContentBlock[];
  tool_call_id?: string;
  tool_name?: string;
  is_error?: boolean;
  error_code?: ErrorCode;
  stage?: PipelineStage;
  module_slot?: string;
  raw_data?: unknown;
  tool_calls?: ToolCall[];
  turn_id?: string;
  timestamp: string;
}

export interface SessionDTO {
  session_id: string;
  title: string;
  domain: string;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  active_turn_id: string | null;
  last_seq: number;
}

export interface AttachmentDTO {
  id: string;
  session_id: string;
  filename: string;
  mime_type: string;
  size: number;
  storage_ref: string;
  created_at: string;
}

export interface StorageRef {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
  storage_ref: string;
  text_preview?: string;
  data_url?: string;
}

export interface SettingsPrivate {
  provider: ProviderId;
  model: string;
  apiKey: string;
  baseUrl?: string;
  autoFallbackToLocal: boolean;
  budget: BudgetConfig;
}

export interface SettingsPublic {
  provider: ProviderId;
  model: string;
  baseUrl?: string;
  autoFallbackToLocal: boolean;
  hasApiKey: boolean;
  apiKeyLast4: string;
  budget: BudgetConfig;
}

export interface SettingsWriteDTO {
  provider?: ProviderId;
  model?: string;
  apiKey?: string; // write-only, empty string keeps existing key unless clearApiKey=true
  clearApiKey?: boolean;
  baseUrl?: string;
  autoFallbackToLocal?: boolean;
  budget?: Partial<BudgetConfig>;
}

export interface Task {
  id: string;
  description: string;
  status: TaskStatus;
  result?: string;
}

export interface Plan {
  plan_id: string;
  turn_id: string;
  tasks: Task[];
  updated_at: string;
}

export interface CapabilityDTO {
  name: string;
  description: string;
  trigger_terms: string[];
  instructions: string;
  domain?: string;
  score?: number;
}

export interface DomainQuickCommand {
  label: string;
  cmd: string;
  description: string;
}

export interface StoreBackupPayload {
  version: 1;
  exported_at: string;
  sessions: Record<string, SessionDTO>;
  messages: MessageRecord[];
  turns: Record<string, TurnRecord>;
  toolCalls: Record<string, ToolCallRecord>;
  events: DurableEvent[];
  attachments: Record<string, AttachmentDTO>;
  attachmentBlobs: Record<string, StorageRef>;
  sessionSeq: Record<string, number>;
  settingsMeta: {
    provider: ProviderId;
    model: string;
    baseUrl?: string;
    autoFallbackToLocal: boolean;
    budget: BudgetConfig;
  };
}

export interface TurnInput {
  session_id: string;
  client_request_id: string;
  content: string;
  attachments?: string[]; // attachment IDs only, never inline huge binary
  metadata?: Record<string, unknown>;
}

export interface TurnHandle {
  turn_id: string;
  session_id: string;
  state: TurnState;
  events_ref: string;
  deduplicated: boolean;
}

export interface TurnRecord {
  turn_id: string;
  session_id: string;
  client_request_id: string;
  state: TurnState;
  terminal_state: TerminalTurnState | null;
  response: string;
  usage: Usage;
  iterations: number;
  error?: { code: ErrorCode; message: string; stage?: PipelineStage };
  created_at: string;
  updated_at: string;
}

export interface ToolCallRecord {
  call_id: string;
  turn_id: string;
  session_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  effect: ToolEffect;
  idempotent: boolean;
  status: ToolStatus;
  started_at: string;
  completed_at: string | null;
  result: ToolResult | null;
  error: string | null;
}

export interface TurnResult {
  turn_id: string;
  state: TurnState;
  terminal_state: TerminalTurnState | null;
  response: string;
  execution_results: ToolResult[];
  usage: Usage;
  error?: { code: ErrorCode; message: string; stage?: PipelineStage };
}

export interface AbortResult {
  turn_id: string;
  state: TurnState;
  aborted: boolean;
  already_terminal: boolean;
}

export type DurableEventType =
  | 'turn.created'
  | 'turn.running'
  | 'turn.completed'
  | 'turn.failed'
  | 'turn.aborted'
  | 'model.response'
  | 'tool.started'
  | 'tool.output'
  | 'tool.completed'
  | 'plan.updated'
  | 'attachment.created';

export type EphemeralEventType = 'model.delta';
export type EventType = DurableEventType | EphemeralEventType;

export interface EventDraft {
  type: DurableEventType;
  session_id: string;
  turn_id: string;
  payload: Record<string, unknown>;
}

export interface DurableEvent {
  seq: number;
  type: DurableEventType;
  session_id: string;
  turn_id: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface EphemeralEvent {
  seq: null;
  type: EphemeralEventType;
  session_id: string;
  turn_id: string;
  payload: { delta: string };
  timestamp: string;
}

export type StudioEvent = DurableEvent | EphemeralEvent;

export interface LoadContextResult {
  session: SessionDTO;
  messages: MessageRecord[];
  settingsPublic: SettingsPublic;
  attachments: AttachmentDTO[];
  latestPlan: Plan | null;
}

export interface ConformanceCheck {
  id: string;
  invariant: string;
  module: string;
  status: 'pass' | 'warn';
  detail: string;
}

export type TaskKind =
  | 'media-capture'
  | 'media-edit'
  | 'workspace-config'
  | 'system-diagnostics'
  | 'coding-spec'
  | 'multi-step-plan'
  | 'general-query';

export type DeploymentUnitId = 'client' | 'server' | 'worker' | 'postgres' | 'ext-idp' | 'ext-model';

export interface DeploymentUnit {
  id: DeploymentUnitId;
  label: string;
  kind: 'runtime' | 'external';
  logical_components: string[];
  runtime_mapping: string;
}

export interface TaskClassification {
  kind: TaskKind;
  label: string;
  execution_policy: 'parallel_read_only' | 'sequential_mutation' | 'hybrid_plan' | 'direct_response';
  logical_components: string[];
  deployment_units: DeploymentUnitId[];
  matched_capabilities: string[];
  is_multi_step: boolean;
}

export const TERMINAL_STATES = new Set<TurnState>(['completed', 'failed', 'aborted']);

export function isTerminalState(state: TurnState): state is TerminalTurnState {
  return TERMINAL_STATES.has(state);
}

export function generateId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
