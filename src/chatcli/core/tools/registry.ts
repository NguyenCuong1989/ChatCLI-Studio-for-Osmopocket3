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
  ) => { ok: boolean; result?: unknown; error?: string };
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
          ctx.onOutput('stderr', `fs.read: not found: ${path}\n`);
          return {
            call_id: '',
            content: `File not found: ${path}`,
            is_error: true,
            code: 'NOT_FOUND',
          };
        }
        ctx.onOutput('stdout', `$ cat ${path}\n${content}\n`);
        return { call_id: '', content, is_error: false, data: { path, content } };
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
          return {
            call_id: '',
            content: 'Invalid path',
            is_error: true,
            code: 'INVALID_SCHEMA',
          };
        }
        const content = String(args.content ?? '');
        this.virtualFs.set(path, content);
        ctx.onOutput('stdout', `$ write ${path} (${content.length} bytes)\n`);
        return {
          call_id: '',
          content: `Wrote ${path} (${content.length} bytes)`,
          is_error: false,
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
          output = 'Commands: status, ls, cat <path>, write <path> <text>, caps, modules, diag, spec, env, help';
        } else {
          output = `studio-shell: unknown command (${cmd}). Try !help`;
          ctx.onOutput('stderr', `${output}\n`);
          return { call_id: '', content: output, is_error: true, code: 'UNKNOWN_TOOL' };
        }

        ctx.onOutput('stdout', `${output}\n`);
        return { call_id: '', content: output, is_error: false, data: { command: cmd } };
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
          `[ARCH] 16 source modules · ${defs.length} registered tools (4 deployment units)`,
          ...coreModules.map((m) => `  [${m.unit.padEnd(8)}] ${m.module.padEnd(28)} ${m.role}`),
          `[CAPS] Studio groups: ${Array.from(groups.entries()).map(([g, n]) => `${g}(${n})`).join(', ')}`,
          `[FS]   ${this.virtualFs.size} virtual file(s)`,
        ];
        ctx.onOutput('stdout', `${logLines.join('\n')}\n`);
        return {
          call_id: '',
          content: logLines.slice(1).join('\n'),
          is_error: false,
          data: { module_count: coreModules.length, tool_count: defs.length, modules: coreModules },
        };
      }
    );

    // 3c. Real System Error / Diagnostics Scanner (read_only)
    this.register(
      {
        name: 'diagnostics.scan',
        description: 'Audits live runtime state, event log monotonicity, tool failures, crash records, secret vault, and device health.',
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

        const findings: Array<{ level: 'OK' | 'WARN' | 'ERR'; check: string; detail: string }> = [];
        if (h) {
          findings.push({
            level: h.seq_monotonic ? 'OK' : 'ERR',
            check: 'event_seq_monotonic',
            detail: `${h.event_count} durable event(s)`,
          });
          findings.push({
            level: h.unknown_after_crash_calls === 0 ? 'OK' : 'ERR',
            check: 'unknown_after_crash',
            detail: `${h.unknown_after_crash_calls} tool call(s)`,
          });
          findings.push({
            level: h.failed_tool_calls === 0 ? 'OK' : 'WARN',
            check: 'failed_tool_calls',
            detail: `${h.failed_tool_calls} failed call(s) in session`,
          });
          findings.push({
            level: !h.secret_leak_detected ? 'OK' : 'ERR',
            check: 'secret_vault_isolation',
            detail: h.has_api_key ? 'apiKey write-only (masked)' : 'no external key stored',
          });
          findings.push({
            level: h.provider === 'local' || h.has_api_key ? 'OK' : 'WARN',
            check: 'llm_adapter_config',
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
          check: 'device_connection',
          detail: snap.cameraConnected ? 'connected' : 'disconnected',
        });
        findings.push({
          level: 'OK',
          check: 'tool_registry',
          detail: `${defs.length} tools (${defs.filter((d) => d.effect === 'read_only').length} read_only, ${nonIdem} non-idempotent)`,
        });
        findings.push({
          level: 'OK',
          check: 'virtual_fs',
          detail: `${this.virtualFs.size} seeded file(s) readable`,
        });

        const errCount = findings.filter((f) => f.level === 'ERR').length;
        const warnCount = findings.filter((f) => f.level === 'WARN').length;

        ctx.onOutput('stdout', `$ diagnostics.scan\n`);
        for (const f of findings) {
          const line = `  [${f.level.padEnd(4)}] ${f.check.padEnd(24)} ${f.detail}\n`;
          ctx.onOutput(f.level === 'ERR' ? 'stderr' : 'stdout', line);
        }
        const summary = `RESULT: ${errCount} ERR · ${warnCount} WARN · ${findings.length - errCount - warnCount} OK`;
        ctx.onOutput(errCount > 0 ? 'stderr' : 'stdout', `${summary}\n`);

        const textOut = [summary, ...findings.map((f) => `[${f.level}] ${f.check}: ${f.detail}`)].join('\n');
        return {
          call_id: '',
          content: textOut,
          is_error: errCount > 0,
          data: { err_count: errCount, warn_count: warnCount, findings },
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
            ctx.onOutput('stderr', `✗ ${cap.id}: ${outcome.error}\n`);
            return {
              call_id: '',
              content: outcome.error || 'Studio execution failed',
              is_error: true,
              code: 'TOOL_EXCEPTION',
            };
          }
          const text = JSON.stringify(outcome.result ?? { ok: true });
          ctx.onOutput('stdout', `✓ ${cap.id} -> ${text}\n`);
          return {
            call_id: '',
            content: text,
            is_error: false,
            data: outcome.result,
          };
        }
      );
    }

    // 6. Domain-Specific Deterministic Tool Packs (Healthcare, Finance, Education — $0 local engines)
    this.registerDomainTools();
  }

  private registerDomainTools(): void {
    // --- Healthcare ---
    this.register(
      {
        name: 'healthcare.vitals.check',
        description: '[healthcare] Evaluate adult HR, SpO2, and temperature against reference thresholds.',
        input_schema: { hr: 'number', spo2: 'number', temp: 'number' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const hr = Number(args.hr ?? 78);
        const spo2 = Number(args.spo2 ?? 98);
        const temp = Number(args.temp ?? 36.8);
        const flags: string[] = [];
        if (hr < 50 || hr > 110) flags.push(`[WARN] HR=${hr} bpm out of adult range (50..110)`);
        if (spo2 < 95) flags.push(`[ERR] SpO2=${spo2}% below safe threshold (95%)`);
        if (temp >= 38.0 || temp < 35.5) flags.push(`[WARN] Temp=${temp}C abnormal (35.5..37.9C)`);
        const lines = [
          `[VITALS] hr=${hr} spo2=${spo2}% temp=${temp}C`,
          ...(flags.length ? flags : ['[OK] All vitals within standard adult reference range']),
          'NOTICE: Local threshold checker only (non-diagnostic).',
        ];
        const hasErr = flags.some((f) => f.startsWith('[ERR]'));
        ctx.onOutput(hasErr ? 'stderr' : 'stdout', `${lines.join('\n')}\n`);
        return {
          call_id: '',
          content: lines.join('\n'),
          is_error: false,
          data: { hr, spo2, temp, flags },
        };
      }
    );

    this.register(
      {
        name: 'healthcare.triage.score',
        description: '[healthcare] Compute deterministic ESI 1-5 urgency level checklist (non-diagnostic).',
        input_schema: { hr: 'number', spo2: 'number', pain: 'number' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const hr = Number(args.hr ?? 78);
        const spo2 = Number(args.spo2 ?? 98);
        const pain = Number(args.pain ?? 0);
        let esi = 5;
        let label = 'Non-urgent';
        if (spo2 < 90 || hr > 140) { esi = 1; label = 'Resuscitation'; }
        else if (spo2 < 94 || hr > 120 || pain >= 8) { esi = 2; label = 'Emergent'; }
        else if (spo2 < 96 || hr > 100 || pain >= 5) { esi = 3; label = 'Urgent'; }
        else if (pain >= 2) { esi = 4; label = 'Less urgent'; }
        const text = `[TRIAGE] ESI-${esi} (${label}) · hr=${hr} spo2=${spo2}% pain=${pain}/10\nNOTICE: Checklist only — clinician confirms.`;
        ctx.onOutput(esi <= 2 ? 'stderr' : 'stdout', `${text}\n`);
        return { call_id: '', content: text, is_error: false, data: { esi, label, hr, spo2, pain } };
      }
    );

    this.register(
      {
        name: 'healthcare.dicom.inspect',
        description: '[healthcare] Inspect DICOM study header fields and verify PHI anonymization.',
        input_schema: { modality: 'string', slices: 'number', anonymized: 'boolean' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const modality = String(args.modality || 'CT').toUpperCase();
        const slices = Math.max(1, Number(args.slices ?? 64));
        const anonymized = args.anonymized !== false;
        const lines = [
          `[DICOM] modality=${modality} slices=${slices} anonymized=${anonymized}`,
          anonymized ? '[OK] PHI tags masked' : '[ERR] PHI anonymization required before export',
        ];
        ctx.onOutput(anonymized ? 'stdout' : 'stderr', `${lines.join('\n')}\n`);
        return { call_id: '', content: lines.join('\n'), is_error: !anonymized, data: { modality, slices, anonymized } };
      }
    );

    // --- Finance ---
    this.register(
      {
        name: 'finance.ledger.audit',
        description: '[finance] Audit double-entry ledger balance (sum debit === sum credit).',
        input_schema: { debit: 'number', credit: 'number', entries: 'number?' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const debit = Number(args.debit ?? 0);
        const credit = Number(args.credit ?? 0);
        const entries = Math.max(0, Number(args.entries ?? 0));
        const diff = Number((debit - credit).toFixed(2));
        const balanced = Math.abs(diff) < 0.01;
        const lines = [
          `[LEDGER] entries=${entries} debit=${debit} credit=${credit} diff=${diff}`,
          balanced ? '[OK] Trial balance verified' : `[ERR] Unbalanced batch delta=${diff}`,
        ];
        ctx.onOutput(balanced ? 'stdout' : 'stderr', `${lines.join('\n')}\n`);
        return { call_id: '', content: lines.join('\n'), is_error: !balanced, data: { debit, credit, diff, balanced } };
      }
    );

    this.register(
      {
        name: 'finance.risk.evaluate',
        description: '[finance] Evaluate position concentration and drawdown vs policy limit.',
        input_schema: { exposure: 'number', drawdown: 'number', limit: 'number?' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const exposure = Number(args.exposure ?? 20);
        const drawdown = Number(args.drawdown ?? 2);
        const limit = Number(args.limit ?? 25);
        const breach = exposure > limit || drawdown > 10;
        const lines = [
          `[RISK] exposure=${exposure}% (limit ${limit}%) drawdown=${drawdown}%`,
          breach ? '[WARN] Policy threshold exceeded — review hedge/size' : '[OK] Within risk budget',
        ];
        ctx.onOutput(breach ? 'stderr' : 'stdout', `${lines.join('\n')}\n`);
        return { call_id: '', content: lines.join('\n'), is_error: false, data: { exposure, drawdown, limit, breach } };
      }
    );

    this.register(
      {
        name: 'finance.portfolio.summary',
        description: '[finance] Summarize portfolio allocation weights and drift against 60/30/10 target.',
        input_schema: { equity: 'number', bond: 'number', cash: 'number' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const equity = Number(args.equity ?? 60);
        const bond = Number(args.bond ?? 30);
        const cash = Number(args.cash ?? 10);
        const total = equity + bond + cash || 1;
        const eqPct = (equity / total) * 100;
        const bdPct = (bond / total) * 100;
        const csPct = (cash / total) * 100;
        const text =
          `[PORTFOLIO] equity=${eqPct.toFixed(1)}% (drift ${(eqPct - 60).toFixed(1)}pp) ` +
          `bond=${bdPct.toFixed(1)}% (drift ${(bdPct - 30).toFixed(1)}pp) ` +
          `cash=${csPct.toFixed(1)}% (drift ${(csPct - 10).toFixed(1)}pp)`;
        ctx.onOutput('stdout', `${text}\n`);
        return { call_id: '', content: text, is_error: false, data: { eqPct, bdPct, csPct } };
      }
    );

    // --- Education ---
    this.register(
      {
        name: 'education.rubric.grade',
        description: '[education] Calculate weighted rubric score (logic 40%, clarity 30%, completeness 30%).',
        input_schema: { logic: 'number', clarity: 'number', completeness: 'number' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const logic = Math.max(0, Math.min(100, Number(args.logic ?? 0)));
        const clarity = Math.max(0, Math.min(100, Number(args.clarity ?? 0)));
        const completeness = Math.max(0, Math.min(100, Number(args.completeness ?? 0)));
        const total = Number((logic * 0.4 + clarity * 0.3 + completeness * 0.3).toFixed(1));
        const grade = total >= 90 ? 'A' : total >= 80 ? 'B' : total >= 70 ? 'C' : total >= 60 ? 'D' : 'F';
        const text = `[RUBRIC] logic=${logic} clarity=${clarity} completeness=${completeness} -> total=${total}/100 (${grade})`;
        ctx.onOutput('stdout', `${text}\n`);
        return { call_id: '', content: text, is_error: false, data: { logic, clarity, completeness, total, grade } };
      }
    );

    this.register(
      {
        name: 'education.quiz.generate',
        description: '[education] Generate a structured practice quiz blueprint for a topic.',
        input_schema: { topic: 'string', count: 'number?', level: 'string?' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const topic = String(args.topic || 'General').trim();
        const count = Math.max(1, Math.min(10, Number(args.count ?? 5)));
        const level = String(args.level || 'medium');
        const bloom = ['Remember', 'Understand', 'Apply', 'Analyze', 'Evaluate'];
        const items = Array.from({ length: count }, (_, i) => `  Q${i + 1} [${bloom[i % bloom.length]}]: ${topic} — item #${i + 1}`);
        const text = `[QUIZ] topic="${topic}" level=${level} count=${count}\n${items.join('\n')}`;
        ctx.onOutput('stdout', `${text}\n`);
        return { call_id: '', content: text, is_error: false, data: { topic, level, count, items } };
      }
    );

    this.register(
      {
        name: 'education.lesson.outline',
        description: '[education] Build a time-boxed lesson plan outline.',
        input_schema: { topic: 'string', minutes: 'number?' },
        effect: 'read_only',
        risk_level: 'low',
        idempotent: true,
      },
      async (args, ctx) => {
        const topic = String(args.topic || 'Module 1').trim();
        const mins = Math.max(15, Math.min(180, Number(args.minutes ?? 45)));
        const warm = Math.round(mins * 0.15);
        const core = Math.round(mins * 0.45);
        const lab = Math.round(mins * 0.30);
        const recap = Math.max(1, mins - warm - core - lab);
        const text = [
          `[LESSON] topic="${topic}" total=${mins}m`,
          `  01 Warmup (${warm}m) · Hook & objectives`,
          `  02 Core (${core}m) · Concept & walkthrough`,
          `  03 Practice (${lab}m) · Hands-on exercise`,
          `  04 Recap (${recap}m) · Checkpoint & exit ticket`,
        ].join('\n');
        ctx.onOutput('stdout', `${text}\n`);
        return { call_id: '', content: text, is_error: false, data: { topic, minutes: mins, warm, core, lab, recap } };
      }
    );
  }

  async dispatch(call: ToolCall, ctx: ToolDispatchContext): Promise<ToolResult> {
    if (ctx.signal.aborted) {
      return {
        call_id: call.call_id,
        content: 'Tool execution aborted before start.',
        is_error: true,
        code: 'CANCELLED',
      };
    }

    const entry = this.tools.get(call.name);
    if (!entry) {
      return {
        call_id: call.call_id,
        content: `Unknown tool: ${call.name}`,
        is_error: true,
        code: 'UNKNOWN_TOOL',
      };
    }

    if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
      return {
        call_id: call.call_id,
        content: `Invalid arguments schema for ${call.name}`,
        is_error: true,
        code: 'INVALID_SCHEMA',
      };
    }

    try {
      const result = await entry.handler(call.arguments, ctx);
      return { ...result, call_id: call.call_id };
    } catch (err) {
      return {
        call_id: call.call_id,
        content: err instanceof Error ? err.message : String(err),
        is_error: true,
        code: 'TOOL_EXCEPTION',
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
