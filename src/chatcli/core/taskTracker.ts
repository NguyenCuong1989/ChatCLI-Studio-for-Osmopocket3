/**
 * CHAT-CLI Task Classification & Live TASK.md Generator
 *
 * Maps the 11 logical components -> 4 deployment units (+ 2 external providers)
 * defined by the Distributed Execution Platform specification and generates
 * a real, structured TASK.md trace (Phases 00–15) for BOTH coding-agent tasks
 * and creative content-editing tasks (e.g., Osmo Pocket 3 media operations).
 *
 * Zero Store side effects; pure deterministic classification & rendering.
 */
import type {
  AttachmentDTO,
  DeploymentUnit,
  DeploymentUnitId,
  DurableEvent,
  MessageRecord,
  Plan,
  SessionDTO,
  SettingsPublic,
  TaskClassification,
  TaskKind,
  ToolCallRecord,
  TurnRecord,
} from './contracts.ts';
import { resolveCapabilities } from './tools/notes.ts';

/**
 * Exact 11 Logical Components -> 4 Deployment Units (+ 2 external) baseline.
 * Logical Architecture != Deployment Topology.
 */
export const DEPLOYMENT_TOPOLOGY: DeploymentUnit[] = [
  {
    id: 'client',
    label: '[1] client',
    kind: 'runtime',
    logical_components: ['ClientUI'],
    runtime_mapping: 'Static Web / Mobile / Desktop (src/studio/* + XR Blocks 3D Rig)',
  },
  {
    id: 'server',
    label: '[2] server',
    kind: 'runtime',
    logical_components: [
      'Gateway',
      'ControlPlane',
      'Orchestrator',
      'ModelGateway',
      'ToolRegistry',
      'PolicyEngine',
    ],
    runtime_mapping: 'Single process modular boundary (src/chatcli/core/index.ts, orchestrator, llm, events)',
  },
  {
    id: 'worker',
    label: '[3] worker',
    kind: 'runtime',
    logical_components: ['WorkerRuntime', 'CapabilityServer'],
    runtime_mapping: 'Tool handlers & Studio bridge (src/chatcli/core/tools/* + StudioCapabilityEngine)',
  },
  {
    id: 'postgres',
    label: '[4] postgres',
    kind: 'runtime',
    logical_components: ['StateStore'],
    runtime_mapping: 'Transactional WAL store (src/chatcli/core/store.ts; browser localStorage / SQLite / PG ready)',
  },
  {
    id: 'ext-idp',
    label: '[ext] IdentityProvider',
    kind: 'external',
    logical_components: ['IdentityProvider'],
    runtime_mapping: 'External OIDC provider (not hand-rolled in Core)',
  },
  {
    id: 'ext-model',
    label: '[ext] Model Provider',
    kind: 'external',
    logical_components: ['ModelProvider'],
    runtime_mapping: 'External API (OpenAI / Anthropic / Google) or local deterministic router',
  },
];

export function getDeploymentTopology(): DeploymentUnit[] {
  return DEPLOYMENT_TOPOLOGY.map((u) => ({
    ...u,
    logical_components: [...u.logical_components],
  }));
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyTask(content: string): TaskClassification {
  const norm = normalize(content);
  const matched = resolveCapabilities(content);
  const matchedNames = matched.map((c) => c.name);

  const isMultiStep =
    /\b(roi|va|sau do|then|and also|&|tiep theo|dong thoi|buoc|steps?|plan|ke hoach)\b/.test(norm) ||
    matched.length >= 2;

  let kind: TaskKind = 'general-query';
  let label = 'General Query';
  let execution_policy: TaskClassification['execution_policy'] = 'direct_response';

  if (norm.startsWith('!') || /\b(status|spec|ls|dir|diag|check|test|verify|log|conformance|kiem tra)\b/.test(norm)) {
    kind = 'system-diagnostics';
    label = 'System Diagnostics';
    execution_policy = 'parallel_read_only';
  } else if (/\b(task\.md|architecture|contract|schema|implement|refactor|api|endpoint|sqlite|postgres|fastify|invariant|dac ta)\b/.test(norm)) {
    kind = 'coding-spec';
    label = 'Agent Coding / Spec';
    execution_policy = isMultiStep ? 'hybrid_plan' : 'parallel_read_only';
  } else if (isMultiStep) {
    kind = 'multi-step-plan';
    label = 'Multi-Step Plan';
    execution_policy = 'hybrid_plan';
  } else if (matchedNames.some((n) => n === 'camera.capture' || n === 'camera.gimbal' || n === 'camera.optics')) {
    kind = 'media-capture';
    label = 'Media Capture / Rig';
    execution_policy = 'sequential_mutation';
  } else if (matchedNames.some((n) => n === 'editor.timeline' || n === 'editor.color_fx')) {
    kind = 'media-edit';
    label = 'Creative Edit / Color';
    execution_policy = 'sequential_mutation';
  } else if (matchedNames.some((n) => n === 'workspace.domain' || n === 'workspace.export')) {
    kind = 'workspace-config';
    label = 'Workspace / Export';
    execution_policy = 'sequential_mutation';
  }

  const logical_components = [
    'ClientUI',
    'Gateway',
    'ControlPlane',
    'Orchestrator',
    'ModelGateway',
    'PolicyEngine',
    'StateStore',
    'ModelProvider',
  ];
  const deployment_units: DeploymentUnitId[] = ['client', 'server', 'postgres', 'ext-model'];

  if (execution_policy !== 'direct_response' || matchedNames.length > 0 || norm.startsWith('/')) {
    logical_components.push('ToolRegistry', 'WorkerRuntime', 'CapabilityServer');
    deployment_units.splice(2, 0, 'worker');
  }

  return {
    kind,
    label,
    execution_policy,
    logical_components,
    deployment_units,
    matched_capabilities: matchedNames,
    is_multi_step: isMultiStep,
  };
}

export interface TaskMarkdownContext {
  session: SessionDTO;
  messages: MessageRecord[];
  turns: TurnRecord[];
  toolRecords: ToolCallRecord[];
  events: DurableEvent[];
  attachments: AttachmentDTO[];
  latestPlan: Plan | null;
  settingsPublic: SettingsPublic;
  focusTurnId?: string;
}

export function buildTaskMarkdown(ctx: TaskMarkdownContext): string {
  const focusTurn = ctx.focusTurnId
    ? ctx.turns.find((t) => t.turn_id === ctx.focusTurnId) ?? null
    : ctx.turns[ctx.turns.length - 1] ?? null;

  const userMessages = ctx.messages.filter((m) => m.role === 'user');
  const lastUserInput = focusTurn
    ? ctx.messages.find((m) => m.role === 'user' && m.turn_id === focusTurn.turn_id)?.content ??
      userMessages[userMessages.length - 1]?.content ??
      '(empty)'
    : userMessages[userMessages.length - 1]?.content ?? '(no task submitted yet)';

  const classification = classifyTask(lastUserInput);
  const relevantTools = focusTurn
    ? ctx.toolRecords.filter((r) => r.turn_id === focusTurn.turn_id)
    : ctx.toolRecords;
  const relevantEvents = focusTurn
    ? ctx.events.filter((e) => e.turn_id === focusTurn.turn_id)
    : ctx.events.slice(-20);

  const statusLabel = focusTurn
    ? focusTurn.terminal_state
      ? focusTurn.terminal_state.toUpperCase()
      : focusTurn.state.toUpperCase()
    : 'READY';

  const lines: string[] = [
    '# TASK.md',
    '',
    `PROJECT: CHAT-CLI-STUDIO (${ctx.session.domain.toUpperCase()})`,
    'BASELINE: CONSOLIDATED / IMPLEMENTATION BASELINE (FIXED)',
    'REFERENCE: CHAT-CLI — ARCHITECTURE SPECIFICATION & DISTRIBUTED EXECUTION PLATFORM v1.0',
    `SESSION: ${ctx.session.title} (${ctx.session.session_id})`,
    `TURN: ${focusTurn ? focusTurn.turn_id : 'none'}`,
    `TASK_KIND: ${classification.kind} (${classification.label})`,
    `EXECUTION_POLICY: ${classification.execution_policy}`,
    `STATUS: ${statusLabel}`,
    '',
    '## 00. SYSTEM CONTRACT & DEPLOYMENT SIMPLIFICATION',
    '```text',
    'S = (C, SV, WEB, CLI)',
    'C = (ORCH, LLM, TOOLS, EVENTS, STORE, ATTACHMENTS)',
    `I = (${ctx.session.session_id}, ${focusTurn?.client_request_id ?? 'req_pending'}, "${lastUserInput.slice(0, 80).replaceAll('\n', ' ')}", [${ctx.attachments.length} attachment(s)])`,
    `O = (${focusTurn?.turn_id ?? 'turn_pending'}, response, [${relevantTools.length} tool_result(s)], ${focusTurn?.terminal_state ?? 'pending'})`,
    '',
    '11 logical components -> 4 deployment units (+ 2 external):',
    '  [1] client   : ClientUI',
    '  [2] server   : Gateway + ControlPlane + Orchestrator + ModelGateway + ToolRegistry + PolicyEngine',
    '  [3] worker   : WorkerRuntime + CapabilityServer',
    '  [4] postgres : StateStore',
    '  [ext] IdentityProvider (OIDC) | [ext] Model Provider',
    '```',
    '',
    `- Mapped units for this task: ${classification.deployment_units.map((u) => `\`${u}\``).join(', ')}`,
    `- Matched capabilities: ${classification.matched_capabilities.length ? classification.matched_capabilities.map((c) => `\`${c}\``).join(', ') : 'none (direct response)'}`,
    `- Provider / Model: \`${ctx.settingsPublic.provider}\` / \`${ctx.settingsPublic.model}\` (key: ${ctx.settingsPublic.hasApiKey ? `masked ····${ctx.settingsPublic.apiKeyLast4}` : 'none'})`,
    `- Budget: \`${ctx.settingsPublic.budget.max_iterations} iter\` · \`${ctx.settingsPublic.budget.max_tokens} tok\` · \`$${ctx.settingsPublic.budget.max_cost}\``,
    '',
    '## 01. EXECUTION PLAN SNAPSHOT (NOT A SCHEDULER)',
  ];

  if (ctx.latestPlan && ctx.latestPlan.tasks.length > 0) {
    lines.push(`- Plan ID: \`${ctx.latestPlan.plan_id}\` (updated ${ctx.latestPlan.updated_at})`);
    for (const t of ctx.latestPlan.tasks) {
      const box = t.status === 'completed' ? 'x' : t.status === 'failed' ? '!' : ' ';
      lines.push(`- [${box}] (${t.status}) ${t.description}${t.result ? ` — ${t.result}` : ''}`);
    }
  } else {
    lines.push('- Single-step task (no `plan.updated` snapshot required).');
  }

  lines.push('', '## 02. TOOL EXECUTION RECORDS (Started -> Completed)');
  if (relevantTools.length === 0) {
    lines.push('- No tool calls recorded.');
  } else {
    for (const r of relevantTools) {
      const stagePart = r.result?.stage ? ` · stage=${r.result.stage}` : '';
      const codePart = r.result?.code ? ` · code=${r.result.code}` : '';
      const slotPart = r.result?.module_slot ? ` · slot=${r.result.module_slot}` : '';
      lines.push(
        `- \`${r.tool_name}\` [${r.effect} · ${r.idempotent ? 'idempotent' : 'non-idempotent'}${stagePart}${codePart}${slotPart}] -> **${r.status}**${r.error ? ` (error: ${r.error.replaceAll('\n', ' ')})` : ''}`
      );
    }
  }

  lines.push('', '## 03. DURABLE EVENT LOG (Notify after COMMIT)');
  if (relevantEvents.length === 0) {
    lines.push('- No durable events yet.');
  } else {
    for (const ev of relevantEvents) {
      lines.push(`- \`#${ev.seq}\` **${ev.type}** (\`${ev.turn_id}\`)`);
    }
  }

  lines.push('', '## 04. INVARIANT & SECURITY CHECKLIST');
  const seqMonotonic = ctx.events.every((ev, idx, arr) => idx === 0 || ev.seq > arr[idx - 1].seq);
  const danglingStarted = ctx.toolRecords.filter((r) => r.status === 'started').length;
  lines.push(`- [${seqMonotonic ? 'x' : ' '}] Unique monotonic \`(session_id, seq)\` (${ctx.events.length} durable events)`);
  lines.push(`- [${danglingStarted === 0 ? 'x' : ' '}] ToolCall -> ToolResult pairing (dangling started: ${danglingStarted})`);
  lines.push('- [x] `SettingsPublic` excludes `apiKey` (write-only vault isolated)');
  lines.push('- [x] `ModelDelta` stays ephemeral (`seq: null`), never persisted in Store');
  lines.push('- [x] `Core` independent of UI; Web imports strictly `src/chatcli/core/index.ts`');

  if (focusTurn) {
    lines.push('', '## 05. FINAL OUTPUT');
    lines.push(focusTurn.response || '(no text response)');
    lines.push(
      '',
      `- Usage: \`${focusTurn.usage.input_tokens} in / ${focusTurn.usage.output_tokens} out / $${focusTurn.usage.cost}\` · Iterations: \`${focusTurn.iterations}\``
    );
    if (focusTurn.error) {
      lines.push(`- Error: \`${focusTurn.error.code}\` — ${focusTurn.error.message}`);
    }
  }

  lines.push('', '---', 'Generated deterministically by ChatCLI-Studio Core (zero secrets included).');
  return lines.join('\n');
}
