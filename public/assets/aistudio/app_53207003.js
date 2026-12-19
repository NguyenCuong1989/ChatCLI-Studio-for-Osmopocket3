// Pocket 3 Studio — UI Orchestrator
// Principle: Every UI interaction -> API Signal (/api/execute) -> State Transition -> UI Update

let state = null;
let capabilities = [];
let logs = [];
let rightTab = 'inspector'; // inspector | trace | chat

// ============================================================================
// API SIGNAL DISPATCHER
// ============================================================================
async function callCapability(capabilityId, input = {}) {
  const res = await fetch('/api/execute', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capabilityId, input, source: 'ui' })
  });
  const data = await res.json();
  if (data.state) state = data.state;
  if (data.trace) logs.unshift(data.trace);
  renderAll();
  return data;
}

async function bootstrap() {
  const [stRes, capRes, logRes] = await Promise.all([
    fetch('/api/state').then((r) => r.json()),
    fetch('/api/capabilities').then((r) => r.json()),
    fetch('/api/logs').then((r) => r.json())
  ]);
  state = stRes.state;
  capabilities = capRes.capabilities;
  logs = logRes.logs;
  document.getElementById('cap-count').textContent = capabilities.length;
  bindStaticEvents();
  renderAll();
  requestAnimationFrame(drawViewportLoop);
}

// ============================================================================
// BIND UI INTERACTIONS -> CAPABILITY API SIGNALS
// ============================================================================
function bindStaticEvents() {
  // Viewport switcher
  document.querySelectorAll('#viewport-switcher .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => callCapability('workspace.switch_viewport', { mode: btn.dataset.mode }));
  });

  // Left toolbar tabs
  document.querySelectorAll('#left-toolbar .tool-tab').forEach((btn) => {
    btn.addEventListener('click', () => callCapability('workspace.switch_tab', { tab: btn.dataset.tab }));
  });

  // Top bar actions
  document.getElementById('btn-camera-connect').addEventListener('click', () => {
    callCapability('camera.connect', { connected: !state.camera.connected });
  });
  document.getElementById('btn-toggle-grid').addEventListener('click', () => {
    callCapability('workspace.toggle_grid', { showGrid: !state.workspace.showGrid });
  });
  document.getElementById('btn-top-export').addEventListener('click', () => {
    callCapability('editor.export', { resolution: '4K', fps: 60, format: 'MP4', bitrate: '50 Mbps' });
  });
  document.getElementById('btn-emergency-stop').addEventListener('click', () => {
    callCapability('system.stop', {});
  });
  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      e.preventDefault();
      callCapability('system.stop', {});
    }
  });

  // Capability modal
  document.getElementById('btn-open-capabilities').addEventListener('click', async () => {
    const res = await fetch('/api/capabilities').then((r) => r.json());
    capabilities = res.capabilities;
    renderCapabilityModal();
    document.getElementById('cap-modal').classList.remove('hidden');
  });
  document.getElementById('btn-close-cap-modal').addEventListener('click', () => {
    document.getElementById('cap-modal').classList.add('hidden');
  });

  // Camera operations
  document.getElementById('btn-mode-photo').addEventListener('click', () => callCapability('camera.set_mode', { mode: 'photo' }));
  document.getElementById('btn-mode-video').addEventListener('click', () => callCapability('camera.set_mode', { mode: 'video' }));
  document.getElementById('btn-record').addEventListener('click', () => {
    if (state.camera.recording) callCapability('camera.record.stop');
    else callCapability('camera.record.start');
  });
  document.getElementById('btn-snapshot').addEventListener('click', () => callCapability('camera.snapshot'));
  document.getElementById('btn-gimbal-recenter').addEventListener('click', () => callCapability('camera.gimbal.recenter'));
  document.getElementById('sel-gimbal-mode').addEventListener('change', (e) => {
    callCapability('camera.gimbal.mode', { mode: e.target.value });
  });

  document.getElementById('rng-zoom').addEventListener('input', (e) => {
    callCapability('camera.set_zoom', { zoom: Number(e.target.value) });
  });
  document.getElementById('btn-joy-left').addEventListener('click', () => callCapability('camera.gimbal.joystick', { panDelta: -5, tiltDelta: 0 }));
  document.getElementById('btn-joy-right').addEventListener('click', () => callCapability('camera.gimbal.joystick', { panDelta: 5, tiltDelta: 0 }));
  document.getElementById('btn-joy-up').addEventListener('click', () => callCapability('camera.gimbal.joystick', { panDelta: 0, tiltDelta: 5 }));
  document.getElementById('btn-joy-down').addEventListener('click', () => callCapability('camera.gimbal.joystick', { panDelta: 0, tiltDelta: -5 }));

  // Exposure & Live Image
  document.getElementById('sel-iso').addEventListener('change', (e) => {
    callCapability('camera.set_iso', { iso: Number(e.target.value), exposureMode: 'manual' });
  });
  document.getElementById('rng-ev').addEventListener('input', (e) => {
    callCapability('camera.set_ev', { ev: Number(e.target.value) });
  });
  document.getElementById('rng-kelvin').addEventListener('input', (e) => {
    callCapability('camera.set_wb', { wbMode: 'manual', kelvin: Number(e.target.value) });
  });
  document.getElementById('rng-smooth').addEventListener('input', (e) => {
    callCapability('camera.live.beauty', { smooth: Number(e.target.value) });
  });
  document.getElementById('rng-brighten').addEventListener('input', (e) => {
    callCapability('camera.live.beauty', { brighten: Number(e.target.value) });
  });
  document.getElementById('rng-sharpness').addEventListener('input', (e) => {
    callCapability('camera.live.beauty', { sharpness: Number(e.target.value) });
  });

  // Right tabs
  document.getElementById('tab-inspector').addEventListener('click', () => { rightTab = 'inspector'; renderRightArea(); });
  document.getElementById('tab-trace').addEventListener('click', () => { rightTab = 'trace'; renderRightArea(); });
  document.getElementById('tab-chat').addEventListener('click', () => { rightTab = 'chat'; renderRightArea(); });

  // Timeline actions
  document.getElementById('btn-tl-split').addEventListener('click', () => callCapability('editor.clip.split', {}));
  document.getElementById('btn-tl-delete').addEventListener('click', () => callCapability('editor.clip.delete', {}));
}

// ============================================================================
// RENDERERS
// ============================================================================
function renderAll() {
  if (!state) return;
  renderTopBar();
  renderCameraControls();
  renderLeftPanel();
  renderTimeline();
  renderRightArea();
}

function renderTopBar() {
  document.getElementById('project-name').textContent = state.project.name;
  document.querySelectorAll('#viewport-switcher .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === state.workspace.viewportMode);
  });

  const connBtn = document.getElementById('btn-camera-connect');
  connBtn.classList.toggle('connected', state.camera.connected);
  connBtn.textContent = state.camera.connected ? `● ${state.camera.deviceName} (${state.camera.battery}%)` : '○ Camera Disconnected';

  const recEl = document.getElementById('rec-indicator');
  recEl.classList.toggle('hidden', !state.camera.recording);
  document.getElementById('viewport-label').textContent =
    state.workspace.viewportMode === 'editing'
      ? `EDITING PREVIEW · ${state.timeline.clips.length} clips`
      : `${state.workspace.viewportMode.toUpperCase()} · ${state.camera.resolution} ${state.camera.fps}fps · ${state.camera.zoom.toFixed(1)}x`;
}

function renderCameraControls() {
  document.getElementById('btn-mode-photo').classList.toggle('active', state.camera.mode === 'photo');
  document.getElementById('btn-mode-video').classList.toggle('active', state.camera.mode === 'video');
  const recBtn = document.getElementById('btn-record');
  recBtn.classList.toggle('recording', state.camera.recording);
  recBtn.textContent = state.camera.recording ? '■ Stop' : '● Record';

  document.getElementById('rng-zoom').value = state.camera.zoom;
  document.getElementById('val-zoom').textContent = `${state.camera.zoom.toFixed(1)}x`;
  document.getElementById('sel-iso').value = String(state.camera.iso);
  document.getElementById('rng-ev').value = state.camera.ev;
  document.getElementById('val-ev').textContent = state.camera.ev.toFixed(1);
  document.getElementById('rng-kelvin').value = state.camera.kelvin;
  document.getElementById('val-kelvin').textContent = `${state.camera.kelvin}K`;
  document.getElementById('sel-gimbal-mode').value = state.camera.gimbal.mode;
}

function renderLeftPanel() {
  const tab = state.workspace.activeTab;
  document.querySelectorAll('#left-toolbar .tool-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });

  const panel = document.getElementById('left-panel');
  if (tab === 'media') {
    panel.innerHTML = `<div class="ctrl-title" style="margin-bottom:8px;">Media Library</div>` +
      state.mediaLibrary.map((m) => `
        <div class="panel-item">
          <div class="panel-item-title">${m.name}</div>
          <div class="muted">${m.type.toUpperCase()} · ${m.duration}s · ${m.resolution}</div>
          <button class="btn-xs" style="margin-top:6px;" data-import="${m.id}">+ Add to Timeline</button>
        </div>
      `).join('');
    panel.querySelectorAll('[data-import]').forEach((btn) => {
      btn.addEventListener('click', () => callCapability('editor.media.import', { mediaId: btn.dataset.import }));
    });
  } else if (tab === 'effects') {
    const filters = ['None', 'Warm Cinematic', 'Cyberpunk Teal', 'Film Noir', 'Vivid Daylight'];
    panel.innerHTML = `<div class="ctrl-title" style="margin-bottom:8px;">Filters &amp; Effects</div>` +
      filters.map((f) => `
        <div class="panel-item">
          <div class="panel-item-title">${f}</div>
          <button class="btn-xs" data-filter="${f}">Apply to Selected Clip</button>
        </div>
      `).join('');
    panel.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => callCapability('editor.effect.apply', { filter: btn.dataset.filter }));
    });
  } else if (tab === 'text') {
    panel.innerHTML = `
      <div class="ctrl-title" style="margin-bottom:8px;">Text &amp; Captions</div>
      <div class="panel-item">
        <input id="inp-new-text" type="text" placeholder="Enter caption..." style="width:100%;padding:5px;margin-bottom:6px;background:#0f1115;color:#fff;border:1px solid #262b36;border-radius:4px;" />
        <button id="btn-add-text" class="btn-sm">Add Caption</button>
      </div>
    `;
    document.getElementById('btn-add-text').addEventListener('click', () => {
      const val = document.getElementById('inp-new-text').value || 'Pocket 3 Caption';
      callCapability('editor.text.add', { content: val, style: 'Minimalist Sans' });
    });
  } else if (tab === 'color') {
    const clip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);
    const col = clip?.color || { exposure: 0, contrast: 0, saturation: 0, temperature: 0 };
    panel.innerHTML = `
      <div class="ctrl-title" style="margin-bottom:8px;">Color Grading</div>
      <div class="panel-item">
        <label class="muted">Exposure (${col.exposure}) <input id="col-exp" type="range" min="-50" max="50" value="${col.exposure}" style="width:100%" /></label>
        <label class="muted">Contrast (${col.contrast}) <input id="col-con" type="range" min="-50" max="50" value="${col.contrast}" style="width:100%" /></label>
        <label class="muted">Saturation (${col.saturation}) <input id="col-sat" type="range" min="-50" max="50" value="${col.saturation}" style="width:100%" /></label>
      </div>
    `;
    ['exp', 'con', 'sat'].forEach((k) => {
      const map = { exp: 'exposure', con: 'contrast', sat: 'saturation' };
      document.getElementById(`col-${k}`).addEventListener('change', (e) => {
        callCapability('editor.color.grade', { [map[k]]: Number(e.target.value) });
      });
    });
  } else if (tab === 'audio') {
    const clip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);
    panel.innerHTML = `
      <div class="ctrl-title" style="margin-bottom:8px;">Audio Controls</div>
      <div class="panel-item">
        <div class="muted">Selected Clip Volume: ${clip ? clip.volume : 100}%</div>
        <input id="aud-vol" type="range" min="0" max="200" value="${clip ? clip.volume : 100}" style="width:100%;margin-top:6px;" />
      </div>
    `;
    document.getElementById('aud-vol').addEventListener('change', (e) => {
      callCapability('editor.audio.adjust', { volume: Number(e.target.value) });
    });
  } else {
    panel.innerHTML = `
      <div class="ctrl-title" style="margin-bottom:8px;">Edit Tools</div>
      <div class="panel-item">
        <button id="btn-ed-split" class="btn-sm" style="width:100%;margin-bottom:6px;">Split Selected Clip</button>
        <button id="btn-ed-speed" class="btn-sm" style="width:100%;margin-bottom:6px;">Set 1.5x Speed</button>
        <button id="btn-ed-del" class="btn-sm" style="width:100%;color:#ef4444;">Delete Selected Clip</button>
      </div>
    `;
    document.getElementById('btn-ed-split').addEventListener('click', () => callCapability('editor.clip.split'));
    document.getElementById('btn-ed-speed').addEventListener('click', () => callCapability('editor.clip.speed', { speed: 1.5 }));
    document.getElementById('btn-ed-del').addEventListener('click', () => callCapability('editor.clip.delete'));
  }
}

function renderTimeline() {
  const container = document.getElementById('timeline-tracks');
  const videoClips = state.timeline.clips.filter((c) => c.track === 'video');
  const audioClips = state.timeline.clips.filter((c) => c.track === 'audio');

  container.innerHTML = `
    <div class="track-row">
      <span class="track-label">VIDEO</span>
      ${videoClips.map((c) => `
        <div class="clip-pill ${c.id === state.timeline.selectedClipId ? 'selected' : ''}" data-clip="${c.id}">
          ${c.name} (${c.duration}s)
        </div>
      `).join('')}
    </div>
    <div class="track-row">
      <span class="track-label">TEXT</span>
      ${state.timeline.texts.map((t) => `<div class="clip-pill" style="background:#5b21b6;border-color:#8b5cf6;">T: ${t.content}</div>`).join('')}
    </div>
    <div class="track-row">
      <span class="track-label">AUDIO</span>
      ${audioClips.map((c) => `
        <div class="clip-pill audio ${c.id === state.timeline.selectedClipId ? 'selected' : ''}" data-clip="${c.id}">
          ${c.name} (${c.duration}s)
        </div>
      `).join('')}
    </div>
  `;

  container.querySelectorAll('[data-clip]').forEach((el) => {
    el.addEventListener('click', () => callCapability('editor.clip.select', { clipId: el.dataset.clip }));
  });
}

function renderRightArea() {
  document.getElementById('tab-inspector').classList.toggle('active', rightTab === 'inspector');
  document.getElementById('tab-trace').classList.toggle('active', rightTab === 'trace');
  document.getElementById('tab-chat').classList.toggle('active', rightTab === 'chat');

  const box = document.getElementById('right-content');
  if (rightTab === 'inspector') {
    const clip = state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId);
    box.innerHTML = `
      <div class="panel-item">
        <div class="panel-item-title">Context: ${state.workspace.inspectorContext.toUpperCase()}</div>
        <div class="muted">Camera: ${state.camera.connected ? 'Connected' : 'Disconnected'} · ISO ${state.camera.iso} · EV ${state.camera.ev}</div>
        <div class="muted">Gimbal: ${state.camera.gimbal.mode} (Pan ${state.camera.gimbal.pan}°, Tilt ${state.camera.gimbal.tilt}°)</div>
      </div>
      ${clip ? `
      <div class="panel-item">
        <div class="panel-item-title">Selected Clip: ${clip.name}</div>
        <div class="muted">Duration: ${clip.duration}s · Speed: ${clip.speed}x · Filter: ${clip.filter}</div>
      </div>` : ''}
      ${state.exportJob.status === 'completed' ? `
      <div class="panel-item" style="border-color:#10b981;">
        <div class="panel-item-title" style="color:#10b981;">Export Completed</div>
        <div class="muted">${state.exportJob.outputPath} (${state.exportJob.resolution} ${state.exportJob.fps}fps)</div>
      </div>` : ''}
    `;
  } else if (rightTab === 'trace') {
    box.innerHTML = logs.slice(0, 25).map((l) => `
      <div class="trace-item">
        <div><strong>${l.capabilityId}</strong> <span class="${l.status === 'verified' ? 'ok' : 'fail'}">[${l.status}]</span></div>
        <div class="muted">source: ${l.source} · ${l.durationMs}ms</div>
      </div>
    `).join('') || '<div class="muted">No API signals recorded yet.</div>';
  } else {
    box.innerHTML = `
      <div class="chat-box">
        <div class="chat-messages">
          ${state.chat.map((m) => `<div class="chat-msg ${m.role}">${m.text}</div>`).join('')}
        </div>
        <div class="chat-input-row">
          <input id="inp-chat" type="text" placeholder="Ask Creator Assistant..." />
          <button id="btn-send-chat" class="btn-primary">Send</button>
        </div>
      </div>
    `;
    const send = () => {
      const val = document.getElementById('inp-chat').value.trim();
      if (val) callCapability('chat.send', { message: val });
    };
    document.getElementById('btn-send-chat').addEventListener('click', send);
    document.getElementById('inp-chat').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  }
}

function renderCapabilityModal() {
  const executedCount = capabilities.filter((c) => c.executed).length;
  const verifiedCount = capabilities.filter((c) => c.verified).length;
  document.getElementById('cap-list').innerHTML = `
    <div class="muted" style="margin-bottom:8px;">
      Total: ${capabilities.length} · Executed: ${executedCount} · Verified: ${verifiedCount}
    </div>
  ` + capabilities.map((c) => `
    <div class="cap-row">
      <div>
        <div><strong>${c.id}</strong> <span class="muted">(${c.group} · ${c.context})</span></div>
        <div class="muted">${c.name} · runs: ${c.executionCount}</div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="val-badge" style="color:${c.verified ? '#10b981' : c.failed ? '#ef4444' : '#8b94a5'};">${c.verificationStatus}</span>
        <button class="btn-xs" data-test-cap="${c.id}">Test</button>
      </div>
    </div>
  `).join('');

  document.querySelectorAll('[data-test-cap]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await callCapability(btn.dataset.testCap, {});
      const res = await fetch('/api/capabilities').then((r) => r.json());
      capabilities = res.capabilities;
      renderCapabilityModal();
    });
  });
}

// ============================================================================
// CENTRAL CREATIVE VIEWPORT RENDERER
// ============================================================================
function drawViewportLoop(ts) {
  const canvas = document.getElementById('studio-canvas');
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;

  ctx.clearRect(0, 0, w, h);

  if (state) {
    const isEditing = state.workspace.viewportMode === 'editing';
    const brightness = isEditing
      ? 100 + (state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId)?.color?.exposure || 0)
      : 100 + state.camera.ev * 15 + state.camera.liveImage.brighten * 0.2;

    // Simulated live camera or editing frame
    const grad = ctx.createLinearGradient(0, 0, w, h);
    if (!state.camera.connected && !isEditing) {
      grad.addColorStop(0, '#111318');
      grad.addColorStop(1, '#1a1d24');
    } else if (isEditing) {
      grad.addColorStop(0, '#1e293b');
      grad.addColorStop(1, '#0f172a');
    } else {
      grad.addColorStop(0, `hsl(210, 45%, ${Math.min(45, Math.max(10, brightness * 0.22))}%)`);
      grad.addColorStop(1, `hsl(25, 40%, ${Math.min(40, Math.max(8, brightness * 0.18))}%)`);
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Zoom & Gimbal pan/tilt visual feedback
    if (!isEditing && state.camera.connected) {
      const cx = w / 2 + state.camera.gimbal.pan * 3;
      const cy = h / 2 - state.camera.gimbal.tilt * 3;
      const r = 70 * state.camera.zoom;
      ctx.strokeStyle = 'rgba(255,255,255,0.22)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();

      // Focus box
      ctx.strokeStyle = '#10b981';
      ctx.strokeRect(cx - 35, cy - 35, 70, 70);
    }

    // Gridlines
    if (state.workspace.showGrid) {
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath(); ctx.moveTo((w / 3) * i, 0); ctx.lineTo((w / 3) * i, h); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, (h / 3) * i); ctx.lineTo(w, (h / 3) * i); ctx.stroke();
      }
    }

    // Text overlays in editing mode
    if (isEditing && state.timeline.texts.length > 0) {
      ctx.fillStyle = '#ffffff';
      ctx.font = '600 26px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(state.timeline.texts[state.timeline.texts.length - 1].content, w / 2, h - 55);
    }

    document.getElementById('viewport-hud').textContent = isEditing
      ? `EDITING · ${state.timeline.clips.find((c) => c.id === state.timeline.selectedClipId)?.name || 'No Clip'}`
      : state.camera.connected
        ? `LIVE · ${state.camera.mode.toUpperCase()} · ISO ${state.camera.iso} · ${state.camera.kelvin}K`
        : 'CAMERA DISCONNECTED';
  }

  requestAnimationFrame(drawViewportLoop);
}

bootstrap();
