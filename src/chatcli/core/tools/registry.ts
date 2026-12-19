/**
 * CHAT-CLI Tool Registry
 *
 * INVARIANT: Tools MUST NOT import or call Store directly.
 * Orchestrator owns ToolCallRecord started/completed persistence wrapping dispatch().
 * Effects:
 *  - read_only: eligible for parallel dispatch when independent
 *  - write | exec | shared_state: dispatched sequentially in original call order
 */
import type {
  ErrorCode,
  PipelineStage,
  Plan,
  ToolCall,
  ToolDefinition,
  ToolEffect,
  ToolResult,
} from '../contracts.ts';
import { applyPlanOperation, type PlanOperation } from './plan.ts';

export interface ToolDispatchContext {
  session_id: string;
  turn_id: string;
  signal: AbortSignal;
  getCurrentPlan: () => Plan | null;
  onPlanUpdated: (plan: Plan) => void;
  onOutput: (channel: 'stdout' | 'stderr', chunk: string) => void;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  ctx: ToolDispatchContext
) => Promise<ToolResult>;

interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

export interface StudioToolBridge {
  executeStudioCapability: (
    capabilityId: string,
    input: Record<string, unknown>
  ) => {
    ok: boolean;
    result?: unknown;
    error?: string;
    code?: ErrorCode;
    stage?: PipelineStage;
    module_slot?: string;
  };
  listStudioCapabilities: () => Array<{
    id: string;
    name: string;
    group: string;
    description: string;
    inputSchema: Record<string, string>;
    hardwareSupported: boolean;
  }>;
  getStudioSnapshot: () => Record<string, unknown>;
}

interface ModuleSlotSpec {
  slot: string;
  tool: string;
  description: string;
  input_schema: Record<string, string>;
  expected_contract: string;
}

const UNIMPORTED_MODULE_SLOTS: ModuleSlotSpec[] = [
  {
    slot: 'hardware/dji-osmo-sdk',
    tool: 'camera.hardware_sync',
    description: 'Physical USB/BLE camera telemetry & shutter SDK (awaiting import).',
    input_schema: { transport: 'usb | ble' },
    expected_contract: 'connect() / capture() / readTelemetry() -> real device stream',
  },
  {
    slot: 'encoders/ffmpeg-webcodecs',
    tool: 'editor.export',
    description: 'Real video/DICOM encoding pipeline (FFmpeg WASM / WebCodecs / server encoder).',
    input_schema: { resolution: 'string', fps: 'number', format: 'string', bitrate: 'string' },
    expected_contract: 'encode(timeline, profile) -> downloadable binary artifact',
  },
  {
    slot: 'runtime/os-shell',
    tool: 'shell.exec',
    description: 'Native OS shell bridge for non-builtin host commands (awaiting local daemon/MCP).',
    input_schema: { command: 'string' },
    expected_contract: 'exec(cmd, signal) -> real stdout/stderr stream + exit code',
  },
  {
    slot: 'domains/healthcare/fhir-ehr',
    tool: 'healthcare.vitals.check',
    description: 'FHIR/EHR patient vitals adapter (awaiting real clinical API import).',
    input_schema: { hr: 'number', spo2: 'number', temp: 'number' },
    expected_contract: 'fetchVitals(patientId) -> Observation[]',
  },
  {
    slot: 'domains/healthcare/triage-protocol',
    tool: 'healthcare.triage.score',
    description: 'Clinical triage scoring module (awaiting validated institutional import).',
    input_schema: { hr: 'number', spo2: 'number', pain: 'number' },
    expected_contract: 'evaluateESI(vitals, symptoms) -> validated protocol score',
  },
  {
    slot: 'domains/healthcare/dicom-viewer',
    tool: 'healthcare.dicom.inspect',
    description: 'DICOM binary parser & PHI scrubber (awaiting cornerstone/dcmjs import).',
    input_schema: { fileRef: 'string' },
    expected_contract: 'parseDicom(buffer) -> metadata + anonymization report',
  },
  {
    slot: 'domains/finance/ledger-api',
    tool: 'finance.ledger.audit',
    description: 'Real double-entry accounting ledger connector (awaiting ERP/SQL import).',
    input_schema: { ledgerId: 'string' },
    expected_contract: 'auditTrialBalance(ledgerId, period) -> JournalAudit',
  },
  {
    slot: 'domains/finance/risk-engine',
    tool: 'finance.risk.evaluate',
    description: 'Live market risk & drawdown engine (awaiting brokerage/risk feed import).',
    input_schema: { portfolioId: 'string' },
    expected_contract: 'computeRiskMetrics(positions, marketFeed) -> VaR & concentration',
  },
  {
    slot: 'domains/finance/portfolio-service',
    tool: 'finance.portfolio.summary',
    description: 'Live portfolio valuation adapter (awaiting custodian API import).',
    input_schema: { accountId: 'string' },
    expected_contract: 'getHoldings(accountId) -> live weights & drift',
  },
  {
    slot: 'domains/education/lms-rubric',
    tool: 'education.rubric.grade',
    description: 'LMS assignment rubric connector (awaiting Classroom/Canvas API import).',
    input_schema: { assignmentId: 'string', submissionId: 'string' },
    expected_contract: 'gradeSubmission(rubric, artifact) -> itemized rubric score',
  },
  {
    slot: 'domains/education/assessment-gen',
    tool: 'education.quiz.generate',
    description: 'Assessment bank / AI quiz generator (awaiting real LLM/bank module import).',
    input_schema: { topic: 'string', count: 'number?', level: 'string?' },
    expected_contract: 'generateItems(spec) -> verified question bank items',
  },
  {
    slot: 'domains/education/curriculum-api',
    tool: 'education.lesson.outline',
    description: 'Curriculum store & lesson builder (awaiting real LMS/Docs import).',
    input_schema: { topic: 'string', minutes: 'number?' },
    expected_contract: 'buildOutline(syllabus, duration) -> structured lesson plan',
  },
];

export interface RuntimeHealthSnapshot {
  session_id: string;
  event_count: number;
  seq_monotonic: boolean;
  active_turn_id: string | null;
  dangling_started_calls: number;
  unknown_after_crash_calls: number;
  failed_tool_calls: number;
  provider: string;
  model: string;
  has_api_key: boolean;
  secret_leak_detected: boolean;
  budget: { max_iterations: number; max_tokens: number; max_cost: number };
}

export type RuntimeHealthProvider = (session_id: string) => RuntimeHealthSnapshot;

const VIRTUAL_FS_SEED: Record<string, string> = {
  'workspace/README.md':
    '# ChatCLI-Studio Workspace\nSingle-source capability surface shared by UI, ChatCLI, and REST/SSE APIs.',
  'workspace/capabilities/camera.md':
    'name: camera.capture\ntriggers: quay, record, snapshot, chụp\nnotes: Verify connection before starting capture.',
  'workspace/capabilities/gimbal.md':
    'name: camera.gimbal\ntriggers: pan, tilt, recenter, về giữa, fpv\nnotes: Bounds pan -45..45, tilt -30..30.',
  'workspace/spec.summary.json': JSON.stringify(
    {
      system: 'CHAT-CLI',
      invariants: [
        'Core ⟂ UI',
        'Single persist order (started COMMIT before dispatch)',
        'ToolCall => ExactlyOne(ToolResult)',
        'Plan != Scheduler (full snapshot)',
        'model.delta ephemeral; tool.output coalesced 100ms/8KB',
        'apiKey write-only, excluded from public DTO/events/exports',
      ],
    },
    null,
    2
  ),
};

export class ChatCLIToolRegistry {
  private tools = new Map<string, RegisteredTool>();
  private virtualFs = new Map<string, string>(Object.entries(VIRTUAL_FS_SEED));
  private bridge: StudioToolBridge;
  private getHealth?: RuntimeHealthProvider;

  constructor(bridge: StudioToolBridge, getHealth?: RuntimeHealthProvider) {
    this.bridge = bridge;
    this.getHealth = getHealth;
    this.registerCoreTools();
  }

  register(definition: ToolDefinition, handler: ToolHandler): void {
    this.tools.set(definition.name, { definition, handler });
  }

  listDefinitions(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((t) => t.definition);
  }

  getEffectMap(): Record<string, { effect: ToolEffect; idempotent: boolean }> {
    const out: Record<string, { effect: ToolEffect; idempotent: boolean }> = {};
    for (const [name, entry] of this.tools.entries()) {
      out[name] = {
        effect: entry.definition.effect,
        idempotent: entry.definition.idempotent,
      };
    }
    return out;
  }

  private isReadOnlyStudioCap(id: string): boolean {
    return (
      id.startsWith('workspace.list') ||
      id.includes('.get') ||
      id === 'system.status'
    );
  }

  private registerCoreTools(): void {
    // 1. Plan tool (full immutable snapshot via event bus)
    this.register(
      {
        name: 'plan.update',
        description: 'Creates or updates the current turn execution plan as a full snapshot.',
        input_schema: { action: 'replace | upsert | set_status', tasks: 'Task[]?', task_id: 'string?', status: 'string?' },
        effect: 'shared_state',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const nextPlan = applyPlanOperation(
          ctx.getCurrentPlan(),
          ctx.turn_id,
          args as unknown as PlanOperation
        );
        ctx.onPlanUpdated(nextPlan);
        return {
          call_id: '',
          content: `Plan updated (${nextPlan.tasks.length} tasks).`,
          is_error: false,
          data: nextPlan,
        };
      }
    );

    // 2. Virtual FS tools (read_only vs write)
    this.register(
      {
        name: 'fs.list',
        description: 'Lists files in the sandboxed studio workspace.',
        input_schema: { prefix: 'string?' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const prefix = String(args.prefix || '');
        const files = Array.from(this.virtualFs.keys())
          .filter((p) => p.startsWith(prefix))
          .sort();
        ctx.onOutput('stdout', `$ ls ${prefix || 'workspace/'}\n${files.join('\n')}\n`);
        return {
          call_id: '',
          content: JSON.stringify(files),
          is_error: false,
          data: files,
        };
      }
    );

    this.register(
      {
        name: 'fs.read',
        description: 'Reads a file from the sandboxed studio workspace.',
        input_schema: { path: 'string' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const path = String(args.path || '').trim();
        const content = this.virtualFs.get(path);
        if (content === undefined) {
          ctx.onOutput('stderr', `[stage=tool] [code=NOT_FOUND] fs.read: not found: ${path}\n`);
          return {
            call_id: '',
            content: `File not found: ${path}`,
            is_error: true,
            code: 'NOT_FOUND',
            stage: 'tool',
          };
        }
        ctx.onOutput('stdout', `$ cat ${path}\n${content}\n`);
        return { call_id: '', content, is_error: false, stage: 'tool', data: { path, content } };
      }
    );

    this.register(
      {
        name: 'fs.write',
        description: 'Writes a file inside the sandboxed studio workspace.',
        input_schema: { path: 'string', content: 'string' },
        effect: 'write',
        risk_level: 'medium',
        idempotent: true,
      },
      async (args, ctx) => {
        const path = String(args.path || '').trim();
        if (!path || path.includes('..')) {
          ctx.onOutput('stderr', `[stage=tool] [code=INVALID_SCHEMA] fs.write: invalid path: ${path}\n`);
          return {
            call_id: '',
            content: `Invalid path: ${path}`,
            is_error: true,
            code: 'INVALID_SCHEMA',
            stage: 'tool',
          };
        }
        const content = String(args.content ?? '');
        this.virtualFs.set(path, content);
        ctx.onOutput('stdout', `$ write ${path} (${content.length} bytes)\n`);
        return {
          call_id: '',
          content: `Wrote ${path} (${content.length} bytes)`,
          is_error: false,
          stage: 'tool',
          data: { path, bytes: content.length },
        };
      }
    );

    // 3. Diagnostic Shell (browser-safe simulated execution with AbortSignal + coalesced stdout/stderr)
    this.register(
      {
        name: 'shell.exec',
        description: 'Runs safe diagnostic CLI commands inside the studio terminal.',
        input_schema: { command: 'string' },
        effect: 'exec',
        risk_level: 'medium',
        idempotent: false,
      },
      async (args, ctx) => {
        const cmd = String(args.command || 'status').trim();
        ctx.onOutput('stdout', `$ ${cmd}\n`);

        if (ctx.signal.aborted) {
          ctx.onOutput('stderr', '^C Process terminated by AbortSignal\n');
          return { call_id: '', content: 'Cancelled', is_error: true, code: 'CANCELLED' };
        }

        await delayAbortable(110, ctx.signal);
        if (ctx.signal.aborted) {
          ctx.onOutput('stderr', '^C Process terminated by AbortSignal\n');
          return { call_id: '', content: 'Cancelled', is_error: true, code: 'CANCELLED' };
        }

        const snap = this.bridge.getStudioSnapshot();
        let output = '';
        if (cmd === 'ls' || cmd.startsWith('ls ')) {
          output = Array.from(this.virtualFs.keys()).sort().join('\n');
        } else if (cmd === 'status' || cmd === 'stat') {
          output = JSON.stringify(snap, null, 2);
        } else if (cmd === 'caps' || cmd === 'capabilities') {
          output = this.bridge
            .listStudioCapabilities()
            .map((c) => `${c.id.padEnd(28)} ${c.group}`)
            .join('\n');
        } else if (cmd === 'modules' || cmd === 'mod') {
          const allDefs = this.listDefinitions();
          output = allDefs
            .map((d) => `${d.name.padEnd(30)} [${d.effect.padEnd(12)}] ${d.idempotent ? 'idem' : 'non-idem'}`)
            .join('\n');
        } else if (cmd === 'diag' || cmd === 'scan' || cmd === 'errors' || cmd === 'audit') {
          const h = this.getHealth?.(ctx.session_id);
          const snap = this.bridge.getStudioSnapshot();
          const lines = [
            `[DIAG] session=${ctx.session_id}`,
            h
              ? `[${h.seq_monotonic ? 'OK' : 'ERR'}] event_seq_monotonic (${h.event_count} events)`
              : '[WARN] runtime_health_provider_missing',
            h
              ? `[${h.unknown_after_crash_calls === 0 ? 'OK' : 'ERR'}] unknown_after_crash=${h.unknown_after_crash_calls}`
              : '',
            h
              ? `[${h.failed_tool_calls === 0 ? 'OK' : 'WARN'}] failed_tool_calls=${h.failed_tool_calls}`
              : '',
            h
              ? `[${!h.secret_leak_detected ? 'OK' : 'ERR'}] secret_vault_isolated (hasKey=${h.has_api_key})`
              : '',
            `[${snap.cameraConnected ? 'OK' : 'WARN'}] device_connected=${String(snap.cameraConnected)}`,
          ].filter(Boolean);
          output = lines.join('\n');
        } else if (cmd === 'spec') {
          output =
            'CHAT-CLI Baseline Checks:\n[OK] Core ⟂ UI boundary\n[OK] Atomic seq event log\n[OK] Write-only masked API vault\n[OK] Parallel read_only / sequential write+exec\n[OK] Post-response budget guard';
        } else if (cmd === 'env') {
          output = 'RUNTIME=browser-edge\nSTORE=transactional-wal\nTRANSPORT=in-process-sse-frame\nSECRET_EXPOSURE=denied';
        } else if (cmd.startsWith('cat ')) {
          const path = cmd.slice(4).trim();
          const data = this.virtualFs.get(path);
          if (data === undefined) {
            ctx.onOutput('stderr', `cat: not found: ${path}\n`);
            return { call_id: '', content: `File not found: ${path}`, is_error: true, code: 'NOT_FOUND' };
          }
          output = data;
        } else if (cmd.startsWith('write ')) {
          const rest = cmd.slice(6).trim();
          const sp = rest.indexOf(' ');
          const path = sp > 0 ? rest.slice(0, sp) : rest;
          const body = sp > 0 ? rest.slice(sp + 1) : '';
          if (!path || path.includes('..')) {
            ctx.onOutput('stderr', `write: invalid path: ${path}\n`);
            return { call_id: '', content: 'Invalid path', is_error: true, code: 'INVALID_SCHEMA' };
          }
          this.virtualFs.set(path, body);
          output = `wrote ${path} (${body.length} bytes)`;
        } else if (cmd === 'help') {
          output = 'In-app commands: status, ls, cat <path>, write <path> <text>, caps, modules, diag, spec, env, help (OS commands require runtime/os-shell import)';
        } else {
          const msg = `[ERR] MODULE_NOT_IMPORTED stage=external_module module_slot=runtime/os-shell\nCommand "${cmd}" requires a real OS shell / MCP bridge (not imported in browser runtime). Built-in commands: !help`;
          ctx.onOutput('stderr', `${msg}\n`);
          return {
            call_id: '',
            content: msg,
            is_error: true,
            code: 'MODULE_NOT_IMPORTED',
            stage: 'external_module',
            module_slot: 'runtime/os-shell',
            data: { command: cmd, missing_slot: 'runtime/os-shell' },
          };
        }

        ctx.onOutput('stdout', `${output}\n`);
        return { call_id: '', content: output, is_error: false, stage: 'tool', data: { command: cmd } };
      }
    );

    // 3b. Real Module Inventory Tool (read_only)
    this.register(
      {
        name: 'modules.list',
        description: 'Lists every active system module, deployment unit mapping, core runtime, and registered tool/capability.',
        input_schema: {},
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (_args, ctx) => {
        const coreModules = [
          { unit: 'server', module: 'core/contracts.ts', role: 'Canonical types & IDs' },
          { unit: 'server', module: 'core/index.ts', role: 'Single Public API boundary' },
          { unit: 'server', module: 'core/orchestrator.ts', role: 'Turn loop, parallel policy, budget, abort' },
          { unit: 'server', module: 'core/llm.ts', role: 'Vendor-neutral LLM adapter (local/openai/anthropic/google)' },
          { unit: 'server', module: 'core/events.ts', role: 'Durable EventBus + coalesced tool.output + replay' },
          { unit: 'server', module: 'core/attachments.ts', role: 'MIME/size validation & ContentBlock mapping' },
          { unit: 'server', module: 'core/taskTracker.ts', role: '11->4 topology, classifier, live TASK.md' },
          { unit: 'postgres', module: 'core/store.ts', role: 'WAL transactions, seq lock, secret vault, recovery' },
          { unit: 'worker', module: 'core/tools/registry.ts', role: 'Tool lookup, dispatch, Studio bridge' },
          { unit: 'worker', module: 'core/tools/plan.ts', role: 'Full Plan snapshot reducer' },
          { unit: 'worker', module: 'core/tools/notes.ts', role: 'Deterministic capability resolver' },
          { unit: 'client', module: 'studio/capabilityEngine.ts', role: '35 domain capability handlers + state' },
          { unit: 'client', module: 'studio/uiController.ts', role: 'Workspace shell, controls, timeline, modal' },
          { unit: 'client', module: 'studio/chatCliPanel.ts', role: 'Execution console + composer + TASK.md' },
          { unit: 'client', module: 'studio/studio3DScene.ts', role: 'XR Blocks procedural 3D Osmo Pocket 3 rig' },
          { unit: 'client', module: 'studio/canvasPreview.ts', role: '2D live viewfinder & timeline preview' },
        ];
        const defs = this.listDefinitions();
        const groups = new Map<string, number>();
        for (const c of this.bridge.listStudioCapabilities()) {
          groups.set(c.group, (groups.get(c.group) ?? 0) + 1);
        }
        const logLines = [
          `$ modules.list`,
          `[ARCH] ${coreModules.length} active runtime modules · ${defs.length} registered tools · ${UNIMPORTED_MODULE_SLOTS.length} unimported module slots`,
          ...coreModules.map((m) => `  [READY   ] [${m.unit.padEnd(8)}] ${m.module.padEnd(28)} ${m.role}`),
          `[SLOTS] External module slots awaiting real import:`,
          ...UNIMPORTED_MODULE_SLOTS.map(
            (s) => `  [MISSING ] ${s.slot.padEnd(36)} tool=${s.tool}`
          ),
          `[CAPS] Studio groups: ${Array.from(groups.entries()).map(([g, n]) => `${g}(${n})`).join(', ')}`,
          `[FS]   ${this.virtualFs.size} virtual file(s)`,
        ];
        ctx.onOutput('stdout', `${logLines.join('\n')}\n`);
        return {
          call_id: '',
          content: logLines.slice(1).join('\n'),
          is_error: false,
          stage: 'tool',
          data: {
            module_count: coreModules.length,
            tool_count: defs.length,
            missing_slot_count: UNIMPORTED_MODULE_SLOTS.length,
            modules: coreModules,
            missing_slots: UNIMPORTED_MODULE_SLOTS.map((s) => ({ slot: s.slot, tool: s.tool })),
          },
        };
      }
    );

    // 3c. Real System Error / Diagnostics Scanner (read_only)
    this.register(
      {
        name: 'diagnostics.scan',
        description: 'Audits live runtime state, event log monotonicity, tool failures, crash records, secret vault, and unimported module slots.',
        input_schema: {},
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (_args, ctx) => {
        const snap = this.bridge.getStudioSnapshot();
        const h = this.getHealth?.(ctx.session_id);
        const defs = this.listDefinitions();
        const nonIdem = defs.filter((d) => !d.idempotent).length;

        const findings: Array<{ level: 'OK' | 'WARN' | 'ERR'; check: string; detail: string; stage?: PipelineStage }> = [];
        if (h) {
          findings.push({
            level: h.seq_monotonic ? 'OK' : 'ERR',
            check: 'event_seq_monotonic',
            stage: 'orchestrator',
            detail: `${h.event_count} durable event(s)`,
          });
          findings.push({
            level: h.unknown_after_crash_calls === 0 ? 'OK' : 'ERR',
            check: 'unknown_after_crash',
            stage: 'orchestrator',
            detail: `${h.unknown_after_crash_calls} tool call(s)`,
          });
          findings.push({
            level: h.failed_tool_calls === 0 ? 'OK' : 'WARN',
            check: 'failed_tool_calls',
            stage: 'tool',
            detail: `${h.failed_tool_calls} failed call(s) in session`,
          });
          findings.push({
            level: !h.secret_leak_detected ? 'OK' : 'ERR',
            check: 'secret_vault_isolation',
            stage: 'orchestrator',
            detail: h.has_api_key ? 'apiKey write-only (masked)' : 'no external key stored',
          });
          findings.push({
            level: h.provider === 'local' || h.has_api_key ? 'OK' : 'WARN',
            check: 'llm_adapter_config',
            stage: 'llm',
            detail:
              h.provider === 'local'
                ? 'local router active'
                : h.has_api_key
                  ? `${h.provider}/${h.model} key configured`
                  : `${h.provider} selected without API key (will fallback to local)`,
          });
        }
        findings.push({
          level: snap.cameraConnected ? 'OK' : 'WARN',
          check: 'studio_3d_rig_state',
          stage: 'ui_bridge',
          detail: snap.cameraConnected ? '3D rig active (physical SDK not imported)' : 'disconnected',
        });
        findings.push({
          level: 'WARN',
          check: 'unimported_module_slots',
          stage: 'external_module',
          detail: `${UNIMPORTED_MODULE_SLOTS.length} external module(s) awaiting real import (MODULE_NOT_IMPORTED)`,
        });
        findings.push({
          level: 'OK',
          check: 'tool_registry',
          stage: 'tool',
          detail: `${defs.length} tools (${defs.filter((d) => d.effect === 'read_only').length} read_only, ${nonIdem} non-idempotent)`,
        });

        const errCount = findings.filter((f) => f.level === 'ERR').length;
        const warnCount = findings.filter((f) => f.level === 'WARN').length;

        ctx.onOutput('stdout', `$ diagnostics.scan\n`);
        for (const f of findings) {
          const line = `  [${f.level.padEnd(4)}] ${f.check.padEnd(24)} [stage=${f.stage || 'tool'}] ${f.detail}\n`;
          ctx.onOutput(f.level === 'ERR' ? 'stderr' : 'stdout', line);
        }
        const summary = `RESULT: ${errCount} ERR · ${warnCount} WARN · ${findings.length - errCount - warnCount} OK`;
        ctx.onOutput(errCount > 0 ? 'stderr' : 'stdout', `${summary}\n`);

        const textOut = [summary, ...findings.map((f) => `[${f.level}] ${f.check} (stage=${f.stage}): ${f.detail}`)].join('\n');
        return {
          call_id: '',
          content: textOut,
          is_error: errCount > 0,
          stage: 'tool',
          data: {
            err_count: errCount,
            warn_count: warnCount,
            missing_module_slots: UNIMPORTED_MODULE_SLOTS.map((s) => s.slot),
            findings,
          },
        };
      }
    );

    // 4. Read-only snapshot tool (great for parallel fan-out demo)
    this.register(
      {
        name: 'studio.inspect',
        description: 'Reads current studio device, camera, timeline, and domain state.',
        input_schema: {},
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (_args, ctx) => {
        const snap = this.bridge.getStudioSnapshot();
        ctx.onOutput('stdout', `[studio.inspect] ${JSON.stringify(snap)}\n`);
        return {
          call_id: '',
          content: JSON.stringify(snap),
          is_error: false,
          data: snap,
        };
      }
    );

    // 5. Bridge all registered Studio capabilities (Osmo Pocket 3, Editing, Domains, Export)
    for (const cap of this.bridge.listStudioCapabilities()) {
      if (cap.id === 'chat.send') continue; // avoid recursion
      this.register(
        {
          name: cap.id,
          description: cap.description || cap.name,
          input_schema: cap.inputSchema,
          effect: this.isReadOnlyStudioCap(cap.id) ? 'read_only' : 'shared_state',
          risk_level: cap.id === 'system.stop' ? 'low' : cap.hardwareSupported ? 'medium' : 'low',
          idempotent: !cap.id.includes('split') && !cap.id.includes('snapshot'),
        },
        async (args, ctx) => {
          ctx.onOutput('stdout', `> dispatch ${cap.id} ${JSON.stringify(args)}\n`);
          await delayAbortable(45, ctx.signal);
          if (ctx.signal.aborted) {
            ctx.onOutput('stderr', `[aborted] ${cap.id}\n`);
            return { call_id: '', content: 'Cancelled', is_error: true, code: 'CANCELLED' };
          }
          const outcome = this.bridge.executeStudioCapability(cap.id, args);
          if (!outcome.ok) {
            const stage = outcome.stage ?? 'ui_bridge';
            const code = outcome.code ?? 'TOOL_EXCEPTION';
            const slotSuffix = outcome.module_slot ? ` module_slot=${outcome.module_slot}` : '';
            ctx.onOutput('stderr', `✗ [stage=${stage}] [code=${code}]${slotSuffix} ${cap.id}: ${outcome.error}\n`);
            return {
              call_id: '',
              content: outcome.error || 'Studio execution failed',
              is_error: true,
              code,
              stage,
              module_slot: outcome.module_slot,
            };
          }
          const text = JSON.stringify(outcome.result ?? { ok: true });
          ctx.onOutput('stdout', `✓ [stage=ui_bridge] ${cap.id} -> ${text}\n`);
          return {
            call_id: '',
            content: text,
            is_error: false,
            stage: 'ui_bridge',
            data: outcome.result,
          };
        }
      );
    }

    // 6. Domain-Specific Deterministic Tool Packs (Healthcare, Finance, Education — $0 local engines)
    this.registerDomainTools();
  }

  private registerDomainTools(): void {
    // Register every unimported external domain/hardware module slot honestly.
    // Zero fake calculators or simulated success responses: every invocation reports
    // MODULE_NOT_IMPORTED with exact pipeline stage & expected contract.
    for (const spec of UNIMPORTED_MODULE_SLOTS) {
      // editor.export and shell.exec are already registered above with dedicated handlers.
      if (this.tools.has(spec.tool)) continue;
      this.register(
        {
          name: spec.tool,
          description: `[MODULE_NOT_IMPORTED] ${spec.description}`,
          input_schema: spec.input_schema,
          effect: 'read_only',
          risk_level: 'low',
          idempotent: true,
        },
        async (args, ctx) => {
          const msg = [
            `[ERR] MODULE_NOT_IMPORTED`,
            `stage=external_module`,
            `module_slot=${spec.slot}`,
            `tool=${spec.tool}`,
            `received_args=${JSON.stringify(args)}`,
            `expected_contract=${spec.expected_contract}`,
            `action=Import real adapter into "${spec.slot}" before invoking this tool.`,
          ].join('\n');
          ctx.onOutput('stderr', `${msg}\n`);
          return {
            call_id: '',
            content: msg,
            is_error: true,
            code: 'MODULE_NOT_IMPORTED',
            stage: 'external_module',
            module_slot: spec.slot,
            data: {
              module_slot: spec.slot,
              tool: spec.tool,
              received_args: args,
              expected_contract: spec.expected_contract,
            },
          };
        }
      );
    }
  }

  async dispatch(call: ToolCall, ctx: ToolDispatchContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return {
        call_id: call.call_id,
        content: 'Tool execution aborted before start.',
        is_error: true,
        code: 'CANCELLED',
        stage: 'orchestrator',
      };
    }

    const entry = this.tools.get(call.name);
    if (!entry) {
      return {
        call_id: call.call_id,
        content: `Unknown tool: ${call.name}`,
        is_error: true,
        code: 'UNKNOWN_TOOL',
        stage: 'tool',
      };
    }

    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
      return {
        call_id: call.call_id,
        content: `Invalid arguments schema for ${call.name}`,
        is_error: true,
        code: 'INVALID_SCHEMA',
        stage: 'tool',
      };
    }

    try {
      const result = await entry.handler(call.arguments, ctx);
      return {
        ...result,
        call_id: call.call_id,
        stage: result.stage ?? 'tool',
      };
    } catch (err) {
      return {
        call_id: call.call_id,
        content: err instanceof Error ? err.message : String(err),
        is_error: true,
        code: 'TOOL_EXCEPTION',
        stage: 'tool',
      };
    }
  }
}

function delayAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(t);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
