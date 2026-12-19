import { DOMAIN_BLUEPRINTS, FILTER_PRESETS } from '../constants.ts';
import type { StudioState } from '../types.ts';

/**
 * Renders the 2D simulated camera / editing viewfinder canvas inside the central viewport.
 * Reflects live EV, Kelvin WB, Zoom, Gimbal pan/tilt, LUT filter presets, audio levels, and captions.
 */
export function drawLivePreviewFrame(
  canvas: HTMLCanvasElement,
  state: StudioState,
  timeSec: number
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const targetW = Math.max(320, Math.round(rect.width * dpr));
  const targetH = Math.max(180, Math.round(rect.height * dpr));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }

  const w = canvas.width;
  const h = canvas.height;
  const bp = DOMAIN_BLUEPRINTS[state.workspace.domain];
  const isEditing = state.workspace.viewportMode === 'editing';
  const selectedClip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);

  ctx.save();
  ctx.clearRect(0, 0, w, h);

  // Apply filter preset
  const filterName = isEditing ? selectedClip?.filter || 'None' : state.camera.liveImage.lut;
  const cssFilter = FILTER_PRESETS[filterName] || 'none';
  if (cssFilter !== 'none') {
    ctx.filter = cssFilter;
  }

  // Color temperature shift from Kelvin
  const kelvinRatio = (state.camera.kelvin - 2800) / (7500 - 2800);
  const hueA = isEditing ? 215 : Math.round(32 + kelvinRatio * 195);
  const hueB = isEditing ? 225 : Math.round(18 + kelvinRatio * 165);
  const evBoost = isEditing
    ? (selectedClip?.color?.exposure || 0) * 0.35
    : state.camera.ev * 9 + state.camera.liveImage.brighten * 0.12;
  const baseLight = !state.camera.connected && !isEditing ? 7 : 18 + evBoost;

  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, `hsl(${hueA}, 28%, ${Math.max(5, Math.min(46, baseLight))}%)`);
  grad.addColorStop(0.6, `hsl(${hueB}, 22%, ${Math.max(4, Math.min(34, baseLight * 0.72))}%)`);
  grad.addColorStop(1, '#090b10');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  if (state.camera.connected || isEditing) {
    // Cinematic horizon & simulated studio subject responding to zoom & gimbal pan/tilt
    const cx = w / 2 + state.camera.gimbal.pan * (w / 220);
    const cy = h / 2 - state.camera.gimbal.tilt * (h / 180);
    const zoom = isEditing ? 1.0 + Math.sin(timeSec * 0.35) * 0.03 : state.camera.zoom;

    // Soft radial key glow
    const glow = ctx.createRadialGradient(cx, cy - h * 0.08, 10, cx, cy, w * 0.42 * zoom);
    glow.addColorStop(0, `${bp.accentHex}38`);
    glow.addColorStop(0.45, 'rgba(255,255,255,0.06)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    // Horizon perspective lines
    ctx.strokeStyle = 'rgba(255,255,255,0.07)';
    ctx.lineWidth = Math.max(1, dpr);
    const horizonY = cy + h * 0.14;
    ctx.beginPath();
    ctx.moveTo(0, horizonY);
    ctx.lineTo(w, horizonY);
    ctx.stroke();

    // Subtle concentric optical reticle / subject silhouette
    const r = Math.min(w, h) * 0.16 * zoom;
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = `${bp.accentHex}66`;
    ctx.lineWidth = 1 * dpr;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.62, 0, Math.PI * 2);
    ctx.stroke();

    // Active Focus Box corners
    if (state.workspace.showFocusBox) {
      const box = Math.min(w, h) * 0.18;
      const tick = box * 0.24;
      const x0 = cx - box / 2;
      const y0 = cy - box / 2;
      ctx.strokeStyle = state.camera.recording ? '#ef4444' : bp.accentHex;
      ctx.lineWidth = 2 * dpr;
      const corners = [
        [x0, y0, 1, 1],
        [x0 + box, y0, -1, 1],
        [x0, y0 + box, 1, -1],
        [x0 + box, y0 + box, -1, -1],
      ];
      for (const [px, py, dx, dy] of corners) {
        ctx.beginPath();
        ctx.moveTo(px + dx * tick, py);
        ctx.lineTo(px, py);
        ctx.lineTo(px, py + dy * tick);
        ctx.stroke();
      }
    }

    // Domain waveform / audio VU meter along bottom left
    const barCount = 18;
    const barW = 3 * dpr;
    const gap = 3 * dpr;
    const bx = 22 * dpr;
    const by = h - 22 * dpr;
    for (let i = 0; i < barCount; i++) {
      const level = state.timeline.playing || state.camera.recording
        ? 0.2 + Math.abs(Math.sin(timeSec * 5.2 + i * 0.65)) * 0.72
        : 0.12 + Math.abs(Math.sin(timeSec * 1.4 + i * 0.5)) * 0.18;
      const bh = level * 22 * dpr;
      ctx.fillStyle = level > 0.78 ? '#ef4444' : bp.accentHex;
      ctx.globalAlpha = 0.75;
      ctx.fillRect(bx + i * (barW + gap), by - bh, barW, bh);
    }
    ctx.globalAlpha = 1;
  } else {
    ctx.fillStyle = 'rgba(255,255,255,0.45)';
    ctx.font = `500 ${14 * dpr}px "Plus Jakarta Sans", sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('DEVICE DISCONNECTED', w / 2, h / 2);
  }

  ctx.filter = 'none';

  // Rule of thirds grid
  if (state.workspace.showGrid) {
    ctx.strokeStyle = 'rgba(255,255,255,0.11)';
    ctx.lineWidth = Math.max(1, dpr);
    for (let i = 1; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo((w / 3) * i, 0);
      ctx.lineTo((w / 3) * i, h);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, (h / 3) * i);
      ctx.lineTo(w, (h / 3) * i);
      ctx.stroke();
    }
  }

  // Caption overlay in editing mode
  if (isEditing && state.timeline.texts.length > 0) {
    const activeText = state.timeline.texts[state.timeline.texts.length - 1];
    ctx.fillStyle = 'rgba(9, 11, 16, 0.72)';
    ctx.font = `600 ${Math.max(14, Math.round(h * 0.042))}px "Plus Jakarta Sans", sans-serif`;
    const metrics = ctx.measureText(activeText.content);
    const padX = 18 * dpr;
    const boxW = Math.min(w * 0.85, metrics.width + padX * 2);
    const boxH = Math.max(30 * dpr, h * 0.085);
    const rx = (w - boxW) / 2;
    const ry = h - boxH - 36 * dpr;
    ctx.fillRect(rx, ry, boxW, boxH);
    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = dpr;
    ctx.strokeRect(rx, ry, boxW, boxH);
    ctx.fillStyle = '#f8fafc';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(activeText.content, w / 2, ry + boxH / 2);
  }

  ctx.restore();
}
