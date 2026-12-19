/**
 * CHAT-CLI Adaptive Web UI Panel (Orchestrator Execution Console)
 *
 * IMPORT RULE: Imports ONLY ChatCLICore public API from ../chatcli/core/index.ts.
 * UIState(n+1) = Reduce(UIState(n), Event(n))
 * Features ($0 pure client-side):
 *  - Pinned live tool status bar (active tool, effect, elapsed ms, provider, domain)
 *  - Command history arrows (Up/Down) persisted in localStorage
 *  - Slash (/) & Bang (!) autocomplete popup with keyboard navigation
 *  - Inline log filters (all | stdout | stderr | tool | proto | err)
 *  - Side-by-side Execution Console + Terminal split toggle
 *  - Clear console & Copy full execution log (zero secrets)
 *  - Domain-scoped quick commands, capability catalog, and tool packs
 *  - Secret-free JSON backup export & import + auto-fallback toggle
 */
import {
  generateId,
  type ChatCLICore,
  type DomainQuickCommand,
  type Plan,
  type ProviderId,
  type SessionDTO,
  type SettingsPublic,
  type StudioEvent,
  type TurnState,
} from '../chatcli/core/index.ts';
import { DOMAIN_BLUEPRINTS } from '../constants.ts';
import type { DomainId } from '../types.ts';

type SubTab = 'chat' | 'term' | 'plan' | 'caps' | 'spec' | 'config';
type LogFilter = 'all' | 'stdout' | 'stderr' | 'tool' | 'proto' | 'err';

const HISTORY_KEY = 'chatcli_cmd_history_v1';

interface RenderedMsg {
  key: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  text: string;
  meta?: string;
  timestamp: string;
  channel?: 'stdout' | 'stderr';
  isError?: boolean;
  isFallback?: boolean;
  rawDetail?: string;
  autoOpen?: boolean;
}

interface TermLine {
  channel: 'stdout' | 'stderr';
  text: string;
  seq: number;
}

interface AcItem {
  insert: string;
  label: string;
  hint: string;
}

const SHELL_SUGGESTIONS: AcItem[] = [
  { insert: '!modules', label: '!modules', hint: 'list all 16 runtime modules' },
  { insert: '!diag', label: '!diag', hint: 'audit runtime health & errors' },
  { insert: '!status', label: '!status', hint: 'inspect studio snapshot' },
  { insert: '!spec', label: '!spec', hint: 'show architecture invariants' },
  { insert: '!ls', label: '!ls', hint: 'list virtual workspace files' },
  { insert: '!env', label: '!env', hint: 'show runtime environment (redacted)' },
  { insert: '!help', label: '!help', hint: 'list shell commands' },
];

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function loadCmdHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string').slice(0, 50) : [];
  } catch {
    return [];
  }
}

function saveCmdHistory(items: string[]) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // Ignore storage quota issues.
  }
}

export class ChatCLIPanel {
  private core: ChatCLICore;
  private getDomain: () => DomainId;
  private notifyToast: (msg: string) => void;
  private host: HTMLElement | null = null;

  private sessions: SessionDTO[] = [];
  private activeSessionId = '';
  private activeSubTab: SubTab = 'chat';
  private unsubEvents: (() => void) | null = null;
  private lastKnownDomain: DomainId;

  // Event-reduced state
  private messages: RenderedMsg[] = [];
  private streamingText = '';
  private streamingTurnId: string | null = null;
  private activeTurnId: string | null = null;
  private activeTurnState: TurnState | null = null;
  private activeToolName = '';
  private activeToolEffect = '';
  private turnStartedAt: number | null = null;
  private elapsedMs = 0;
  private elapsedTimer: number | null = null;
  private fallbackActive = false;
  private lastCursor = 0;
  private terminalLines: TermLine[] = [];
  private termUnread = 0;
  private latestPlan: Plan | null = null;
  private planUpdatedFlag = false;
  private pendingAttachments: Array<{ id: string; filename: string; size: number }> = [];
  private draftText = '';
  private settingsPublic: SettingsPublic | null = null;
  private lastUserTaskText = '';
  private taskMarkdownPreview = '';
  private focusTaskTurnId: string | undefined = undefined;

  // Execution Console UX state
  private logFilter: LogFilter = 'all';
  private splitTerm = false;
  private cmdHistory: string[] = loadCmdHistory();
  private historyIdx = -1;
  private historyDraftStash = '';
  private acItems: AcItem[] = [];
  private acIndex = 0;

  constructor(
    core: ChatCLICore,
    getDomain: () => DomainId,
    notifyToast: (msg: string) => void
  ) {
    this.core = core;
    this.getDomain = getDomain;
    this.lastKnownDomain = getDomain();
    this.notifyToast = notifyToast;
    void this.bootstrap();
  }

  private async bootstrap() {
    this.sessions = await this.core.listSessions();
    this.settingsPublic = await this.core.getSettingsPublic();
    if (this.sessions.length > 0) {
      this.selectSession(this.sessions[0].session_id);
    }
  }

  mount(host: HTMLElement) {
    this.host = host;
    this.syncShellSplitAttr();
    this.render();
  }

  unmount() {
    this.host = null;
    this.setShellSplitAttr(false);
  }

  syncDomain(domain: DomainId) {
    if (domain === this.lastKnownDomain) return;
    this.lastKnownDomain = domain;
    if (this.activeSessionId) {
      void this.core.updateSessionDomain(this.activeSessionId, domain);
    }
    if (this.host) this.render();
  }

  dispose() {
    this.stopElapsedTimer();
    this.setShellSplitAttr(false);
    this.unsubEvents?.();
    this.unsubEvents = null;
  }

  private setShellSplitAttr(on: boolean) {
    const shell = document.getElementById('studio-shell');
    if (shell) {
      if (on) shell.setAttribute('data-cli-split', 'true');
      else shell.removeAttribute('data-cli-split');
    }
  }

  private syncShellSplitAttr() {
    this.setShellSplitAttr(Boolean(this.host && this.splitTerm && this.activeSubTab === 'chat'));
  }

  private startElapsedTimer() {
    this.stopElapsedTimer();
    this.turnStartedAt = Date.now();
    this.elapsedMs = 0;
    this.elapsedTimer = window.setInterval(() => {
      if (this.turnStartedAt === null) return;
      this.elapsedMs = Date.now() - this.turnStartedAt;
      const el = this.host?.querySelector<HTMLElement>('#cli-status-elapsed');
      if (el) el.textContent = `${this.elapsedMs}ms`;
    }, 80);
  }

  private stopElapsedTimer() {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
    if (this.turnStartedAt !== null) {
      this.elapsedMs = Date.now() - this.turnStartedAt;
      this.turnStartedAt = null;
    }
  }

  private selectSession(session_id: string) {
    this.unsubEvents?.();
    this.stopElapsedTimer();
    this.activeSessionId = session_id;
    this.messages = [];
    this.streamingText = '';
    this.streamingTurnId = null;
    this.activeTurnId = null;
    this.activeTurnState = null;
    this.activeToolName = '';
    this.activeToolEffect = '';
    this.elapsedMs = 0;
    this.fallbackActive = false;
    this.lastCursor = 0;
    this.terminalLines = [];
    this.termUnread = 0;
    this.latestPlan = null;
    this.planUpdatedFlag = false;
    this.lastUserTaskText = '';
    this.taskMarkdownPreview = '';
    this.focusTaskTurnId = undefined;

    // Exact replay from seq 0 using Core subscribeEvents handoff
    this.unsubEvents = this.core.subscribeEvents(session_id, 0, (ev) => {
      this.reduceEvent(ev);
    });
    this.render();
  }

  private reduceEvent(ev: StudioEvent) {
    const ts = ev.timestamp || new Date().toISOString();

    // Ephemeral live-only streaming delta (no seq, no cursor advance)
    if (ev.type === 'model.delta') {
      if (this.streamingTurnId !== ev.turn_id) {
        this.streamingTurnId = ev.turn_id;
        this.streamingText = '';
      }
      this.streamingText += ev.payload.delta;
      if (this.streamingText.includes('[FALLBACK]')) {
        this.fallbackActive = true;
      }
      this.updateStreamingOnly();
      return;
    }

    // Durable event: dedupe by strictly ascending cursor
    if (ev.seq <= this.lastCursor) return;
    this.lastCursor = ev.seq;

    if (ev.type === 'turn.created') {
      this.activeTurnId = ev.turn_id;
      this.activeTurnState = 'created';
      this.activeToolName = '';
      this.activeToolEffect = '';
      this.fallbackActive = false;
    } else if (ev.type === 'turn.running') {
      this.activeTurnId = ev.turn_id;
      this.activeTurnState = 'running';
      this.startElapsedTimer();
    } else if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.aborted') {
      const st = ev.type.replace('turn.', '') as TurnState;
      this.activeTurnState = st;
      this.stopElapsedTimer();
      this.activeToolName = '';
      this.activeToolEffect = '';
      if (this.activeTurnId === ev.turn_id) {
        this.activeTurnId = null;
      }
      this.streamingText = '';
      this.streamingTurnId = null;
      if (ev.type === 'turn.failed') {
        const err = ev.payload.error as { code?: string; message?: string } | null;
        this.pushMsg({
          key: `err_${ev.seq}`,
          role: 'system',
          isError: true,
          timestamp: ts,
          text: `TURN_FAILED (${err?.code || 'ERROR'}): ${err?.message || ''}`,
          meta: `seq ${ev.seq}`,
        });
      } else if (ev.type === 'turn.aborted') {
        this.pushMsg({
          key: `ab_${ev.seq}`,
          role: 'system',
          timestamp: ts,
          text: 'TURN_ABORTED safely.',
          meta: `seq ${ev.seq}`,
        });
      }
      void this.core.listSessions().then((list) => {
        this.sessions = list;
        this.syncSessionSelectLabels();
      });
      if (this.activeSubTab === 'spec') {
        void this.refreshTaskMarkdown();
      }
    } else if (ev.type === 'model.response') {
      this.streamingText = '';
      this.streamingTurnId = null;
      const text = String(ev.payload.text || '').trim();
      const count = Number(ev.payload.tool_call_count || 0);
      if (text) {
        const isFb = text.includes('[FALLBACK]') || text.includes('[RATE_LIMIT]');
        if (isFb) this.fallbackActive = true;
        this.pushMsg({
          key: `mr_${ev.seq}`,
          role: 'assistant',
          isFallback: isFb,
          timestamp: ts,
          text,
          meta: `seq ${ev.seq}${count > 0 ? ` · ${count} tool(s)` : ''}`,
        });
      }
    } else if (ev.type === 'tool.started') {
      this.activeToolName = String(ev.payload.tool_name || '');
      this.activeToolEffect = String(ev.payload.effect || '');
      this.pushMsg({
        key: `ts_${ev.seq}`,
        role: 'tool',
        timestamp: ts,
        text: `START ${this.activeToolName} [${this.activeToolEffect}]`,
        meta: `seq ${ev.seq}`,
      });
    } else if (ev.type === 'tool.completed') {
      const isErr = Boolean(ev.payload.is_error);
      const toolName = String(ev.payload.tool_name || '');
      const fullContent = String(ev.payload.content || '').trimEnd();
      if (this.activeToolName === toolName) {
        this.activeToolName = '';
        this.activeToolEffect = '';
      }
      const autoOpen =
        isErr ||
        toolName === 'modules.list' ||
        toolName === 'diagnostics.scan' ||
        toolName === 'shell.exec' ||
        fullContent.length <= 240;
      this.pushMsg({
        key: `tc_${ev.seq}`,
        role: 'tool',
        timestamp: ts,
        text: `${isErr ? 'ERR' : 'OK'} ${toolName}`,
        rawDetail: fullContent || undefined,
        isError: isErr,
        autoOpen,
        meta: `${isErr ? String(ev.payload.code || 'error') : 'ok'} · seq ${ev.seq}`,
      });
    } else if (ev.type === 'tool.output') {
      const channel = ev.payload.channel === 'stderr' ? 'stderr' : 'stdout';
      const chunk = String(ev.payload.chunk || '');
      this.terminalLines.push({
        channel,
        text: chunk,
        seq: ev.seq,
      });
      if (this.terminalLines.length > 250) {
        this.terminalLines.splice(0, this.terminalLines.length - 250);
      }
      if (this.activeSubTab !== 'term' && !this.splitTerm) {
        this.termUnread += 1;
      }
      const trimmed = chunk.trimEnd();
      if (trimmed) {
        this.pushMsg({
          key: `to_${ev.seq}`,
          role: 'tool',
          channel,
          isError: channel === 'stderr',
          timestamp: ts,
          text: trimmed,
          meta: `${channel} · seq ${ev.seq}`,
        });
      }
    } else if (ev.type === 'plan.updated') {
      this.latestPlan = ev.payload as unknown as Plan;
      if (this.activeSubTab !== 'plan') {
        this.planUpdatedFlag = true;
      }
    } else if (ev.type === 'attachment.created') {
      this.pushMsg({
        key: `att_${ev.seq}`,
        role: 'system',
        timestamp: ts,
        text: `ATTACH ${String(ev.payload.filename)} (${Math.round(Number(ev.payload.size || 0) / 1024)} KB)`,
        meta: `seq ${ev.seq}`,
      });
    }

    this.render();
  }

  private pushMsg(msg: RenderedMsg) {
    this.messages.push(msg);
    if (this.messages.length > 180) {
      this.messages.splice(0, this.messages.length - 180);
    }
  }

  private updateStreamingOnly() {
    if (!this.host || this.activeSubTab !== 'chat') return;
    let streamEl = this.host.querySelector<HTMLElement>('#cli-stream-bubble');
    const thread = this.host.querySelector<HTMLElement>('#cli-thread');
    if (!thread) return;
    if (!streamEl) {
      streamEl = document.createElement('div');
      streamEl.id = 'cli-stream-bubble';
      streamEl.className = 'chat-msg cli-proto-msg';
      thread.appendChild(streamEl);
    }
    streamEl.textContent = this.streamingText;
    thread.scrollTop = thread.scrollHeight;
  }

  private syncSessionSelectLabels() {
    const sel = this.host?.querySelector<HTMLSelectElement>('#cli-session-sel');
    if (!sel) return;
    const byId = new Map(this.sessions.map((s) => [s.session_id, s]));
    for (const opt of Array.from(sel.options)) {
      const s = byId.get(opt.value);
      if (s) {
        opt.textContent = `${s.title} · #${s.last_seq}`;
      }
    }
  }

  private computeAutocomplete(draft: string): AcItem[] {
    const trimmed = draft.trimStart();
    if (!trimmed.startsWith('/') && !trimmed.startsWith('!')) return [];
    if (trimmed.includes(' ')) return []; // user already typing args
    const q = trimmed.toLowerCase();
    if (q.startsWith('!')) {
      return SHELL_SUGGESTIONS.filter((s) => s.insert.startsWith(q)).slice(0, 12);
    }
    const domain = this.getDomain();
    const slashAliases: AcItem[] = [
      { insert: '/modules', label: '/modules', hint: '[alias] list all 16 runtime modules' },
      { insert: '/diag', label: '/diag', hint: '[alias] audit runtime health & errors' },
      { insert: '/status', label: '/status', hint: '[alias] inspect studio + diag + fs' },
      { insert: '/spec', label: '/spec', hint: '[alias] show architecture invariants' },
      { insert: '/caps', label: '/caps', hint: '[alias] list studio capabilities' },
      { insert: '/ls', label: '/ls', hint: '[alias] list virtual workspace files' },
      { insert: '/cat', label: '/cat', hint: '[alias] read virtual workspace file' },
      { insert: '/write', label: '/write', hint: '[alias] write virtual workspace file' },
      { insert: '/env', label: '/env', hint: '[alias] show runtime env (redacted)' },
      { insert: '/help', label: '/help', hint: '[alias] show CLI shell help' },
      { insert: '/reset', label: '/reset', hint: '[alias] reset studio workspace' },
    ];
    const needle = q.slice(1);
    const defs = this.core.listToolDefinitions();
    const toolItems = defs
      .map((d) => ({
        insert: `/${d.name}`,
        label: `/${d.name}`,
        hint: `[${d.effect}] ${d.description}`,
        rank: d.name.startsWith(`${domain}.`) ? 0 : d.name.includes('.') ? 1 : 2,
      }))
      .filter((item) => item.insert.toLowerCase().includes(needle))
      .sort((a, b) => a.rank - b.rank || a.insert.localeCompare(b.insert))
      .map(({ insert, label, hint }) => ({ insert, label, hint }));
    const aliasItems = slashAliases.filter((a) => a.insert.toLowerCase().includes(needle));
    return [...aliasItems, ...toolItems].slice(0, 20);
  }

  private recordHistory(cmd: string) {
    const cleaned = cmd.trim();
    if (!cleaned) return;
    this.cmdHistory = [cleaned, ...this.cmdHistory.filter((c) => c !== cleaned)].slice(0, 50);
    saveCmdHistory(this.cmdHistory);
    this.historyIdx = -1;
    this.historyDraftStash = '';
  }

  private async handleSubmit(overrideText?: string) {
    const content = (overrideText ?? this.draftText).trim();
    if (!content || !this.activeSessionId) return;

    this.recordHistory(content);
    this.draftText = '';
    this.acItems = [];
    this.acIndex = 0;
    this.lastUserTaskText = content;
    const clientRequestId = generateId('req');
    const attachIds = this.pendingAttachments.map((a) => a.id);
    this.pendingAttachments = [];

    this.pushMsg({
      key: `u_${clientRequestId}`,
      role: 'user',
      timestamp: new Date().toISOString(),
      text: content,
      meta: attachIds.length ? `${attachIds.length} file(s)` : undefined,
    });
    this.render();

    try {
      await this.core.runTurn({
        session_id: this.activeSessionId,
        client_request_id: clientRequestId,
        content,
        attachments: attachIds,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.notifyToast(msg);
      this.pushMsg({
        key: `e_${generateId('err')}`,
        role: 'system',
        isError: true,
        timestamp: new Date().toISOString(),
        text: msg,
      });
      this.render();
    }
  }

  private async copyFullLog() {
    const lines = [
      `# ChatCLI-Studio Execution Log (${this.getDomain()})`,
      `# Session: ${this.activeSessionId} · cursor #${this.lastCursor}`,
      `# Filter: ${this.logFilter}`,
      '',
    ];
    for (const m of this.getFilteredMessages()) {
      const prefix = m.role === 'user' ? '>' : m.channel ? `[${m.channel}]` : `[${m.role.toUpperCase()}]`;
      lines.push(`${m.timestamp} ${prefix} ${m.text}`);
      if (m.rawDetail) {
        lines.push(m.rawDetail);
      }
    }
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      this.notifyToast('Execution log copied (zero secrets)');
    } catch {
      this.notifyToast('Clipboard unavailable');
    }
  }

  private getFilteredMessages(): RenderedMsg[] {
    if (this.logFilter === 'all') return this.messages;
    return this.messages.filter((m) => {
      if (this.logFilter === 'stdout') return m.channel === 'stdout';
      if (this.logFilter === 'stderr') return m.channel === 'stderr';
      if (this.logFilter === 'tool') return m.role === 'tool' && !m.channel;
      if (this.logFilter === 'proto') return m.role === 'assistant' || m.role === 'user';
      if (this.logFilter === 'err') return Boolean(m.isError) || m.channel === 'stderr';
      return true;
    });
  }

  private async handleFilePick(file: File) {
    if (!this.activeSessionId) return;
    try {
      let textPreview: string | undefined;
      let dataUrl: string | undefined;
      if (file.type.startsWith('text/') || file.type === 'application/json') {
        textPreview = await file.text();
      } else if (file.type.startsWith('image/') && file.size <= 300_000) {
        dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.readAsDataURL(file);
        });
      }
      const att = await this.core.uploadAttachment({
        session_id: this.activeSessionId,
        filename: file.name,
        mime_type: file.type || 'application/octet-stream',
        size: file.size,
        text_preview: textPreview,
        data_url: dataUrl,
      });
      this.pendingAttachments.push({ id: att.id, filename: att.filename, size: att.size });
      this.render();
    } catch (err) {
      this.notifyToast(err instanceof Error ? err.message : String(err));
    }
  }

  private render() {
    if (!this.host) return;
    const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const wasInputFocused = activeEl?.id === 'cli-composer-input';
    const selStart = wasInputFocused ? activeEl.selectionStart : null;

    this.syncShellSplitAttr();

    const termLabel = this.termUnread > 0 ? `Term (${this.termUnread})` : 'Term';
    const planLabel = this.planUpdatedFlag ? 'Plan *' : 'Plan';

    this.host.innerHTML = `
      <div class="cli-root">
        <!-- Session Row -->
        <div class="cli-session-bar">
          <select id="cli-session-sel" class="select select-inline" style="flex:1;min-width:0;" aria-label="ChatCLI Session">
            ${this.sessions
              .map(
                (s) =>
                  `<option value="${esc(s.session_id)}" ${s.session_id === this.activeSessionId ? 'selected' : ''}>${esc(s.title)} · #${s.last_seq}</option>`
              )
              .join('')}
          </select>
          <button type="button" id="cli-new-session" class="btn btn-sm" title="New Session">+</button>
          <button type="button" id="cli-export-md" class="btn btn-sm" title="Export Session Markdown">MD</button>
        </div>

        <!-- Adaptive Sub-Tabs -->
        <div class="cli-subtabs" role="tablist">
          ${(
            [
              ['chat', 'Console'],
              ['term', termLabel],
              ['plan', planLabel],
              ['caps', 'Caps'],
              ['spec', 'Spec'],
              ['config', 'Key'],
            ] as Array<[SubTab, string]>
          )
            .map(
              ([id, label]) =>
                `<button type="button" role="tab" class="cli-subtab ${this.activeSubTab === id ? 'active' : ''}" data-subtab="${id}">${esc(label)}</button>`
            )
            .join('')}
        </div>

        <!-- Active Sub-View -->
        <div class="cli-body" id="cli-body"></div>
      </div>
    `;

    this.host.querySelector<HTMLSelectElement>('#cli-session-sel')?.addEventListener('change', (e) => {
      this.selectSession((e.target as HTMLSelectElement).value);
    });
    this.host.querySelector('#cli-new-session')?.addEventListener('click', async () => {
      const bp = DOMAIN_BLUEPRINTS[this.getDomain()];
      const created = await this.core.createSession({
        title: `${bp.shortLabel} Session ${this.sessions.length + 1}`,
        domain: bp.id,
      });
      this.sessions = await this.core.listSessions();
      this.selectSession(created.session_id);
      this.notifyToast('Created new ChatCLI session');
    });
    this.host.querySelector('#cli-export-md')?.addEventListener('click', async () => {
      if (!this.activeSessionId) return;
      const md = await this.core.exportSession(this.activeSessionId);
      try {
        await navigator.clipboard.writeText(md);
        this.notifyToast('Session Markdown copied (no secrets)');
      } catch {
        this.notifyToast('Markdown ready (clipboard unavailable)');
      }
    });

    this.host.querySelectorAll<HTMLButtonElement>('[data-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.subtab as SubTab;
        this.activeSubTab = next;
        if (next === 'term') this.termUnread = 0;
        if (next === 'plan') this.planUpdatedFlag = false;
        if (next === 'spec') {
          void this.refreshTaskMarkdown();
        }
        this.render();
      });
    });

    const body = this.host.querySelector<HTMLElement>('#cli-body')!;
    if (this.activeSubTab === 'chat') this.renderChatView(body);
    else if (this.activeSubTab === 'term') this.renderTermView(body);
    else if (this.activeSubTab === 'plan') this.renderPlanView(body);
    else if (this.activeSubTab === 'caps') this.renderCapsView(body);
    else if (this.activeSubTab === 'spec') this.renderSpecView(body);
    else this.renderConfigView(body);

    if (wasInputFocused && this.activeSubTab === 'chat') {
      const inp = this.host.querySelector<HTMLInputElement>('#cli-composer-input');
      if (inp) {
        inp.focus();
        if (selStart !== null) inp.setSelectionRange(selStart, selStart);
      }
    }
  }

  private renderChatView(body: HTMLElement) {
    const domain = this.getDomain();
    const bp = DOMAIN_BLUEPRINTS[domain];
    const quickCmds: DomainQuickCommand[] = this.core.getQuickCommands(domain);
    const matched = this.draftText.trim()
      ? this.core.resolveRelevantCapabilities(this.draftText, domain)
      : [];
    const liveCls = this.draftText.trim().length > 1
      ? this.core.classifyTask(this.draftText)
      : null;
    const running = this.activeTurnId !== null;
    const errCount = this.messages.filter((m) => m.isError || m.channel === 'stderr').length;
    const filtered = this.getFilteredMessages();
    const provLabel = this.settingsPublic ? `${this.settingsPublic.provider}` : 'local';
    const stateLabel = running
      ? `RUN`
      : this.activeTurnState === 'failed'
        ? 'ERR'
        : this.fallbackActive
          ? 'FALLBACK'
          : 'IDLE';
    const stateClass = running
      ? 'is-running'
      : this.activeTurnState === 'failed'
        ? 'is-error'
        : this.fallbackActive
          ? 'is-warn'
          : '';

    this.acItems = this.computeAutocomplete(this.draftText);
    if (this.acIndex >= this.acItems.length) this.acIndex = 0;

    const filterCounts: Record<LogFilter, number> = {
      all: this.messages.length,
      stdout: this.messages.filter((m) => m.channel === 'stdout').length,
      stderr: this.messages.filter((m) => m.channel === 'stderr').length,
      tool: this.messages.filter((m) => m.role === 'tool' && !m.channel).length,
      proto: this.messages.filter((m) => m.role === 'assistant' || m.role === 'user').length,
      err: errCount,
    };

    body.innerHTML = `
      <div class="chat-panel">
        <!-- 1. PINNED LIVE TOOL STATUS BAR -->
        <div class="cli-status-bar ${stateClass}">
          <span class="cli-status-badge">${esc(stateLabel)}</span>
          <span class="cli-status-main" title="Active tool">${
            this.activeToolName
              ? `${esc(this.activeToolName)} [${esc(this.activeToolEffect)}]`
              : `${esc(bp.shortLabel)} · ${esc(provLabel)}${this.fallbackActive ? '→local' : ''}`
          }</span>
          <span class="cli-status-meta" id="cli-status-elapsed">${this.elapsedMs}ms</span>
          <span class="cli-status-meta ${errCount > 0 ? 'cli-status-err' : ''}">${errCount} err</span>
          <span class="cli-status-meta">#${this.lastCursor}</span>
        </div>

        <!-- 2. FILTER & ACTIONS TOOLBAR -->
        <div class="cli-toolbar">
          <div class="cli-filter-row" role="group" aria-label="Log filters">
            ${(['all', 'stdout', 'stderr', 'tool', 'proto', 'err'] as LogFilter[])
              .map(
                (f) =>
                  `<button type="button" class="cli-filter-btn ${this.logFilter === f ? 'active' : ''}" data-lfilter="${f}">${f}${filterCounts[f] > 0 && f !== 'all' ? `:${filterCounts[f]}` : ''}</button>`
              )
              .join('')}
          </div>
          <div class="cli-action-btns">
            <button type="button" id="cli-toggle-split" class="cli-mini-btn ${this.splitTerm ? 'active' : ''}" title="Side-by-side Execution Console & Terminal">Split</button>
            <button type="button" id="cli-copy-log" class="cli-mini-btn" title="Copy full execution log">Copy</button>
            <button type="button" id="cli-clear-log" class="cli-mini-btn" title="Clear console display">Clear</button>
            <button type="button" id="cli-open-taskmd" class="cli-inline-link" title="Open live TASK.md snapshot">TASK.md</button>
          </div>
        </div>

        <!-- 3. STREAM (+ OPTIONAL SIDE-BY-SIDE TERMINAL) -->
        <div class="cli-panes ${this.splitTerm ? 'is-split' : ''}">
          <div class="chat-messages" id="cli-thread">
            ${
              filtered.length === 0
                ? `<div class="chat-msg system mono">${
                    this.messages.length === 0
                      ? `Console ready (${esc(bp.label)}). Input: intent, /tool args, !shell, or TASK.md lines. ↑/↓ history · / autocomplete.`
                      : `No entries match filter "${esc(this.logFilter)}".`
                  }</div>`
                : filtered.map((m) => this.renderConsoleEntry(m)).join('')
            }
            ${this.streamingText ? `<div id="cli-stream-bubble" class="chat-msg cli-proto-msg">${esc(this.streamingText)}</div>` : ''}
          </div>
          ${
            this.splitTerm
              ? `<pre class="cli-term-out cli-split-term" id="cli-split-term-out">${
                  this.terminalLines.length === 0
                    ? 'Terminal buffer empty.\nRun !modules, !diag, or /tool to stream stdout/stderr.'
                    : this.terminalLines
                        .map(
                          (l) =>
                            `<span class="${l.channel === 'stderr' ? 'cli-stderr' : 'cli-stdout'}">${esc(l.text)}</span>`
                        )
                        .join('')
                }</pre>`
              : ''
          }
        </div>

        ${
          liveCls || matched.length > 0
            ? `<div class="cli-match-strip">${liveCls ? `${esc(liveCls.label)} (${esc(liveCls.execution_policy)})` : ''}${liveCls && matched.length > 0 ? ' · ' : ''}${matched.map((c) => `${esc(c.name)} (${c.score})`).join(' · ')}</div>`
            : ''
        }

        ${
          this.pendingAttachments.length > 0
            ? `<div class="cli-match-strip">Files: ${this.pendingAttachments.map((a) => esc(a.filename)).join(', ')}</div>`
            : ''
        }

        <!-- 4. DOMAIN-SCOPED QUICK COMMANDS -->
        <div class="quick-cmds">
          ${quickCmds
            .map(
              (q) =>
                `<button type="button" class="quick-btn" data-qcmd="${esc(q.cmd)}" title="${esc(q.description)}">${esc(q.label)}</button>`
            )
            .join('')}
        </div>

        <!-- 5. COMPOSER WITH SLASH / BANG AUTOCOMPLETE & HISTORY -->
        <div class="cli-composer-wrap">
          <div class="cli-ac-popup ${this.acItems.length > 0 ? '' : 'hidden'}" id="cli-ac-popup" role="listbox">
            ${this.acItems
              .map(
                (it, idx) =>
                  `<button type="button" class="cli-ac-item ${idx === this.acIndex ? 'active' : ''}" data-ac-insert="${esc(it.insert)}"><span class="cli-ac-label">${esc(it.label)}</span><span class="cli-ac-hint">${esc(it.hint)}</span></button>`
              )
              .join('')}
          </div>
          <div class="chat-input-row">
            <input id="cli-file-input" type="file" class="hidden" />
            <button type="button" id="cli-attach-btn" class="btn btn-sm" title="Attach file ref">+</button>
            <input id="cli-composer-input" class="input mono" type="text" autocomplete="off" placeholder="Command / intent / /tool / !shell (↑↓ history)" value="${esc(this.draftText)}" />
            ${
              running
                ? `<button type="button" id="cli-abort-btn" class="btn btn-danger btn-sm">Stop</button>`
                : `<button type="button" id="cli-send-btn" class="btn btn-primary btn-sm">Send</button>`
            }
          </div>
        </div>
      </div>
    `;

    const thread = body.querySelector('#cli-thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
    const splitTerm = body.querySelector('#cli-split-term-out');
    if (splitTerm) splitTerm.scrollTop = splitTerm.scrollHeight;

    body.querySelectorAll<HTMLButtonElement>('[data-lfilter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.logFilter = btn.dataset.lfilter as LogFilter;
        this.render();
      });
    });

    body.querySelector('#cli-toggle-split')?.addEventListener('click', () => {
      this.splitTerm = !this.splitTerm;
      if (this.splitTerm) this.termUnread = 0;
      this.render();
    });

    body.querySelector('#cli-copy-log')?.addEventListener('click', () => void this.copyFullLog());
    body.querySelector('#cli-clear-log')?.addEventListener('click', () => {
      this.messages = [];
      this.terminalLines = [];
      this.termUnread = 0;
      this.notifyToast('Console view cleared (persisted history intact)');
      this.render();
    });

    body.querySelector('#cli-open-taskmd')?.addEventListener('click', () => {
      this.activeSubTab = 'spec';
      this.focusTaskTurnId = undefined;
      void this.refreshTaskMarkdown();
      this.render();
    });

    const inp = body.querySelector<HTMLInputElement>('#cli-composer-input');
    const popup = body.querySelector<HTMLElement>('#cli-ac-popup');

    const refreshAcDom = () => {
      if (!popup) return;
      this.acItems = this.computeAutocomplete(this.draftText);
      if (this.acIndex >= this.acItems.length) this.acIndex = 0;
      if (this.acItems.length === 0) {
        popup.classList.add('hidden');
        popup.innerHTML = '';
        return;
      }
      popup.classList.remove('hidden');
      popup.innerHTML = this.acItems
        .map(
          (it, idx) =>
            `<button type="button" class="cli-ac-item ${idx === this.acIndex ? 'active' : ''}" data-ac-insert="${esc(it.insert)}"><span class="cli-ac-label">${esc(it.label)}</span><span class="cli-ac-hint">${esc(it.hint)}</span></button>`
        )
        .join('');
      popup.querySelectorAll<HTMLButtonElement>('[data-ac-insert]').forEach((b) => {
        b.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          const val = b.dataset.acInsert || '';
          this.draftText = val.startsWith('/') ? `${val} ` : val;
          if (inp) inp.value = this.draftText;
          this.acItems = [];
          popup.classList.add('hidden');
          inp?.focus();
        });
      });
    };

    popup?.querySelectorAll<HTMLButtonElement>('[data-ac-insert]').forEach((b) => {
      b.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        const val = b.dataset.acInsert || '';
        this.draftText = val.startsWith('/') ? `${val} ` : val;
        if (inp) inp.value = this.draftText;
        this.acItems = [];
        popup.classList.add('hidden');
        inp?.focus();
      });
    });

    inp?.addEventListener('input', (e) => {
      this.draftText = (e.target as HTMLInputElement).value;
      this.historyIdx = -1;
      refreshAcDom();

      let strip = body.querySelector<HTMLElement>('.cli-match-strip');
      const res = this.draftText.trim().length > 1
        ? this.core.resolveRelevantCapabilities(this.draftText, domain)
        : [];
      const cls = this.draftText.trim().length > 1
        ? this.core.classifyTask(this.draftText)
        : null;
      if (cls || res.length > 0) {
        if (!strip) {
          strip = document.createElement('div');
          strip.className = 'cli-match-strip';
          const qrow = body.querySelector('.quick-cmds');
          if (qrow && qrow.parentElement) qrow.parentElement.insertBefore(strip, qrow);
        }
        const parts: string[] = [];
        if (cls) parts.push(`${cls.label} (${cls.execution_policy})`);
        if (res.length > 0) parts.push(res.map((c) => `${c.name} (${c.score})`).join(' · '));
        strip.textContent = parts.join(' · ');
      } else if (strip && this.pendingAttachments.length === 0) {
        strip.remove();
      }
    });

    inp?.addEventListener('keydown', (e) => {
      // Autocomplete navigation takes priority when open
      if (this.acItems.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          this.acIndex = (this.acIndex + 1) % this.acItems.length;
          refreshAcDom();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          this.acIndex = (this.acIndex - 1 + this.acItems.length) % this.acItems.length;
          refreshAcDom();
          return;
        }
        if (e.key === 'Tab') {
          e.preventDefault();
          const chosen = this.acItems[this.acIndex];
          if (chosen) {
            this.draftText = chosen.insert.startsWith('/') ? `${chosen.insert} ` : chosen.insert;
            inp.value = this.draftText;
            this.acItems = [];
            refreshAcDom();
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          this.acItems = [];
          popup?.classList.add('hidden');
          return;
        }
      } else {
        // Command history arrows (Up / Down)
        if (e.key === 'ArrowUp' && this.cmdHistory.length > 0) {
          e.preventDefault();
          if (this.historyIdx === -1) this.historyDraftStash = this.draftText;
          this.historyIdx = Math.min(this.cmdHistory.length - 1, this.historyIdx + 1);
          this.draftText = this.cmdHistory[this.historyIdx];
          inp.value = this.draftText;
          inp.setSelectionRange(this.draftText.length, this.draftText.length);
          return;
        }
        if (e.key === 'ArrowDown' && this.historyIdx >= 0) {
          e.preventDefault();
          this.historyIdx -= 1;
          this.draftText = this.historyIdx === -1 ? this.historyDraftStash : this.cmdHistory[this.historyIdx];
          inp.value = this.draftText;
          inp.setSelectionRange(this.draftText.length, this.draftText.length);
          return;
        }
      }

      if (e.key === 'Enter' && !running) {
        e.preventDefault();
        void this.handleSubmit();
      }
    });

    body.querySelector('#cli-send-btn')?.addEventListener('click', () => void this.handleSubmit());
    body.querySelector('#cli-abort-btn')?.addEventListener('click', async () => {
      if (!this.activeTurnId) return;
      await this.core.abortTurn(this.activeTurnId);
    });
    body.querySelector('#cli-attach-btn')?.addEventListener('click', () => {
      body.querySelector<HTMLInputElement>('#cli-file-input')?.click();
    });
    body.querySelector<HTMLInputElement>('#cli-file-input')?.addEventListener('change', (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) void this.handleFilePick(file);
    });
    body.querySelectorAll<HTMLButtonElement>('[data-qcmd]').forEach((btn) => {
      btn.addEventListener('click', () => void this.handleSubmit(btn.dataset.qcmd));
    });
  }

  private renderConsoleEntry(m: RenderedMsg): string {
    if (m.role === 'user') {
      return `
        <div class="chat-msg cli-user-prompt">
          <div><span class="cli-prompt-sig">&gt;</span> ${esc(m.text)}</div>
          ${m.meta ? `<div class="chat-msg-tool">${esc(m.meta)}</div>` : ''}
        </div>
      `;
    }
    if (m.role === 'assistant') {
      return `
        <div class="chat-msg cli-proto-msg ${m.isFallback ? 'is-fallback' : ''}">
          <div>${esc(m.text)}</div>
          ${m.meta ? `<div class="chat-msg-tool">${esc(m.meta)}</div>` : ''}
        </div>
      `;
    }
    if (m.role === 'tool' && m.channel) {
      return `
        <div class="cli-inline-log ${m.channel === 'stderr' ? 'stderr' : 'stdout'}">
          <pre class="cli-tool-pre">${esc(m.text)}</pre>
          ${m.meta ? `<div class="chat-msg-tool">${esc(m.meta)}</div>` : ''}
        </div>
      `;
    }
    if (m.role === 'tool' && m.rawDetail) {
      return `
        <div class="chat-msg cli-tool-msg ${m.isError ? 'is-error' : ''}">
          <details class="cli-tool-details" ${m.autoOpen ? 'open' : ''}>
            <summary class="cli-tool-summary">
              <span>${esc(m.text)}</span>
              ${m.meta ? `<span class="cli-tool-meta">${esc(m.meta)}</span>` : ''}
            </summary>
            <pre class="cli-tool-pre">${esc(m.rawDetail)}</pre>
          </details>
        </div>
      `;
    }
    if (m.role === 'tool') {
      return `
        <div class="chat-msg cli-tool-msg ${m.isError ? 'is-error' : ''}">
          <div>${esc(m.text)}</div>
          ${m.meta ? `<div class="chat-msg-tool">${esc(m.meta)}</div>` : ''}
        </div>
      `;
    }
    return `
      <div class="chat-msg system ${m.isError ? 'cli-sys-err' : ''}">
        <div>${esc(m.text)}</div>
        ${m.meta ? `<div class="chat-msg-tool">${esc(m.meta)}</div>` : ''}
      </div>
    `;
  }

  private renderTermView(body: HTMLElement) {
    body.innerHTML = `
      <div class="cli-term-wrap">
        <div class="list-item-row" style="margin-bottom:6px;">
          <span class="section-sub mono">coalesced 100ms / 8KB · ${this.terminalLines.length} chunk(s)</span>
          <button type="button" id="cli-term-clear" class="btn btn-sm">Clear</button>
        </div>
        <pre class="cli-term-out">${
          this.terminalLines.length === 0
            ? 'No tool.output recorded yet.\nTry running "!modules", "!diag", "!status", or "!spec" in Console.'
            : this.terminalLines
                .map(
                  (l) =>
                    `<span class="${l.channel === 'stderr' ? 'cli-stderr' : 'cli-stdout'}">${esc(l.text)}</span>`
                )
                .join('')
        }</pre>
      </div>
    `;
    body.querySelector('#cli-term-clear')?.addEventListener('click', () => {
      this.terminalLines = [];
      this.render();
    });
  }

  private renderPlanView(body: HTMLElement) {
    const sampleInput = this.draftText.trim() || this.lastUserTaskText || 'quay rồi zoom 2x và chỉnh màu warm';
    const cls = this.core.classifyTask(sampleInput);
    const clsHtml = `
      <div class="list-item" style="margin-bottom:8px;">
        <div class="list-item-row">
          <span class="list-item-title">${esc(cls.label)}</span>
          <span class="mono section-sub">${esc(cls.execution_policy)}</span>
        </div>
        <div class="cap-desc">Units: ${cls.deployment_units.map((u) => esc(u)).join(' → ')}</div>
      </div>
    `;

    if (!this.latestPlan) {
      body.innerHTML = `${clsHtml}<div class="section-sub">No plan.updated snapshot yet. Send a multi-step command to inspect the reconstructed Plan snapshot.</div>`;
      return;
    }
    body.innerHTML = `
      ${clsHtml}
      <div class="section-heading">Latest Plan Snapshot</div>
      <div class="section-sub mono" style="margin-bottom:8px;">${esc(this.latestPlan.plan_id)} · ${this.latestPlan.tasks.length} tasks</div>
      <div>
        ${this.latestPlan.tasks
          .map(
            (t) => `
          <div class="list-item">
            <div class="list-item-row">
              <span class="list-item-title">${esc(t.description)}</span>
              <span class="mono" style="font-size:10px;color:${t.status === 'completed' ? 'var(--success)' : t.status === 'failed' ? 'var(--danger)' : 'var(--muted)'};">${esc(t.status)}</span>
            </div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
  }

  private async renderCapsView(body: HTMLElement) {
    const domain = this.getDomain();
    const caps = this.draftText.trim()
      ? this.core.resolveRelevantCapabilities(this.draftText, domain)
      : await this.core.listCapabilities(domain);

    body.innerHTML = `
      <div class="section-heading">Capabilities (${esc(DOMAIN_BLUEPRINTS[domain].shortLabel)} + Shared)</div>
      <div class="section-sub" style="margin-bottom:8px;">Deterministic domain-scoped scoring by trigger terms &amp; overlap.</div>
      <div>
        ${caps
          .map(
            (c) => `
          <div class="list-item">
            <div class="list-item-row">
              <span class="cap-id">${esc(c.name)}</span>
              <span class="mono section-sub">${esc(c.domain || 'media')}${c.score !== undefined ? ` · ${c.score}` : ''}</span>
            </div>
            <div class="cap-desc">${esc(c.description)}</div>
          </div>
        `
          )
          .join('')}
      </div>
    `;
  }

  private async refreshTaskMarkdown() {
    if (!this.activeSessionId) return;
    this.taskMarkdownPreview = await this.core.generateTaskMarkdown(
      this.activeSessionId,
      this.focusTaskTurnId
    );
    if (this.activeSubTab === 'spec' && this.host) {
      const pre = this.host.querySelector<HTMLElement>('#cli-taskmd-pre');
      if (pre) pre.textContent = this.taskMarkdownPreview;
    }
  }

  private renderSpecView(body: HTMLElement) {
    const topology = this.core.getDeploymentTopology();
    const checks = this.core.getConformanceReport(this.activeSessionId);

    if (!this.taskMarkdownPreview && this.activeSessionId) {
      void this.refreshTaskMarkdown();
    }

    body.innerHTML = `
      <div class="cli-spec-section">
        <div class="list-item-row">
          <div class="section-heading">Live TASK.md Trace</div>
          <div style="display:flex;gap:4px;">
            <button type="button" id="cli-copy-taskmd" class="btn btn-sm">Copy</button>
            <button type="button" id="cli-dl-taskmd" class="btn btn-sm">Save</button>
          </div>
        </div>
        <pre class="cli-term-out cli-taskmd-pre" id="cli-taskmd-pre">${esc(this.taskMarkdownPreview || 'Generating TASK.md...')}</pre>
      </div>

      <div class="cli-spec-section">
        <div class="section-heading">Deployment Topology (11 → 4)</div>
        <div>
          ${topology
            .map(
              (u) => `
            <div class="list-item">
              <div class="list-item-row">
                <span class="cap-id">${esc(u.label)}</span>
                <span class="mono section-sub">${esc(u.kind)}</span>
              </div>
              <div class="cap-desc">${esc(u.logical_components.join(' + '))}</div>
            </div>`
            )
            .join('')}
        </div>
      </div>

      <div class="cli-spec-section">
        <div class="section-heading">Live Session Checks</div>
        <div>
          ${checks
            .map(
              (c) => `
            <div class="list-item">
              <div class="list-item-row">
                <span class="list-item-title">${esc(c.id)}. ${esc(c.invariant)}</span>
                <span class="mono" style="font-size:11px;color:${c.status === 'pass' ? 'var(--success)' : 'var(--warn)'};">${c.status}</span>
              </div>
              <div class="cap-desc">${esc(c.module)} · ${esc(c.detail)}</div>
            </div>`
            )
            .join('')}
        </div>
      </div>
    `;

    body.querySelector('#cli-copy-taskmd')?.addEventListener('click', async () => {
      const md = await this.core.generateTaskMarkdown(this.activeSessionId, this.focusTaskTurnId);
      this.taskMarkdownPreview = md;
      try {
        await navigator.clipboard.writeText(md);
        this.notifyToast('TASK.md copied (zero secrets)');
      } catch {
        this.notifyToast('TASK.md ready (clipboard unavailable)');
      }
    });

    body.querySelector('#cli-dl-taskmd')?.addEventListener('click', async () => {
      const md = await this.core.generateTaskMarkdown(this.activeSessionId, this.focusTaskTurnId);
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `TASK-${this.activeSessionId}.md`;
      a.click();
      URL.revokeObjectURL(url);
      this.notifyToast('Downloaded TASK.md');
    });
  }

  private renderConfigView(body: HTMLElement) {
    const s = this.settingsPublic;
    if (!s) return;
    body.innerHTML = `
      <div class="cli-spec-section">
        <div class="section-heading">LLM Adapter &amp; Budget</div>
        <div class="section-sub">API key is write-only (never prefilled, never in public DTO/events/exports).</div>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:4px;">
          <label class="slider-field">
            <span class="slider-label">Provider</span>
            <select id="cfg-provider" class="select">
              <option value="local" ${s.provider === 'local' ? 'selected' : ''}>Local Deterministic Router ($0)</option>
              <option value="openai" ${s.provider === 'openai' ? 'selected' : ''}>OpenAI-compatible</option>
              <option value="anthropic" ${s.provider === 'anthropic' ? 'selected' : ''}>Anthropic</option>
              <option value="google" ${s.provider === 'google' ? 'selected' : ''}>Google</option>
            </select>
          </label>
          <label class="slider-field">
            <span class="slider-label">Model</span>
            <input id="cfg-model" class="input mono" type="text" value="${esc(s.model)}" />
          </label>
          <label class="slider-field">
            <span class="slider-label">API Key ${s.hasApiKey ? `(saved ····${esc(s.apiKeyLast4)})` : '(none)'}</span>
            <input id="cfg-apikey" class="input mono" type="password" placeholder="Write-only — enter to update" />
          </label>
          <label class="cli-check-row">
            <input id="cfg-autofallback" type="checkbox" ${s.autoFallbackToLocal ? 'checked' : ''} />
            <span>Auto-fallback to Local Router ($0) on rate-limit / error</span>
          </label>
          <div class="list-item-row" style="gap:6px;">
            <label class="slider-field" style="flex:1;">
              <span class="slider-label">Max Iter</span>
              <input id="cfg-iter" class="input mono" type="number" min="1" max="20" value="${s.budget.max_iterations}" />
            </label>
            <label class="slider-field" style="flex:1;">
              <span class="slider-label">Max Tok</span>
              <input id="cfg-tok" class="input mono" type="number" min="500" max="200000" value="${s.budget.max_tokens}" />
            </label>
          </div>
          <div style="display:flex;gap:8px;margin-top:4px;">
            <button type="button" id="cfg-save" class="btn btn-primary btn-sm" style="flex:1;">Save Settings</button>
            ${s.hasApiKey ? `<button type="button" id="cfg-clear-key" class="btn btn-danger-ghost btn-sm">Clear Key</button>` : ''}
          </div>
        </div>
      </div>

      <div class="cli-spec-section">
        <div class="section-heading">Local Backup (JSON · Zero Secrets)</div>
        <div class="section-sub">Export or restore sessions, messages, events, and settings metadata. API keys are never included.</div>
        <div style="display:flex;gap:8px;margin-top:4px;">
          <button type="button" id="cfg-export-json" class="btn btn-sm" style="flex:1;">Export JSON</button>
          <button type="button" id="cfg-import-json" class="btn btn-sm" style="flex:1;">Import JSON</button>
          <input id="cfg-import-file" type="file" accept="application/json,.json" class="hidden" />
        </div>
      </div>
    `;

    body.querySelector('#cfg-save')?.addEventListener('click', async () => {
      const provider = body.querySelector<HTMLSelectElement>('#cfg-provider')!.value as ProviderId;
      const model = body.querySelector<HTMLInputElement>('#cfg-model')!.value;
      const apiKey = body.querySelector<HTMLInputElement>('#cfg-apikey')!.value;
      const autoFallbackToLocal = body.querySelector<HTMLInputElement>('#cfg-autofallback')!.checked;
      const max_iterations = Number(body.querySelector<HTMLInputElement>('#cfg-iter')!.value);
      const max_tokens = Number(body.querySelector<HTMLInputElement>('#cfg-tok')!.value);
      this.settingsPublic = await this.core.saveSettings({
        provider,
        model,
        apiKey: apiKey || undefined,
        autoFallbackToLocal,
        budget: { max_iterations, max_tokens },
      });
      this.notifyToast('Settings saved (key write-only)');
      this.render();
    });

    body.querySelector('#cfg-clear-key')?.addEventListener('click', async () => {
      this.settingsPublic = await this.core.saveSettings({ clearApiKey: true });
      this.notifyToast('Stored key cleared');
      this.render();
    });

    body.querySelector('#cfg-export-json')?.addEventListener('click', async () => {
      const payload = await this.core.exportBackup();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chatcli-studio-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      this.notifyToast('Exported JSON backup (zero secrets)');
    });

    body.querySelector('#cfg-import-json')?.addEventListener('click', () => {
      body.querySelector<HTMLInputElement>('#cfg-import-file')?.click();
    });

    body.querySelector<HTMLInputElement>('#cfg-import-file')?.addEventListener('change', async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text()) as unknown;
        const summary = await this.core.importBackup(parsed);
        this.sessions = await this.core.listSessions();
        this.settingsPublic = await this.core.getSettingsPublic();
        if (this.sessions.length > 0) {
          this.selectSession(this.sessions[0].session_id);
        }
        this.notifyToast(`Restored ${summary.sessions} session(s), ${summary.events} events`);
      } catch (err) {
        this.notifyToast(err instanceof Error ? err.message : 'Invalid backup file');
      }
    });
  }
}
