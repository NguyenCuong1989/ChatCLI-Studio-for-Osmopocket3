import { DOMAIN_BLUEPRINTS, STORAGE_KEY, createInitialState } from '../constants.ts';
import type {
  CapabilityDefinition,
  CapabilityMeta,
  CapabilityOutcome,
  DomainId,
  GimbalMode,
  LeftTabId,
  ModalTabId,
  PreviewSurface,
  RightTabId,
  SignalSource,
  StudioState,
  ThemeMode,
  TraceEntry,
  ViewportMode,
} from '../types.ts';

class CapabilityError extends Error {
  errorCode: string;
  stage: string;
  moduleSlot?: string;
  constructor(message: string, opts: { errorCode: string; stage: string; moduleSlot?: string }) {
    super(message);
    this.errorCode = opts.errorCode;
    this.stage = opts.stage;
    this.moduleSlot = opts.moduleSlot;
  }
}

interface RuntimeMeta {
  lastExecutedAt: string | null;
  lastStatus: 'ready' | 'verified' | 'failed';
  executionCount: number;
  lastResult: unknown;
  lastError: string | null;
}

type StateListener = (state: StudioState, trace?: TraceEntry) => void;

export class StudioCapabilityEngine {
  private state: StudioState;
  private capabilities: CapabilityDefinition[] = [];
  private capabilityMap = new Map<string, CapabilityDefinition>();
  private runtimeMeta = new Map<string, RuntimeMeta>();
  private eventTrace: TraceEntry[] = [];
  private listeners = new Set<StateListener>();
  private playTimer: number | null = null;
  private recTimer: number | null = null;

  constructor() {
    this.state = this.loadInitialState();
    this.registerAllCapabilities();
    this.startTimers();
  }

  private loadInitialState(): StudioState {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<StudioState>;
        if (parsed.workspace?.domain && DOMAIN_BLUEPRINTS[parsed.workspace.domain]) {
          const base = createInitialState(parsed.workspace.domain);
          return {
            ...base,
            ...parsed,
            project: { ...base.project, ...parsed.project },
            workspace: {
              ...base.workspace,
              ...parsed.workspace,
              modalOpen: false,
            },
            camera: {
              ...base.camera,
              ...parsed.camera,
              recording: false,
              gimbal: { ...base.camera.gimbal, ...parsed.camera?.gimbal },
              liveImage: { ...base.camera.liveImage, ...parsed.camera?.liveImage },
            },
            timeline: {
              ...base.timeline,
              ...parsed.timeline,
              playing: false,
            },
            exportJob: { ...base.exportJob, ...parsed.exportJob },
            apiConfig: { ...base.apiConfig, ...parsed.apiConfig },
          };
        }
      }
    } catch {
      // Ignore corrupt storage and fall back to fresh state.
    }
    return createInitialState('media');
  }

  private persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch {
      // Ignore quota errors in private contexts.
    }
  }

  private startTimers() {
    this.recTimer = window.setInterval(() => {
      if (this.state.camera.recording) {
        this.state.camera.recordingSeconds += 1;
        this.notify();
      }
    }, 1000);

    let lastTick = performance.now();
    this.playTimer = window.setInterval(() => {
      const now = performance.now();
      const dt = (now - lastTick) / 1000;
      lastTick = now;
      if (this.state.timeline.playing) {
        const maxEnd = this.getTimelineDuration();
        this.state.timeline.playhead += dt;
        if (this.state.timeline.playhead >= maxEnd) {
          this.state.timeline.playhead = 0;
        }
        this.notify();
      }
    }, 80);
  }

  dispose() {
    if (this.recTimer !== null) window.clearInterval(this.recTimer);
    if (this.playTimer !== null) window.clearInterval(this.playTimer);
    this.listeners.clear();
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(trace?: TraceEntry) {
    for (const listener of this.listeners) {
      listener(this.state, trace);
    }
  }

  getState(): StudioState {
    return this.state;
  }

  getLogs(): TraceEntry[] {
    return this.eventTrace;
  }

  getTimelineDuration(): number {
    const clipMax = this.state.timeline.clips.reduce(
      (max, c) => Math.max(max, c.start + c.duration),
      0
    );
    const txtMax = this.state.timeline.texts.reduce(
      (max, t) => Math.max(max, t.start + t.duration),
      0
    );
    return Math.max(24, clipMax, txtMax);
  }

  getCapabilities(): CapabilityMeta[] {
    return this.capabilities.map(({ handler: _handler, ...def }) => {
      const meta = this.runtimeMeta.get(def.id) ?? {
        lastExecutedAt: null,
        lastStatus: 'ready',
        executionCount: 0,
        lastResult: null,
        lastError: null,
      };
      return {
        ...def,
        uiAvailable: true,
        apiAvailable: true,
        handlerImplemented: true,
        executed: meta.executionCount > 0,
        verified: meta.lastStatus === 'verified',
        failed: meta.lastStatus === 'failed',
        executionCount: meta.executionCount,
        lastExecutedAt: meta.lastExecutedAt,
        lastResult: meta.lastResult,
        lastError: meta.lastError,
        verificationStatus: meta.lastStatus,
      };
    });
  }

  private recordTrace(entry: TraceEntry) {
    this.eventTrace.unshift(entry);
    if (this.eventTrace.length > 200) {
      this.eventTrace.length = 200;
    }
  }

  execute(
    capabilityId: string,
    input: Record<string, unknown> = {},
    source: SignalSource = 'ui'
  ): CapabilityOutcome {
    const started = performance.now();
    const cap = this.capabilityMap.get(capabilityId);

    if (!cap) {
      const trace: TraceEntry = {
        id: this.uuid(),
        timestamp: new Date().toISOString(),
        capabilityId,
        source,
        input,
        status: 'failed',
        error: `Unknown capability: ${capabilityId}`,
        durationMs: Math.round(performance.now() - started),
      };
      this.recordTrace(trace);
      this.notify(trace);
      return { ok: false, capabilityId, error: trace.error, state: this.state, trace };
    }

    const meta = this.runtimeMeta.get(capabilityId) ?? {
      lastExecutedAt: null,
      lastStatus: 'ready' as const,
      executionCount: 0,
      lastResult: null,
      lastError: null,
    };

    try {
      const result = cap.handler(input);
      meta.lastExecutedAt = new Date().toISOString();
      meta.lastStatus = 'verified';
      meta.executionCount += 1;
      meta.lastResult = result;
      meta.lastError = null;
      this.runtimeMeta.set(capabilityId, meta);
      this.state.project.dirty = true;
      this.state.project.savedAt = meta.lastExecutedAt;
      this.persist();

      const trace: TraceEntry = {
        id: this.uuid(),
        timestamp: meta.lastExecutedAt,
        capabilityId,
        source,
        input,
        output: result,
        status: 'verified',
        durationMs: Math.max(1, Math.round(performance.now() - started)),
      };
      this.recordTrace(trace);
      this.notify(trace);
      return { ok: true, capabilityId, result, state: this.state, trace };
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const capErr = err instanceof CapabilityError ? err : null;
      const errorCode = capErr?.errorCode;
      const stage = capErr?.stage ?? 'ui_bridge';
      const moduleSlot = capErr?.moduleSlot;
      meta.lastExecutedAt = new Date().toISOString();
      meta.lastStatus = 'failed';
      meta.executionCount += 1;
      meta.lastError = errorMsg;
      this.runtimeMeta.set(capabilityId, meta);
      this.persist();

      const trace: TraceEntry = {
        id: this.uuid(),
        timestamp: meta.lastExecutedAt,
        capabilityId,
        source,
        input,
        status: 'failed',
        error: errorMsg,
        errorCode,
        stage,
        moduleSlot,
        durationMs: Math.max(1, Math.round(performance.now() - started)),
      };
      this.recordTrace(trace);
      this.notify(trace);
      return {
        ok: false,
        capabilityId,
        error: errorMsg,
        errorCode,
        stage,
        moduleSlot,
        state: this.state,
        trace,
      };
    }
  }

  exportBlueprintJson(): string {
    const bp = DOMAIN_BLUEPRINTS[this.state.workspace.domain];
    return JSON.stringify(
      {
        template: 'ChatCLI-Studio',
        version: '1.0.0',
        activeDomain: bp.id,
        domainLabel: bp.label,
        apiConfig: this.state.apiConfig,
        capabilityCount: this.capabilities.length,
        capabilities: this.getCapabilities().map((c) => ({
          id: c.id,
          name: c.name,
          group: c.group,
          context: c.context,
          inputSchema: c.inputSchema,
          outputSchema: c.outputSchema,
          hardwareSupported: c.hardwareSupported,
        })),
        projectSnapshot: {
          name: this.state.project.name,
          mediaCount: this.state.mediaLibrary.length,
          clipCount: this.state.timeline.clips.length,
        },
      },
      null,
      2
    );
  }

  private uuid(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return `id_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  }

  private registerAllCapabilities() {
    const defs: CapabilityDefinition[] = [
      // SYSTEM & WORKSPACE
      {
        id: 'system.stop',
        name: 'Emergency Stop All Motion',
        group: 'system',
        context: 'system',
        description: 'Immediately halts recording, livestreaming, playback, and recenters gimbal.',
        inputSchema: {},
        outputSchema: { stopped: 'boolean', recording: 'boolean', livestreaming: 'boolean' },
        hardwareSupported: true,
        handler: () => {
          this.state.camera.recording = false;
          this.state.camera.livestreaming = false;
          this.state.timeline.playing = false;
          this.state.camera.gimbal.pan = 0;
          this.state.camera.gimbal.tilt = 0;
          return { stopped: true, recording: false, livestreaming: false };
        },
      },
      {
        id: 'workspace.switch_domain',
        name: 'Switch Domain Template',
        group: 'workspace',
        context: 'system',
        description: 'Applies a reusable ChatCLI-Studio domain blueprint while keeping the same API architecture.',
        inputSchema: { domain: 'media | healthcare | finance | education' },
        outputSchema: { domain: 'string', projectName: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const domain = String(input.domain || 'media') as DomainId;
          if (!DOMAIN_BLUEPRINTS[domain]) throw new Error(`Invalid domain: ${domain}`);
          const prevTheme = this.state.workspace.theme;
          const prevSurface = this.state.workspace.previewSurface;
          const prevConfig = this.state.apiConfig;
          this.state = createInitialState(domain);
          this.state.workspace.theme = prevTheme;
          this.state.workspace.previewSurface = prevSurface;
          this.state.apiConfig = prevConfig;
          return { domain, projectName: this.state.project.name };
        },
      },
      {
        id: 'workspace.set_theme',
        name: 'Toggle Dark / Light Mode',
        group: 'workspace',
        context: 'system',
        description: 'Switches the studio color mode across all surfaces.',
        inputSchema: { theme: 'dark | light' },
        outputSchema: { theme: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const next: ThemeMode =
            input.theme === 'dark' || input.theme === 'light'
              ? input.theme
              : this.state.workspace.theme === 'dark'
                ? 'light'
                : 'dark';
          this.state.workspace.theme = next;
          return { theme: next };
        },
      },
      {
        id: 'workspace.switch_tab',
        name: 'Switch Left Toolbar Tab',
        group: 'workspace',
        context: 'system',
        description: 'Opens a workspace tool panel.',
        inputSchema: { tab: 'media | edit | effects | audio | text | color' },
        outputSchema: { activeTab: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const valid: LeftTabId[] = ['media', 'edit', 'effects', 'audio', 'text', 'color'];
          const tab = String(input.tab || 'media') as LeftTabId;
          if (!valid.includes(tab)) throw new Error(`Invalid tab: ${tab}`);
          this.state.workspace.activeTab = tab;
          return { activeTab: tab };
        },
      },
      {
        id: 'workspace.switch_viewport',
        name: 'Switch Viewport Mode',
        group: 'workspace',
        context: 'system',
        description: 'Switches primary workspace focus between live camera, post editing, and livestream.',
        inputSchema: { mode: 'camera | editing | livestream' },
        outputSchema: { viewportMode: 'string', inspectorContext: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const valid: ViewportMode[] = ['camera', 'editing', 'livestream'];
          const mode = String(input.mode || 'camera') as ViewportMode;
          if (!valid.includes(mode)) throw new Error(`Invalid viewport mode: ${mode}`);
          this.state.workspace.viewportMode = mode;
          this.state.camera.livestreaming = mode === 'livestream';
          this.state.workspace.inspectorContext = mode === 'editing' ? 'clip' : 'camera';
          return {
            viewportMode: mode,
            inspectorContext: this.state.workspace.inspectorContext,
          };
        },
      },
      {
        id: 'workspace.set_preview_surface',
        name: 'Switch Preview Surface',
        group: 'workspace',
        context: 'system',
        description: 'Toggles between 3D Hardware Rig, Live 2D Feed, or Split view.',
        inputSchema: { surface: '3d-rig | live-feed | split' },
        outputSchema: { previewSurface: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const valid: PreviewSurface[] = ['3d-rig', 'live-feed', 'split'];
          const surface = String(input.surface || '3d-rig') as PreviewSurface;
          if (!valid.includes(surface)) throw new Error(`Invalid surface: ${surface}`);
          this.state.workspace.previewSurface = surface;
          return { previewSurface: surface };
        },
      },
      {
        id: 'workspace.toggle_grid',
        name: 'Toggle Viewport Grid',
        group: 'workspace',
        context: 'system',
        description: 'Shows or hides rule-of-thirds framing grid overlay.',
        inputSchema: { showGrid: 'boolean' },
        outputSchema: { showGrid: 'boolean' },
        hardwareSupported: false,
        handler: (input) => {
          this.state.workspace.showGrid =
            typeof input.showGrid === 'boolean' ? input.showGrid : !this.state.workspace.showGrid;
          return { showGrid: this.state.workspace.showGrid };
        },
      },
      {
        id: 'workspace.toggle_controls',
        name: 'Collapse / Expand Control Deck',
        group: 'workspace',
        context: 'system',
        description: 'Toggles camera control dock visibility to maximize viewport space.',
        inputSchema: { collapsed: 'boolean' },
        outputSchema: { controlsCollapsed: 'boolean' },
        hardwareSupported: false,
        handler: (input) => {
          this.state.workspace.controlsCollapsed =
            typeof input.collapsed === 'boolean'
              ? input.collapsed
              : !this.state.workspace.controlsCollapsed;
          return { controlsCollapsed: this.state.workspace.controlsCollapsed };
        },
      },
      {
        id: 'workspace.set_right_tab',
        name: 'Switch Right Panel Tab',
        group: 'workspace',
        context: 'system',
        description: 'Switches the right panel between ChatCLI, Workspace, Inspector, and API Trace.',
        inputSchema: { tab: 'chat | workspace | inspector | trace' },
        outputSchema: { rightTab: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const valid: RightTabId[] = ['chat', 'workspace', 'inspector', 'trace'];
          const tab = String(input.tab || 'chat') as RightTabId;
          if (!valid.includes(tab)) throw new Error(`Invalid right tab: ${tab}`);
          this.state.workspace.rightTab = tab;
          return { rightTab: tab };
        },
      },
      {
        id: 'workspace.set_modal',
        name: 'Open / Close Capability Modal',
        group: 'workspace',
        context: 'system',
        description: 'Opens or closes the Capability Registry / Blueprint / API Adapter modal.',
        inputSchema: { open: 'boolean', tab: 'registry | blueprint | adapter?' },
        outputSchema: { modalOpen: 'boolean', modalTab: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const open = typeof input.open === 'boolean' ? input.open : !this.state.workspace.modalOpen;
          this.state.workspace.modalOpen = open;
          if (input.tab === 'registry' || input.tab === 'blueprint' || input.tab === 'adapter') {
            this.state.workspace.modalTab = input.tab as ModalTabId;
          }
          return { modalOpen: this.state.workspace.modalOpen, modalTab: this.state.workspace.modalTab };
        },
      },
      {
        id: 'workspace.configure_api',
        name: 'Configure External API Adapter',
        group: 'workspace',
        context: 'system',
        description: 'Saves endpoint configuration for future external REST adapter import (no remote client is imported yet).',
        inputSchema: { mode: 'local | remote', baseUrl: 'string', apiKeyHeader: 'string' },
        outputSchema: { apiConfig: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          if (input.mode === 'local' || input.mode === 'remote') {
            this.state.apiConfig.mode = input.mode;
          }
          if (typeof input.baseUrl === 'string' && input.baseUrl.trim()) {
            this.state.apiConfig.baseUrl = input.baseUrl.trim();
          }
          if (typeof input.apiKeyHeader === 'string' && input.apiKeyHeader.trim()) {
            this.state.apiConfig.apiKeyHeader = input.apiKeyHeader.trim();
          }
          if (this.state.apiConfig.mode === 'remote') {
            throw new CapabilityError(
              `Saved remote config (${this.state.apiConfig.baseUrl}), but adapters/remote-rest is not imported yet.`,
              { errorCode: 'NOT_CONNECTED', stage: 'external_module', moduleSlot: 'adapters/remote-rest' }
            );
          }
          return { apiConfig: { ...this.state.apiConfig } };
        },
      },

      // CAMERA & GIMBAL
      {
        id: 'camera.connect',
        name: 'Connect / Disconnect 3D Rig',
        group: 'camera',
        context: 'live',
        description: 'Toggles the in-app 3D rig state (physical USB/BLE hardware SDK is not imported yet).',
        inputSchema: { connected: 'boolean' },
        outputSchema: { connected: 'boolean', deviceName: 'string' },
        hardwareSupported: true,
        handler: (input) => {
          this.state.camera.connected =
            typeof input.connected === 'boolean' ? input.connected : !this.state.camera.connected;
          if (!this.state.camera.connected) {
            this.state.camera.recording = false;
            this.state.camera.livestreaming = false;
          }
          return {
            connected: this.state.camera.connected,
            deviceName: this.state.camera.deviceName,
          };
        },
      },
      {
        id: 'camera.set_mode',
        name: 'Set Photo / Video Mode',
        group: 'camera',
        context: 'live',
        description: 'Switches active capture mode between photo and video.',
        inputSchema: { mode: 'photo | video' },
        outputSchema: { mode: 'string' },
        hardwareSupported: true,
        handler: (input) => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          const mode = input.mode === 'photo' ? 'photo' : 'video';
          this.state.camera.mode = mode;
          return { mode };
        },
      },
      {
        id: 'camera.record.start',
        name: 'Start Capture / Recording',
        group: 'camera',
        context: 'live',
        description: 'Starts recording video footage or live domain capture.',
        inputSchema: {},
        outputSchema: { recording: 'boolean', status: 'string' },
        hardwareSupported: true,
        handler: () => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          this.state.camera.mode = 'video';
          this.state.camera.recording = true;
          this.state.camera.recordingSeconds = 0;
          return { recording: true, status: 'Recording started' };
        },
      },
      {
        id: 'camera.record.stop',
        name: 'Stop Recording & Save Footage',
        group: 'camera',
        context: 'live',
        description: 'Stops recording and registers the new asset into the Media Library.',
        inputSchema: {},
        outputSchema: { recording: 'boolean', newMediaId: 'string' },
        hardwareSupported: true,
        handler: () => {
          if (!this.state.camera.recording) {
            return { recording: false, newMediaId: null };
          }
          this.state.camera.recording = false;
          const id = `med_${Date.now().toString().slice(-4)}`;
          const asset = {
            id,
            name: `CAP_${Date.now().toString().slice(-4)}_Studio.mp4`,
            type: 'video' as const,
            duration: Math.max(4, this.state.camera.recordingSeconds || 8),
            resolution: `${this.state.camera.resolution} ${this.state.camera.fps}fps`,
            source: 'Recorded Footage',
          };
          this.state.mediaLibrary.unshift(asset);
          return { recording: false, newMediaId: id, media: asset };
        },
      },
      {
        id: 'camera.snapshot',
        name: 'Take Snapshot',
        group: 'camera',
        context: 'live',
        description: 'Captures a still frame into the library.',
        inputSchema: {},
        outputSchema: { snapshotId: 'string' },
        hardwareSupported: true,
        handler: () => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          const id = `snap_${Date.now().toString().slice(-4)}`;
          this.state.mediaLibrary.unshift({
            id,
            name: `Snapshot_${id}.png`,
            type: 'image',
            duration: 5.0,
            resolution: this.state.camera.resolution,
            source: 'Snapshot',
          });
          return { snapshotId: id };
        },
      },
      {
        id: 'camera.set_resolution_fps',
        name: 'Set Resolution & Frame Rate',
        group: 'camera',
        context: 'live',
        description: 'Updates sensor capture resolution and target frame rate.',
        inputSchema: { resolution: '1080p | 2.7K | 4K', fps: '24 | 30 | 60 | 120' },
        outputSchema: { resolution: 'string', fps: 'number' },
        hardwareSupported: true,
        handler: (input) => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          if (input.resolution === '1080p' || input.resolution === '2.7K' || input.resolution === '4K') {
            this.state.camera.resolution = input.resolution;
          }
          if (input.fps !== undefined) {
            const fps = Number(input.fps) as 24 | 30 | 60 | 120;
            if ([24, 30, 60, 120].includes(fps)) this.state.camera.fps = fps;
          }
          return { resolution: this.state.camera.resolution, fps: this.state.camera.fps };
        },
      },
      {
        id: 'camera.set_zoom',
        name: 'Set Optical / Digital Zoom',
        group: 'camera',
        context: 'live',
        description: 'Adjusts zoom magnification between 1.0x and 4.0x.',
        inputSchema: { zoom: 'number (1.0 - 4.0)' },
        outputSchema: { zoom: 'number' },
        hardwareSupported: true,
        handler: (input) => {
          const z = Math.min(4.0, Math.max(1.0, Number(input.zoom ?? 1.0)));
          this.state.camera.zoom = Number(z.toFixed(1));
          return { zoom: this.state.camera.zoom };
        },
      },
      {
        id: 'camera.gimbal.recenter',
        name: 'Recenter Gimbal',
        group: 'camera',
        context: 'live',
        description: 'Resets pan and tilt gimbal angles back to neutral (0°, 0°).',
        inputSchema: {},
        outputSchema: { pan: 'number', tilt: 'number', status: 'string' },
        hardwareSupported: true,
        handler: () => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          this.state.camera.gimbal.pan = 0;
          this.state.camera.gimbal.tilt = 0;
          return { pan: 0, tilt: 0, status: 'Gimbal recentered' };
        },
      },
      {
        id: 'camera.gimbal.mode',
        name: 'Set Gimbal Mode',
        group: 'camera',
        context: 'live',
        description: 'Sets stabilization kinematics to Follow, Tilt Locked, or FPV.',
        inputSchema: { mode: 'Follow | Tilt Locked | FPV' },
        outputSchema: { mode: 'string' },
        hardwareSupported: true,
        handler: (input) => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          const mode = String(input.mode || 'Follow') as GimbalMode;
          if (!['Follow', 'Tilt Locked', 'FPV'].includes(mode)) {
            throw new Error(`Invalid gimbal mode: ${mode}`);
          }
          this.state.camera.gimbal.mode = mode;
          return { mode };
        },
      },
      {
        id: 'camera.gimbal.joystick',
        name: 'Move Gimbal Pan / Tilt',
        group: 'camera',
        context: 'live',
        description: 'Applies incremental pan and tilt movement to the 3-axis gimbal head.',
        inputSchema: { panDelta: 'number', tiltDelta: 'number' },
        outputSchema: { pan: 'number', tilt: 'number' },
        hardwareSupported: true,
        handler: (input) => {
          if (!this.state.camera.connected) throw new Error('Device is disconnected');
          this.state.camera.gimbal.pan = Math.max(
            -45,
            Math.min(45, this.state.camera.gimbal.pan + Number(input.panDelta || 0))
          );
          this.state.camera.gimbal.tilt = Math.max(
            -30,
            Math.min(30, this.state.camera.gimbal.tilt + Number(input.tiltDelta || 0))
          );
          return { pan: this.state.camera.gimbal.pan, tilt: this.state.camera.gimbal.tilt };
        },
      },

      // EXPOSURE & LIVE IMAGE
      {
        id: 'camera.set_iso',
        name: 'Set Camera ISO',
        group: 'exposure',
        context: 'live',
        description: 'Configures sensor sensitivity and exposure mode.',
        inputSchema: { iso: 'number', exposureMode: 'auto | manual' },
        outputSchema: { iso: 'number', exposureMode: 'string' },
        hardwareSupported: true,
        handler: (input) => {
          if (input.exposureMode === 'auto' || input.exposureMode === 'manual') {
            this.state.camera.exposureMode = input.exposureMode;
          }
          if (input.iso !== undefined) {
            this.state.camera.iso = Math.max(50, Math.min(6400, Number(input.iso)));
          }
          return { iso: this.state.camera.iso, exposureMode: this.state.camera.exposureMode };
        },
      },
      {
        id: 'camera.set_ev',
        name: 'Set Exposure Value (EV)',
        group: 'exposure',
        context: 'live',
        description: 'Compensates exposure between -2.0 EV and +2.0 EV.',
        inputSchema: { ev: 'number (-2.0 to +2.0)' },
        outputSchema: { ev: 'number' },
        hardwareSupported: true,
        handler: (input) => {
          this.state.camera.ev = Math.max(-2.0, Math.min(2.0, Number(input.ev ?? 0)));
          return { ev: this.state.camera.ev };
        },
      },
      {
        id: 'camera.set_wb',
        name: 'Set White Balance (Kelvin)',
        group: 'exposure',
        context: 'live',
        description: 'Sets color temperature between 2800K and 7500K.',
        inputSchema: { wbMode: 'auto | manual', kelvin: 'number' },
        outputSchema: { wbMode: 'string', kelvin: 'number' },
        hardwareSupported: true,
        handler: (input) => {
          if (input.wbMode === 'auto' || input.wbMode === 'manual') {
            this.state.camera.wbMode = input.wbMode;
          }
          if (input.kelvin !== undefined) {
            this.state.camera.kelvin = Math.max(2800, Math.min(7500, Number(input.kelvin)));
          }
          return { wbMode: this.state.camera.wbMode, kelvin: this.state.camera.kelvin };
        },
      },
      {
        id: 'camera.live.beauty',
        name: 'Adjust Live Image / Glamour',
        group: 'live_image',
        context: 'live',
        description: 'Updates smooth, brighten, sharpness, and noise reduction parameters.',
        inputSchema: { smooth: 'number', brighten: 'number', sharpness: 'number' },
        outputSchema: { liveImage: 'object' },
        hardwareSupported: true,
        handler: (input) => {
          const allowed = ['smooth', 'brighten', 'slim', 'eyes', 'darkCircles', 'sharpness', 'noiseReduction'] as const;
          for (const key of allowed) {
            if (input[key] !== undefined) {
              this.state.camera.liveImage[key] = Math.max(0, Math.min(100, Number(input[key])));
            }
          }
          return { liveImage: { ...this.state.camera.liveImage } };
        },
      },

      // POST-PRODUCTION & TIMELINE
      {
        id: 'editor.media.import',
        name: 'Import Media to Timeline',
        group: 'media',
        context: 'post',
        description: 'Adds a library asset to its matching track on the timeline.',
        inputSchema: { mediaId: 'string' },
        outputSchema: { clip: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          const requestedId = input.mediaId !== undefined && input.mediaId !== ''
            ? String(input.mediaId)
            : this.state.mediaLibrary[0]?.id;
          const media = this.state.mediaLibrary.find((m) => m.id === requestedId);
          if (!media) throw new Error(`Media not found: ${String(input.mediaId)}`);
          const track = media.type === 'audio' ? 'audio' : 'video';
          const lastEnd = this.state.timeline.clips
            .filter((c) => c.track === track)
            .reduce((max, c) => Math.max(max, c.start + c.duration), 0);
          const clip = {
            id: `clip_${Date.now().toString().slice(-4)}`,
            mediaId: media.id,
            name: media.name,
            track: track as 'video' | 'audio',
            start: lastEnd,
            duration: media.duration,
            trimStart: 0,
            trimEnd: media.duration,
            speed: 1.0,
            volume: 100,
            filter: 'None',
            color:
              track === 'video'
                ? { exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0 }
                : null,
          };
          this.state.timeline.clips.push(clip);
          this.state.timeline.selectedClipId = clip.id;
          this.state.workspace.viewportMode = 'editing';
          this.state.workspace.inspectorContext = 'clip';
          return { clip };
        },
      },
      {
        id: 'editor.playback.toggle',
        name: 'Play / Pause Timeline',
        group: 'edit',
        context: 'post',
        description: 'Starts or pauses timeline playhead preview.',
        inputSchema: { playing: 'boolean' },
        outputSchema: { playing: 'boolean', playhead: 'number' },
        hardwareSupported: false,
        handler: (input) => {
          this.state.timeline.playing =
            typeof input.playing === 'boolean' ? input.playing : !this.state.timeline.playing;
          return {
            playing: this.state.timeline.playing,
            playhead: Number(this.state.timeline.playhead.toFixed(1)),
          };
        },
      },
      {
        id: 'editor.playback.seek',
        name: 'Seek Playhead Position',
        group: 'edit',
        context: 'post',
        description: 'Moves timeline playhead to a specific timestamp in seconds.',
        inputSchema: { time: 'number' },
        outputSchema: { playhead: 'number' },
        hardwareSupported: false,
        handler: (input) => {
          const max = this.getTimelineDuration();
          this.state.timeline.playhead = Math.max(0, Math.min(max, Number(input.time ?? 0)));
          return { playhead: Number(this.state.timeline.playhead.toFixed(1)) };
        },
      },
      {
        id: 'editor.clip.select',
        name: 'Select Timeline Clip',
        group: 'edit',
        context: 'post',
        description: 'Selects a clip on the timeline and opens clip context in the inspector.',
        inputSchema: { clipId: 'string' },
        outputSchema: { selectedClipId: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const requestedId = input.clipId !== undefined && input.clipId !== ''
            ? String(input.clipId)
            : this.state.timeline.clips[0]?.id;
          const clip = this.state.timeline.clips.find((c) => c.id === requestedId);
          if (!clip) throw new Error(`Clip not found: ${String(input.clipId)}`);
          this.state.timeline.selectedClipId = clip.id;
          this.state.workspace.inspectorContext = 'clip';
          this.state.workspace.viewportMode = 'editing';
          return { selectedClipId: clip.id };
        },
      },
      {
        id: 'editor.clip.split',
        name: 'Split Selected Clip',
        group: 'edit',
        context: 'post',
        description: 'Divides the currently selected clip into two sequential segments.',
        inputSchema: { clipId: 'string' },
        outputSchema: { leftClip: 'object', rightClip: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          const id = String(input.clipId || this.state.timeline.selectedClipId || '');
          const idx = this.state.timeline.clips.findIndex((c) => c.id === id);
          if (idx === -1) throw new Error('No clip selected');
          const orig = this.state.timeline.clips[idx];
          if (orig.duration < 2) throw new Error('Clip too short to split (min 2s)');
          const half = Number((orig.duration / 2).toFixed(1));
          const rightClip = {
            ...JSON.parse(JSON.stringify(orig)),
            id: `clip_${Date.now().toString().slice(-4)}`,
            start: Number((orig.start + half).toFixed(1)),
            duration: Number((orig.duration - half).toFixed(1)),
            trimStart: Number((orig.trimStart + half).toFixed(1)),
          };
          orig.duration = half;
          orig.trimEnd = Number((orig.trimStart + half).toFixed(1));
          this.state.timeline.clips.splice(idx + 1, 0, rightClip);
          return { leftClip: orig, rightClip };
        },
      },
      {
        id: 'editor.clip.speed',
        name: 'Set Clip Speed',
        group: 'edit',
        context: 'post',
        description: 'Changes playback speed multiplier from 0.25x to 4.0x.',
        inputSchema: { clipId: 'string', speed: 'number' },
        outputSchema: { speed: 'number' },
        hardwareSupported: false,
        handler: (input) => {
          const id = String(input.clipId || this.state.timeline.selectedClipId || '');
          const clip = this.state.timeline.clips.find((c) => c.id === id);
          if (!clip) throw new Error('No clip selected');
          clip.speed = Number(Math.max(0.25, Math.min(4.0, Number(input.speed ?? 1.0))).toFixed(2));
          return { speed: clip.speed };
        },
      },
      {
        id: 'editor.clip.delete',
        name: 'Delete Selected Clip',
        group: 'edit',
        context: 'post',
        description: 'Removes the selected clip from the timeline.',
        inputSchema: { clipId: 'string' },
        outputSchema: { deletedId: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const targetId = String(input.clipId || this.state.timeline.selectedClipId || '');
          if (!targetId) throw new Error('No clip selected');
          this.state.timeline.clips = this.state.timeline.clips.filter((c) => c.id !== targetId);
          this.state.timeline.selectedClipId = this.state.timeline.clips[0]?.id ?? null;
          return { deletedId: targetId };
        },
      },
      {
        id: 'editor.effect.apply',
        name: 'Apply Filter / LUT Preset',
        group: 'effects',
        context: 'post',
        description: 'Applies a domain preset or color LUT to the selected clip.',
        inputSchema: { clipId: 'string', filter: 'string' },
        outputSchema: { filter: 'string' },
        hardwareSupported: false,
        handler: (input) => {
          const id = String(input.clipId || this.state.timeline.selectedClipId || '');
          const clip = this.state.timeline.clips.find((c) => c.id === id);
          if (!clip) throw new Error('No clip selected');
          clip.filter = String(input.filter || 'None');
          this.state.camera.liveImage.lut = clip.filter;
          return { filter: clip.filter };
        },
      },
      {
        id: 'editor.audio.adjust',
        name: 'Adjust Clip Volume',
        group: 'audio',
        context: 'post',
        description: 'Sets audio gain between 0% and 200%.',
        inputSchema: { clipId: 'string', volume: 'number (0 - 200)' },
        outputSchema: { volume: 'number' },
        hardwareSupported: false,
        handler: (input) => {
          const id = String(input.clipId || this.state.timeline.selectedClipId || '');
          const clip = this.state.timeline.clips.find((c) => c.id === id);
          if (!clip) throw new Error('No clip selected');
          clip.volume = Math.max(0, Math.min(200, Number(input.volume ?? 100)));
          return { volume: clip.volume };
        },
      },
      {
        id: 'editor.text.add',
        name: 'Add Caption / Marker Overlay',
        group: 'text',
        context: 'post',
        description: 'Places a timed text overlay at the current playhead position.',
        inputSchema: { content: 'string', style: 'string' },
        outputSchema: { text: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          const text = {
            id: `txt_${Date.now().toString().slice(-4)}`,
            content: String(input.content || 'New Caption').trim(),
            start: Number(this.state.timeline.playhead.toFixed(1)),
            duration: 4.5,
            style: String(input.style || 'Minimalist Sans'),
          };
          this.state.timeline.texts.push(text);
          this.state.workspace.viewportMode = 'editing';
          return { text };
        },
      },
      {
        id: 'editor.color.grade',
        name: 'Color Grade Selected Clip',
        group: 'color',
        context: 'post',
        description: 'Modifies exposure, contrast, saturation, temperature, and tint.',
        inputSchema: {
          exposure: 'number',
          contrast: 'number',
          saturation: 'number',
          temperature: 'number',
        },
        outputSchema: { color: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          const id = String(input.clipId || this.state.timeline.selectedClipId || '');
          const clip = this.state.timeline.clips.find((c) => c.id === id);
          if (!clip || !clip.color) throw new Error('Select a video clip to grade color');
          const keys = ['exposure', 'contrast', 'saturation', 'temperature', 'tint', 'highlights', 'shadows'] as const;
          for (const key of keys) {
            if (input[key] !== undefined) {
              clip.color[key] = Math.max(-50, Math.min(50, Number(input[key])));
            }
          }
          return { color: { ...clip.color } };
        },
      },
      {
        id: 'editor.export',
        name: 'Export Deliverable',
        group: 'export',
        context: 'post',
        description: '[MODULE_NOT_IMPORTED] Requires encoders/ffmpeg-webcodecs adapter to encode real deliverables.',
        inputSchema: { resolution: 'string', fps: 'number', format: 'string', bitrate: 'string' },
        outputSchema: { exportJob: 'object' },
        hardwareSupported: false,
        handler: (input) => {
          const format = String(input.format || this.state.exportJob.format);
          const resolution = String(input.resolution || this.state.exportJob.resolution);
          const fps = Number(input.fps || this.state.exportJob.fps);
          const bitrate = String(input.bitrate || this.state.exportJob.bitrate);
          this.state.exportJob = {
            id: `exp_${Date.now().toString().slice(-5)}`,
            status: 'failed',
            progress: 0,
            resolution,
            fps,
            format,
            bitrate,
            outputPath: null,
            completedAt: null,
          };
          this.state.workspace.inspectorContext = 'export';
          throw new CapabilityError(
            `Export ${resolution} ${fps}fps ${format} (${bitrate}) failed: encoder module "encoders/ffmpeg-webcodecs" is not imported.`,
            {
              errorCode: 'MODULE_NOT_IMPORTED',
              stage: 'external_module',
              moduleSlot: 'encoders/ffmpeg-webcodecs',
            }
          );
        },
      },
      {
        id: 'project.reset',
        name: 'Reset Current Workspace',
        group: 'system',
        context: 'system',
        description: 'Restores clean initial workspace state for the active domain.',
        inputSchema: {},
        outputSchema: { reset: 'boolean', domain: 'string' },
        hardwareSupported: false,
        handler: () => {
          const domain = this.state.workspace.domain;
          const theme = this.state.workspace.theme;
          this.state = createInitialState(domain);
          this.state.workspace.theme = theme;
          return { reset: true, domain };
        },
      },

      // CHATCLI COMMAND ROUTER
      {
        id: 'chat.send',
        name: 'Send Command / Intent to ChatCLI',
        group: 'chat',
        context: 'system',
        description: 'Executes natural Vietnamese/English intents or structured /capability key=value commands.',
        inputSchema: { message: 'string' },
        outputSchema: { reply: 'object', toolCall: 'object | null' },
        hardwareSupported: false,
        handler: (input) => {
          const text = String(input.message || '').trim();
          if (!text) throw new Error('Message cannot be empty');

          this.state.chat.push({
            id: this.uuid(),
            role: 'user',
            text,
            timestamp: new Date().toISOString(),
          });

          const lower = text.toLowerCase();
          let toolCall: { capabilityId: string; input: Record<string, unknown> } | null = null;

          if (text.startsWith('/')) {
            const parts = text.slice(1).trim().split(/\s+/);
            const cmd = parts[0];
            if (cmd === 'reset') {
              toolCall = { capabilityId: 'project.reset', input: {} };
            } else {
              const parsed: Record<string, unknown> = {};
              for (const pair of parts.slice(1)) {
                const eq = pair.indexOf('=');
                if (eq > 0) {
                  const k = pair.slice(0, eq);
                  const raw = pair.slice(eq + 1);
                  if (raw === 'true') parsed[k] = true;
                  else if (raw === 'false') parsed[k] = false;
                  else if (!isNaN(Number(raw)) && raw !== '') parsed[k] = Number(raw);
                  else parsed[k] = raw;
                }
              }
              toolCall = { capabilityId: cmd, input: parsed };
            }
          } else if (lower === 'dừng' || lower === 'stop') {
            toolCall = { capabilityId: 'system.stop', input: {} };
          } else if (lower.includes('dừng quay') || lower.includes('stop rec')) {
            toolCall = { capabilityId: 'camera.record.stop', input: {} };
          } else if (lower === 'quay' || lower.includes('bắt đầu quay') || lower.includes('start rec') || lower.includes('record')) {
            toolCall = { capabilityId: 'camera.record.start', input: {} };
          } else if (lower.includes('chụp') || lower.includes('snapshot') || lower.includes('photo')) {
            toolCall = { capabilityId: 'camera.snapshot', input: {} };
          } else if (lower.includes('về giữa') || lower.includes('về tâm') || lower.includes('recenter') || lower.includes('reset góc')) {
            toolCall = { capabilityId: 'camera.gimbal.recenter', input: {} };
          } else if (lower.startsWith('zoom ')) {
            const z = parseFloat(lower.replace('zoom ', ''));
            if (!isNaN(z)) toolCall = { capabilityId: 'camera.set_zoom', input: { zoom: z } };
          } else if (lower.startsWith('domain ')) {
            const d = lower.replace('domain ', '').trim();
            toolCall = { capabilityId: 'workspace.switch_domain', input: { domain: d } };
          } else if (lower.includes('split') || lower.includes('cắt')) {
            toolCall = { capabilityId: 'editor.clip.split', input: {} };
          } else if (lower.includes('export') || lower.includes('xuất')) {
            toolCall = { capabilityId: 'editor.export', input: { resolution: '4K', fps: 60 } };
          } else if (lower.includes('light')) {
            toolCall = { capabilityId: 'workspace.set_theme', input: { theme: 'light' } };
          } else if (lower.includes('dark')) {
            toolCall = { capabilityId: 'workspace.set_theme', input: { theme: 'dark' } };
          } else if (lower.includes('color') || lower.includes('màu')) {
            toolCall = { capabilityId: 'workspace.switch_tab', input: { tab: 'color' } };
          } else if (lower.includes('editing') || lower.includes('edit')) {
            toolCall = { capabilityId: 'workspace.switch_viewport', input: { mode: 'editing' } };
          } else if (lower.includes('livestream') || lower.includes('live')) {
            toolCall = { capabilityId: 'workspace.switch_viewport', input: { mode: 'livestream' } };
          }

          let replyText: string;
          let toolMeta: { capabilityId: string; input: Record<string, unknown>; ok: boolean } | undefined;

          if (toolCall) {
            const outcome = this.execute(toolCall.capabilityId, toolCall.input, 'agent');
            toolMeta = { capabilityId: toolCall.capabilityId, input: toolCall.input, ok: outcome.ok };
            replyText = outcome.ok
              ? `Executed ${toolCall.capabilityId} -> ${JSON.stringify(outcome.result)}`
              : `Failed ${toolCall.capabilityId}: ${outcome.error}`;
          } else {
            replyText =
              'Try commands: quay, dừng quay, chụp, zoom 2, về giữa, split, export, domain healthcare, light/dark, or /camera.set_iso iso=800';
          }

          const reply = {
            id: this.uuid(),
            role: 'assistant' as const,
            text: replyText,
            timestamp: new Date().toISOString(),
            toolCall: toolMeta,
          };
          this.state.chat.push(reply);
          return { reply, toolCall };
        },
      },
    ];

    this.capabilities = defs;
    this.capabilityMap = new Map(defs.map((d) => [d.id, d]));
  }
}
