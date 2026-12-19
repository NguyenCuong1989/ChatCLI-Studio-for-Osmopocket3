import { ChatCLICore, type ErrorCode, type PipelineStage } from '../chatcli/core/index.ts';
import { DOMAIN_BLUEPRINTS } from '../constants.ts';
import type {
  DomainId,
  LeftTabId,
  ModalTabId,
  PreviewSurface,
  RightTabId,
  StudioState,
  ViewportMode,
} from '../types.ts';
import type { StudioCapabilityEngine } from './capabilityEngine.ts';
import { drawLivePreviewFrame } from './canvasPreview.ts';
import { ChatCLIPanel } from './chatCliPanel.ts';
import { WorkspacePanel } from './workspacePanel.ts';

type MobilePane = 'tools' | 'viewport' | 'right' | 'timeline';

const TAB_ICONS: Record<LeftTabId, string> = {
  media: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 15l5-5 4 4 3-3 6 6"/></svg>`,
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.12 15.88M14.47 14.48L20 20M8.12 8.12L12 12"/></svg>`,
  effects: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/></svg>`,
  audio: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
  text: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7V4h16v3M9 20h6M12 4v16"/></svg>`,
  color: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18 3.5 3.5 0 0 0 0-7 2 2 0 0 1 0-4 3.5 3.5 0 0 0 0-7z"/></svg>`,
};

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatTime(sec: number): string {
  const safe = Math.max(0, sec);
  const m = Math.floor(safe / 60).toString().padStart(2, '0');
  const s = Math.floor(safe % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

export class StudioUIController {
  private engine: StudioCapabilityEngine;
  private chatCore: ChatCLICore;
  private chatPanel: ChatCLIPanel;
  private workspacePanel: WorkspacePanel;
  private chatMounted = false;
  private workspaceMounted = false;
  private root: HTMLElement;
  private mobilePane: MobilePane = 'viewport';
  private mediaSearch = '';
  private capSearch = '';
  private capGroupFilter = 'all';
  private toastMsg = '';
  private toastTimer: number | null = null;
  private unsubscribe?: () => void;

  private canvas3D!: HTMLCanvasElement;
  private canvas3DPane!: HTMLElement;
  private canvas2DPane!: HTMLElement;
  private canvas2D!: HTMLCanvasElement;

  private keydownHandler = (e: KeyboardEvent) => {
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (e.code === 'Space' && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      e.preventDefault();
      this.engine.execute('system.stop', {}, 'keyboard');
    } else if (e.code === 'Escape' && this.engine.getState().workspace.modalOpen) {
      this.engine.execute('workspace.set_modal', { open: false }, 'keyboard');
    }
  };

  constructor(root: HTMLElement, engine: StudioCapabilityEngine) {
    this.root = root;
    this.engine = engine;
    this.chatCore = new ChatCLICore({
      executeStudioCapability: (capabilityId, input) => {
        const out = this.engine.execute(capabilityId, input, 'agent');
        return {
          ok: out.ok,
          result: out.result,
          error: out.error,
          code: out.errorCode as ErrorCode | undefined,
          stage: out.stage as PipelineStage | undefined,
          module_slot: out.moduleSlot,
        };
      },
      listStudioCapabilities: () =>
        this.engine.getCapabilities().map((c) => ({
          id: c.id,
          name: c.name,
          group: c.group,
          description: c.description,
          inputSchema: c.inputSchema,
          hardwareSupported: c.hardwareSupported,
        })),
      getStudioSnapshot: () => {
        const s = this.engine.getState();
        return {
          domain: s.workspace.domain,
          viewportMode: s.workspace.viewportMode,
          cameraConnected: s.camera.connected,
          recording: s.camera.recording,
          zoom: s.camera.zoom,
          iso: s.camera.iso,
          ev: s.camera.ev,
          kelvin: s.camera.kelvin,
          gimbal: s.camera.gimbal,
          clipCount: s.timeline.clips.length,
        };
      },
    });
    this.chatPanel = new ChatCLIPanel(
      this.chatCore,
      () => this.engine.getState().workspace.domain,
      (msg) => this.showToast(msg)
    );
    this.workspacePanel = new WorkspacePanel(
      () => this.engine.getState(),
      (msg) => this.showToast(msg)
    );
    this.mountShell();
    this.bindStaticEvents();
    this.unsubscribe = this.engine.subscribe(() => this.renderAll());
    window.addEventListener('keydown', this.keydownHandler);
    this.renderAll();
  }

  get3DCanvas(): HTMLCanvasElement {
    return this.canvas3D;
  }

  get3DViewportEl(): HTMLElement {
    return this.canvas3DPane;
  }

  tickPreview(elapsedSec: number) {
    const state = this.engine.getState();
    if (state.workspace.previewSurface !== '3d-rig' && this.canvas2D) {
      drawLivePreviewFrame(this.canvas2D, state, elapsedSec);
    }
  }

  dispose() {
    this.workspacePanel.dispose();
    this.chatPanel.dispose();
    this.chatCore.dispose();
    this.unsubscribe?.();
    window.removeEventListener('keydown', this.keydownHandler);
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
  }

  private showToast(msg: string) {
    this.toastMsg = msg;
    const el = this.root.querySelector<HTMLElement>('#studio-toast');
    if (el) {
      el.textContent = msg;
      el.classList.remove('hidden');
    }
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      el?.classList.add('hidden');
    }, 2400);
  }

  private mountShell() {
    this.root.innerHTML = `
      <div class="studio-shell" id="studio-shell" data-mobile-pane="viewport">
        <!-- 1. TOP BAR -->
        <header class="top-bar">
          <div class="top-left">
            <div class="brand-wordmark">
              <span class="brand-glyph">CC</span>
              <span>ChatCLI-Studio</span>
            </div>
            <span class="top-divider"></span>
            <select id="sel-domain" class="domain-select" aria-label="Domain Template">
              <option value="media">Media · Osmo Pocket 3</option>
              <option value="healthcare">Healthcare · DiagnoScan</option>
              <option value="finance">Finance · QuantDesk</option>
              <option value="education">Education · LabCoach</option>
            </select>
            <span id="project-meta" class="project-meta"></span>
          </div>

          <div class="top-center">
            <div class="segmented" id="viewport-switcher"></div>
          </div>

          <div class="top-right">
            <button id="btn-connect" class="btn btn-connect connected hide-mobile" type="button"></button>
            <span id="rec-text" class="rec-text hidden">REC 00:00</span>
            <button id="btn-theme" class="btn btn-icon" type="button" title="Toggle Dark / Light Mode" aria-label="Toggle theme"></button>
            <button id="btn-open-caps" class="btn hide-mobile" type="button"></button>
            <button id="btn-export" class="btn btn-primary" type="button">Export</button>
            <button id="btn-stop" class="btn btn-danger" type="button" title="Emergency Stop (Space)">Stop</button>
          </div>
        </header>

        <!-- MAIN 3-COLUMN WORKSPACE -->
        <main class="workspace-grid" id="workspace-grid" data-mobile-pane="viewport">
          <!-- LEFT AREA -->
          <aside class="left-area">
            <nav class="left-toolbar" id="left-toolbar" aria-label="Studio tools"></nav>
            <section class="left-panel" id="left-panel"></section>
          </aside>

          <!-- CENTER VIEWPORT + CONTROL DECK -->
          <section class="center-area">
            <div class="viewport-toolbar">
              <div class="viewport-status" id="viewport-status"></div>
              <div class="viewport-actions">
                <div class="segmented" id="surface-switcher">
                  <button type="button" class="seg-btn" data-surface="3d-rig">3D Rig</button>
                  <button type="button" class="seg-btn" data-surface="live-feed">Live Feed</button>
                  <button type="button" class="seg-btn" data-surface="split">Split</button>
                </div>
                <button type="button" id="btn-grid" class="btn btn-sm">Grid</button>
              </div>
            </div>

            <div class="viewport-stage" id="viewport-stage">
              <div class="surface-pane" id="pane-3d">
                <canvas id="studio-3d-canvas"></canvas>
                <span class="surface-label" id="label-3d">3D RIG</span>
                <span class="viewport-hint">Drag to orbit · Scroll Zoom slider</span>
              </div>
              <div class="surface-pane hidden" id="pane-2d">
                <canvas id="studio-2d-canvas"></canvas>
                <span class="surface-label" id="label-2d">LIVE FEED</span>
              </div>
            </div>

            <!-- CONTROL DECK -->
            <div class="control-deck" id="control-deck">
              <div class="control-deck-header">
                <span class="ctrl-title" id="deck-summary"></span>
                <button type="button" id="btn-toggle-deck" class="btn btn-sm"></button>
              </div>
              <div class="control-deck-body">
                <div class="ctrl-col">
                  <div class="ctrl-title" id="ctrl-title-a"></div>
                  <div class="ctrl-row">
                    <button type="button" id="btn-mode-photo" class="btn btn-sm">Photo</button>
                    <button type="button" id="btn-mode-video" class="btn btn-sm">Video</button>
                    <button type="button" id="btn-record" class="btn btn-danger btn-sm"></button>
                    <button type="button" id="btn-snapshot" class="btn btn-sm"></button>
                    <button type="button" id="btn-recenter" class="btn btn-sm">Recenter</button>
                    <select id="sel-gimbal-mode" class="select select-inline" aria-label="Gimbal Mode">
                      <option value="Follow">Follow</option>
                      <option value="Tilt Locked">Tilt Locked</option>
                      <option value="FPV">FPV</option>
                    </select>
                  </div>
                  <div class="ctrl-row">
                    <label class="ctrl-inline">Zoom
                      <input id="rng-zoom" type="range" min="1" max="4" step="0.1" value="1" />
                    </label>
                    <span id="val-zoom" class="val-readout">1.0x</span>
                    <button type="button" id="btn-pan-l" class="btn btn-sm">Pan -</button>
                    <button type="button" id="btn-pan-r" class="btn btn-sm">Pan +</button>
                    <button type="button" id="btn-tilt-u" class="btn btn-sm">Tilt +</button>
                    <button type="button" id="btn-tilt-d" class="btn btn-sm">Tilt -</button>
                  </div>
                </div>

                <div class="ctrl-col">
                  <div class="ctrl-title" id="ctrl-title-b"></div>
                  <div class="ctrl-row">
                    <label class="ctrl-inline">ISO
                      <select id="sel-iso" class="select select-inline">
                        <option value="100">100</option>
                        <option value="200">200</option>
                        <option value="400">400</option>
                        <option value="800">800</option>
                        <option value="1600">1600</option>
                        <option value="3200">3200</option>
                      </select>
                    </label>
                    <label class="ctrl-inline">EV
                      <input id="rng-ev" type="range" min="-2" max="2" step="0.3" value="0" />
                    </label>
                    <span id="val-ev" class="val-readout">0.0</span>
                    <label class="ctrl-inline">WB
                      <input id="rng-kelvin" type="range" min="2800" max="7500" step="100" value="5600" />
                    </label>
                    <span id="val-kelvin" class="val-readout">5600K</span>
                  </div>
                  <div class="ctrl-row">
                    <label class="ctrl-inline">Smooth
                      <input id="rng-smooth" type="range" min="0" max="100" value="35" />
                    </label>
                    <label class="ctrl-inline">Brighten
                      <input id="rng-brighten" type="range" min="0" max="100" value="20" />
                    </label>
                    <label class="ctrl-inline">Sharpness
                      <input id="rng-sharpness" type="range" min="0" max="100" value="10" />
                    </label>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- RIGHT PANEL: INSPECTOR / TRACE / CHATCLI -->
          <aside class="right-area">
            <div class="right-tabs">
              <button type="button" class="r-tab" data-rtab="chat">ChatCLI</button>
              <button type="button" class="r-tab" data-rtab="workspace">Workspace</button>
              <button type="button" class="r-tab" data-rtab="inspector">Inspector</button>
              <button type="button" class="r-tab" data-rtab="trace">API Trace</button>
            </div>
            <div class="right-content" id="right-content"></div>
          </aside>
        </main>

        <!-- BOTTOM TIMELINE -->
        <footer class="timeline-area">
          <div class="timeline-toolbar">
            <div class="timeline-left-controls">
              <button type="button" id="btn-play" class="btn btn-sm btn-primary">Play</button>
              <span id="tl-timecode" class="timecode">00:00 / 00:24</span>
              <span id="tl-selected-name" class="section-sub hide-mobile"></span>
            </div>
            <div class="timeline-right-controls">
              <button type="button" id="btn-tl-split" class="btn btn-sm">Split</button>
              <button type="button" id="btn-tl-delete" class="btn btn-sm btn-danger-ghost">Delete</button>
            </div>
          </div>
          <div class="timeline-tracks-wrap" id="timeline-tracks"></div>
        </footer>

        <!-- MOBILE BOTTOM NAV -->
        <nav class="mobile-nav" id="mobile-nav" aria-label="Workspace panes">
          <button type="button" class="mobile-nav-btn active" data-pane="viewport">Studio</button>
          <button type="button" class="mobile-nav-btn" data-pane="tools">Tools</button>
          <button type="button" class="mobile-nav-btn" data-pane="right">ChatCLI</button>
          <button type="button" class="mobile-nav-btn" data-pane="timeline">Timeline</button>
        </nav>
      </div>

      <!-- CAPABILITY REGISTRY & TEMPLATE BLUEPRINT MODAL -->
      <div id="cap-modal" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-label="Capability Registry">
        <div class="modal-panel">
          <div class="modal-header">
            <div>
              <div class="modal-title">Capability Registry &amp; Template Blueprint</div>
              <div class="modal-sub" id="modal-sub">Every UI action and ChatCLI command executes through this unified surface.</div>
            </div>
            <button type="button" id="btn-close-modal" class="btn btn-sm">Close</button>
          </div>
          <div class="modal-toolbar">
            <div class="segmented" id="modal-tabs">
              <button type="button" class="seg-btn active" data-mtab="registry">Capabilities</button>
              <button type="button" class="seg-btn" data-mtab="blueprint">Blueprint JSON</button>
              <button type="button" class="seg-btn" data-mtab="adapter">API Adapter</button>
            </div>
            <div id="modal-stats" class="section-sub mono"></div>
          </div>
          <div class="modal-body" id="modal-body"></div>
        </div>
      </div>

      <!-- QUIET TOAST -->
      <div id="studio-toast" class="hidden" style="position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:var(--surface-alt);border:1px solid var(--border-strong);color:var(--text);padding:7px 14px;border-radius:7px;font-size:12px;z-index:120;"></div>
    `;

    this.canvas3D = this.root.querySelector<HTMLCanvasElement>('#studio-3d-canvas')!;
    this.canvas3DPane = this.root.querySelector<HTMLElement>('#pane-3d')!;
    this.canvas2DPane = this.root.querySelector<HTMLElement>('#pane-2d')!;
    this.canvas2D = this.root.querySelector<HTMLCanvasElement>('#studio-2d-canvas')!;
  }

  private bindStaticEvents() {
    this.root.querySelector<HTMLSelectElement>('#sel-domain')!.addEventListener('change', (e) => {
      const domain = (e.target as HTMLSelectElement).value as DomainId;
      this.engine.execute('workspace.switch_domain', { domain }, 'ui');
      this.showToast(`Switched template to ${DOMAIN_BLUEPRINTS[domain].label}`);
    });

    this.root.querySelector('#btn-connect')!.addEventListener('click', () => {
      this.engine.execute('camera.connect', {}, 'ui');
    });

    this.root.querySelector('#btn-theme')!.addEventListener('click', () => {
      this.engine.execute('workspace.set_theme', {}, 'ui');
    });

    this.root.querySelector('#btn-open-caps')!.addEventListener('click', () => {
      this.engine.execute('workspace.set_modal', { open: true }, 'ui');
    });

    this.root.querySelector('#btn-close-modal')!.addEventListener('click', () => {
      this.engine.execute('workspace.set_modal', { open: false }, 'ui');
    });

    this.root.querySelector('#cap-modal')!.addEventListener('click', (e) => {
      if (e.target === e.currentTarget) {
        this.engine.execute('workspace.set_modal', { open: false }, 'ui');
      }
    });

    this.root.querySelectorAll<HTMLButtonElement>('#modal-tabs [data-mtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.execute(
          'workspace.set_modal',
          { open: true, tab: btn.dataset.mtab as ModalTabId },
          'ui'
        );
      });
    });

    this.root.querySelector('#btn-export')!.addEventListener('click', () => {
      const bp = DOMAIN_BLUEPRINTS[this.engine.getState().workspace.domain];
      const out = this.engine.execute(
        'editor.export',
        { resolution: '4K', fps: 60, format: bp.id === 'healthcare' ? 'DICOM' : 'MP4', bitrate: '50 Mbps' },
        'ui'
      );
      if (out.ok) {
        this.engine.execute('workspace.set_right_tab', { tab: 'inspector' }, 'ui');
        this.showToast('Export completed');
      } else {
        this.engine.execute('workspace.set_right_tab', { tab: 'trace' }, 'ui');
        this.showToast(`${out.errorCode || 'ERROR'} [${out.stage || 'external_module'}]: ${out.moduleSlot || out.error}`);
      }
    });

    this.root.querySelector('#btn-stop')!.addEventListener('click', () => {
      this.engine.execute('system.stop', {}, 'ui');
      this.showToast('Emergency stop triggered');
    });

    // Surface switcher
    this.root.querySelectorAll<HTMLButtonElement>('#surface-switcher [data-surface]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.execute(
          'workspace.set_preview_surface',
          { surface: btn.dataset.surface as PreviewSurface },
          'ui'
        );
      });
    });

    this.root.querySelector('#btn-grid')!.addEventListener('click', () => {
      this.engine.execute('workspace.toggle_grid', {}, 'ui');
    });

    this.root.querySelector('#btn-toggle-deck')!.addEventListener('click', () => {
      this.engine.execute('workspace.toggle_controls', {}, 'ui');
    });

    // Camera / Control Deck
    this.root.querySelector('#btn-mode-photo')!.addEventListener('click', () => {
      this.engine.execute('camera.set_mode', { mode: 'photo' }, 'ui');
    });
    this.root.querySelector('#btn-mode-video')!.addEventListener('click', () => {
      this.engine.execute('camera.set_mode', { mode: 'video' }, 'ui');
    });
    this.root.querySelector('#btn-record')!.addEventListener('click', () => {
      const st = this.engine.getState();
      this.engine.execute(st.camera.recording ? 'camera.record.stop' : 'camera.record.start', {}, 'ui');
    });
    this.root.querySelector('#btn-snapshot')!.addEventListener('click', () => {
      const out = this.engine.execute('camera.snapshot', {}, 'ui');
      if (out.ok) this.showToast('Snapshot saved to library');
    });
    this.root.querySelector('#btn-recenter')!.addEventListener('click', () => {
      this.engine.execute('camera.gimbal.recenter', {}, 'ui');
    });
    this.root.querySelector<HTMLSelectElement>('#sel-gimbal-mode')!.addEventListener('change', (e) => {
      this.engine.execute('camera.gimbal.mode', { mode: (e.target as HTMLSelectElement).value }, 'ui');
    });
    this.root.querySelector<HTMLInputElement>('#rng-zoom')!.addEventListener('input', (e) => {
      this.engine.execute('camera.set_zoom', { zoom: Number((e.target as HTMLInputElement).value) }, 'ui');
    });
    this.root.querySelector('#btn-pan-l')!.addEventListener('click', () => {
      this.engine.execute('camera.gimbal.joystick', { panDelta: -8, tiltDelta: 0 }, 'ui');
    });
    this.root.querySelector('#btn-pan-r')!.addEventListener('click', () => {
      this.engine.execute('camera.gimbal.joystick', { panDelta: 8, tiltDelta: 0 }, 'ui');
    });
    this.root.querySelector('#btn-tilt-u')!.addEventListener('click', () => {
      this.engine.execute('camera.gimbal.joystick', { panDelta: 0, tiltDelta: 6 }, 'ui');
    });
    this.root.querySelector('#btn-tilt-d')!.addEventListener('click', () => {
      this.engine.execute('camera.gimbal.joystick', { panDelta: 0, tiltDelta: -6 }, 'ui');
    });

    this.root.querySelector<HTMLSelectElement>('#sel-iso')!.addEventListener('change', (e) => {
      this.engine.execute(
        'camera.set_iso',
        { iso: Number((e.target as HTMLSelectElement).value), exposureMode: 'manual' },
        'ui'
      );
    });
    this.root.querySelector<HTMLInputElement>('#rng-ev')!.addEventListener('input', (e) => {
      this.engine.execute('camera.set_ev', { ev: Number((e.target as HTMLInputElement).value) }, 'ui');
    });
    this.root.querySelector<HTMLInputElement>('#rng-kelvin')!.addEventListener('input', (e) => {
      this.engine.execute(
        'camera.set_wb',
        { wbMode: 'manual', kelvin: Number((e.target as HTMLInputElement).value) },
        'ui'
      );
    });
    this.root.querySelector<HTMLInputElement>('#rng-smooth')!.addEventListener('input', (e) => {
      this.engine.execute('camera.live.beauty', { smooth: Number((e.target as HTMLInputElement).value) }, 'ui');
    });
    this.root.querySelector<HTMLInputElement>('#rng-brighten')!.addEventListener('input', (e) => {
      this.engine.execute('camera.live.beauty', { brighten: Number((e.target as HTMLInputElement).value) }, 'ui');
    });
    this.root.querySelector<HTMLInputElement>('#rng-sharpness')!.addEventListener('input', (e) => {
      this.engine.execute('camera.live.beauty', { sharpness: Number((e.target as HTMLInputElement).value) }, 'ui');
    });

    // Right panel tabs
    this.root.querySelectorAll<HTMLButtonElement>('.right-tabs [data-rtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.execute(
          'workspace.set_right_tab',
          { tab: btn.dataset.rtab as RightTabId },
          'ui'
        );
      });
    });

    // Timeline toolbar
    this.root.querySelector('#btn-play')!.addEventListener('click', () => {
      this.engine.execute('editor.playback.toggle', {}, 'ui');
    });
    this.root.querySelector('#btn-tl-split')!.addEventListener('click', () => {
      this.engine.execute('editor.clip.split', {}, 'ui');
    });
    this.root.querySelector('#btn-tl-delete')!.addEventListener('click', () => {
      this.engine.execute('editor.clip.delete', {}, 'ui');
    });

    // Mobile pane switcher
    this.root.querySelectorAll<HTMLButtonElement>('#mobile-nav [data-pane]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.mobilePane = btn.dataset.pane as MobilePane;
        this.root.querySelector('#studio-shell')!.setAttribute('data-mobile-pane', this.mobilePane);
        this.root.querySelector('#workspace-grid')!.setAttribute('data-mobile-pane', this.mobilePane);
        this.root.querySelectorAll('#mobile-nav .mobile-nav-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
        });
      });
    });
  }

  private renderAll() {
    const state = this.engine.getState();
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];

    // Sync theme & accent CSS variable
    document.documentElement.classList.toggle('dark', state.workspace.theme === 'dark');
    document.documentElement.classList.toggle('light', state.workspace.theme === 'light');
    document.documentElement.style.setProperty('--accent', bp.accentHex);
    document.documentElement.style.setProperty('--accent-soft', bp.accentSoft);

    this.renderTopBar(state);
    this.renderLeftToolbar(state);
    this.renderLeftPanel(state);
    this.renderViewportMeta(state);
    this.renderControlDeck(state);
    this.renderTimeline(state);
    this.renderRightPanel(state);
    this.renderModal();
  }

  private renderTopBar(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const selDomain = this.root.querySelector<HTMLSelectElement>('#sel-domain')!;
    if (selDomain.value !== state.workspace.domain) selDomain.value = state.workspace.domain;

    this.root.querySelector('#project-meta')!.textContent = state.project.name;

    const switcher = this.root.querySelector('#viewport-switcher')!;
    const modes: ViewportMode[] = ['camera', 'editing', 'livestream'];
    switcher.innerHTML = modes
      .map(
        (m) =>
          `<button type="button" class="seg-btn ${state.workspace.viewportMode === m ? 'active' : ''}" data-vmode="${m}">${esc(bp.viewportModes[m])}</button>`
      )
      .join('');
    switcher.querySelectorAll<HTMLButtonElement>('[data-vmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.execute('workspace.switch_viewport', { mode: btn.dataset.vmode }, 'ui');
      });
    });

    const connectBtn = this.root.querySelector('#btn-connect')!;
    connectBtn.classList.toggle('connected', state.camera.connected);
    connectBtn.textContent = state.camera.connected
      ? `${state.camera.deviceName} · ${state.camera.battery}%`
      : 'Disconnected';

    const recEl = this.root.querySelector('#rec-text')!;
    recEl.classList.toggle('hidden', !state.camera.recording);
    if (state.camera.recording) {
      recEl.textContent = `REC ${formatTime(state.camera.recordingSeconds)}`;
    }

    const themeBtn = this.root.querySelector('#btn-theme')!;
    themeBtn.innerHTML =
      state.workspace.theme === 'dark'
        ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`
        : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;

    const capCount = this.engine.getCapabilities().length;
    this.root.querySelector('#btn-open-caps')!.textContent = `API (${capCount})`;
  }

  private renderLeftToolbar(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const nav = this.root.querySelector('#left-toolbar')!;
    const tabs: LeftTabId[] = ['media', 'edit', 'effects', 'audio', 'text', 'color'];
    nav.innerHTML = tabs
      .map(
        (t) =>
          `<button type="button" class="tool-tab ${state.workspace.activeTab === t ? 'active' : ''}" data-tab="${t}">${TAB_ICONS[t]}<span>${esc(bp.tabs[t])}</span></button>`
      )
      .join('');
    nav.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.engine.execute('workspace.switch_tab', { tab: btn.dataset.tab }, 'ui');
      });
    });
  }

  private renderLeftPanel(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const panel = this.root.querySelector('#left-panel')!;
    const tab = state.workspace.activeTab;
    const selectedClip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);

    if (tab === 'media') {
      const q = this.mediaSearch.trim().toLowerCase();
      const filtered = state.mediaLibrary.filter(
        (m) => !q || m.name.toLowerCase().includes(q) || m.type.toLowerCase().includes(q)
      );
      panel.innerHTML = `
        <div>
          <div class="section-heading">${esc(bp.tabs.media)} Library</div>
          <div class="section-sub">${filtered.length} of ${state.mediaLibrary.length} items</div>
        </div>
        <input id="inp-media-search" class="input" type="search" placeholder="Filter assets..." value="${esc(this.mediaSearch)}" />
        <div>
          ${
            filtered.length === 0
              ? `<div class="section-sub" style="padding:12px 0;">No assets match "${esc(this.mediaSearch)}".</div>`
              : filtered
                  .map(
                    (m) => `
                  <div class="list-item">
                    <div class="list-item-title">${esc(m.name)}</div>
                    <div class="list-item-meta">${esc(m.type)} · ${m.duration}s · ${esc(m.resolution)}</div>
                    <div class="list-item-row">
                      <span class="section-sub">${esc(m.source)}</span>
                      <button type="button" class="btn btn-sm" data-import="${esc(m.id)}">Add</button>
                    </div>
                  </div>
                `
                  )
                  .join('')
          }
        </div>
      `;
      panel.querySelector<HTMLInputElement>('#inp-media-search')?.addEventListener('input', (e) => {
        this.mediaSearch = (e.target as HTMLInputElement).value;
        this.renderLeftPanel(this.engine.getState());
        const inp = panel.querySelector<HTMLInputElement>('#inp-media-search');
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });
      panel.querySelectorAll<HTMLButtonElement>('[data-import]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.engine.execute('editor.media.import', { mediaId: btn.dataset.import }, 'ui');
        });
      });
    } else if (tab === 'edit') {
      panel.innerHTML = `
        <div class="section-heading">${esc(bp.tabs.edit)} Operations</div>
        <div class="section-sub">${selectedClip ? esc(selectedClip.name) : 'Select a clip on the timeline'}</div>
        <div style="display:flex;flex-direction:column;gap:8px;">
          <button type="button" id="btn-ed-split" class="btn">Split Selected</button>
          <button type="button" id="btn-ed-1x" class="btn ${selectedClip?.speed === 1 ? 'btn-active' : ''}">Speed 1.0x</button>
          <button type="button" id="btn-ed-15x" class="btn ${selectedClip?.speed === 1.5 ? 'btn-active' : ''}">Speed 1.5x</button>
          <button type="button" id="btn-ed-05x" class="btn ${selectedClip?.speed === 0.5 ? 'btn-active' : ''}">Slow 0.5x</button>
          <button type="button" id="btn-ed-del" class="btn btn-danger-ghost">Delete Selected</button>
        </div>
      `;
      panel.querySelector('#btn-ed-split')?.addEventListener('click', () => this.engine.execute('editor.clip.split', {}, 'ui'));
      panel.querySelector('#btn-ed-1x')?.addEventListener('click', () => this.engine.execute('editor.clip.speed', { speed: 1 }, 'ui'));
      panel.querySelector('#btn-ed-15x')?.addEventListener('click', () => this.engine.execute('editor.clip.speed', { speed: 1.5 }, 'ui'));
      panel.querySelector('#btn-ed-05x')?.addEventListener('click', () => this.engine.execute('editor.clip.speed', { speed: 0.5 }, 'ui'));
      panel.querySelector('#btn-ed-del')?.addEventListener('click', () => this.engine.execute('editor.clip.delete', {}, 'ui'));
    } else if (tab === 'effects') {
      panel.innerHTML = `
        <div class="section-heading">${esc(bp.tabs.effects)} &amp; LUTs</div>
        <div class="filter-grid">
          ${bp.filters
            .map(
              (f) => `
            <div class="list-item">
              <div class="list-item-row">
                <span class="list-item-title">${esc(f)}</span>
                <button type="button" class="btn btn-sm ${selectedClip?.filter === f ? 'btn-active' : ''}" data-filter="${esc(f)}">${selectedClip?.filter === f ? 'Active' : 'Apply'}</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `;
      panel.querySelectorAll<HTMLButtonElement>('[data-filter]').forEach((btn) => {
        btn.addEventListener('click', () => {
          this.engine.execute('editor.effect.apply', { filter: btn.dataset.filter }, 'ui');
        });
      });
    } else if (tab === 'audio') {
      const vol = selectedClip ? selectedClip.volume : 100;
      panel.innerHTML = `
        <div class="section-heading">${esc(bp.tabs.audio)} Levels</div>
        <div class="section-sub">${selectedClip ? esc(selectedClip.name) : 'No clip selected'}</div>
        <div class="slider-field">
          <div class="slider-label"><span>Gain</span><span class="mono">${vol}%</span></div>
          <input id="inp-audio-vol" type="range" min="0" max="200" value="${vol}" />
        </div>
        <div class="list-item-row">
          <button type="button" id="btn-mute" class="btn btn-sm">Mute</button>
          <button type="button" id="btn-unity" class="btn btn-sm">100%</button>
          <button type="button" id="btn-boost" class="btn btn-sm">150%</button>
        </div>
      `;
      panel.querySelector<HTMLInputElement>('#inp-audio-vol')?.addEventListener('change', (e) => {
        this.engine.execute('editor.audio.adjust', { volume: Number((e.target as HTMLInputElement).value) }, 'ui');
      });
      panel.querySelector('#btn-mute')?.addEventListener('click', () => this.engine.execute('editor.audio.adjust', { volume: 0 }, 'ui'));
      panel.querySelector('#btn-unity')?.addEventListener('click', () => this.engine.execute('editor.audio.adjust', { volume: 100 }, 'ui'));
      panel.querySelector('#btn-boost')?.addEventListener('click', () => this.engine.execute('editor.audio.adjust', { volume: 150 }, 'ui'));
    } else if (tab === 'text') {
      panel.innerHTML = `
        <div class="section-heading">${esc(bp.tabs.text)} Overlays</div>
        <input id="inp-text-val" class="input" type="text" placeholder="Enter caption or note..." />
        <button type="button" id="btn-add-text" class="btn btn-primary">Add to Timeline</button>
        <div style="margin-top:6px;">
          ${state.timeline.texts
            .map(
              (t) => `
            <div class="list-item">
              <div class="list-item-title">${esc(t.content)}</div>
              <div class="list-item-meta">${formatTime(t.start)} · ${t.duration}s · ${esc(t.style)}</div>
            </div>
          `
            )
            .join('')}
        </div>
      `;
      panel.querySelector('#btn-add-text')?.addEventListener('click', () => {
        const val = panel.querySelector<HTMLInputElement>('#inp-text-val')?.value.trim();
        this.engine.execute('editor.text.add', { content: val || `${bp.shortLabel} Note`, style: 'Minimalist Sans' }, 'ui');
      });
    } else {
      const col = selectedClip?.color || {
        exposure: 0,
        contrast: 0,
        saturation: 0,
        temperature: 0,
      };
      panel.innerHTML = `
        <div class="section-heading">${esc(bp.tabs.color)} Grading</div>
        <div class="section-sub">${selectedClip?.color ? esc(selectedClip.name) : 'Select a video clip on the timeline'}</div>
        ${(
          [
            ['exposure', 'Exposure', col.exposure],
            ['contrast', 'Contrast', col.contrast],
            ['saturation', 'Saturation', col.saturation],
            ['temperature', 'Temperature', col.temperature],
          ] as const
        )
          .map(
            ([k, label, v]) => `
          <div class="slider-field">
            <div class="slider-label"><span>${label}</span><span class="mono">${v > 0 ? '+' : ''}${v}</span></div>
            <input data-color="${k}" type="range" min="-50" max="50" value="${v}" />
          </div>
        `
          )
          .join('')}
      `;
      panel.querySelectorAll<HTMLInputElement>('[data-color]').forEach((inp) => {
        inp.addEventListener('change', () => {
          this.engine.execute('editor.color.grade', { [inp.dataset.color!]: Number(inp.value) }, 'ui');
        });
      });
    }
  }

  private renderViewportMeta(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const surface = state.workspace.previewSurface;

    this.root.querySelector('#viewport-status')!.textContent =
      state.workspace.viewportMode === 'editing'
        ? `EDIT · ${state.timeline.clips.length} clips · ${state.camera.resolution}`
        : `${state.workspace.viewportMode.toUpperCase()} · ${state.camera.resolution} ${state.camera.fps}fps · ${state.camera.zoom.toFixed(1)}x · Pan ${state.camera.gimbal.pan}° Tilt ${state.camera.gimbal.tilt}°`;

    this.root.querySelectorAll<HTMLButtonElement>('#surface-switcher [data-surface]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.surface === surface);
    });

    const stage = this.root.querySelector('#viewport-stage')!;
    stage.classList.toggle('split', surface === 'split');
    this.canvas3DPane.classList.toggle('hidden', surface === 'live-feed');
    this.canvas2DPane.classList.toggle('hidden', surface === '3d-rig');

    this.root.querySelector('#label-3d')!.textContent = `${bp.deviceName.toUpperCase()} · 3D RIG`;
    this.root.querySelector('#label-2d')!.textContent =
      state.workspace.viewportMode === 'editing' ? 'TIMELINE PREVIEW' : 'LIVE VIEWFINDER';

    const gridBtn = this.root.querySelector('#btn-grid')!;
    gridBtn.classList.toggle('btn-active', state.workspace.showGrid);
  }

  private renderControlDeck(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const deck = this.root.querySelector('#control-deck')!;
    deck.classList.toggle('collapsed', state.workspace.controlsCollapsed);

    this.root.querySelector('#deck-summary')!.textContent =
      `${bp.subtitle} · ISO ${state.camera.iso} · ${state.camera.kelvin}K`;
    this.root.querySelector('#btn-toggle-deck')!.textContent = state.workspace.controlsCollapsed
      ? 'Show Controls'
      : 'Hide Controls';

    this.root.querySelector('#ctrl-title-a')!.textContent = bp.controlLabels.groupA;
    this.root.querySelector('#ctrl-title-b')!.textContent = bp.controlLabels.groupB;
    this.root.querySelector('#btn-mode-photo')!.classList.toggle('btn-active', state.camera.mode === 'photo');
    this.root.querySelector('#btn-mode-video')!.classList.toggle('btn-active', state.camera.mode === 'video');

    const recBtn = this.root.querySelector('#btn-record')!;
    recBtn.textContent = state.camera.recording
      ? bp.controlLabels.primaryActionActive
      : bp.controlLabels.primaryAction;

    this.root.querySelector('#btn-snapshot')!.textContent = bp.controlLabels.secondaryAction;
    this.root.querySelector<HTMLSelectElement>('#sel-gimbal-mode')!.value = state.camera.gimbal.mode;

    this.root.querySelector<HTMLInputElement>('#rng-zoom')!.value = String(state.camera.zoom);
    this.root.querySelector('#val-zoom')!.textContent = `${state.camera.zoom.toFixed(1)}x`;
    this.root.querySelector<HTMLSelectElement>('#sel-iso')!.value = String(state.camera.iso);
    this.root.querySelector<HTMLInputElement>('#rng-ev')!.value = String(state.camera.ev);
    this.root.querySelector('#val-ev')!.textContent = `${state.camera.ev >= 0 ? '+' : ''}${state.camera.ev.toFixed(1)}`;
    this.root.querySelector<HTMLInputElement>('#rng-kelvin')!.value = String(state.camera.kelvin);
    this.root.querySelector('#val-kelvin')!.textContent = `${state.camera.kelvin}K`;
    this.root.querySelector<HTMLInputElement>('#rng-smooth')!.value = String(state.camera.liveImage.smooth);
    this.root.querySelector<HTMLInputElement>('#rng-brighten')!.value = String(state.camera.liveImage.brighten);
    this.root.querySelector<HTMLInputElement>('#rng-sharpness')!.value = String(state.camera.liveImage.sharpness);
  }

  private renderTimeline(state: StudioState) {
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    const total = this.engine.getTimelineDuration();
    const playPct = Math.min(100, (state.timeline.playhead / total) * 100);
    const selectedClip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);

    this.root.querySelector('#btn-play')!.textContent = state.timeline.playing ? 'Pause' : 'Play';
    this.root.querySelector('#tl-timecode')!.textContent = `${formatTime(state.timeline.playhead)} / ${formatTime(total)}`;
    this.root.querySelector('#tl-selected-name')!.textContent = selectedClip ? selectedClip.name : '';

    const videoClips = state.timeline.clips.filter((c) => c.track === 'video');
    const audioClips = state.timeline.clips.filter((c) => c.track === 'audio');

    const wrap = this.root.querySelector('#timeline-tracks')!;
    wrap.innerHTML = `
      <div class="track-row">
        <span class="track-label">${esc(bp.tracks.primary)}</span>
        <div class="track-lane" data-lane="1">
          ${videoClips
            .map((c) => {
              const left = (c.start / total) * 100;
              const width = Math.max(4, (c.duration / total) * 100);
              return `<button type="button" class="clip-block ${c.id === state.timeline.selectedClipId ? 'selected' : ''}" data-clip="${esc(c.id)}" style="left:${left}%;width:${width}%;">${esc(c.name)} · ${c.duration}s</button>`;
            })
            .join('')}
          <div class="playhead-line" style="left:${playPct}%;"></div>
        </div>
      </div>
      <div class="track-row">
        <span class="track-label">${esc(bp.tracks.overlay)}</span>
        <div class="track-lane" data-lane="1">
          ${state.timeline.texts
            .map((t) => {
              const left = (t.start / total) * 100;
              const width = Math.max(6, (t.duration / total) * 100);
              return `<div class="clip-block text" style="left:${left}%;width:${width}%;">${esc(t.content)}</div>`;
            })
            .join('')}
          <div class="playhead-line" style="left:${playPct}%;"></div>
        </div>
      </div>
      <div class="track-row">
        <span class="track-label">${esc(bp.tracks.secondary)}</span>
        <div class="track-lane" data-lane="1">
          ${audioClips
            .map((c) => {
              const left = (c.start / total) * 100;
              const width = Math.max(4, (c.duration / total) * 100);
              return `<button type="button" class="clip-block audio ${c.id === state.timeline.selectedClipId ? 'selected' : ''}" data-clip="${esc(c.id)}" style="left:${left}%;width:${width}%;">${esc(c.name)} · ${c.volume}%</button>`;
            })
            .join('')}
          <div class="playhead-line" style="left:${playPct}%;"></div>
        </div>
      </div>
    `;

    wrap.querySelectorAll<HTMLButtonElement>('[data-clip]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        this.engine.execute('editor.clip.select', { clipId: el.dataset.clip }, 'ui');
      });
    });

    wrap.querySelectorAll<HTMLElement>('[data-lane]').forEach((lane) => {
      lane.addEventListener('click', (e) => {
        const rect = lane.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        this.engine.execute('editor.playback.seek', { time: Number((ratio * total).toFixed(1)) }, 'ui');
      });
    });
  }

  private renderRightPanel(state: StudioState) {
    const rightTab = state.workspace.rightTab;
    this.root.querySelectorAll<HTMLButtonElement>('.right-tabs [data-rtab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.rtab === rightTab);
    });

    const box = this.root.querySelector('#right-content')!;
    const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
    this.chatPanel.syncDomain(state.workspace.domain);

    if (rightTab !== 'chat' && this.chatMounted) {
      this.chatMounted = false;
      this.chatPanel.unmount();
    }
    if (rightTab !== 'workspace' && this.workspaceMounted) {
      this.workspaceMounted = false;
    }

    if (rightTab === 'inspector') {
      const clip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);
      box.innerHTML = `
        <div class="kv-group">
          <div class="section-heading">Domain Blueprint</div>
          <div class="kv-row"><span class="kv-key">Profile</span><span class="kv-val">${esc(bp.label)}</span></div>
          <div class="kv-row"><span class="kv-key">Device</span><span class="kv-val">${esc(state.camera.deviceName)}</span></div>
          <div class="kv-row"><span class="kv-key">Adapter</span><span class="kv-val">${esc(state.apiConfig.mode)}</span></div>
          <div class="kv-row"><span class="kv-key">Battery / Free</span><span class="kv-val">${state.camera.battery}% · ${state.camera.storageFreeGb}GB</span></div>
        </div>
        <div class="kv-group">
          <div class="section-heading">Capture Telemetry</div>
          <div class="kv-row"><span class="kv-key">Format</span><span class="kv-val">${state.camera.resolution} ${state.camera.fps}fps</span></div>
          <div class="kv-row"><span class="kv-key">Exposure</span><span class="kv-val">ISO ${state.camera.iso} · ${state.camera.ev.toFixed(1)} EV</span></div>
          <div class="kv-row"><span class="kv-key">White Balance</span><span class="kv-val">${state.camera.kelvin}K</span></div>
          <div class="kv-row"><span class="kv-key">Gimbal</span><span class="kv-val">${esc(state.camera.gimbal.mode)} (${state.camera.gimbal.pan}°, ${state.camera.gimbal.tilt}°)</span></div>
        </div>
        ${
          clip
            ? `
          <div class="kv-group">
            <div class="section-heading">Selected Clip</div>
            <div class="kv-row"><span class="kv-key">Asset</span><span class="kv-val">${esc(clip.name)}</span></div>
            <div class="kv-row"><span class="kv-key">Duration</span><span class="kv-val">${clip.duration}s · ${clip.speed}x</span></div>
            <div class="kv-row"><span class="kv-key">Preset</span><span class="kv-val">${esc(clip.filter)}</span></div>
            <div class="kv-row"><span class="kv-key">Volume</span><span class="kv-val">${clip.volume}%</span></div>
          </div>`
            : ''
        }
        ${
          state.exportJob.status === 'failed'
            ? `
          <div class="kv-group">
            <div class="section-heading" style="color:var(--danger);">Export Not Imported</div>
            <div class="kv-row"><span class="kv-key">Status</span><span class="kv-val">MODULE_NOT_IMPORTED</span></div>
            <div class="kv-row"><span class="kv-key">Slot</span><span class="kv-val">encoders/ffmpeg-webcodecs</span></div>
          </div>`
            : ''
        }
        <button type="button" id="btn-ins-blueprint" class="btn">Inspect Template Blueprint JSON</button>
      `;
      box.querySelector('#btn-ins-blueprint')?.addEventListener('click', () => {
        this.engine.execute('workspace.set_modal', { open: true, tab: 'blueprint' }, 'ui');
      });
    } else if (rightTab === 'trace') {
      const logs = this.engine.getLogs();
      box.innerHTML =
        logs.length === 0
          ? `<div class="section-sub">No capability signals dispatched yet. Interact with any control or send a ChatCLI command to inspect live pipeline traces.</div>`
          : logs
              .slice(0, 35)
              .map(
                (l) => `
              <div class="trace-entry">
                <div class="trace-head">
                  <span class="trace-cap">${esc(l.capabilityId)}</span>
                  <span class="${l.status === 'verified' ? 'trace-status-ok' : 'trace-status-fail'}">${esc(l.errorCode || l.status)}</span>
                </div>
                <div class="trace-meta">${esc(l.source)}${l.stage ? ` · stage=${esc(l.stage)}` : ''}${l.moduleSlot ? ` · ${esc(l.moduleSlot)}` : ''} · ${l.durationMs}ms · ${new Date(l.timestamp).toLocaleTimeString()}</div>
                ${l.error ? `<div class="trace-meta" style="color:var(--danger);margin-top:3px;">${esc(l.error)}</div>` : ''}
                ${
                  Object.keys(l.input || {}).length > 0
                    ? `<pre class="trace-json">${esc(JSON.stringify(l.input))}</pre>`
                    : ''
                }
              </div>
            `
              )
              .join('');
    } else if (rightTab === 'workspace') {
      if (!this.workspaceMounted) {
        this.workspacePanel.mount(box as HTMLElement);
        this.workspaceMounted = true;
      }
      return;
    } else {
      // Mount persistent adaptive ChatCLIPanel once so streaming/replay never resets on slider ticks
      if (!this.chatMounted) {
        this.chatPanel.mount(box as HTMLElement);
        this.chatMounted = true;
      }
      return;
    }
  }

  private renderModal() {
    const ws = this.engine.getState().workspace;
    const modal = this.root.querySelector('#cap-modal')!;
    modal.classList.toggle('hidden', !ws.modalOpen);
    if (!ws.modalOpen) return;

    this.root.querySelectorAll<HTMLButtonElement>('#modal-tabs [data-mtab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mtab === ws.modalTab);
    });

    const caps = this.engine.getCapabilities();
    const executedCount = caps.filter((c) => c.executed).length;
    const failedCount = caps.filter((c) => c.failed).length;
    this.root.querySelector('#modal-stats')!.textContent =
      `${caps.length} total · ${executedCount} run · ${failedCount} failed`;

    const body = this.root.querySelector('#modal-body')!;
    if (ws.modalTab === 'registry') {
      const groups = ['all', ...Array.from(new Set(caps.map((c) => c.group)))];
      const q = this.capSearch.trim().toLowerCase();
      const filtered = caps.filter((c) => {
        const matchGroup = this.capGroupFilter === 'all' || c.group === this.capGroupFilter;
        const matchQuery =
          !q || c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q);
        return matchGroup && matchQuery;
      });

      body.innerHTML = `
        <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
          <input id="inp-cap-search" class="input" style="flex:1;min-width:180px;" type="search" placeholder="Search capabilities..." value="${esc(this.capSearch)}" />
          <select id="sel-cap-group" class="select select-inline">
            ${groups.map((g) => `<option value="${esc(g)}" ${g === this.capGroupFilter ? 'selected' : ''}>${esc(g)}</option>`).join('')}
          </select>
        </div>
        <div>
          ${filtered
            .map(
              (c) => `
            <div class="cap-row">
              <div class="cap-main">
                <div class="cap-id">${esc(c.id)}</div>
                <div class="cap-desc">${esc(c.name)} · ${esc(c.group)} · ${esc(c.context)} · runs ${c.executionCount}</div>
              </div>
              <div class="cap-actions">
                <span class="mono" style="font-size:11px;color:${c.verified ? 'var(--success)' : c.failed ? 'var(--danger)' : 'var(--muted)'};">${c.verificationStatus}</span>
                <button type="button" class="btn btn-sm" data-copy-cmd="/${esc(c.id)}">Copy CLI</button>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      `;

      body.querySelector<HTMLInputElement>('#inp-cap-search')?.addEventListener('input', (e) => {
        this.capSearch = (e.target as HTMLInputElement).value;
        this.renderModal();
        const inp = body.querySelector<HTMLInputElement>('#inp-cap-search');
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      });
      body.querySelector<HTMLSelectElement>('#sel-cap-group')?.addEventListener('change', (e) => {
        this.capGroupFilter = (e.target as HTMLSelectElement).value;
        this.renderModal();
      });
      body.querySelectorAll<HTMLButtonElement>('[data-copy-cmd]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const cmd = btn.dataset.copyCmd || '';
          try {
            await navigator.clipboard.writeText(cmd);
            this.showToast(`Copied ${cmd} — run it via ChatCLI`);
          } catch {
            this.showToast(cmd);
          }
        });
      });
    } else if (ws.modalTab === 'blueprint') {
      const json = this.engine.exportBlueprintJson();
      body.innerHTML = `
        <div class="list-item-row" style="margin-bottom:10px;">
          <span class="section-sub">Clone-ready JSON schema defining all capabilities for this domain.</span>
          <button type="button" id="btn-copy-bp" class="btn btn-primary btn-sm">Copy JSON</button>
        </div>
        <pre class="code-preview">${esc(json)}</pre>
      `;
      body.querySelector('#btn-copy-bp')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(json);
          this.showToast('Blueprint JSON copied');
        } catch {
          this.showToast('Clipboard unavailable');
        }
      });
    } else {
      const cfg = this.engine.getState().apiConfig;
      body.innerHTML = `
        <div class="section-sub" style="margin-bottom:12px;">
          Configure endpoint settings for a real REST adapter. Remote mode reports NOT_CONNECTED until adapters/remote-rest is imported.
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;max-width:520px;">
          <label class="slider-field">
            <span class="slider-label">Execution Mode</span>
            <select id="sel-api-mode" class="select">
              <option value="local" ${cfg.mode === 'local' ? 'selected' : ''}>In-App Runtime (Browser State)</option>
              <option value="remote" ${cfg.mode === 'remote' ? 'selected' : ''}>Remote REST Adapter (Not Imported Yet)</option>
            </select>
          </label>
          <label class="slider-field">
            <span class="slider-label">Endpoint Base URL</span>
            <input id="inp-api-url" class="input mono" type="text" value="${esc(cfg.baseUrl)}" />
          </label>
          <label class="slider-field">
            <span class="slider-label">Auth Header Name</span>
            <input id="inp-api-header" class="input mono" type="text" value="${esc(cfg.apiKeyHeader)}" />
          </label>
          <div style="display:flex;gap:8px;margin-top:4px;">
            <button type="button" id="btn-save-api" class="btn btn-primary">Save Configuration</button>
            <button type="button" id="btn-reset-ws" class="btn btn-danger-ghost">Reset Workspace</button>
          </div>
        </div>
      `;
      body.querySelector('#btn-save-api')?.addEventListener('click', () => {
        const mode = body.querySelector<HTMLSelectElement>('#sel-api-mode')!.value;
        const baseUrl = body.querySelector<HTMLInputElement>('#inp-api-url')!.value;
        const apiKeyHeader = body.querySelector<HTMLInputElement>('#inp-api-header')!.value;
        const out = this.engine.execute('workspace.configure_api', { mode, baseUrl, apiKeyHeader }, 'ui');
        this.showToast(out.ok ? 'Adapter settings saved' : `${out.errorCode}: ${out.moduleSlot}`);
      });
      body.querySelector('#btn-reset-ws')?.addEventListener('click', () => {
        this.engine.execute('project.reset', {}, 'ui');
        this.showToast('Workspace reset to initial state');
      });
    }
  }
}
