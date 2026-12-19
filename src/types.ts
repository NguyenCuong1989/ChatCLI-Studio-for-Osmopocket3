export type DomainId = 'media' | 'healthcare' | 'finance' | 'education';

export type LeftTabId = 'media' | 'edit' | 'effects' | 'audio' | 'text' | 'color';
export type ViewportMode = 'camera' | 'editing' | 'livestream';
export type PreviewSurface = '3d-rig' | 'live-feed' | 'split';
export type RightTabId = 'inspector' | 'trace' | 'chat' | 'workspace';
export type CameraMode = 'photo' | 'video';
export type GimbalMode = 'Follow' | 'Tilt Locked' | 'FPV';
export type SignalSource = 'ui' | 'agent' | 'keyboard' | 'api';
export type ThemeMode = 'dark' | 'light';

export interface ColorGrading {
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
  tint: number;
  highlights: number;
  shadows: number;
}

export interface LiveImageSettings {
  glamourEnabled: boolean;
  smooth: number;
  brighten: number;
  slim: number;
  eyes: number;
  darkCircles: number;
  sharpness: number;
  noiseReduction: number;
  lut: string;
}

export interface GimbalState {
  mode: GimbalMode;
  pan: number;
  tilt: number;
}

export interface CameraState {
  connected: boolean;
  deviceName: string;
  battery: number;
  storageFreeGb: number;
  mode: CameraMode;
  shootingMode: 'Normal' | 'Slow Motion' | 'Timelapse' | 'Hyperlapse';
  recording: boolean;
  recordingSeconds: number;
  livestreaming: boolean;
  resolution: '1080p' | '2.7K' | '4K';
  fps: 24 | 30 | 60 | 120;
  zoom: number;
  exposureMode: 'auto' | 'manual';
  iso: number;
  shutter: string;
  ev: number;
  wbMode: 'auto' | 'manual';
  kelvin: number;
  focusMode: 'AFC' | 'AFS' | 'MF';
  gimbal: GimbalState;
  liveImage: LiveImageSettings;
}

export interface MediaAsset {
  id: string;
  name: string;
  type: 'video' | 'audio' | 'image';
  duration: number;
  resolution: string;
  source: string;
  tag?: string;
}

export interface TimelineClip {
  id: string;
  mediaId: string;
  name: string;
  track: 'video' | 'audio';
  start: number;
  duration: number;
  trimStart: number;
  trimEnd: number;
  speed: number;
  volume: number;
  filter: string;
  color: ColorGrading | null;
}

export interface TextOverlay {
  id: string;
  content: string;
  start: number;
  duration: number;
  style: string;
}

export interface TimelineState {
  playhead: number;
  playing: boolean;
  selectedClipId: string | null;
  clips: TimelineClip[];
  texts: TextOverlay[];
}

export interface ExportJob {
  id: string | null;
  status: 'idle' | 'running' | 'completed' | 'failed';
  progress: number;
  resolution: string;
  fps: number;
  format: string;
  bitrate: string;
  outputPath: string | null;
  completedAt: string | null;
}

export interface ChatMessage {
  id: string;
  role: 'system' | 'user' | 'assistant';
  text: string;
  timestamp: string;
  toolCall?: {
    capabilityId: string;
    input: Record<string, unknown>;
    ok: boolean;
  };
}

export interface ApiClientConfig {
  mode: 'local' | 'remote';
  baseUrl: string;
  apiKeyHeader: string;
  timeoutMs: number;
}

export type ModalTabId = 'registry' | 'blueprint' | 'adapter';

export interface WorkspaceState {
  domain: DomainId;
  activeTab: LeftTabId;
  rightTab: RightTabId;
  modalOpen: boolean;
  modalTab: ModalTabId;
  viewportMode: ViewportMode;
  previewSurface: PreviewSurface;
  inspectorContext: 'camera' | 'clip' | 'export' | 'capability';
  showGrid: boolean;
  showFocusBox: boolean;
  controlsCollapsed: boolean;
  theme: ThemeMode;
}

export interface ProjectState {
  id: string;
  name: string;
  savedAt: string;
  dirty: boolean;
}

export interface StudioState {
  project: ProjectState;
  workspace: WorkspaceState;
  camera: CameraState;
  mediaLibrary: MediaAsset[];
  timeline: TimelineState;
  exportJob: ExportJob;
  chat: ChatMessage[];
  apiConfig: ApiClientConfig;
}

export interface TraceEntry {
  id: string;
  timestamp: string;
  capabilityId: string;
  source: SignalSource;
  input: Record<string, unknown>;
  output?: unknown;
  error?: string;
  errorCode?: string;
  stage?: string;
  moduleSlot?: string;
  status: 'verified' | 'failed';
  durationMs: number;
}

export interface CapabilityDefinition {
  id: string;
  name: string;
  group: string;
  context: 'system' | 'live' | 'post';
  description: string;
  inputSchema: Record<string, string>;
  outputSchema: Record<string, string>;
  hardwareSupported: boolean;
  handler: (input: Record<string, unknown>) => unknown;
}

export interface CapabilityMeta {
  id: string;
  name: string;
  group: string;
  context: 'system' | 'live' | 'post';
  description: string;
  inputSchema: Record<string, string>;
  outputSchema: Record<string, string>;
  hardwareSupported: boolean;
  uiAvailable: boolean;
  apiAvailable: boolean;
  handlerImplemented: boolean;
  executed: boolean;
  verified: boolean;
  failed: boolean;
  executionCount: number;
  lastExecutedAt: string | null;
  lastResult: unknown;
  lastError: string | null;
  verificationStatus: 'ready' | 'verified' | 'failed';
}

export interface CapabilityOutcome {
  ok: boolean;
  capabilityId: string;
  result?: unknown;
  error?: string;
  errorCode?: string;
  stage?: string;
  moduleSlot?: string;
  state: StudioState;
  trace: TraceEntry;
}

export interface DomainBlueprint {
  id: DomainId;
  label: string;
  shortLabel: string;
  subtitle: string;
  projectName: string;
  deviceName: string;
  accentHex: string;
  accentSoft: string;
  viewportModes: Record<ViewportMode, string>;
  tabs: Record<LeftTabId, string>;
  tracks: { primary: string; overlay: string; secondary: string };
  filters: string[];
  quickCommands: { label: string; command: string }[];
  controlLabels: {
    groupA: string;
    groupB: string;
    primaryAction: string;
    primaryActionActive: string;
    secondaryAction: string;
  };
  sampleMedia: MediaAsset[];
  sampleTexts: TextOverlay[];
}
