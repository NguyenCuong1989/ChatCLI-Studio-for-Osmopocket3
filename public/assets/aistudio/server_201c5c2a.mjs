import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = process.env.PORT ? Number(process.env.PORT) : 4173;

// ============================================================================
// 1. UNIFIED SYSTEM STATE (Single Source of Truth)
// ============================================================================
export function createInitialState() {
  return {
    project: {
      id: 'proj_pocket3_001',
      name: 'Pocket 3 Studio — Saigon Vlog',
      savedAt: new Date().toISOString(),
      dirty: false
    },
    workspace: {
      activeTab: 'media', // media | edit | effects | audio | text | color
      viewportMode: 'camera', // camera | editing | livestream
      inspectorContext: 'camera', // camera | clip | export | capability
      showGrid: true,
      showFocusBox: true,
      chatOpen: true
    },
    camera: {
      connected: true,
      deviceName: 'DJI Osmo Pocket 3',
      battery: 87,
      storageFreeGb: 112.4,
      mode: 'video', // photo | video
      shootingMode: 'Normal', // Normal | Slow Motion | Timelapse | Hyperlapse
      recording: false,
      recordingSeconds: 0,
      livestreaming: false,
      resolution: '4K', // 1080p | 2.7K | 4K
      fps: 60, // 24 | 30 | 60 | 120
      zoom: 1.0, // 1.0 - 4.0
      exposureMode: 'auto', // auto | manual
      iso: 400,
      shutter: '1/120',
      ev: 0.0,
      wbMode: 'auto', // auto | manual
      kelvin: 5600,
      focusMode: 'AFC', // AFC | AFS | MF
      gimbal: {
        mode: 'Follow', // Follow | Tilt Locked | FPV
        pan: 0,
        tilt: 0
      },
      liveImage: {
        glamourEnabled: true,
        smooth: 35,
        brighten: 20,
        slim: 10,
        eyes: 15,
        darkCircles: 25,
        sharpness: 10,
        noiseReduction: 20,
        lut: 'None'
      }
    },
    mediaLibrary: [
      {
        id: 'med_01',
        name: 'DJI_0012_Saigon_Morning.mp4',
        type: 'video',
        duration: 18.5,
        resolution: '4K 60fps',
        source: 'Recorded Footage'
      },
      {
        id: 'med_02',
        name: 'DJI_0013_Coffee_Broll.mp4',
        type: 'video',
        duration: 12.0,
        resolution: '4K 60fps',
        source: 'Recorded Footage'
      },
      {
        id: 'med_03',
        name: 'LoFi_Chill_Beat.mp3',
        type: 'audio',
        duration: 45.0,
        resolution: '48kHz Stereo',
        source: 'Music'
      },
      {
        id: 'med_04',
        name: 'Thumbnail_Frame_01.png',
        type: 'image',
        duration: 5.0,
        resolution: '3840x2160',
        source: 'Snapshot'
      }
    ],
    timeline: {
      playhead: 0,
      selectedClipId: 'clip_01',
      clips: [
        {
          id: 'clip_01',
          mediaId: 'med_01',
          name: 'DJI_0012_Saigon_Morning.mp4',
          track: 'video',
          start: 0,
          duration: 14.0,
          trimStart: 0,
          trimEnd: 14.0,
          speed: 1.0,
          volume: 100,
          filter: 'None',
          color: { exposure: 0, contrast: 5, saturation: 10, temperature: 0, tint: 0, highlights: 0, shadows: 0 }
        },
        {
          id: 'clip_02',
          mediaId: 'med_02',
          name: 'DJI_0013_Coffee_Broll.mp4',
          track: 'video',
          start: 14.0,
          duration: 10.0,
          trimStart: 0,
          trimEnd: 10.0,
          speed: 1.0,
          volume: 80,
          filter: 'Warm Cinematic',
          color: { exposure: 5, contrast: 12, saturation: 8, temperature: 10, tint: 0, highlights: -5, shadows: 5 }
        },
        {
          id: 'clip_03',
          mediaId: 'med_03',
          name: 'LoFi_Chill_Beat.mp3',
          track: 'audio',
          start: 0,
          duration: 24.0,
          trimStart: 0,
          trimEnd: 24.0,
          speed: 1.0,
          volume: 45,
          filter: 'None',
          color: null
        }
      ],
      texts: [
        {
          id: 'txt_01',
          content: 'Saigon Morning · Osmo Pocket 3',
          start: 1.0,
          duration: 5.0,
          style: 'Minimalist Sans'
        }
      ]
    },
    exportJob: {
      id: null,
      status: 'idle', // idle | running | completed | failed
      progress: 0,
      resolution: '4K',
      fps: 60,
      format: 'MP4',
      bitrate: '50 Mbps',
      outputPath: null
    },
    chat: [
      {
        id: 'msg_init',
        role: 'system',
        text: 'Pocket 3 Studio Capability Surface ready. Every UI control maps directly to a registered API capability.',
        timestamp: new Date().toISOString()
      }
    ]
  };
}

let systemState = createInitialState();
let eventTrace = [];

function recordTrace(entry) {
  eventTrace.unshift(entry);
  if (eventTrace.length > 200) eventTrace.length = 200;
}

// ============================================================================
// 2. CAPABILITY REGISTRY (UI-First, API-Ready, Agent-Ready)
// ============================================================================
function buildCapabilities() {
  return [
    // --- SYSTEM SAFETY ---
    {
      id: 'system.stop',
      name: 'Emergency Stop All Motion',
      group: 'system',
      context: 'system',
      inputSchema: {},
      outputSchema: { stopped: 'boolean', recording: 'boolean', livestreaming: 'boolean' },
      hardwareSupported: true,
      handler: () => {
        systemState.camera.recording = false;
        systemState.camera.livestreaming = false;
        systemState.camera.gimbal.pan = 0;
        systemState.camera.gimbal.tilt = 0;
        return { stopped: true, recording: false, livestreaming: false };
      }
    },

    // --- WORKSPACE ---
    {
      id: 'workspace.switch_tab',
      name: 'Switch Toolbar Tab',
      group: 'workspace',
      context: 'system',
      inputSchema: { tab: 'media | edit | effects | audio | text | color' },
      outputSchema: { activeTab: 'string' },
      hardwareSupported: false,
      handler: (input) => {
        const valid = ['media', 'edit', 'effects', 'audio', 'text', 'color'];
        if (!valid.includes(input.tab)) throw new Error(`Invalid tab: ${input.tab}`);
        systemState.workspace.activeTab = input.tab;
        return { activeTab: systemState.workspace.activeTab };
      }
    },
    {
      id: 'workspace.switch_viewport',
      name: 'Switch Viewport Mode',
      group: 'workspace',
      context: 'system',
      inputSchema: { mode: 'camera | editing | livestream' },
      outputSchema: { viewportMode: 'string', inspectorContext: 'string' },
      hardwareSupported: false,
      handler: (input) => {
        const valid = ['camera', 'editing', 'livestream'];
        if (!valid.includes(input.mode)) throw new Error(`Invalid viewport mode: ${input.mode}`);
        systemState.workspace.viewportMode = input.mode;
        systemState.camera.livestreaming = input.mode === 'livestream';
        systemState.workspace.inspectorContext = input.mode === 'editing' ? 'clip' : 'camera';
        return {
          viewportMode: systemState.workspace.viewportMode,
          inspectorContext: systemState.workspace.inspectorContext
        };
      }
    },
    {
      id: 'workspace.toggle_grid',
      name: 'Toggle Viewport Grid',
      group: 'workspace',
      context: 'system',
      inputSchema: { showGrid: 'boolean' },
      outputSchema: { showGrid: 'boolean' },
      hardwareSupported: false,
      handler: (input) => {
        systemState.workspace.showGrid = typeof input.showGrid === 'boolean' ? input.showGrid : !systemState.workspace.showGrid;
        return { showGrid: systemState.workspace.showGrid };
      }
    },

    // --- CAMERA OPERATION ---
    {
      id: 'camera.connect',
      name: 'Connect / Disconnect Camera',
      group: 'camera',
      context: 'live',
      inputSchema: { connected: 'boolean' },
      outputSchema: { connected: 'boolean', deviceName: 'string' },
      hardwareSupported: true,
      handler: (input) => {
        systemState.camera.connected = typeof input.connected === 'boolean' ? input.connected : !systemState.camera.connected;
        if (!systemState.camera.connected) {
          systemState.camera.recording = false;
          systemState.camera.livestreaming = false;
        }
        return { connected: systemState.camera.connected, deviceName: systemState.camera.deviceName };
      }
    },
    {
      id: 'camera.set_mode',
      name: 'Set Photo / Video Mode',
      group: 'camera',
      context: 'live',
      inputSchema: { mode: 'photo | video' },
      outputSchema: { mode: 'string' },
      hardwareSupported: true,
      handler: (input) => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        if (!['photo', 'video'].includes(input.mode)) throw new Error('Mode must be photo or video');
        systemState.camera.mode = input.mode;
        return { mode: systemState.camera.mode };
      }
    },
    {
      id: 'camera.record.start',
      name: 'Start Recording',
      group: 'camera',
      context: 'live',
      inputSchema: {},
      outputSchema: { recording: 'boolean', status: 'string' },
      hardwareSupported: true,
      handler: () => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        systemState.camera.mode = 'video';
        systemState.camera.recording = true;
        systemState.camera.recordingSeconds = 0;
        return { recording: true, status: 'Recording started' };
      }
    },
    {
      id: 'camera.record.stop',
      name: 'Stop Recording & Save Footage',
      group: 'camera',
      context: 'live',
      inputSchema: {},
      outputSchema: { recording: 'boolean', newMediaId: 'string' },
      hardwareSupported: true,
      handler: () => {
        if (!systemState.camera.recording) return { recording: false, newMediaId: null };
        systemState.camera.recording = false;
        const id = `med_${Date.now().toString().slice(-4)}`;
        const newMedia = {
          id,
          name: `DJI_${Date.now().toString().slice(-4)}_Capture.mp4`,
          type: 'video',
          duration: Math.max(4, systemState.camera.recordingSeconds || 8),
          resolution: `${systemState.camera.resolution} ${systemState.camera.fps}fps`,
          source: 'Recorded Footage'
        };
        systemState.mediaLibrary.unshift(newMedia);
        return { recording: false, newMediaId: id, media: newMedia };
      }
    },
    {
      id: 'camera.snapshot',
      name: 'Take Snapshot',
      group: 'camera',
      context: 'live',
      inputSchema: {},
      outputSchema: { snapshotId: 'string' },
      hardwareSupported: true,
      handler: () => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        const id = `snap_${Date.now().toString().slice(-4)}`;
        systemState.mediaLibrary.unshift({
          id,
          name: `DJI_Snapshot_${id}.png`,
          type: 'image',
          duration: 5.0,
          resolution: systemState.camera.resolution,
          source: 'Snapshot'
        });
        return { snapshotId: id };
      }
    },
    {
      id: 'camera.set_resolution_fps',
      name: 'Set Resolution & Frame Rate',
      group: 'camera',
      context: 'live',
      inputSchema: { resolution: '1080p | 2.7K | 4K', fps: 'number' },
      outputSchema: { resolution: 'string', fps: 'number' },
      hardwareSupported: true,
      handler: (input) => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        if (input.resolution) systemState.camera.resolution = input.resolution;
        if (input.fps) systemState.camera.fps = Number(input.fps);
        return { resolution: systemState.camera.resolution, fps: systemState.camera.fps };
      }
    },
    {
      id: 'camera.set_zoom',
      name: 'Set Digital/Optical Zoom',
      group: 'camera',
      context: 'live',
      inputSchema: { zoom: 'number (1.0 - 4.0)' },
      outputSchema: { zoom: 'number' },
      hardwareSupported: true,
      handler: (input) => {
        const z = Math.min(4.0, Math.max(1.0, Number(input.zoom ?? 1.0)));
        systemState.camera.zoom = Number(z.toFixed(1));
        return { zoom: systemState.camera.zoom };
      }
    },
    {
      id: 'camera.gimbal.recenter',
      name: 'Recenter Gimbal',
      group: 'camera',
      context: 'live',
      inputSchema: {},
      outputSchema: { pan: 'number', tilt: 'number', status: 'string' },
      hardwareSupported: true,
      handler: () => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        systemState.camera.gimbal.pan = 0;
        systemState.camera.gimbal.tilt = 0;
        return { pan: 0, tilt: 0, status: 'Gimbal recentered' };
      }
    },
    {
      id: 'camera.gimbal.mode',
      name: 'Set Gimbal Mode',
      group: 'camera',
      context: 'live',
      inputSchema: { mode: 'Follow | Tilt Locked | FPV' },
      outputSchema: { mode: 'string' },
      hardwareSupported: true,
      handler: (input) => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        systemState.camera.gimbal.mode = input.mode;
        return { mode: systemState.camera.gimbal.mode };
      }
    },
    {
      id: 'camera.gimbal.joystick',
      name: 'Move Gimbal Joystick',
      group: 'camera',
      context: 'live',
      inputSchema: { panDelta: 'number', tiltDelta: 'number' },
      outputSchema: { pan: 'number', tilt: 'number' },
      hardwareSupported: true,
      handler: (input) => {
        if (!systemState.camera.connected) throw new Error('Camera is disconnected');
        systemState.camera.gimbal.pan = Math.max(-45, Math.min(45, systemState.camera.gimbal.pan + Number(input.panDelta || 0)));
        systemState.camera.gimbal.tilt = Math.max(-30, Math.min(30, systemState.camera.gimbal.tilt + Number(input.tiltDelta || 0)));
        return { pan: systemState.camera.gimbal.pan, tilt: systemState.camera.gimbal.tilt };
      }
    },

    // --- EXPOSURE ---
    {
      id: 'camera.set_iso',
      name: 'Set Camera ISO',
      group: 'exposure',
      context: 'live',
      inputSchema: { iso: 'number', exposureMode: 'auto | manual' },
      outputSchema: { iso: 'number', exposureMode: 'string' },
      hardwareSupported: true,
      handler: (input) => {
        if (input.exposureMode) systemState.camera.exposureMode = input.exposureMode;
        if (input.iso !== undefined) systemState.camera.iso = Number(input.iso);
        return { iso: systemState.camera.iso, exposureMode: systemState.camera.exposureMode };
      }
    },
    {
      id: 'camera.set_ev',
      name: 'Set Exposure Value (EV)',
      group: 'exposure',
      context: 'live',
      inputSchema: { ev: 'number (-2.0 to +2.0)' },
      outputSchema: { ev: 'number' },
      hardwareSupported: true,
      handler: (input) => {
        systemState.camera.ev = Math.max(-2.0, Math.min(2.0, Number(input.ev ?? 0)));
        return { ev: systemState.camera.ev };
      }
    },
    {
      id: 'camera.set_wb',
      name: 'Set White Balance',
      group: 'exposure',
      context: 'live',
      inputSchema: { wbMode: 'auto | manual', kelvin: 'number' },
      outputSchema: { wbMode: 'string', kelvin: 'number' },
      hardwareSupported: true,
      handler: (input) => {
        if (input.wbMode) systemState.camera.wbMode = input.wbMode;
        if (input.kelvin) systemState.camera.kelvin = Number(input.kelvin);
        return { wbMode: systemState.camera.wbMode, kelvin: systemState.camera.kelvin };
      }
    },

    // --- LIVE IMAGE ADJUSTMENT ---
    {
      id: 'camera.live.beauty',
      name: 'Adjust Live Glamour / Beauty',
      group: 'live_image',
      context: 'live',
      inputSchema: { smooth: 'number', brighten: 'number', slim: 'number', eyes: 'number', darkCircles: 'number' },
      outputSchema: { liveImage: 'object' },
      hardwareSupported: true,
      handler: (input) => {
        Object.assign(systemState.camera.liveImage, input);
        return { liveImage: systemState.camera.liveImage };
      }
    },

    // --- POST-PRODUCTION: MEDIA & EDIT ---
    {
      id: 'editor.media.import',
      name: 'Import Media to Timeline',
      group: 'media',
      context: 'post',
      inputSchema: { mediaId: 'string' },
      outputSchema: { clip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const media = systemState.mediaLibrary.find((m) => m.id === input.mediaId);
        if (!media) throw new Error(`Media not found: ${input.mediaId}`);
        const track = media.type === 'audio' ? 'audio' : 'video';
        const lastEnd = systemState.timeline.clips
          .filter((c) => c.track === track)
          .reduce((max, c) => Math.max(max, c.start + c.duration), 0);
        const newClip = {
          id: `clip_${Date.now().toString().slice(-4)}`,
          mediaId: media.id,
          name: media.name,
          track,
          start: lastEnd,
          duration: media.duration,
          trimStart: 0,
          trimEnd: media.duration,
          speed: 1.0,
          volume: 100,
          filter: 'None',
          color: track === 'video' ? { exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0 } : null
        };
        systemState.timeline.clips.push(newClip);
        systemState.timeline.selectedClipId = newClip.id;
        systemState.workspace.viewportMode = 'editing';
        systemState.workspace.inspectorContext = 'clip';
        return { clip: newClip };
      }
    },
    {
      id: 'editor.clip.select',
      name: 'Select Timeline Clip',
      group: 'edit',
      context: 'post',
      inputSchema: { clipId: 'string' },
      outputSchema: { selectedClipId: 'string', inspectorContext: 'string' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === input.clipId);
        if (!clip) throw new Error(`Clip not found: ${input.clipId}`);
        systemState.timeline.selectedClipId = clip.id;
        systemState.workspace.inspectorContext = 'clip';
        systemState.workspace.viewportMode = 'editing';
        return { selectedClipId: clip.id, inspectorContext: 'clip' };
      }
    },
    {
      id: 'editor.clip.trim',
      name: 'Trim Selected Clip',
      group: 'edit',
      context: 'post',
      inputSchema: { clipId: 'string', duration: 'number' },
      outputSchema: { clip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (!clip) throw new Error('No clip selected');
        clip.duration = Math.max(1, Number(input.duration));
        clip.trimEnd = clip.trimStart + clip.duration;
        return { clip };
      }
    },
    {
      id: 'editor.clip.split',
      name: 'Split Selected Clip',
      group: 'edit',
      context: 'post',
      inputSchema: { clipId: 'string' },
      outputSchema: { leftClip: 'object', rightClip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const idx = systemState.timeline.clips.findIndex((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (idx === -1) throw new Error('No clip selected');
        const orig = systemState.timeline.clips[idx];
        if (orig.duration < 2) throw new Error('Clip too short to split');
        const half = Number((orig.duration / 2).toFixed(1));
        const rightClip = {
          ...JSON.parse(JSON.stringify(orig)),
          id: `clip_${Date.now().toString().slice(-4)}`,
          start: orig.start + half,
          duration: orig.duration - half,
          trimStart: orig.trimStart + half
        };
        orig.duration = half;
        orig.trimEnd = orig.trimStart + half;
        systemState.timeline.clips.splice(idx + 1, 0, rightClip);
        return { leftClip: orig, rightClip };
      }
    },
    {
      id: 'editor.clip.speed',
      name: 'Set Clip Speed',
      group: 'edit',
      context: 'post',
      inputSchema: { clipId: 'string', speed: 'number' },
      outputSchema: { clip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (!clip) throw new Error('No clip selected');
        clip.speed = Math.max(0.25, Math.min(4.0, Number(input.speed ?? 1.0)));
        return { clip };
      }
    },
    {
      id: 'editor.clip.delete',
      name: 'Delete Selected Clip',
      group: 'edit',
      context: 'post',
      inputSchema: { clipId: 'string' },
      outputSchema: { deletedId: 'string' },
      hardwareSupported: false,
      handler: (input) => {
        const targetId = input.clipId || systemState.timeline.selectedClipId;
        systemState.timeline.clips = systemState.timeline.clips.filter((c) => c.id !== targetId);
        systemState.timeline.selectedClipId = systemState.timeline.clips[0]?.id || null;
        return { deletedId: targetId };
      }
    },

    // --- EFFECTS / AUDIO / TEXT / COLOR ---
    {
      id: 'editor.effect.apply',
      name: 'Apply Filter / Effect to Clip',
      group: 'effects',
      context: 'post',
      inputSchema: { clipId: 'string', filter: 'string' },
      outputSchema: { clip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (!clip) throw new Error('No clip selected');
        clip.filter = input.filter || 'None';
        return { clip };
      }
    },
    {
      id: 'editor.audio.adjust',
      name: 'Adjust Clip Volume',
      group: 'audio',
      context: 'post',
      inputSchema: { clipId: 'string', volume: 'number (0 - 200)' },
      outputSchema: { clip: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (!clip) throw new Error('No clip selected');
        clip.volume = Math.max(0, Math.min(200, Number(input.volume ?? 100)));
        return { clip };
      }
    },
    {
      id: 'editor.text.add',
      name: 'Add Text / Caption Overlay',
      group: 'text',
      context: 'post',
      inputSchema: { content: 'string', style: 'string' },
      outputSchema: { text: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const newText = {
          id: `txt_${Date.now().toString().slice(-4)}`,
          content: input.content || 'New Caption',
          start: systemState.timeline.playhead,
          duration: 4.0,
          style: input.style || 'Minimalist Sans'
        };
        systemState.timeline.texts.push(newText);
        systemState.workspace.viewportMode = 'editing';
        return { text: newText };
      }
    },
    {
      id: 'editor.color.grade',
      name: 'Color Grade Selected Clip',
      group: 'color',
      context: 'post',
      inputSchema: { clipId: 'string', exposure: 'number', contrast: 'number', saturation: 'number', temperature: 'number' },
      outputSchema: { color: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const clip = systemState.timeline.clips.find((c) => c.id === (input.clipId || systemState.timeline.selectedClipId));
        if (!clip || !clip.color) throw new Error('No video clip selected for color grading');
        const { clipId, ...updates } = input;
        Object.assign(clip.color, updates);
        return { color: clip.color };
      }
    },

    // --- EXPORT ---
    {
      id: 'editor.export',
      name: 'Export Project Video',
      group: 'export',
      context: 'post',
      inputSchema: { resolution: 'string', fps: 'number', format: 'string', bitrate: 'string' },
      outputSchema: { exportJob: 'object' },
      hardwareSupported: false,
      handler: (input) => {
        const jobId = `exp_${Date.now().toString().slice(-5)}`;
        systemState.exportJob = {
          id: jobId,
          status: 'completed',
          progress: 100,
          resolution: input.resolution || systemState.exportJob.resolution,
          fps: Number(input.fps || systemState.exportJob.fps),
          format: input.format || systemState.exportJob.format,
          bitrate: input.bitrate || systemState.exportJob.bitrate,
          outputPath: `exports/${systemState.project.id}_${jobId}.${(input.format || 'mp4').toLowerCase()}`
        };
        return { exportJob: systemState.exportJob };
      }
    },

    // --- CHAT (Deterministic Tool-Call / Intent Router) ---
    {
      id: 'chat.send',
      name: 'Send Message / Intent to Creator Assistant',
      group: 'chat',
      context: 'system',
      inputSchema: { message: 'string' },
      outputSchema: { reply: 'object', toolCall: 'object | null' },
      hardwareSupported: false,
      handler: (input) => {
        const text = String(input.message || '').trim();
        if (!text) throw new Error('Message cannot be empty');
        const userMsg = {
          id: `msg_${Date.now()}`,
          role: 'user',
          text,
          timestamp: new Date().toISOString()
        };
        systemState.chat.push(userMsg);

        // Route structured slash command or natural intent to Capability Registry
        let toolCall = null;
        const lower = text.toLowerCase();
        if (text.startsWith('/')) {
          const [cmd, ...args] = text.slice(1).split(/\s+/);
          const parsedInput = {};
          for (const pair of args) {
            const [k, v] = pair.split('=');
            if (k && v !== undefined) {
              parsedInput[k] = isNaN(Number(v)) ? v : Number(v);
            }
          }
          toolCall = { capabilityId: cmd, input: parsedInput };
        } else if (lower === 'dừng' || lower === 'stop') {
          toolCall = { capabilityId: 'system.stop', input: {} };
        } else if (lower.includes('dừng quay')) {
          toolCall = { capabilityId: 'camera.record.stop', input: {} };
        } else if (lower === 'quay' || lower.includes('bắt đầu quay')) {
          toolCall = { capabilityId: 'camera.record.start', input: {} };
        } else if (lower.includes('chụp')) {
          toolCall = { capabilityId: 'camera.snapshot', input: {} };
        } else if (lower.includes('về giữa') || lower.includes('recenter')) {
          toolCall = { capabilityId: 'camera.gimbal.recenter', input: {} };
        } else if (lower.startsWith('zoom ')) {
          const z = parseFloat(lower.replace('zoom ', ''));
          if (!isNaN(z)) toolCall = { capabilityId: 'camera.set_zoom', input: { zoom: z } };
        }

        let replyText;
        if (toolCall) {
          const outcome = executeCapability(toolCall.capabilityId, toolCall.input, 'agent');
          replyText = outcome.ok
            ? `✓ Executed ${toolCall.capabilityId} → ${JSON.stringify(outcome.result)}`
            : `✗ Failed ${toolCall.capabilityId}: ${outcome.error}`;
        } else {
          replyText = `No matching tool call for "${text}". Try: quay, dừng quay, chụp, zoom 2, về giữa, dừng, or /camera.set_iso iso=800`;
        }

        const reply = {
          id: `msg_${Date.now() + 1}`,
          role: 'assistant',
          text: replyText,
          timestamp: new Date().toISOString()
        };
        systemState.chat.push(reply);
        return { userMsg, reply, toolCall };
      }
    }
  ];
}

const capabilities = buildCapabilities();
const capabilityMap = new Map(capabilities.map((c) => [c.id, c]));

// ============================================================================
// 3. EXECUTION LAYER (Shared by Human UI & LLM Agent)
// ============================================================================
export function executeCapability(capabilityId, input = {}, source = 'ui') {
  const started = Date.now();
  const cap = capabilityMap.get(capabilityId);
  if (!cap) {
    const errTrace = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      capabilityId,
      source,
      input,
      status: 'failed',
      error: `Unknown capability: ${capabilityId}`,
      durationMs: Date.now() - started
    };
    recordTrace(errTrace);
    return { ok: false, error: errTrace.error, trace: errTrace };
  }

  try {
    const result = cap.handler(input || {});
    cap.lastExecutedAt = new Date().toISOString();
    cap.lastStatus = 'verified';
    cap.executionCount = (cap.executionCount || 0) + 1;
    cap.lastResult = result;
    cap.lastError = null;
    const trace = {
      id: crypto.randomUUID(),
      timestamp: cap.lastExecutedAt,
      capabilityId,
      source,
      input,
      output: result,
      status: 'verified',
      durationMs: Date.now() - started
    };
    recordTrace(trace);
    return { ok: true, capabilityId, result, state: systemState, trace };
  } catch (err) {
    cap.lastExecutedAt = new Date().toISOString();
    cap.lastStatus = 'failed';
    cap.executionCount = (cap.executionCount || 0) + 1;
    cap.lastError = err.message;
    const trace = {
      id: crypto.randomUUID(),
      timestamp: cap.lastExecutedAt,
      capabilityId,
      source,
      input,
      status: 'failed',
      error: err.message,
      durationMs: Date.now() - started
    };
    recordTrace(trace);
    return { ok: false, capabilityId, error: err.message, state: systemState, trace };
  }
}

function getPublicCapabilities() {
  return capabilities.map(({ handler, ...meta }) => ({
    ...meta,
    uiAvailable: true,
    apiAvailable: true,
    handlerImplemented: true,
    executed: (meta.executionCount || 0) > 0,
    verified: meta.lastStatus === 'verified',
    failed: meta.lastStatus === 'failed',
    unsupported: !meta.hardwareSupported && meta.group === 'camera',
    executionCount: meta.executionCount || 0,
    lastResult: meta.lastResult || null,
    lastError: meta.lastError || null,
    verificationStatus: meta.lastStatus || 'ready'
  }));
}

// ============================================================================
// 4. HTTP SERVER
// ============================================================================
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

export function createServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/api/capabilities') {
      return sendJson(res, 200, { capabilities: getPublicCapabilities() });
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      return sendJson(res, 200, { state: systemState });
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      return sendJson(res, 200, { logs: eventTrace });
    }

    if (req.method === 'POST' && url.pathname === '/api/execute') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          const { capabilityId, input, source } = parsed;
          if (!capabilityId) return sendJson(res, 400, { ok: false, error: 'capabilityId is required' });
          const outcome = executeCapability(capabilityId, input, source || 'ui');
          return sendJson(res, outcome.ok ? 200 : 400, outcome);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: `Invalid JSON: ${err.message}` });
        }
      });
      return;
    }

    // Static file serving
    const relPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.join(PUBLIC_DIR, relPath);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
}

if (process.argv[1] === __filename) {
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`Pocket 3 Studio running at http://localhost:${PORT}`);
  });
}
