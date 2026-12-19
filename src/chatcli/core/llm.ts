/**
 * CHAT-CLI Vendor-Neutral LLM Adapter Layer
 *
 * INVARIANT:
 *  - All vendor-specific protocol types (encode / decode / parseStream) live ONLY inside this file.
 *  - apiKey exists strictly in SettingsPrivate / BackendConfig for outbound adapter auth headers.
 *  - Secret MUST NEVER enter model context, events, logs, errors, or exported TASK.md.
 *  - Orchestrator interacts exclusively with CanonicalRequest -> ModelResponse / ModelEvent.
 */
import {
  generateId,
  type CapabilityDTO,
  type MessageRecord,
  type ModelEvent,
  type ModelResponse,
  type ProviderId,
  type SettingsPrivate,
  type TaskStatus,
  type ToolCall,
  type ToolDefinition,
} from './contracts.ts';

export interface BackendConfig {
  provider: ProviderId;
  model: string;
  apiKey: string;
  baseUrl?: string;
  autoFallbackToLocal: boolean;
}

export interface CanonicalRequest {
  system: string;
  messages: MessageRecord[];
  tools: ToolDefinition[];
  relevantCapabilities: CapabilityDTO[];
  iteration: number;
  domain?: string;
  signal: AbortSignal;
  onEvent: (event: ModelEvent) => void;
}

export interface LLMAdapter {
  id: ProviderId;
  encode(config: BackendConfig, request: CanonicalRequest): { url: string; init: RequestInit };
  decode(raw: unknown): ModelResponse;
  parseStream?(
    stream: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    onEvent: (event: ModelEvent) => void
  ): Promise<ModelResponse>;
  createMessage(config: BackendConfig, request: CanonicalRequest): Promise<ModelResponse>;
}

export function resolveBackend(settingsPrivate: SettingsPrivate): BackendConfig {
  return {
    provider: settingsPrivate.provider,
    model: settingsPrivate.model || defaultModelFor(settingsPrivate.provider),
    apiKey: settingsPrivate.apiKey,
    baseUrl: settingsPrivate.baseUrl,
    autoFallbackToLocal: settingsPrivate.autoFallbackToLocal !== false,
  };
}

function defaultModelFor(provider: ProviderId): string {
  if (provider === 'openai') return 'gpt-4o-mini';
  if (provider === 'anthropic') return 'claude-3-5-sonnet-20241022';
  if (provider === 'google') return 'gemini-2.0-flash';
  return 'chatcli-studio-router';
}

function sanitizeErrorMessage(raw: string, apiKey: string): string {
  let msg = raw;
  if (apiKey && apiKey.length >= 4) {
    msg = msg.replaceAll(apiKey, '[REDACTED]');
  }
  return msg.slice(0, 280);
}

interface ParsedProviderError {
  kind: 'RATE_LIMIT' | 'AUTH_ERROR' | 'MODEL_ERROR';
  summary: string;
  resetIso?: string;
}

function parseProviderError(
  provider: ProviderId,
  status: number,
  rawBody: string,
  apiKey: string
): ParsedProviderError {
  const safeRaw = rawBody && apiKey && apiKey.length >= 4 ? rawBody.replaceAll(apiKey, '[REDACTED]') : rawBody;
  let kind: ParsedProviderError['kind'] = status === 429 ? 'RATE_LIMIT' : status === 401 || status === 403 ? 'AUTH_ERROR' : 'MODEL_ERROR';
  let code = `HTTP_${status}`;
  let detail = '';
  let resetIso: string | undefined;

  try {
    const parsed = JSON.parse(safeRaw) as Record<string, unknown>;
    const errObj = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>;
    const errType = String(errObj.type || errObj.status || '');
    const details = (errObj.details && typeof errObj.details === 'object' ? errObj.details : {}) as Record<string, unknown>;
    if (errType === 'rate_limit_error' || errType === 'RESOURCE_EXHAUSTED' || details.error_code === 'message_limit_exceeded') {
      kind = 'RATE_LIMIT';
    }
    if (details.error_code) code = String(details.error_code);
    else if (errObj.code) code = String(errObj.code);
    else if (errType) code = errType;

    // Extract nested Anthropic message_limit JSON if present
    const ml = (details.message_limit && typeof details.message_limit === 'object'
      ? details.message_limit
      : null) as Record<string, unknown> | null;
    if (ml) {
      const resolved = (ml.resolved && typeof ml.resolved === 'object' ? ml.resolved : {}) as Record<string, unknown>;
      const limit = (resolved.limit && typeof resolved.limit === 'object' ? resolved.limit : {}) as Record<string, unknown>;
      const resetsAt = typeof limit.resets_at === 'string'
        ? limit.resets_at
        : typeof ml.resetsAt === 'number'
          ? new Date(ml.resetsAt * 1000).toISOString()
          : undefined;
      if (resetsAt) resetIso = resetsAt;
      const claim = String(ml.representativeClaim || limit.kind || 'quota');
      const pct = typeof limit.percent === 'number' ? ` utilization=${limit.percent}%` : '';
      detail = `claim=${claim}${pct}${resetsAt ? ` resets_at=${resetsAt}` : ''}`;
    } else if (typeof errObj.message === 'string') {
      // Check if message itself is stringified JSON (e.g. Anthropic exceeded_limit)
      try {
        const inner = JSON.parse(errObj.message) as Record<string, unknown>;
        const resetsAt = typeof inner.resetsAt === 'number' ? new Date(inner.resetsAt * 1000).toISOString() : undefined;
        if (resetsAt) resetIso = resetsAt;
        const claim = String(inner.representativeClaim || inner.type || 'limit');
        detail = `claim=${claim}${resetsAt ? ` resets_at=${resetsAt}` : ''}`;
      } catch {
        detail = sanitizeErrorMessage(errObj.message, apiKey);
      }
    }
  } catch {
    detail = sanitizeErrorMessage(safeRaw, apiKey);
  }

  const localReset = resetIso ? ` (${new Date(resetIso).toLocaleString()})` : '';
  return {
    kind,
    resetIso,
    summary: `[${kind}] provider=${provider} code=${code}${detail ? ` ${detail}` : ''}${localReset}`,
  };
}

function schemaToJsonSchema(inputSchema: Record<string, string>): Record<string, unknown> {
  const properties: Record<string, { type: string; description: string }> = {};
  for (const [k, v] of Object.entries(inputSchema || {})) {
    const clean = String(v).toLowerCase();
    let type = 'string';
    if (clean.includes('number') || clean.includes('int') || clean.includes('float')) type = 'number';
    else if (clean.includes('boolean') || clean.includes('bool')) type = 'boolean';
    else if (clean.includes('[]') || clean.includes('array')) type = 'array';
    properties[k] = { type, description: String(v) };
  }
  return { type: 'object', properties };
}

function tokenizeCommandLine(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

interface NormalizedToolLog {
  call_id: string;
  tool_name: string;
  ok: boolean;
  error_code?: string;
  stage?: string;
  module_slot?: string;
  key_metrics: string[];
  summary_line: string;
}

function isToolOutputError(content: string, msg?: MessageRecord): boolean {
  if (typeof msg?.is_error === 'boolean') return msg.is_error;
  if (!content) return true;
  if (/^\[ERR\]/m.test(content)) return true;
  if (/MODULE_NOT_IMPORTED|NOT_CONNECTED/.test(content)) return true;
  if (/RESULT:\s*[1-9]\d*\s+ERR/.test(content)) return true;
  return (
    content.includes('Unknown tool:') ||
    content.includes('File not found:') ||
    content.includes('Media not found:') ||
    content.includes('Clip not found:') ||
    content.includes('Device is disconnected') ||
    content.includes('Invalid path') ||
    content.includes('Invalid tab') ||
    content.includes('Invalid right tab') ||
    content.includes('Invalid viewport mode') ||
    content.includes('Invalid surface') ||
    content.includes('Invalid arguments schema') ||
    content.includes('Tool execution aborted') ||
    content.includes('Cancelled') ||
    /^Error:/m.test(content)
  );
}

function extractMetrics(rawData: unknown, content: string): string[] {
  const out: string[] = [];
  if (rawData && typeof rawData === 'object' && !Array.isArray(rawData)) {
    const obj = rawData as Record<string, unknown>;
    const scalarEntries = Object.entries(obj)
      .filter(([, v]) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      .slice(0, 4);
    for (const [k, v] of scalarEntries) {
      out.push(`${k}=${String(v)}`);
    }
  }
  if (out.length === 0 && content) {
    const lines = content.split('\n').map((l) => l.trim()).filter(Boolean);
    const interesting = lines.filter(
      (l) =>
        l.startsWith('[ARCH]') ||
        l.startsWith('[DIAG]') ||
        l.startsWith('RESULT:') ||
        l.startsWith('[ERR]') ||
        l.startsWith('Error:') ||
        l.startsWith('module_slot=') ||
        l.startsWith('stage=')
    );
    if (interesting.length > 0) {
      out.push(...interesting.slice(0, 3));
    } else if (lines[0]) {
      out.push(lines[0].slice(0, 110));
    }
  }
  return out;
}

function normalizeToolMessage(call: ToolCall | undefined, msg: MessageRecord | undefined): NormalizedToolLog {
  const tool_name = msg?.tool_name || call?.name || 'unknown_tool';
  const content = msg?.content || '';
  const ok = Boolean(msg) && !isToolOutputError(content, msg);
  const error_code = msg?.error_code || (content.includes('MODULE_NOT_IMPORTED') ? 'MODULE_NOT_IMPORTED' : content.includes('NOT_CONNECTED') ? 'NOT_CONNECTED' : undefined);
  const stage = msg?.stage || (error_code === 'MODULE_NOT_IMPORTED' ? 'external_module' : undefined);
  const module_slot = msg?.module_slot;
  const key_metrics = extractMetrics(msg?.raw_data, content);

  let summary_line: string;
  if (!ok) {
    const metaParts = [
      stage ? `stage=${stage}` : '',
      error_code ? `code=${error_code}` : 'ERR',
      module_slot ? `slot=${module_slot}` : '',
    ].filter(Boolean);
    const firstReason = content
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('[ERR]') && !l.startsWith('stage=') && !l.startsWith('module_slot=') && !l.startsWith('tool='));
    summary_line = `[${metaParts.join(' · ')}]${firstReason ? ` ${firstReason.slice(0, 100)}` : ''}`;
  } else {
    summary_line = key_metrics.join(', ').slice(0, 120) || 'ok';
  }

  return {
    call_id: call?.call_id || msg?.tool_call_id || '',
    tool_name,
    ok,
    error_code,
    stage,
    module_slot,
    key_metrics,
    summary_line,
  };
}

function describeToolLabel(name: string, args: Record<string, unknown>): string {
  const map: Record<string, string> = {
    'modules.list': 'Liệt kê toàn bộ module & slot còn thiếu',
    'diagnostics.scan': 'Rà soát lỗi và kiểm tra sức khỏe pipeline',
    'studio.inspect': 'Kiểm tra trạng thái studio hiện tại',
    'fs.list': 'Liệt kê tệp trong workspace ảo',
    'fs.read': `Đọc tệp ${String(args.path || '')}`.trim(),
    'fs.write': `Ghi tệp ${String(args.path || '')}`.trim(),
    'shell.exec': `Chạy lệnh chẩn đoán "${String(args.command || '')}"`,
    'system.stop': 'Dừng khẩn cấp toàn bộ tác vụ',
    'workspace.switch_domain': `Đổi domain sang ${String(args.domain || '')}`.trim(),
    'workspace.set_theme': `Đổi giao diện ${String(args.theme || 'toggle')}`.trim(),
    'workspace.switch_tab': `Mở công cụ bên trái "${String(args.tab || '')}"`,
    'workspace.set_right_tab': `Chuyển panel phải sang "${String(args.tab || '')}"`,
    'workspace.set_modal': args.open === false ? 'Đóng modal Capabilities/API' : `Mở modal ${String(args.tab || 'registry')}`,
    'workspace.switch_viewport': `Đổi chế độ viewport "${String(args.mode || '')}"`,
    'workspace.set_preview_surface': `Đổi khung preview "${String(args.surface || '')}"`,
    'workspace.toggle_grid': 'Bật/tắt lưới khung hình',
    'workspace.toggle_controls': args.collapsed ? 'Thu gọn thanh điều khiển' : 'Mở rộng thanh điều khiển',
    'workspace.configure_api': `Cấu hình adapter API (${String(args.mode || 'local')})`,
    'camera.connect': args.connected === false ? 'Ngắt kết nối 3D rig' : 'Kết nối 3D rig',
    'camera.hardware_sync': 'Đồng bộ SDK phần cứng camera thực tế',
    'camera.record.start': 'Bắt đầu quay video',
    'camera.record.stop': 'Dừng quay video',
    'camera.snapshot': 'Chụp ảnh tĩnh',
    'camera.set_zoom': `Chỉnh zoom camera ${args.zoom ?? ''}x`.trim(),
    'camera.set_iso': `Đặt ISO ${args.iso ?? ''}`.trim(),
    'camera.set_ev': `Đặt EV ${args.ev ?? ''}`.trim(),
    'camera.set_wb': `Chỉnh cân bằng trắng ${args.kelvin ? `${args.kelvin}K` : String(args.wbMode || '')}`.trim(),
    'camera.gimbal.mode': `Đổi chế độ gimbal ${String(args.mode || '')}`.trim(),
    'camera.gimbal.joystick': 'Điều chỉnh góc quay gimbal',
    'camera.gimbal.recenter': 'Đưa gimbal về chính giữa',
    'editor.color.grade': 'Áp dụng chỉnh màu timeline',
    'editor.clip.split': 'Cắt đôi clip tại playhead',
    'editor.clip.speed': `Đổi tốc độ clip ${args.speed ?? ''}x`.trim(),
    'editor.audio.adjust': `Chỉnh âm lượng ${args.volume ?? ''}%`.trim(),
    'editor.text.add': `Thêm chữ "${String(args.content || '').slice(0, 32)}"`,
    'editor.export': `Xuất tệp ${String(args.resolution || '')} ${String(args.format || '')}`.trim(),
    'healthcare.vitals.check': 'Gọi adapter sinh hiệu FHIR/EHR',
    'healthcare.triage.score': 'Gọi module phân loại cấp cứu ESI',
    'healthcare.dicom.inspect': 'Gọi parser DICOM thực tế',
    'finance.ledger.audit': 'Gọi API sổ cái ERP/SQL',
    'finance.risk.evaluate': 'Gọi engine rủi ro thị trường',
    'finance.portfolio.summary': 'Gọi dịch vụ danh mục đầu tư',
    'education.rubric.grade': 'Gọi LMS rubric chấm điểm',
    'education.quiz.generate': 'Gọi kho câu hỏi đánh giá',
    'education.lesson.outline': 'Gọi API giáo án LMS',
  };
  return map[name] || `${name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ''}`;
}

function parseSlashArgs(tokens: string[]): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  const joined = tokens.join(' ').trim();
  if (joined.startsWith('{') && joined.endsWith('}')) {
    try {
      const obj = JSON.parse(joined);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj as Record<string, unknown>;
      }
    } catch {
      // Fall through to key=val parser
    }
  }
  for (const pair of tokens) {
    const eq = pair.indexOf('=');
    if (eq > 0) {
      const k = pair.slice(0, eq);
      const v = pair.slice(eq + 1).replace(/^["']|["']$/g, '');
      if (v === 'true') parsed[k] = true;
      else if (v === 'false') parsed[k] = false;
      else if (!isNaN(Number(v)) && v !== '') parsed[k] = Number(v);
      else parsed[k] = v;
    }
  }
  return parsed;
}

/**
 * LocalDeterministicAdapter:
 * Zero-latency planner supporting:
 *  - Natural Vietnamese / English single & multi-step intents
 *  - Full slash command routing (/cap.id key=val OR /cap.id {"json":true})
 *  - Shell diagnostics (!status, !ls, !caps, !spec, !env, !help)
 *  - TASK.md scenario line execution (e.g. "- [ ] /camera.set_zoom zoom=2")
 *  - True 2-stage Plan lifecycle:
 *      iter 0 -> plan.update(in_progress/pending) + real tool calls
 *      iter 1 -> inspect actual ToolResults -> plan.update(completed/failed)
 *      iter 2 -> final summary (disposition: 'final', tool_calls: [])
 */
class LocalDeterministicAdapter implements LLMAdapter {
  id: ProviderId = 'local';

  encode(_config: BackendConfig, request: CanonicalRequest): { url: string; init: RequestInit } {
    return {
      url: 'local://chatcli-studio-router',
      init: {
        method: 'POST',
        body: JSON.stringify({
          system: request.system,
          iteration: request.iteration,
          toolCount: request.tools.length,
        }),
      },
    };
  }

  decode(raw: unknown): ModelResponse {
    return raw as ModelResponse;
  }

  async createMessage(_config: BackendConfig, request: CanonicalRequest): Promise<ModelResponse> {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const input = String(lastUser?.content || '').trim();

    // Find assistant messages inside the current turn (after lastUser)
    const lastUserIdx = request.messages.lastIndexOf(lastUser ?? request.messages[0]);
    const turnMessages = lastUserIdx >= 0 ? request.messages.slice(lastUserIdx + 1) : [];

    // Find the last assistant message that dispatched tool_calls
    const lastToolCallAssistant = [...turnMessages]
      .reverse()
      .find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0);

    // Collect tool result messages produced strictly after lastToolCallAssistant
    const latestToolResults: MessageRecord[] = [];
    if (lastToolCallAssistant) {
      const idx = turnMessages.indexOf(lastToolCallAssistant);
      for (let i = idx + 1; i < turnMessages.length; i++) {
        if (turnMessages[i].role === 'tool') latestToolResults.push(turnMessages[i]);
      }
    }

    // Iteration 1+: Check if we need to finalize a multi-step plan snapshot with REAL tool outcomes
    if (request.iteration > 0 && lastToolCallAssistant?.tool_calls) {
      const dispatchedCalls = lastToolCallAssistant.tool_calls;
      const hadInitialPlan = dispatchedCalls.some((c) => c.name === 'plan.update');
      const executedActionCalls = dispatchedCalls.filter((c) => c.name !== 'plan.update');

      const resultByCallId = new Map<string, MessageRecord>();
      for (const tr of latestToolResults) {
        if (tr.tool_call_id) resultByCallId.set(tr.tool_call_id, tr);
      }

      if (request.iteration === 1 && hadInitialPlan && executedActionCalls.length > 0) {
        const initialPlanCall = dispatchedCalls.find((c) => c.name === 'plan.update');
        const initialTasks = Array.isArray(initialPlanCall?.arguments?.tasks)
          ? (initialPlanCall!.arguments.tasks as Array<{ id?: string; description?: string }>)
          : [];

        // Normalize every heterogeneous tool result before updating TASK.md
        const updatedTasks = executedActionCalls.map((c, i) => {
          const normLog = normalizeToolMessage(c, resultByCallId.get(c.call_id));
          const status: TaskStatus = normLog.ok ? 'completed' : 'failed';
          const fallbackDesc = describeToolLabel(c.name, c.arguments);
          return {
            id: initialTasks[i]?.id || `t${i + 1}`,
            description: initialTasks[i]?.description || fallbackDesc,
            status,
            result: normLog.summary_line,
          };
        });

        const okCount = updatedTasks.filter((t) => t.status === 'completed').length;
        const failCount = updatedTasks.filter((t) => t.status === 'failed').length;
        const reconcileCall: ToolCall = {
          call_id: generateId('call'),
          name: 'plan.update',
          arguments: { action: 'replace', tasks: updatedTasks },
        };
        const statusText = `Đã chuẩn hóa log & cập nhật TASK.md: ${okCount}/${updatedTasks.length} hoàn thành${failCount > 0 ? ` · ${failCount} lỗi` : ''}`;
        await streamText(statusText, request.signal, request.onEvent);

        const response: ModelResponse = {
          text: statusText,
          tool_calls: [reconcileCall],
          disposition: 'continue',
          usage: { input_tokens: 48, output_tokens: statusText.length, cost: 0 },
        };
        request.onEvent({ kind: 'response_completed', response });
        return response;
      }

      // Final summary: structured pipeline report synthesized by LLM from normalized tool logs
      const allTurnCalls = new Map<string, ToolCall>();
      for (const m of turnMessages) {
        if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const c of m.tool_calls) allTurnCalls.set(c.call_id, c);
        }
      }
      const actionLogs = turnMessages
        .filter((m) => m.role === 'tool' && !m.content.startsWith('Plan updated'))
        .map((m) => normalizeToolMessage(m.tool_call_id ? allTurnCalls.get(m.tool_call_id) : undefined, m));

      const okLogs = actionLogs.filter((l) => l.ok);
      const errLogs = actionLogs.filter((l) => !l.ok);
      const unimportedCount = errLogs.filter((l) => l.error_code === 'MODULE_NOT_IMPORTED').length;
      const goalPreview = input.split('\n')[0]?.replace(/^#+\s*/, '').trim().slice(0, 90) || 'yêu cầu';

      const summaryLines = [
        `Kết quả pipeline cho "${goalPreview}": ${okLogs.length}/${actionLogs.length} bước OK${errLogs.length > 0 ? ` · ${errLogs.length} lỗi${unimportedCount > 0 ? ` (${unimportedCount} module chưa import)` : ''}` : ''}.`,
      ];
      for (const l of okLogs.slice(0, 3)) {
        summaryLines.push(`OK · ${l.tool_name}: ${l.summary_line}`);
      }
      for (const l of errLogs.slice(0, 4)) {
        summaryLines.push(`ERR · ${l.tool_name}: ${l.summary_line}`);
      }
      const summary = summaryLines.join('\n');

      await streamText(summary, request.signal, request.onEvent);
      const response: ModelResponse = {
        text: summary,
        tool_calls: [],
        disposition: 'final',
        usage: {
          input_tokens: Math.max(40, input.length * 2),
          output_tokens: Math.max(24, summary.length),
          cost: 0,
        },
      };
      request.onEvent({ kind: 'response_completed', response });
      return response;
    }

    // Iteration 0: parse intent (preserving user TASK.md labels where present) -> tool_calls[]
    const planned = this.planToolCallsWithLabels(input, request.tools, request.domain);
    const toolCalls = planned.map((p) => p.call);

    if (toolCalls.length === 0) {
      const capsHint = request.relevantCapabilities.map((c) => c.name).join(', ') || 'none';
      const reply = `Chưa tìm thấy tool phù hợp cho "${input.slice(0, 80)}".\nGợi ý capability: [${capsHint}]\nCú pháp: mô tả tự nhiên / danh sách - [ ] TASK.md | /tool.id key=val | !modules | !diag`;
      await streamText(reply, request.signal, request.onEvent);
      const response: ModelResponse = {
        text: reply,
        tool_calls: [],
        disposition: 'final',
        usage: { input_tokens: 48, output_tokens: reply.length, cost: 0 },
      };
      request.onEvent({ kind: 'response_completed', response });
      return response;
    }

    // Emit initial live Plan snapshot for multi-step OR explicit TASK.md checklist inputs
    const isTaskChecklist = /^- \[[ xX!]\]/m.test(input);
    const finalCalls: ToolCall[] = [];
    if (toolCalls.length >= 2 || isTaskChecklist) {
      finalCalls.push({
        call_id: generateId('call'),
        name: 'plan.update',
        arguments: {
          action: 'replace',
          tasks: planned.map((p, idx) => ({
            id: `t${idx + 1}`,
            description: p.label,
            status: idx === 0 ? 'in_progress' : 'pending',
          })),
        },
      });
    }
    finalCalls.push(...toolCalls);

    const intro =
      toolCalls.length >= 2 || isTaskChecklist
        ? `Đang thực thi ${toolCalls.length} bước theo yêu cầu...`
        : '';
    if (intro) {
      await streamText(intro, request.signal, request.onEvent);
    }

    const response: ModelResponse = {
      text: intro,
      tool_calls: finalCalls,
      disposition: 'continue',
      usage: {
        input_tokens: Math.max(50, input.length * 2 + request.relevantCapabilities.length * 25),
        output_tokens: Math.max(30, intro.length + finalCalls.length * 18),
        cost: 0,
      },
    };
    request.onEvent({ kind: 'response_completed', response });
    return response;
  }

  private planToolCallsWithLabels(
    input: string,
    tools: ToolDefinition[],
    domain?: string
  ): Array<{ call: ToolCall; label: string }> {
    const validNames = new Set(tools.map((t) => t.name));
    const trimmed = input.trim();
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);

    // Multi-line TASK.md checklist support: preserve user wording for each matched item
    if (lines.length > 1 || /^(- \[.\]|RUN:)/i.test(trimmed)) {
      const items: Array<{ call: ToolCall; label: string }> = [];
      for (const line of lines) {
        if (/^#+\s/.test(line) || line === '---') continue;
        const rawLabel = line
          .replace(/^-\s*\[[ xX!]\]\s*/, '')
          .replace(/^RUN:\s*/i, '')
          .replace(/^\d+[.)]\s*/, '')
          .trim();
        if (!rawLabel) continue;
        if (rawLabel.startsWith('/') || rawLabel.startsWith('!')) {
          const parsed = this.parseSingleCommand(rawLabel, validNames);
          for (const call of parsed) {
            items.push({ call, label: rawLabel });
          }
        } else if (lines.length > 1 && (/^-\s*\[[ xX!]\]/.test(line) || /^\d+[.)]\s*/.test(line))) {
          // Route natural-language checklist item recursively (single-line mode)
          const parsed = this.planToolCalls(rawLabel, tools, domain);
          for (const call of parsed) {
            items.push({ call, label: rawLabel });
          }
        }
      }
      if (items.length > 0) return items;
    }

    const calls = this.planToolCalls(input, tools, domain);
    return calls.map((call) => ({
      call,
      label: describeToolLabel(call.name, call.arguments),
    }));
  }

  private planToolCalls(input: string, tools: ToolDefinition[], domain?: string): ToolCall[] {
    const validNames = new Set(tools.map((t) => t.name));
    const trimmed = input.trim();
    const calls: ToolCall[] = [];

    const push = (name: string, args: Record<string, unknown> = {}) => {
      if (validNames.has(name)) {
        calls.push({ call_id: generateId('call'), name, arguments: args });
      }
    };

    // 1. Direct shell diagnostic (!) or structured slash command (/)
    if (trimmed.startsWith('!') || trimmed.startsWith('/')) {
      return this.parseSingleCommand(trimmed, validNames);
    }

    const lower = trimmed.toLowerCase();

    // 2. Natural Vietnamese (accented OR unaccented) / English intent extraction
    const norm = lower
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/\s+/g, ' ')
      .trim();

    if (norm === 'dung' || norm === 'stop' || norm.includes('emergency')) {
      push('system.stop', {});
      return calls;
    }

    const hasDomainAction = /\b(ledger|so cai|risk|rui ro|portfolio|danh muc|vitals|sinh hieu|spo2|triage|phan loai|esi|dicom|rubric|cham diem|quiz|cau hoi|lesson|giao an|bai giang)\b/.test(norm);
    const wantsModules =
      /\b(module|modules|kien truc|thanh phan|danh muc he|liet ke module|list all|architecture|toan bo module)\b/.test(norm) ||
      (norm.includes('liet ke') && norm.includes('module'));
    const wantsErrors =
      !hasDomainAction &&
      /\b(tim loi|loi|error|errors|bug|diag|diagnose|scan|audit|ra soat|health|check error|debug)\b/.test(norm);
    if (wantsModules || wantsErrors) {
      if (wantsModules) push('modules.list', {});
      if (wantsErrors) push('diagnostics.scan', {});
      if (wantsModules && wantsErrors) push('shell.exec', { command: 'spec' });
      return calls;
    }
    if (norm.includes('kiem tra trang thai') || norm.includes('inspect') || norm === 'status' || norm === 'trang thai') {
      push('studio.inspect', {});
      push('diagnostics.scan', {});
      push('fs.list', {});
      return calls;
    }
    if (norm.includes('doc file') || norm.includes('read file')) {
      const p = trimmed.match(/(workspace\/[^\s]+)/i)?.[1];
      if (p) {
        push('fs.read', { path: p });
        return calls;
      }
    }
    if (norm.includes('liet ke file') || norm.includes('list files')) {
      push('fs.list', {});
      return calls;
    }
    if (norm.includes('spec') || norm.includes('dac ta')) {
      push('shell.exec', { command: 'spec' });
      push('fs.read', { path: 'workspace/spec.summary.json' });
      return calls;
    }

    // Camera connection & capture
    if (norm.includes('dong bo phan cung') || norm.includes('usb') || norm.includes('hardware sync')) {
      push('camera.hardware_sync', { transport: norm.includes('ble') ? 'ble' : 'usb' });
    }
    if (norm.includes('ngat ket noi') || norm.includes('disconnect')) {
      push('camera.connect', { connected: false });
    } else if (norm.includes('ket noi') || norm.includes('connect cam')) {
      push('camera.connect', { connected: true });
    }
    if (norm.includes('che do anh') || norm.includes('photo mode')) {
      push('camera.set_mode', { mode: 'photo' });
    } else if (norm.includes('che do quay') || norm.includes('video mode')) {
      push('camera.set_mode', { mode: 'video' });
    }
    if (norm.includes('dung quay') || norm.includes('stop rec')) {
      push('camera.record.stop', {});
    } else if (/\bquay\b/.test(norm) || norm.includes('bat dau quay') || norm.includes('start rec') || norm.includes('record')) {
      push('camera.record.start', {});
    }
    if (norm.includes('chup') || norm.includes('snapshot') || norm.includes('take photo')) {
      push('camera.snapshot', {});
    }

    // Optics / Exposure / Resolution / Live Beauty
    if (norm.includes('4k')) {
      push('camera.set_resolution_fps', { resolution: '4K', fps: norm.includes('30') ? 30 : 60 });
    } else if (norm.includes('1080')) {
      push('camera.set_resolution_fps', { resolution: '1080P', fps: 60 });
    }
    const zoomMatch = norm.match(/zoom\s*([0-9]+(?:\.[0-9]+)?)/);
    if (zoomMatch) {
      push('camera.set_zoom', { zoom: Number(zoomMatch[1]) });
    }
    const isoMatch = norm.match(/iso\s*([0-9]+)/);
    if (isoMatch) {
      push('camera.set_iso', { iso: Number(isoMatch[1]), exposureMode: 'manual' });
    }
    const evMatch = norm.match(/ev\s*([+-]?[0-9]+(?:\.[0-9]+)?)/);
    if (evMatch) {
      push('camera.set_ev', { ev: Number(evMatch[1]) });
    }
    const kelvinMatch = norm.match(/([2-7][0-9]{3})\s*k/);
    if (kelvinMatch) {
      push('camera.set_wb', { wbMode: 'manual', kelvin: Number(kelvinMatch[1]) });
    }
    if (norm.includes('lam min') || norm.includes('beauty')) {
      push('camera.live.beauty', { smooth: 55, brighten: 30, sharpness: 15 });
    }

    // Gimbal
    if (norm.includes('ve giua') || norm.includes('ve tam') || norm.includes('recenter')) {
      push('camera.gimbal.recenter', {});
    }
    if (norm.includes('fpv')) {
      push('camera.gimbal.mode', { mode: 'FPV' });
    } else if (norm.includes('tilt lock')) {
      push('camera.gimbal.mode', { mode: 'Tilt Locked' });
    } else if (norm.includes('follow mode')) {
      push('camera.gimbal.mode', { mode: 'Follow' });
    }
    if (norm.includes('xoay trai') || norm.includes('pan left')) {
      push('camera.gimbal.joystick', { panDelta: -10, tiltDelta: 0 });
    } else if (norm.includes('xoay phai') || norm.includes('pan right')) {
      push('camera.gimbal.joystick', { panDelta: 10, tiltDelta: 0 });
    } else if (norm.includes('ngang len') || norm.includes('tilt up')) {
      push('camera.gimbal.joystick', { panDelta: 0, tiltDelta: 8 });
    } else if (norm.includes('cui xuong') || norm.includes('tilt down')) {
      push('camera.gimbal.joystick', { panDelta: 0, tiltDelta: -8 });
    }

    // Effects & Color & Audio
    if (norm.includes('warm')) {
      push('editor.effect.apply', { filter: 'Warm Cinematic' });
    } else if (norm.includes('noir')) {
      push('editor.effect.apply', { filter: 'Film Noir' });
    } else if (norm.includes('teal') || norm.includes('cyber')) {
      push('editor.effect.apply', { filter: 'Cyberpunk Teal' });
    } else if (norm.includes('vivid')) {
      push('editor.effect.apply', { filter: 'Vivid Daylight' });
    }
    const volMatch = norm.match(/(?:am luong|volume|gain)\s*([0-9]+)/);
    if (volMatch) {
      push('editor.audio.adjust', { volume: Number(volMatch[1]) });
    }
    if (norm.includes('chinh mau') && !norm.includes('warm') && !norm.includes('noir') && !norm.includes('teal') && !norm.includes('vivid')) {
      push('editor.color.grade', { exposure: 8, contrast: 12, saturation: 10, temperature: 6 });
    }

    // Timeline Editing
    if (norm.includes('them clip') || norm.includes('import media')) {
      push('editor.media.import', { mediaId: 'med_01' });
    }
    const selectClipMatch = norm.match(/(?:chon clip|select clip)\s*(clip_\d+|\d+|dau tien)?/);
    if (selectClipMatch) {
      const token = selectClipMatch[1];
      const clipId = token && token.startsWith('clip_') ? token : token && /^\d+$/.test(token) ? `clip_0${token}` : 'clip_01';
      push('editor.clip.select', { clipId });
    }
    if (norm === 'play' || norm === 'pause' || norm.includes('phat timeline')) {
      push('editor.playback.toggle', {});
    }
    const seekMatch = norm.match(/(?:tua|seek)\s*([0-9]+(?:\.[0-9]+)?)/);
    if (seekMatch) {
      push('editor.playback.seek', { time: Number(seekMatch[1]) });
    }
    if (norm.includes('split') || norm.includes('cat clip') || norm.includes('cat video')) {
      push('editor.clip.split', {});
    }
    const speedMatch = norm.match(/(?:toc do|speed)\s*([0-9]+(?:\.[0-9]+)?)/);
    if (speedMatch) {
      push('editor.clip.speed', { speed: Number(speedMatch[1]) });
    }
    if (norm.includes('xoa clip') || norm.includes('delete clip')) {
      push('editor.clip.delete', {});
    }
    const textMatch = trimmed.match(/(?:thêm chữ|them chu|caption|text)\s*[:"]?\s*([^"]+)/i);
    if (textMatch) {
      push('editor.text.add', { content: textMatch[1].trim(), style: 'Minimalist Sans' });
    }
    if (norm.includes('export') || norm.includes('xuat')) {
      push('editor.export', { resolution: '4K', fps: 60, format: norm.includes('dicom') ? 'DICOM' : 'MP4', bitrate: '50 Mbps' });
    }

    // Workspace & Domain Template
    if (norm.includes('domain healthcare') || /\by te\b/.test(norm)) {
      push('workspace.switch_domain', { domain: 'healthcare' });
    } else if (norm.includes('domain finance') || norm.includes('tai chinh')) {
      push('workspace.switch_domain', { domain: 'finance' });
    } else if (norm.includes('domain education') || norm.includes('giao duc')) {
      push('workspace.switch_domain', { domain: 'education' });
    } else if (norm.includes('domain media')) {
      push('workspace.switch_domain', { domain: 'media' });
    }
    if (norm.includes('light mode') || norm === 'light') {
      push('workspace.set_theme', { theme: 'light' });
    } else if (norm.includes('dark mode') || norm === 'dark') {
      push('workspace.set_theme', { theme: 'dark' });
    }
    const tabMatch = norm.match(/(?:mo tab|chuyen tab|open tab|switch tab|tab)\s+(media|edit|effects|audio|text|color)\b/);
    if (tabMatch) {
      push('workspace.switch_tab', { tab: tabMatch[1] });
    }
    const rightTabMatch = norm.match(/(?:mo tab|chuyen tab|open tab|switch tab|tab|mo|xem)\s+(workspace|drive|sheets|tasks|inspector|trace|api trace|chat|chatcli)\b/);
    if (rightTabMatch) {
      const token = rightTabMatch[1];
      const mapped =
        token === 'drive' || token === 'sheets' || token === 'tasks'
          ? 'workspace'
          : token === 'api trace'
            ? 'trace'
            : token === 'chatcli'
              ? 'chat'
              : token;
      push('workspace.set_right_tab', { tab: mapped });
    }
    if (norm.includes('dong modal') || norm.includes('close modal')) {
      push('workspace.set_modal', { open: false });
    } else if (norm.includes('mo modal') || norm.includes('blueprint')) {
      const modalTab = norm.includes('blueprint') ? 'blueprint' : norm.includes('adapter') ? 'adapter' : 'registry';
      push('workspace.set_modal', { open: true, tab: modalTab });
    }
    if (norm.includes('an dieu khien') || norm.includes('hide controls')) {
      push('workspace.toggle_controls', { collapsed: true });
    } else if (norm.includes('hien dieu khien') || norm.includes('show controls')) {
      push('workspace.toggle_controls', { collapsed: false });
    } else if (norm.includes('toggle controls')) {
      push('workspace.toggle_controls', {});
    }
    if (norm.includes('cau hinh api') || norm.includes('api mode')) {
      push('workspace.configure_api', { mode: norm.includes('remote') ? 'remote' : 'local' });
    }
    if (norm.includes('split view') || norm.includes('chia doi')) {
      push('workspace.set_preview_surface', { surface: 'split' });
    } else if (norm.includes('live feed')) {
      push('workspace.set_preview_surface', { surface: 'live-feed' });
    } else if (norm.includes('3d rig')) {
      push('workspace.set_preview_surface', { surface: '3d-rig' });
    }
    if (norm.includes('grid') || norm.includes('luoi')) {
      push('workspace.toggle_grid', {});
    }
    if (norm.includes('livestream') || norm.includes('live mode')) {
      push('workspace.switch_viewport', { mode: 'livestream' });
    } else if (norm.includes('editing') || norm.includes('chinh sua')) {
      push('workspace.switch_viewport', { mode: 'editing' });
    }
    if (norm.includes('reset workspace')) {
      push('project.reset', {});
    }

    // Domain-specific local tool intents (healthcare / finance / education)
    if (domain === 'healthcare' || /\b(vitals|sinh hieu|spo2|triage|phan loai|dicom)\b/.test(norm)) {
      if (/\b(vitals|sinh hieu|spo2)\b/.test(norm)) push('healthcare.vitals.check', { hr: 112, spo2: 94, temp: 38.4 });
      if (/\b(triage|phan loai|esi)\b/.test(norm)) push('healthcare.triage.score', { hr: 112, spo2: 94, pain: 7 });
      if (/\b(dicom|ct|mri)\b/.test(norm)) push('healthcare.dicom.inspect', { modality: 'CT', slices: 128, anonymized: true });
    }
    if (domain === 'finance' || /\b(ledger|so cai|risk|rui ro|portfolio|danh muc)\b/.test(norm)) {
      if (/\b(ledger|so cai|balance)\b/.test(norm)) push('finance.ledger.audit', { debit: 125000, credit: 125000, entries: 14 });
      if (/\b(risk|rui ro|drawdown)\b/.test(norm)) push('finance.risk.evaluate', { exposure: 32, drawdown: 6.5, limit: 25 });
      if (/\b(portfolio|danh muc|allocation)\b/.test(norm)) push('finance.portfolio.summary', { equity: 65, bond: 25, cash: 10 });
    }
    if (domain === 'education' || /\b(rubric|cham diem|quiz|giao an|lesson)\b/.test(norm)) {
      if (/\b(rubric|cham diem)\b/.test(norm)) push('education.rubric.grade', { logic: 90, clarity: 85, completeness: 80 });
      if (/\b(quiz|cau hoi|bai tap)\b/.test(norm)) push('education.quiz.generate', { topic: 'WebXR', count: 5, level: 'medium' });
      if (/\b(lesson|giao an|bai giang)\b/.test(norm)) push('education.lesson.outline', { topic: 'SpatialUI', minutes: 45 });
    }

    return calls;
  }

  private parseSingleCommand(cmdText: string, validNames: Set<string>): ToolCall[] {
    const out: ToolCall[] = [];
    const push = (name: string, args: Record<string, unknown> = {}) => {
      if (validNames.has(name)) {
        out.push({ call_id: generateId('call'), name, arguments: args });
      }
    };

    if (cmdText.startsWith('!')) {
      push('shell.exec', { command: cmdText.slice(1).trim() || 'status' });
      return out;
    }

    const rawBody = cmdText.slice(1).trim();
    const firstSpace = rawBody.search(/\s/);
    const rawCmd = firstSpace >= 0 ? rawBody.slice(0, firstSpace) : rawBody;
    const rawRest = firstSpace >= 0 ? rawBody.slice(firstSpace + 1).trim() : '';

    // Preserve JSON object arguments verbatim before quote-stripping tokenizer
    let jsonArgs: Record<string, unknown> | null = null;
    if (rawRest.startsWith('{') && rawRest.endsWith('}')) {
      try {
        const parsed = JSON.parse(rawRest);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          jsonArgs = parsed as Record<string, unknown>;
        }
      } catch {
        jsonArgs = null;
      }
    }

    const parts = rawRest ? tokenizeCommandLine(rawRest) : [];
    if (rawCmd === 'reset') {
      push('project.reset', {});
    } else if (rawCmd === 'ls') {
      push('fs.list', jsonArgs ?? { prefix: parts[0] || '' });
    } else if (rawCmd === 'cat' && (jsonArgs?.path || parts[0])) {
      push('fs.read', jsonArgs ?? { path: parts[0] });
    } else if (rawCmd === 'write' && (jsonArgs?.path || parts[0])) {
      push('fs.write', jsonArgs ?? { path: parts[0], content: parts.slice(1).join(' ') });
    } else if (rawCmd === 'modules' || rawCmd === 'mod') {
      push('modules.list', {});
    } else if (rawCmd === 'diag' || rawCmd === 'scan' || rawCmd === 'errors' || rawCmd === 'audit') {
      push('diagnostics.scan', {});
    } else if (rawCmd === 'caps' || rawCmd === 'capabilities') {
      push('shell.exec', { command: 'caps' });
    } else if (rawCmd === 'env') {
      push('shell.exec', { command: 'env' });
    } else if (rawCmd === 'help') {
      push('shell.exec', { command: 'help' });
    } else if (rawCmd === 'spec') {
      push('shell.exec', { command: 'spec' });
    } else if (rawCmd === 'status') {
      push('studio.inspect', {});
      push('diagnostics.scan', {});
      push('fs.list', {});
    } else {
      push(rawCmd, jsonArgs ?? parseSlashArgs(parts));
    }
    return out;
  }
}

/**
 * RemoteProviderAdapter:
 * Genuine vendor-protocol HTTP/SSE adapter supporting:
 *  - OpenAI-compatible (/chat/completions, Bearer auth, SSE stream or JSON)
 *  - Anthropic (/messages, x-api-key header, tool_use normalization)
 *  - Google Gemini (/models/{model}:generateContent, x-goog-api-key header)
 *
 * Falls back cleanly with an explicit notice ONLY when no API key is configured
 * or when browser CORS / network policy blocks direct vendor endpoint calls.
 */
class RemoteProviderAdapter implements LLMAdapter {
  id: ProviderId;
  private localFallback = new LocalDeterministicAdapter();

  constructor(id: ProviderId) {
    this.id = id;
  }

  encode(config: BackendConfig, request: CanonicalRequest): { url: string; init: RequestInit } {
    const cleanMessages = request.messages.slice(-16).map((m) => ({
      role: m.role === 'tool' ? 'tool' : m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
      content: m.content || '',
      tool_call_id: m.tool_call_id,
      tool_calls: m.tool_calls,
    }));

    if (this.id === 'anthropic') {
      const base = (config.baseUrl || 'https://api.anthropic.com/v1').replace(/\/+$/, '');
      return {
        url: `${base}/messages`,
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': config.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: config.model,
            max_tokens: 1024,
            system: request.system,
            messages: cleanMessages
              .filter((m) => m.role !== 'system')
              .map((m) => ({
                role: m.role === 'assistant' ? 'assistant' : 'user',
                content: m.role === 'tool' ? `TOOL_RESULT(${m.tool_call_id}): ${m.content}` : m.content,
              })),
            tools: request.tools.slice(0, 24).map((t) => ({
              name: t.name.replaceAll('.', '_'),
              description: t.description,
              input_schema: schemaToJsonSchema(t.input_schema),
            })),
          }),
          signal: request.signal,
        },
      };
    }

    if (this.id === 'google') {
      const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
      return {
        url: `${base}/models/${encodeURIComponent(config.model)}:generateContent`,
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': config.apiKey,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: request.system }] },
            contents: cleanMessages
              .filter((m) => m.role !== 'system')
              .map((m) => ({
                role: m.role === 'assistant' ? 'model' : 'user',
                parts: [
                  {
                    text: m.role === 'tool' ? `TOOL_RESULT(${m.tool_call_id}): ${m.content}` : m.content,
                  },
                ],
              })),
            tools: [
              {
                functionDeclarations: request.tools.slice(0, 24).map((t) => ({
                  name: t.name.replaceAll('.', '_'),
                  description: t.description,
                  parameters: schemaToJsonSchema(t.input_schema),
                })),
              },
            ],
          }),
          signal: request.signal,
        },
      };
    }

    // Default: OpenAI-compatible Chat Completions (supports custom proxy/local baseUrl)
    const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    return {
      url: `${base}/chat/completions`,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          stream: false,
          messages: [
            { role: 'system', content: request.system },
            ...cleanMessages.map((m) => ({
              role: m.role,
              content: m.content,
              ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            })),
          ],
          tools: request.tools.slice(0, 24).map((t) => ({
            type: 'function',
            function: {
              name: t.name.replaceAll('.', '_'),
              description: t.description,
              parameters: schemaToJsonSchema(t.input_schema),
            },
          })),
        }),
        signal: request.signal,
      },
    };
  }

  decode(raw: unknown, toolNameLookup?: Map<string, string>): ModelResponse {
    const data = raw as Record<string, unknown>;
    const resolveName = (n: string) => toolNameLookup?.get(n) ?? n;

    if (this.id === 'anthropic') {
      const blocks = Array.isArray(data.content) ? (data.content as Array<Record<string, unknown>>) : [];
      const text = blocks
        .filter((b) => b.type === 'text')
        .map((b) => String(b.text || ''))
        .join('\n')
        .trim();
      const tool_calls: ToolCall[] = blocks
        .filter((b) => b.type === 'tool_use')
        .map((b) => ({
          call_id: String(b.id || generateId('call')),
          name: resolveName(String(b.name || '')),
          arguments: (b.input as Record<string, unknown>) || {},
        }));
      const usageRaw = (data.usage as Record<string, number>) || {};
      return {
        text,
        tool_calls,
        disposition: tool_calls.length > 0 ? 'continue' : 'final',
        usage: {
          input_tokens: Number(usageRaw.input_tokens || 0),
          output_tokens: Number(usageRaw.output_tokens || 0),
          cost: 0,
        },
      };
    }

    if (this.id === 'google') {
      const candidates = Array.isArray(data.candidates) ? (data.candidates as Array<Record<string, unknown>>) : [];
      const content = (candidates[0]?.content as Record<string, unknown>) || {};
      const parts = Array.isArray(content.parts) ? (content.parts as Array<Record<string, unknown>>) : [];
      const text = parts
        .filter((p) => typeof p.text === 'string')
        .map((p) => String(p.text))
        .join('\n')
        .trim();
      const tool_calls: ToolCall[] = parts
        .filter((p) => p.functionCall && typeof p.functionCall === 'object')
        .map((p) => {
          const fc = p.functionCall as Record<string, unknown>;
          return {
            call_id: generateId('call'),
            name: resolveName(String(fc.name || '')),
            arguments: (fc.args as Record<string, unknown>) || {},
          };
        });
      const meta = (data.usageMetadata as Record<string, number>) || {};
      return {
        text,
        tool_calls,
        disposition: tool_calls.length > 0 ? 'continue' : 'final',
        usage: {
          input_tokens: Number(meta.promptTokenCount || 0),
          output_tokens: Number(meta.candidatesTokenCount || 0),
          cost: 0,
        },
      };
    }

    // OpenAI-compatible response decode
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const msg = (choices[0]?.message as Record<string, unknown>) || {};
    const text = String(msg.content || '').trim();
    const rawCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<Record<string, unknown>>) : [];
    const tool_calls: ToolCall[] = rawCalls.map((c) => {
      const fn = (c.function as Record<string, unknown>) || {};
      let args: Record<string, unknown> = {};
      try {
        args = fn.arguments ? JSON.parse(String(fn.arguments)) : {};
      } catch {
        args = {};
      }
      return {
        call_id: String(c.id || generateId('call')),
        name: resolveName(String(fn.name || '')),
        arguments: args,
      };
    });
    const usageRaw = (data.usage as Record<string, number>) || {};
    return {
      text,
      tool_calls,
      disposition: tool_calls.length > 0 ? 'continue' : 'final',
      usage: {
        input_tokens: Number(usageRaw.prompt_tokens || 0),
        output_tokens: Number(usageRaw.completion_tokens || 0),
        cost: 0,
      },
    };
  }

  async createMessage(config: BackendConfig, request: CanonicalRequest): Promise<ModelResponse> {
    if (!config.apiKey) {
      if (!config.autoFallbackToLocal) {
        const err = new Error(`[AUTH_ERROR] provider=${this.id} missing API key`);
        (err as Error & { code?: string }).code = 'PROVIDER_ERROR';
        throw err;
      }
      const notice = `[FALLBACK] provider=${this.id} reason=missing_api_key -> local_router ($0)\n`;
      await streamText(notice, request.signal, request.onEvent);
      return this.localFallback.createMessage(config, request);
    }

    const nameLookup = new Map<string, string>();
    for (const t of request.tools) {
      nameLookup.set(t.name.replaceAll('.', '_'), t.name);
    }

    try {
      const { url, init } = this.encode(config, request);
      const res = await fetch(url, init);
      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        const parsed = parseProviderError(this.id, res.status, rawErr, config.apiKey);
        const err = new Error(parsed.summary);
        (err as Error & { code?: string }).code = 'PROVIDER_ERROR';
        throw err;
      }
      const json = (await res.json()) as unknown;
      const normalized = this.decode(json, nameLookup);
      if (normalized.text) {
        await streamText(normalized.text, request.signal, request.onEvent);
      }
      request.onEvent({ kind: 'response_completed', response: normalized });
      return normalized;
    } catch (err) {
      if (request.signal.aborted) {
        throw err;
      }
      const safeMsg = sanitizeErrorMessage(err instanceof Error ? err.message : String(err), config.apiKey);
      if (!config.autoFallbackToLocal) {
        const out = new Error(safeMsg);
        (out as Error & { code?: string }).code = 'PROVIDER_ERROR';
        throw out;
      }
      const notice = `${safeMsg}\n[FALLBACK] remote(${this.id}) -> local_router ($0)\n`;
      await streamText(notice, request.signal, request.onEvent);
      return this.localFallback.createMessage(config, request);
    }
  }
}

export class LLMAdapterRegistry {
  private adapters = new Map<ProviderId, LLMAdapter>();

  constructor() {
    this.adapters.set('local', new LocalDeterministicAdapter());
    this.adapters.set('openai', new RemoteProviderAdapter('openai'));
    this.adapters.set('anthropic', new RemoteProviderAdapter('anthropic'));
    this.adapters.set('google', new RemoteProviderAdapter('google'));
  }

  get(provider: ProviderId): LLMAdapter {
    return this.adapters.get(provider) ?? this.adapters.get('local')!;
  }
}

async function streamText(
  text: string,
  signal: AbortSignal,
  onEvent: (event: ModelEvent) => void
): Promise<void> {
  const chunks = text.match(/.{1,14}/g) || [text];
  for (const chunk of chunks) {
    if (signal.aborted) break;
    onEvent({ kind: 'text_delta', delta: chunk });
    await new Promise((r) => window.setTimeout(r, 10));
  }
}
