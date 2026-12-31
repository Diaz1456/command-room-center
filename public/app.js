/**
 * AEGIS // COMMAND - Frontend Controller
 * Handles live device state, Socket.IO updates, relay/arm controls,
 * charts, event log, snapshot modal, and simulated camera fallback.
 */
(() => {
  'use strict';

  function loadMobileSettings() {
    try {
      const raw = localStorage.getItem('aegis.dashboard.mobile.settings');
      if (raw) {
        const p = JSON.parse(raw);
        const res = ['640x480', '1280x720', '1920x1080', 'auto'].includes(p.resolution) ? p.resolution : '1280x720';
        const fps = [15, 24, 30].includes(Number(p.frameRate)) ? Number(p.frameRate) : 30;
        const facingMode = p.facingMode === 'user' ? 'user' : 'environment';
        return { facingMode, resolution: res, frameRate: fps };
      }
    } catch (_) {}
    return { facingMode: 'environment', resolution: '1280x720', frameRate: 30 };
  }

  function saveMobileSettings() {
    try { localStorage.setItem('aegis.dashboard.mobile.settings', JSON.stringify(state.mobile.settings)); } catch (_) {}
  }

  // -------------------- State --------------------
  const state = {
    device: null,
    events: [],
    filter: 'ALL',
    soundEnabled: true,
    chart: null,
    chartData: [],
    rule: null,
    zoom: 1,
    streamActive: false,
    streamRetryTimer: null,
    framePollTimer: null,
    framePollingActive: false,
    config: {},
    dashboardStart: Date.now(),
    lastLatencyMs: null,
    audioCtx: null,
    user: null,
    csrfToken: null,
    mobileDevices: [],
    mobile: {
      peer: null,
      call: null,
      dataConn: null,
      stream: null,
      status: 'idle', // idle|waiting|live|disconnected|error
      session: null,
      actual: null,
      settings: loadMobileSettings(),
      recorder: null,
      recordedChunks: [],
      recording: false,
      motion: {
        enabled: false,
        settings: null,
        canvas: null,
        ctx: null,
        sampleW: 64,
        sampleH: 48,
        prev: null,
        lastAt: 0,
        timer: null,
        uploading: false
      }
    },
    system: {
      relayTriggerSource: 'esp32',
      relayDebounceMs: 3000,
      retentionDays: 30,
      retentionDryRunDefault: true,
      retentionEnabledDb: false,
      retentionEnv: null
    }
  };

  // -------------------- DOM --------------------
  const $ = (id) => document.getElementById(id);
  const els = {
    clockTime: $('clockTime'),
    clockDate: $('clockDate'),
    heartbeatDot: $('heartbeatDot'),
    heartbeatText: $('heartbeatText'),
    alarmCount: $('alarmCount'),
    alarmDot: $('alarmDot'),
    deviceName: $('deviceName'),
    armSwitch: $('armSwitch'),
    armSwitchText: $('armSwitchText'),
    armStateText: $('armStateText'),
    streamBadge: $('streamBadge'),
    liveStream: $('liveStream'),
    simCanvas: $('simCanvas'),
    videoFrame: $('videoFrame'),
    streamFallbackLabel: $('streamFallbackLabel'),
    streamFallbackText: $('streamFallbackText'),
    zoomRange: $('zoomRange'),
    zoomOutBtn: $('zoomOutBtn'),
    zoomInBtn: $('zoomInBtn'),
    zoomReadout: $('zoomReadout'),
    hudZoom: $('hudZoom'),
    hudTimestamp: $('hudTimestamp'),
    hudCamId: $('hudCamId'),
    hudCamIdOverlay: $('hudCamIdOverlay'),
    flashToggleBtn: $('flashToggleBtn'),
    flashDot: $('flashDot'),
    snapshotBtn: $('snapshotBtn'),
    metaIp: $('metaIp'),
    metaRssi: $('metaRssi'),
    metaUptime: $('metaUptime'),
    metaHeartbeat: $('metaHeartbeat'),
    relayBadge: $('relayBadge'),
    relayToggle: $('relayToggle'),
    relayStateDot: $('relayStateDot'),
    relayStateText: $('relayStateText'),
    relayLastChanged: $('relayLastChanged'),
    relayTriggeredBy: $('relayTriggeredBy'),
    ruleToggleBtn: $('ruleToggleBtn'),
    ruleToggleText: $('ruleToggleText'),
    ruleDescription: $('ruleDescription'),
    ruleMeta: $('ruleMeta'),
    kpiEvents24h: $('kpiEvents24h'),
    kpiEvents1h: $('kpiEvents1h'),
    kpiCritical: $('kpiCritical'),
    kpiRelay: $('kpiRelay'),
    kpiUptime: $('kpiUptime'),
    kpiUptimeSub: $('kpiUptimeSub'),
    eventList: $('eventList'),
    eventEmpty: $('eventEmpty'),
    ackAllBtn: $('ackAllBtn'),
    soundToggle: $('soundToggle'),
    modal: $('modal'),
    modalBackdrop: $('modalBackdrop'),
    modalClose: $('modalClose'),
    modalTitle: $('modalTitle'),
    modalEyebrow: $('modalEyebrow'),
    modalBody: $('modalBody'),
    toastContainer: $('toastContainer'),
    footerStatus: $('footerStatus'),
    footerLatency: $('footerLatency'),

    // User menu / auth
    userMenu: $('userMenu'),
    userMenuBtn: $('userMenuBtn'),
    userMenuDropdown: $('userMenuDropdown'),
    userAvatar: $('userAvatar'),
    userMenuName: $('userMenuName'),
    userMenuFull: $('userMenuFull'),
    userMenuRole: $('userMenuRole'),
    openChangePasswordBtn: $('openChangePasswordBtn'),
    logoutBtn: $('logoutBtn'),
    changePasswordModal: $('changePasswordModal'),
    closeChangePasswordBtn: $('closeChangePasswordBtn'),
    changePasswordForm: $('changePasswordForm'),
    changePasswordError: $('changePasswordError'),
    changePasswordSuccess: $('changePasswordSuccess'),
    changePasswordSubmitBtn: $('changePasswordSubmitBtn'),

    // Mobile camera
    addMobileCameraBtn: $('addMobileCameraBtn'),
    reconnectMobileBtn: $('reconnectMobileBtn'),
    mobileDeviceBanner: $('mobileDeviceBanner'),
    mobileDeviceBannerTitle: $('mobileDeviceBannerTitle'),
    mobileDeviceBannerText: $('mobileDeviceBannerText'),
    mobileDeviceList: $('mobileDeviceList'),
    mobileDeviceReconnectBtn: $('mobileDeviceReconnectBtn'),
    mobileSnapshotBtn: $('mobileSnapshotBtn'),
    mobileRecordBtn: $('mobileRecordBtn'),
    mobileSettingsBtn: $('mobileSettingsBtn'),
    mobileSettingsPanel: $('mobileSettingsPanel'),
    mobileApplySettingsBtn: $('mobileApplySettingsBtn'),
    mobileFacingSelect: $('mobileFacingSelect'),
    mobileResSelect: $('mobileResSelect'),
    mobileFpsSelect: $('mobileFpsSelect'),
    mobileStatusBadge: $('mobileStatusBadge'),
    mobilePlaceholder: $('mobilePlaceholder'),
    mobilePlaceholderText: $('mobilePlaceholderText'),
    mobileQrWrap: $('mobileQrWrap'),
    mobileQrCode: $('mobileQrCode'),
    mobileCameraLink: $('mobileCameraLink'),
    mobileLive: $('mobileLive'),
    mobilePeerLabel: $('mobilePeerLabel'),
    mobileMetaStatus: $('mobileMetaStatus'),
    mobileMetaRes: $('mobileMetaRes'),
    mobileMetaFps: $('mobileMetaFps'),
    mobileMetaFacing: $('mobileMetaFacing'),
    mobileHudRes: $('mobileHudRes'),
    mobileHudFps: $('mobileHudFps'),
    mobileHudFacing: $('mobileHudFacing'),
    mobileSettingsStatus: $('mobileSettingsStatus'),

    relaySourceSelect: $('relaySourceSelect'),
    relayDebounceInput: $('relayDebounceInput'),
    esp32ResolutionSelect: $('esp32ResolutionSelect'),
    esp32QualityInput: $('esp32QualityInput'),
    saveSystemSettingsBtn: $('saveSystemSettingsBtn'),
    applyEsp32ResolutionBtn: $('applyEsp32ResolutionBtn'),
    systemSettingsStatus: $('systemSettingsStatus'),
    retentionDaysInput: $('retentionDaysInput'),
    retentionDryRunSelect: $('retentionDryRunSelect'),
    retentionEnabledSelect: $('retentionEnabledSelect'),
    saveRetentionSettingsBtn: $('saveRetentionSettingsBtn'),
    runRetentionDryBtn: $('runRetentionDryBtn'),
    runRetentionLiveBtn: $('runRetentionLiveBtn'),
    retentionStatus: $('retentionStatus'),
    mobileMotionEnabled: $('mobileMotionEnabled'),
    mobileMotionSensitivity: $('mobileMotionSensitivity'),
    mobileMotionCooldown: $('mobileMotionCooldown'),
    mobileMotionRecordClip: $('mobileMotionRecordClip'),
    saveMobileMotionSettingsBtn: $('saveMobileMotionSettingsBtn'),
    mobileMotionStatus: $('mobileMotionStatus')
  };

  // -------------------- Utilities --------------------
  const fmtTime = (d) => d.toLocaleTimeString([], { hour12: false });
  const fmtDate = (d) => d.toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'short', day: '2-digit' }).toUpperCase();
  const fmtDateTime = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  };
  const fmtRelative = (iso) => {
    if (!iso) return '—';
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 0) return 'just now';
    const s = Math.floor(diff / 1000);
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ${m % 60}m ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
  };
  const fmtUptime = (sec) => {
    if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '—';
    const s = Math.max(0, Math.floor(Number(sec)));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m ${s % 60}s`;
  };
  const escapeHtml = (str) => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  function toast(title, msg, variant = 'INFO') {
    const el = document.createElement('div');
    el.className = `toast ${variant}`;
    el.innerHTML = `<div class="toast-title">${escapeHtml(title)}</div><div class="toast-msg">${escapeHtml(msg)}</div>`;
    els.toastContainer.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(-6px)';
      el.style.transition = 'all 180ms ease';
      setTimeout(() => el.remove(), 200);
    }, 3200);
  }

  function setFooterStatus(msg) { els.footerStatus.textContent = msg; }

  function getCsrfToken() {
    if (state.csrfToken) return state.csrfToken;
    const m = document.cookie.match(/(?:^|;\s*)aegis_csrf=([^;]+)/);
    state.csrfToken = m ? decodeURIComponent(m[1]) : null;
    return state.csrfToken;
  }

  async function api(path, options = {}) {
    const start = performance.now();
    const method = (options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    const hasBody = options.body !== undefined && options.body !== null;
    if (hasBody && !headers['Content-Type'] && !(options.body instanceof FormData) && !(options.body instanceof Blob)) {
      headers['Content-Type'] = 'application/json';
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = getCsrfToken();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...options,
      headers
    });
    state.lastLatencyMs = Math.round(performance.now() - start);
    els.footerLatency.textContent = `API ${state.lastLatencyMs}ms`;
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();
    if (res.status === 401) {
      // session expired
      window.location.href = '/login.html';
      throw new Error('Authentication required');
    }
    if (!res.ok) {
      const errMsg = (data && data.error) || (typeof data === 'string' ? data : 'Request failed');
      throw new Error(errMsg);
    }
    return data;
  }

  // -------------------- Clock --------------------
  function tickClock() {
    const now = new Date();
    els.clockTime.textContent = fmtTime(now);
    els.clockDate.textContent = fmtDate(now);
    els.hudTimestamp.textContent = fmtTime(now);
  }

  // -------------------- Device / Top Bar --------------------
  function renderDevice(device) {
    state.device = device;
    if (!device) return;

    els.deviceName.textContent = device.name || device.deviceId || 'AEGIS-CAM-01';
    els.hudCamId.textContent = (device.name || 'CAM-01').replace('AEGIS-', '').slice(0, 12).toUpperCase();

    // Heartbeat / online
    const online = !!device.online;
    els.heartbeatDot.className = `dot ${online ? 'dot-online' : 'dot-offline'}`;
    els.heartbeatText.textContent = online ? 'ONLINE' : 'OFFLINE';

    // Arm state
    const armed = !!device.armed;
    els.armSwitch.classList.toggle('armed', armed);
    els.armSwitch.classList.toggle('disarmed', !armed);
    els.armSwitch.setAttribute('aria-pressed', String(armed));
    els.armSwitchText.textContent = armed ? 'ARMED' : 'DISARMED';
    els.armStateText.textContent = armed ? 'ARMED' : 'DISARMED';
    els.armStateText.classList.toggle('disarmed', !armed);

    // Stream badge
    if (online && state.streamActive) {
      els.streamBadge.textContent = 'LIVE FEED';
      els.streamBadge.className = 'badge badge-cyan';
    } else if (online) {
      els.streamBadge.textContent = 'DEVICE ONLINE';
      els.streamBadge.className = 'badge';
    } else {
      els.streamBadge.textContent = 'SIMULATED FEED';
      els.streamBadge.className = 'badge badge-amber';
    }

    // Meta
    els.metaIp.textContent = device.ip || '—';
    els.metaRssi.textContent = (device.rssi !== null && device.rssi !== undefined) ? `${device.rssi} dBm` : '—';
    els.metaUptime.textContent = fmtUptime(device.uptimeSec);
    els.metaHeartbeat.textContent = device.lastHeartbeat ? `${fmtRelative(device.lastHeartbeat)}` : 'No heartbeat';

    // Relay
    const relayOn = device.relay1?.state === 'ON';
    els.relayToggle.classList.toggle('on', relayOn);
    els.relayToggle.setAttribute('aria-pressed', String(relayOn));
    els.relayStateDot.classList.toggle('on', relayOn);
    els.relayStateText.textContent = relayOn ? 'ON' : 'OFF';
    els.relayStateText.classList.toggle('on', relayOn);
    els.relayBadge.textContent = relayOn ? 'RELAY ON' : 'RELAY OFF';
    els.relayBadge.className = `badge ${relayOn ? 'badge-cyan' : 'badge-muted'}`;
    els.relayLastChanged.textContent = device.relay1?.lastChanged ? fmtDateTime(device.relay1.lastChanged) : '—';
    els.relayTriggeredBy.textContent = device.relay1?.triggeredBy || '—';

    // Flash
    const flashOn = !!device.flashOn;
    els.flashDot.classList.toggle('on', flashOn);
    els.flashToggleBtn.querySelector('.btn-dot'); // noop

    // Fallback label
    updateStreamFallbackLabel();
  }

  function updateStreamFallbackLabel() {
    const online = !!state.device?.online;
    const showFallback = !state.streamActive;
    els.streamFallbackLabel.classList.toggle('hidden', state.streamActive && online);
    if (!online) {
      els.streamFallbackText.textContent = 'SIMULATED FEED — ESP32 OFFLINE';
      els.streamFallbackLabel.style.borderColor = 'rgba(242,178,74,0.35)';
      els.streamFallbackLabel.style.color = 'var(--amber)';
    } else if (!state.streamActive) {
      els.streamFallbackText.textContent = 'SIMULATED FEED — STREAM UNAVAILABLE';
      els.streamFallbackLabel.style.borderColor = 'rgba(242,178,74,0.35)';
      els.streamFallbackLabel.style.color = 'var(--amber)';
    }
  }

  // -------------------- Stream / Fallback --------------------
  function startStream() {
    // Prefer MJPEG stream endpoint (LAN proxy mode). In cloud mode this may also work,
    // but frame polling is more reliable for Render + uploaded frames.
    const url = `/api/stream?ts=${Date.now()}`;
    let settled = false;

    const markLive = () => {
      if (settled) return;
      settled = true;
      stopFramePolling();
      state.streamActive = true;
      els.liveStream.classList.add('active');
      renderDevice(state.device);
      setFooterStatus('Live stream connected');
    };

    const markFailed = () => {
      if (settled) return;
      settled = true;
      state.streamActive = false;
      els.liveStream.classList.remove('active');
      els.liveStream.removeAttribute('src');
      renderDevice(state.device);
      startFramePolling(); // cloud mode fallback (latest uploaded frame)
      scheduleStreamRetry();
    };

    els.liveStream.onload = markLive;
    els.liveStream.onerror = markFailed;
    // For MJPEG, some browsers don't fire onload reliably; treat as live only if it actually rendered.
    setTimeout(() => {
      if (!settled && els.liveStream.getAttribute('src') && (els.liveStream.naturalWidth > 0 || els.liveStream.complete)) {
        // naturalWidth check helps avoid false-positive
      }
    }, 2000);
    setTimeout(() => {
      if (!settled && els.liveStream.getAttribute('src') && els.liveStream.naturalWidth > 0) {
        markLive();
      }
    }, 3500);

    els.liveStream.src = url;
  }

  function scheduleStreamRetry() {
    if (state.streamRetryTimer) clearTimeout(state.streamRetryTimer);
    state.streamRetryTimer = setTimeout(() => {
      // If frame polling is already showing frames, don't disrupt it.
      if (state.framePollingActive) return;
      startStream();
    }, 10000);
  }

  // Cloud mode fallback: continuously poll latest uploaded JPEG frame.
  function startFramePolling() {
    if (state.framePollTimer) return;
    if (!state.streamActive) {
      els.streamFallbackLabel.classList.remove('hidden');
      els.streamFallbackText.textContent = 'WAITING FOR ESP32 FRAME UPLOAD...';
      els.streamBadge.textContent = 'WAITING FOR FRAMES';
      els.streamBadge.className = 'badge badge-amber';
    }
    state.framePollTimer = setInterval(refreshFrameOnce, 2000);
    refreshFrameOnce();
  }

  function stopFramePolling() {
    if (state.framePollTimer) {
      clearInterval(state.framePollTimer);
      state.framePollTimer = null;
    }
    state.framePollingActive = false;
  }

  async function refreshFrameOnce() {
    // If MJPEG stream is active, skip.
    if (state.streamActive && !state.framePollingActive) return;
    const deviceId = state.device?.deviceId || 'esp32-cam-01';
    const url = `/uploads/latest_${encodeURIComponent(deviceId)}.jpg?ts=${Date.now()}`;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) return;
      const blob = await res.blob();
      if (!blob || blob.size < 100) return;
      const objUrl = URL.createObjectURL(blob);

      const img = new Image();
      img.onload = () => {
        const oldSrc = els.liveStream.dataset.blobUrl;
        if (oldSrc) URL.revokeObjectURL(oldSrc);
        els.liveStream.dataset.blobUrl = objUrl;
        els.liveStream.src = objUrl;
        els.liveStream.classList.add('active');
        state.streamActive = true;
        state.framePollingActive = true;
        renderDevice(state.device);
        setFooterStatus('Live frame feed (cloud upload)');
      };
      img.onerror = () => URL.revokeObjectURL(objUrl);
      img.src = objUrl;
    } catch (_) {
      // ignore; simulated canvas remains visible
    }
  }

  function stopStream() {
    if (state.streamRetryTimer) clearTimeout(state.streamRetryTimer);
    els.liveStream.removeAttribute('src');
    els.liveStream.classList.remove('active');
    state.streamActive = false;
  }

  // -------------------- Simulated Feed (Canvas) --------------------
  const sim = {
    ctx: null,
    w: 0,
    h: 0,
    t: 0,
    noiseSeed: 0,
    boxes: []
  };

  function initSim() {
    sim.ctx = els.simCanvas.getContext('2d');
    resizeSim();
    window.addEventListener('resize', resizeSim);
    // precompute moving target boxes
    sim.boxes = [
      { x: 0.18, y: 0.35, w: 0.18, h: 0.28, phase: 0, speed: 0.00035 },
      { x: 0.62, y: 0.42, w: 0.12, h: 0.22, phase: 2, speed: 0.00025 }
    ];
    requestAnimationFrame(drawSim);
  }

  function resizeSim() {
    const rect = els.videoFrame.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    sim.w = Math.max(320, Math.floor(rect.width * dpr));
    sim.h = Math.max(240, Math.floor(rect.height * dpr));
    els.simCanvas.width = sim.w;
    els.simCanvas.height = sim.h;
  }

  function drawSim(ts) {
    sim.t = ts || 0;
    const ctx = sim.ctx;
    const w = sim.w;
    const h = sim.h;
    if (!ctx || w === 0 || h === 0) { requestAnimationFrame(drawSim); return; }

    // Background gradient
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#101a2a');
    g.addColorStop(0.5, '#0a121d');
    g.addColorStop(1, '#070d16');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);

    // Perspective grid / ground plane
    ctx.save();
    ctx.strokeStyle = 'rgba(80, 110, 150, 0.18)';
    ctx.lineWidth = 1;
    const horizon = h * 0.42;
    for (let i = 0; i < 10; i++) {
      const y = horizon + (i * i) * (h * 0.008);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    // vertical perspective lines
    const vpX = w * 0.5;
    for (let i = -8; i <= 8; i++) {
      const xBottom = vpX + i * (w * 0.12);
      ctx.beginPath(); ctx.moveTo(vpX + i * 10, horizon); ctx.lineTo(xBottom, h); ctx.stroke();
    }
    ctx.restore();

    // Distant structures
    ctx.save();
    ctx.fillStyle = 'rgba(25, 38, 58, 0.9)';
    ctx.fillRect(w * 0.05, horizon - h * 0.12, w * 0.18, h * 0.12);
    ctx.fillRect(w * 0.28, horizon - h * 0.18, w * 0.1, h * 0.18);
    ctx.fillRect(w * 0.62, horizon - h * 0.14, w * 0.22, h * 0.14);
    ctx.fillStyle = 'rgba(90, 140, 190, 0.08)';
    for (let bx of [0.06, 0.29, 0.64]) {
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 3; c++) {
          ctx.fillRect(w * (bx + c * 0.025), horizon - h * (0.1 - r * 0.02), w * 0.012, h * 0.012);
        }
      }
    }
    ctx.restore();

    // Moving "target" silhouettes
    sim.boxes.forEach((b, idx) => {
      const drift = Math.sin(sim.t * b.speed + b.phase) * w * 0.06;
      const x = w * b.x + drift;
      const y = h * b.y + Math.sin(sim.t * b.speed * 0.7) * h * 0.01;
      const bw = w * b.w;
      const bh = h * b.h;
      // silhouette
      ctx.fillStyle = 'rgba(8, 14, 24, 0.55)';
      ctx.fillRect(x, y, bw, bh);
      // head
      ctx.beginPath();
      ctx.ellipse(x + bw * 0.5, y - bh * 0.08, bw * 0.18, bh * 0.1, 0, 0, Math.PI * 2);
      ctx.fill();
      // detection box
      const pulse = 0.45 + (Math.sin(sim.t * 0.002 + idx) + 1) * 0.15;
      ctx.strokeStyle = `rgba(56, 214, 214, ${pulse})`;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x - 6, y - bh * 0.2, bw + 12, bh + bh * 0.25);
      // label
      ctx.font = `${Math.max(10, Math.floor(w * 0.018))}px "IBM Plex Mono", monospace`;
      ctx.fillStyle = `rgba(56, 214, 214, ${pulse + 0.2})`;
      ctx.fillText(idx === 0 ? 'MOTION TRACK' : 'OBJECT', x - 4, y - bh * 0.2 - 8);
    });

    // Noise overlay
    const imageData = ctx.getImageData(0, 0, Math.min(w, 480), Math.min(h, 360));
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 16) {
      const n = (Math.random() - 0.5) * 18;
      data[i] += n; data[i + 1] += n; data[i + 2] += n;
    }
    // draw scaled noise back (cheap)
    const tmp = document.createElement('canvas');
    tmp.width = imageData.width; tmp.height = imageData.height;
    tmp.getContext('2d').putImageData(imageData, 0, 0);
    ctx.globalAlpha = 0.18;
    ctx.drawImage(tmp, 0, 0, w, h);
    ctx.globalAlpha = 1;

    // Scan lines
    ctx.fillStyle = 'rgba(0,0,0,0.12)';
    for (let y = 0; y < h; y += 4) {
      ctx.fillRect(0, y, w, 1);
    }

    // Vignette
    const vg = ctx.createRadialGradient(w * 0.5, h * 0.5, Math.min(w, h) * 0.2, w * 0.5, h * 0.5, Math.max(w, h) * 0.7);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.55)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, w, h);

    // Timestamp watermark (bottom-left inside canvas subtle)
    ctx.font = `${Math.max(10, Math.floor(w * 0.018))}px "IBM Plex Mono", monospace`;
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillText('SIMULATION MODE', 18, h - 18);

    requestAnimationFrame(drawSim);
  }

  // -------------------- Zoom --------------------
  function applyZoom(value) {
    state.zoom = Math.min(3, Math.max(1, Number(value)));
    els.zoomRange.value = String(state.zoom);
    els.zoomReadout.textContent = `${state.zoom.toFixed(1)}x`;
    els.hudZoom.textContent = `ZOOM ${state.zoom.toFixed(1)}x`;
    const t = `scale(${state.zoom})`;
    els.liveStream.style.transform = t;
    els.simCanvas.style.transform = t;
  }

  // -------------------- Chart --------------------
  function initChart() {
    const ctx = document.getElementById('eventsChart').getContext('2d');
    const gridColor = 'rgba(140, 160, 190, 0.12)';
    const tickColor = '#7f8da3';
    state.chart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: [],
        datasets: [
          { label: 'Info', data: [], backgroundColor: '#5c7fb8', borderRadius: 3, borderSkipped: false, stack: 'events', barPercentage: 0.7, categoryPercentage: 0.8 },
          { label: 'Warn', data: [], backgroundColor: '#f2b24a', borderRadius: 3, borderSkipped: false, stack: 'events', barPercentage: 0.7, categoryPercentage: 0.8 },
          { label: 'Critical', data: [], backgroundColor: '#f06565', borderRadius: 3, borderSkipped: false, stack: 'events', barPercentage: 0.7, categoryPercentage: 0.8 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 250 },
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#141c2b',
            borderColor: '#2a3852',
            borderWidth: 1,
            titleColor: '#e6edf7',
            bodyColor: '#c7d2e3',
            padding: 10,
            displayColors: true
          }
        },
        scales: {
          x: {
            stacked: true,
            grid: { display: false },
            ticks: { color: tickColor, font: { family: "'IBM Plex Mono', monospace", size: 10 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 12 },
            border: { color: gridColor }
          },
          y: {
            stacked: true,
            beginAtZero: true,
            grid: { color: gridColor },
            ticks: { color: tickColor, font: { family: "'IBM Plex Mono', monospace", size: 10 }, precision: 0 },
            border: { color: gridColor }
          }
        }
      }
    });
  }

  function renderChart(buckets) {
    if (!state.chart) return;
    state.chartData = buckets || [];
    const labels = state.chartData.map(b => {
      const d = new Date(b.hour);
      return d.toLocaleTimeString([], { hour: '2-digit', hour12: false });
    });
    state.chart.data.labels = labels;
    state.chart.data.datasets[0].data = state.chartData.map(b => b.INFO || 0);
    state.chart.data.datasets[1].data = state.chartData.map(b => b.WARN || 0);
    state.chart.data.datasets[2].data = state.chartData.map(b => b.CRITICAL || 0);
    state.chart.update();
  }

  async function refreshChart() {
    try {
      const buckets = await api('/api/events/stats/hourly');
      renderChart(buckets);
    } catch (err) {
      console.warn('Chart refresh failed:', err.message);
    }
  }

  // -------------------- Stats / KPIs --------------------
  async function refreshStats() {
    try {
      const s = await api('/api/events/stats/summary');
      els.kpiEvents24h.textContent = String(s.last24h ?? 0);
      els.kpiEvents1h.textContent = `${s.last1h ?? 0} in last hour`;
      els.kpiCritical.textContent = String(s.criticalUnacked ?? 0);
      els.kpiRelay.textContent = String(s.relayActivations24h ?? 0);

      // Alarm badge (unacked total)
      const unacked = s.unacknowledged ?? 0;
      els.alarmCount.textContent = String(unacked);
      els.alarmDot.className = `dot ${unacked > 0 ? (s.criticalUnacked > 0 ? 'dot-crimson' : 'dot-amber') : 'dot-online'}`;

      // Uptime (dashboard session)
      const uptimeSec = Math.floor((Date.now() - state.dashboardStart) / 1000);
      els.kpiUptime.textContent = fmtUptime(uptimeSec);
      els.kpiUptimeSub.textContent = 'Dashboard session';
    } catch (err) {
      console.warn('Stats refresh failed:', err.message);
    }
  }

  // -------------------- Events --------------------
  function normalizeEvent(e) {
    return {
      ...e,
      id: e._id || e.id,
      timestamp: e.timestamp || e.createdAt || new Date().toISOString()
    };
  }

  function upsertEvent(event) {
    const e = normalizeEvent(event);
    const idx = state.events.findIndex(x => (x._id || x.id) === e.id);
    if (idx >= 0) state.events[idx] = { ...state.events[idx], ...e };
    else state.events.unshift(e);
    // keep bounded
    if (state.events.length > 300) state.events.length = 300;
  }

  function filteredEvents() {
    return state.events.filter(e => {
      if (state.filter === 'ALL') return true;
      if (state.filter === 'UNACKED') return !e.acknowledged;
      return e.type === state.filter;
    });
  }

  function renderEvents() {
    const items = filteredEvents();
    els.eventList.innerHTML = '';
    if (items.length === 0) {
      els.eventEmpty.style.display = 'block';
      els.eventEmpty.querySelector('.event-empty-title').textContent =
        state.events.length === 0 ? 'No events yet' : 'No matching events';
      els.eventEmpty.querySelector('.event-empty-sub').textContent =
        state.events.length === 0
          ? 'Events from the ESP32 and operator actions will appear here in real time.'
          : 'Adjust the filter to see more events.';
      els.eventList.appendChild(els.eventEmpty);
      return;
    }

    const frag = document.createDocumentFragment();
    items.slice(0, 150).forEach(e => {
      const el = document.createElement('div');
      el.className = `event-item ${e.acknowledged ? '' : 'unacked'}`;
      el.dataset.id = e._id || e.id;

      const time = fmtDateTime(e.timestamp);
      const ackHtml = e.acknowledged
        ? `<span class="ack-badge">ACKED</span>`
        : `<button class="ack-btn" data-ack-id="${escapeHtml(e._id || e.id)}">Acknowledge</button>`;

      const snapIndicator = e.snapshotUrl
        ? `<span class="event-snapshot-indicator">⬒ SNAPSHOT</span>`
        : '';

      el.innerHTML = `
        <div class="event-severity ${escapeHtml(e.type || 'INFO')}"></div>
        <div class="event-main">
          <div class="event-topline">
            <span class="event-type ${escapeHtml(e.type || 'INFO')}">${escapeHtml(e.type || 'INFO')}</span>
            <span class="event-category">${escapeHtml(e.category || 'SYSTEM')}</span>
            ${snapIndicator}
            <span class="event-time">${escapeHtml(time)}</span>
          </div>
          <div class="event-message">${escapeHtml(e.message || '')}</div>
          <div class="event-meta">
            <span>SRC: ${escapeHtml(e.source || 'system')}</span>
            <span>NODE: ${escapeHtml(e.deviceId || 'esp32-cam-01')}</span>
          </div>
        </div>
        <div class="event-actions">${ackHtml}</div>
      `;

      // Click to open modal (but not when clicking ack button)
      el.addEventListener('click', (ev) => {
        const ackBtn = ev.target.closest('[data-ack-id]');
        if (ackBtn) return;
        openEventModal(e);
      });

      const ackBtn = el.querySelector('[data-ack-id]');
      if (ackBtn) {
        ackBtn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          await acknowledgeEvent(e._id || e.id);
        });
      }

      frag.appendChild(el);
    });
    els.eventList.appendChild(frag);
  }

  async function loadEvents() {
    try {
      const events = await api('/api/events?limit=200');
      state.events = (events || []).map(normalizeEvent);
      renderEvents();
    } catch (err) {
      console.warn('Failed to load events:', err.message);
      setFooterStatus('Failed to load events');
    }
  }

  async function acknowledgeEvent(id) {
    try {
      const updated = await api(`/api/events/${encodeURIComponent(id)}/ack`, {
        method: 'PATCH',
        body: JSON.stringify({ acknowledgedBy: 'operator' })
      });
      upsertEvent(updated);
      renderEvents();
      refreshStats();
    } catch (err) {
      toast('Acknowledge failed', err.message, 'WARN');
    }
  }

  async function acknowledgeAll() {
    try {
      await api('/api/events/ack-all', {
        method: 'POST',
        body: JSON.stringify({ acknowledgedBy: 'operator' })
      });
      // Update local state
      state.events.forEach(e => { e.acknowledged = true; e.acknowledgedAt = new Date().toISOString(); });
      renderEvents();
      refreshStats();
      toast('Events acknowledged', 'All alarms were marked as acknowledged.', 'SUCCESS');
    } catch (err) {
      toast('Action failed', err.message, 'WARN');
    }
  }

  // -------------------- Modal --------------------
  function openEventModal(event) {
    const e = normalizeEvent(event);
    els.modalEyebrow.textContent = `${e.type || 'INFO'} // ${e.category || 'SYSTEM'}`;
    els.modalTitle.textContent = e.message || 'Event detail';

    const snapHtml = e.snapshotUrl
      ? `<div style="margin-bottom:18px;">
           <img class="modal-snapshot" src="${escapeHtml(e.snapshotUrl)}" alt="Event snapshot" onerror="this.style.display='none'; this.insertAdjacentHTML('afterend','<div style=\\'padding:28px;text-align:center;color:#8a97ad;border:1px solid #1c2638;border-radius:8px;background:#0b101a;\\'>Snapshot unavailable</div>')" />
         </div>`
      : '';

    const meta = e.metadata && typeof e.metadata === 'object' ? JSON.stringify(e.metadata, null, 2) : String(e.metadata || '');

    els.modalBody.innerHTML = `
      ${snapHtml}
      <div class="modal-detail-grid">
        <div class="modal-detail">
          <span class="modal-detail-k">TIMESTAMP</span>
          <div class="modal-detail-v mono">${escapeHtml(fmtDateTime(e.timestamp))}</div>
        </div>
        <div class="modal-detail">
          <span class="modal-detail-k">SEVERITY / CATEGORY</span>
          <div class="modal-detail-v">${escapeHtml(e.type || 'INFO')} / ${escapeHtml(e.category || 'SYSTEM')}</div>
        </div>
        <div class="modal-detail">
          <span class="modal-detail-k">SOURCE</span>
          <div class="modal-detail-v mono">${escapeHtml(e.source || 'system')}</div>
        </div>
        <div class="modal-detail">
          <span class="modal-detail-k">DEVICE</span>
          <div class="modal-detail-v mono">${escapeHtml(e.deviceId || 'esp32-cam-01')}</div>
        </div>
        <div class="modal-detail">
          <span class="modal-detail-k">ACKNOWLEDGED</span>
          <div class="modal-detail-v">${e.acknowledged ? `Yes${e.acknowledgedAt ? ` (${escapeHtml(fmtDateTime(e.acknowledgedAt))})` : ''}${e.acknowledgedBy ? ` by ${escapeHtml(e.acknowledgedBy)}` : ''}` : 'No'}</div>
        </div>
        <div class="modal-detail">
          <span class="modal-detail-k">EVENT ID</span>
          <div class="modal-detail-v mono">${escapeHtml(e._id || e.id || '—')}</div>
        </div>
      </div>
      ${meta && meta !== '{}' && meta !== '' ? `
        <div class="modal-detail" style="margin-top:8px;">
          <span class="modal-detail-k">METADATA</span>
          <pre class="modal-detail-v mono" style="margin:0; white-space:pre-wrap; background:#0b101a; border:1px solid #1c2638; padding:12px; border-radius:6px; font-size:0.68rem; color:#b8c5d8;">${escapeHtml(meta)}</pre>
        </div>
      ` : ''}
      <div class="modal-actions">
        ${!e.acknowledged ? `<button class="btn btn-secondary" id="modalAckBtn">Acknowledge</button>` : ''}
        <button class="btn btn-ghost" id="modalCloseBtn2">Close</button>
      </div>
    `;

    const ackBtn = document.getElementById('modalAckBtn');
    if (ackBtn) ackBtn.addEventListener('click', async () => {
      await acknowledgeEvent(e._id || e.id);
      closeModal();
    });
    document.getElementById('modalCloseBtn2').addEventListener('click', closeModal);

    els.modal.classList.add('open');
    els.modal.setAttribute('aria-hidden', 'false');
  }

  function closeModal() {
    els.modal.classList.remove('open');
    els.modal.setAttribute('aria-hidden', 'true');
  }

  // -------------------- Sound (Web Audio) --------------------
  function ensureAudio() {
    if (!state.audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) state.audioCtx = new AC();
    }
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
  }

  function playCriticalAlert() {
    if (!state.soundEnabled) return;
    ensureAudio();
    const ctx = state.audioCtx;
    if (!ctx) return;

    const now = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.setValueAtTime(0.0001, now);
    master.gain.exponentialRampToValueAtTime(0.22, now + 0.02);
    master.gain.exponentialRampToValueAtTime(0.0001, now + 0.9);
    master.connect(ctx.destination);

    // Two-tone alert
    [0, 0.18, 0.36].forEach((offset, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'square';
      osc.frequency.setValueAtTime(i % 2 === 0 ? 880 : 660, now + offset);
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(1, now + offset + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.14);
      osc.connect(gain);
      gain.connect(master);
      osc.start(now + offset);
      osc.stop(now + offset + 0.16);
    });
  }

  // -------------------- Controls / Actions --------------------
  async function toggleArm() {
    if (!state.device) return;
    const next = !state.device.armed;
    try {
      els.armSwitch.disabled = true;
      const device = await api(`/api/devices/${encodeURIComponent(state.device.deviceId)}/arm`, {
        method: 'POST',
        body: JSON.stringify({ armed: next })
      });
      renderDevice(device);
      toast('System updated', next ? 'System armed.' : 'System disarmed.', next ? 'SUCCESS' : 'WARN');
      await Promise.all([loadEvents(), refreshStats()]);
    } catch (err) {
      toast('Arm toggle failed', err.message, 'WARN');
    } finally {
      els.armSwitch.disabled = false;
    }
  }

  async function setRelayState(action, pulseMs) {
    if (!state.device) return;
    const body = { state: action, triggeredBy: 'operator' };
    if (pulseMs) body.pulseMs = pulseMs;
    try {
      setRelayButtonsDisabled(true);
      const res = await api(`/api/devices/${encodeURIComponent(state.device.deviceId)}/relay`, {
        method: 'POST',
        body: JSON.stringify(body)
      });
      if (res.device) renderDevice(res.device);
      const label = action === 'pulse' ? `Relay pulse (${pulseMs}ms) sent` : `Relay ${action.toUpperCase()} sent`;
      toast('Relay command', label, 'INFO');
      // refresh events/stats shortly (auto-off will also create an event later)
      setTimeout(() => { loadEvents(); refreshStats(); }, 400);
      if (action === 'pulse') {
        setTimeout(() => { refreshDevice(); loadEvents(); refreshStats(); refreshChart(); }, pulseMs + 600);
      }
    } catch (err) {
      toast('Relay command failed', err.message, 'WARN');
    } finally {
      setRelayButtonsDisabled(false);
    }
  }

  function setRelayButtonsDisabled(disabled) {
    els.relayToggle.disabled = disabled;
    document.querySelectorAll('[data-pulse-ms]').forEach(btn => { btn.disabled = disabled; });
  }

  async function toggleFlash() {
    if (!state.device) return;
    const next = !state.device.flashOn;
    try {
      els.flashToggleBtn.disabled = true;
      const res = await api(`/api/devices/${encodeURIComponent(state.device.deviceId)}/flash`, {
        method: 'POST',
        body: JSON.stringify({ state: next ? 'on' : 'off' })
      });
      if (res.device) renderDevice(res.device);
      toast('Flash LED', next ? 'Flash turned ON.' : 'Flash turned OFF.', 'INFO');
      loadEvents();
    } catch (err) {
      toast('Flash command failed', err.message, 'WARN');
    } finally {
      els.flashToggleBtn.disabled = false;
    }
  }

  async function captureSnapshot() {
    if (!state.device) return;
    try {
      els.snapshotBtn.disabled = true;
      els.snapshotBtn.textContent = 'Capturing…';
      const res = await api(`/api/devices/${encodeURIComponent(state.device.deviceId)}/snapshot`, {
        method: 'POST',
        body: JSON.stringify({})
      });
      toast(res.queued ? 'Snapshot requested' : 'Snapshot captured', res.queued ? 'ESP32 will upload it shortly.' : 'Frame saved to event log.', 'SUCCESS');
      await Promise.all([loadEvents(), refreshStats(), refreshChart()]);
      if (res.event) openEventModal(res.event);
    } catch (err) {
      toast('Snapshot failed', err.message, 'WARN');
      await loadEvents();
    } finally {
      els.snapshotBtn.disabled = false;
      els.snapshotBtn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style="vertical-align:-2px"><circle cx="12" cy="13" r="3.5" stroke="currentColor" stroke-width="1.5"/><path d="M4 8h3l1.5-2h7L17 8h3v10H4V8Z" stroke="currentColor" stroke-width="1.5"/></svg>
        Capture Snapshot`;
    }
  }

  // -------------------- Automation Rule --------------------
  async function loadRule() {
    try {
      const rules = await api('/api/automations');
      state.rule = (rules || [])[0] || null;
      renderRule();
    } catch (err) {
      console.warn('Failed to load rules:', err.message);
    }
  }

  function renderRule() {
    const rule = state.rule;
    if (!rule) {
      els.ruleDescription.textContent = 'No automation rule configured.';
      els.ruleToggleText.textContent = 'N/A';
      els.ruleToggleBtn.classList.add('off');
      els.ruleToggleBtn.disabled = true;
      els.ruleMeta.textContent = '—';
      return;
    }
    els.ruleToggleBtn.disabled = false;
    const enabled = !!rule.enabled;
    els.ruleToggleBtn.classList.toggle('off', !enabled);
    els.ruleToggleBtn.setAttribute('aria-pressed', String(enabled));
    els.ruleToggleText.textContent = enabled ? 'ENABLED' : 'DISABLED';

    const trigger = rule.trigger || {};
    const action = rule.action || {};
    const actionLabel = action.type === 'RELAY_PULSE'
      ? `pulse ${action.target || 'relay1'} for ${((action.durationMs || 10000) / 1000).toFixed(0)}s`
      : `${action.type} on ${action.target || 'relay1'}`;
    els.ruleDescription.textContent = `When ${trigger.eventType || 'CRITICAL'}${trigger.category && trigger.category !== 'ANY' ? ` / ${trigger.category}` : ''} alarm triggers → ${actionLabel}`;
    els.ruleMeta.textContent = `Cooldown ${(rule.cooldownMs || 0) / 1000}s · ${rule.name}`;
  }

  async function toggleRule() {
    if (!state.rule) return;
    try {
      els.ruleToggleBtn.disabled = true;
      const updated = await api(`/api/automations/${encodeURIComponent(state.rule._id)}/toggle`, { method: 'POST', body: '{}' });
      state.rule = updated;
      renderRule();
      toast('Automation rule', updated.enabled ? 'Rule enabled.' : 'Rule disabled.', 'INFO');
    } catch (err) {
      toast('Rule update failed', err.message, 'WARN');
    } finally {
      els.ruleToggleBtn.disabled = false;
    }
  }

  // -------------------- Data loading --------------------
  async function refreshDevice() {
    try {
      const device = await api('/api/devices/esp32-cam-01');
      renderDevice(device);
    } catch (err) {
      console.warn('Device refresh failed:', err.message);
    }
  }

  async function refreshAll() {
    await Promise.allSettled([refreshDevice(), refreshStats(), loadEvents(), refreshChart(), loadRule(), loadFeatureSettings()]);
  }

  async function loadConfig() {
    try {
      const cfg = await api('/api/config');
      state.config = cfg;
      if (cfg && cfg.user) {
        state.user = cfg.user;
        renderUserMenu();
      }
      return cfg;
    } catch (_) {
      state.config = {};
      return state.config;
    }
  }

  async function loadMe() {
    try {
      const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return null;
      state.user = data.user;
      state.csrfToken = data.csrfToken || state.csrfToken;
      renderUserMenu();
      return data.user;
    } catch (_) {
      return null;
    }
  }

  function renderUserMenu() {
    const user = state.user;
    if (!user) return;
    const name = user.username || 'operator';
    const initials = name.slice(0, 2).toUpperCase();
    if (els.userAvatar) els.userAvatar.textContent = initials;
    if (els.userMenuName) els.userMenuName.textContent = name;
    if (els.userMenuFull) els.userMenuFull.textContent = name;
    if (els.userMenuRole) els.userMenuRole.textContent = (user.role || 'operator').toUpperCase();
  }

  function openChangePassword() {
    if (!els.changePasswordModal) return;
    els.changePasswordModal.classList.add('open');
    els.changePasswordModal.setAttribute('aria-hidden', 'false');
    if (els.changePasswordError) { els.changePasswordError.textContent = ''; els.changePasswordError.style.display = 'none'; }
    if (els.changePasswordSuccess) { els.changePasswordSuccess.textContent = ''; els.changePasswordSuccess.style.display = 'none'; }
    const f = els.changePasswordForm;
    if (f) f.reset();
  }
  function closeChangePassword() {
    if (!els.changePasswordModal) return;
    els.changePasswordModal.classList.remove('open');
    els.changePasswordModal.setAttribute('aria-hidden', 'true');
  }

  // -------------------- Socket.IO --------------------
  function initSocket() {
    if (typeof io !== 'function') {
      console.warn('Socket.IO client not available, falling back to polling only.');
      return;
    }
    const socket = io({ transports: ['websocket', 'polling'] });

    socket.on('connect', () => {
      setFooterStatus('Connected (real-time)');
    });
    socket.on('disconnect', () => {
      setFooterStatus('Disconnected — retrying...');
    });

    socket.on('device:update', (device) => {
      renderDevice(device);
      upsertMobileDevice(device);
    });

    socket.on('event:new', (event) => {
      upsertEvent(event);
      renderEvents();
      refreshStats();
      // Update chart incrementally by refreshing (simple & accurate)
      refreshChart();

      if (event.type === 'CRITICAL') {
        playCriticalAlert();
        toast('CRITICAL ALERT', event.message || 'Critical event received', 'CRITICAL');
      } else if (event.type === 'WARN') {
        toast('Warning', event.message || 'Warning event received', 'WARN');
      }
    });

    socket.on('event:update', (event) => {
      upsertEvent(event);
      renderEvents();
      refreshStats();
    });

    socket.on('events:bulk-ack', () => {
      state.events.forEach(e => { e.acknowledged = true; });
      renderEvents();
      refreshStats();
    });
  }

  // -------------------- Auth / User menu --------------------
  function toggleUserMenu(open) {
    if (!els.userMenuDropdown || !els.userMenuBtn) return;
    const willOpen = typeof open === 'boolean' ? open : !els.userMenuDropdown.classList.contains('open');
    els.userMenuDropdown.classList.toggle('open', willOpen);
    els.userMenuBtn.setAttribute('aria-expanded', String(willOpen));
    els.userMenuDropdown.setAttribute('aria-hidden', String(!willOpen));
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST', body: '{}' }); } catch (_) {}
    window.location.href = '/login.html';
  }

  async function submitChangePassword(e) {
    e.preventDefault();
    const currentPassword = document.getElementById('currentPassword').value;
    const newPassword = document.getElementById('newPassword').value;
    const confirmNewPassword = document.getElementById('confirmNewPassword').value;
    const errEl = els.changePasswordError;
    const okEl = els.changePasswordSuccess;
    errEl.style.display = 'none'; errEl.textContent = '';
    okEl.style.display = 'none'; okEl.textContent = '';
    if (!currentPassword || !newPassword || !confirmNewPassword) { errEl.textContent = 'All password fields are required.'; errEl.style.display = 'block'; return; }
    if (newPassword !== confirmNewPassword) { errEl.textContent = 'New password and confirmation do not match.'; errEl.style.display = 'block'; return; }
    if (newPassword === currentPassword) { errEl.textContent = 'New password must be different from current password.'; errEl.style.display = 'block'; return; }
    if (newPassword.length < 12) { errEl.textContent = 'Password must be at least 12 characters.'; errEl.style.display = 'block'; return; }
    els.changePasswordSubmitBtn.disabled = true;
    els.changePasswordSubmitBtn.textContent = 'Updating...';
    try {
      const res = await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword, confirmNewPassword }) });
      if (res && res.csrfToken) state.csrfToken = res.csrfToken;
      okEl.textContent = 'Password changed. Other sessions were invalidated.'; okEl.style.display = 'block';
      els.changePasswordForm.reset();
      toast('Password updated', 'Your password was changed successfully.', 'INFO');
      setTimeout(closeChangePassword, 900);
    } catch (err) {
      errEl.textContent = err.message || 'Could not change password.'; errEl.style.display = 'block';
    } finally {
      els.changePasswordSubmitBtn.disabled = false;
      els.changePasswordSubmitBtn.textContent = 'Update Password';
    }
  }

  // -------------------- Mobile camera (WebRTC receiver) --------------------
  function setMobileStatus(status, text) {
    state.mobile.status = status;
    if (els.mobileMetaStatus) els.mobileMetaStatus.textContent = (text || status).toUpperCase();
    if (els.mobileStatusBadge) {
      els.mobileStatusBadge.textContent = (text || status).toUpperCase();
      els.mobileStatusBadge.className = 'badge ' + (status === 'live' ? 'badge-ok' : status === 'waiting' ? 'badge-warn' : status === 'disconnected' ? 'badge-warn' : status === 'error' ? 'badge-danger' : 'badge-muted');
    }
    if (els.mobilePlaceholderText) {
      const map = { idle:'Add a mobile camera to stream from a phone over WebRTC.', waiting:'Waiting for phone to scan QR and connect...', live:'Mobile camera is live.', disconnected:'Mobile camera disconnected. Click Reconnect to issue a new QR.', error:'Mobile camera error. Click Reconnect to try again.' };
      els.mobilePlaceholderText.textContent = map[status] || text || status;
    }
    if (els.mobilePlaceholder) els.mobilePlaceholder.style.display = status === 'live' ? 'none' : 'flex';
    if (els.mobileLive) els.mobileLive.style.opacity = status === 'live' ? '1' : '0';
  }
  function updateMobileActualUi(actual, settings) {
    if (actual) state.mobile.actual = actual;
    if (settings) { state.mobile.settings = { ...state.mobile.settings, ...settings }; saveMobileSettings(); syncMobileSettingsUi(); }
    const a = state.mobile.actual || {};
    const s = state.mobile.settings || {};
    const resText = (a.width && a.height) ? `${a.width}×${a.height}` : '—';
    const fpsText = a.frameRate ? `${Math.round(a.frameRate)} fps` : (s.frameRate ? `${s.frameRate} fps (req)` : '—');
    const facingText = a.facingMode || s.facingMode || '—';
    if (els.mobileMetaRes) els.mobileMetaRes.textContent = resText;
    if (els.mobileMetaFps) els.mobileMetaFps.textContent = fpsText;
    if (els.mobileMetaFacing) els.mobileMetaFacing.textContent = facingText;
    if (els.mobileHudRes) els.mobileHudRes.textContent = resText;
    if (els.mobileHudFps) els.mobileHudFps.textContent = fpsText;
    if (els.mobileHudFacing) els.mobileHudFacing.textContent = facingText;
  }
  function syncMobileSettingsUi() {
    const s = state.mobile.settings || {};
    if (els.mobileFacingSelect) els.mobileFacingSelect.value = s.facingMode || 'environment';
    if (els.mobileResSelect) els.mobileResSelect.value = s.resolution || '1280x720';
    if (els.mobileFpsSelect) els.mobileFpsSelect.value = String(s.frameRate || 30);
  }
  function readMobileSettingsUi() {
    const facingMode = els.mobileFacingSelect?.value === 'user' ? 'user' : 'environment';
    const resolution = ['640x480','1280x720','1920x1080','auto'].includes(els.mobileResSelect?.value) ? els.mobileResSelect.value : '1280x720';
    const frameRate = [15,24,30].includes(Number(els.mobileFpsSelect?.value)) ? Number(els.mobileFpsSelect.value) : 30;
    state.mobile.settings = { facingMode, resolution, frameRate }; saveMobileSettings(); return state.mobile.settings;
  }
  function mobileSettingsToPayload(settings) {
    const s = settings || state.mobile.settings || {};
    const payload = { facingMode: s.facingMode === 'user' ? 'user' : 'environment', frameRate: [15,24,30].includes(Number(s.frameRate)) ? Number(s.frameRate) : 30 };
    if (s.resolution === 'auto') payload.resolution = 'auto';
    else { const m = String(s.resolution || '1280x720').match(/^(\d+)x(\d+)$/); if (m) { payload.width = Number(m[1]); payload.height = Number(m[2]); } else { payload.width = 1280; payload.height = 720; } }
    return payload;
  }
  function sendMobileControl(msg) {
    const conn = state.mobile.dataConn;
    if (!conn || !conn.open) { if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = 'No control channel to phone yet. Wait for connection.'; return false; }
    try { conn.send(msg); return true; } catch (err) { console.warn('[mobile] send failed', err); return false; }
  }
  function pollMobileTrackSettings() {
    const stream = state.mobile.stream; if (!stream) return;
    const track = stream.getVideoTracks()[0]; if (!track || !track.getSettings) return;
    const s = track.getSettings();
    updateMobileActualUi({ width: s.width||0, height: s.height||0, frameRate: s.frameRate?Math.round(s.frameRate):0, facingMode: s.facingMode || state.mobile.settings.facingMode || '', deviceId: s.deviceId||'' });
  }
  async function waitForPeerOpen(peer) {
    if (peer.open && peer.id) return peer.id;
    return await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Peer signaling connection timed out.')), 15000);
      peer.once('open', (id) => { clearTimeout(t); resolve(id); });
      peer.once('error', (err) => { clearTimeout(t); reject(err); });
    });
  }
  function renderMobileQr(url) {
    if (!els.mobileQrCode) return;
    els.mobileQrCode.innerHTML = '';
    if (typeof QRCode === 'undefined') els.mobileQrCode.innerHTML = '<div class="muted small">QR library unavailable. Use the link below.</div>';
    else new QRCode(els.mobileQrCode, { text: url, width: 180, height: 180, correctLevel: QRCode.CorrectLevel.M });
    if (els.mobileQrWrap) els.mobileQrWrap.style.display = 'block';
    if (els.mobileCameraLink) { els.mobileCameraLink.href = url; els.mobileCameraLink.textContent = url; }
  }
  function wireMobileDataConn(conn) {
    state.mobile.dataConn = conn;
    conn.on('open', () => {
      if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = 'Phone connected. Settings changes can be sent live.';
      sendMobileControl({ type: 'setVideo', ...mobileSettingsToPayload(state.mobile.settings) });
      sendMobileControl({ type: 'getStatus' });
    });
    conn.on('data', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'status' || msg.type === 'settings-applied' || msg.type === 'hello') {
        if (msg.actual) updateMobileActualUi(msg.actual, msg.settings);
        if (msg.settings && !msg.actual) updateMobileActualUi(null, msg.settings);
        if (msg.type === 'settings-applied' && msg.ok === false && msg.error) toast('Mobile camera setting failed', msg.error, 'WARN');
      }
    });
    conn.on('close', () => { if (state.mobile.dataConn === conn) state.mobile.dataConn = null; if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = 'Control channel disconnected (video may still work).'; });
    conn.on('error', (err) => console.warn('[mobile] data error', err));
  }
  function handleMobileDisconnect(reason) {
    if (state.mobile.status === 'idle') return;
    setMobileStatus('disconnected', 'Disconnected');
    syncMobileMotionDetection();
    if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = `Disconnected: ${reason}. Use Reconnect to issue a new QR.`;
    if (state.mobile.stream) { try { state.mobile.stream.getTracks().forEach(t => t.stop()); } catch (_) {} state.mobile.stream = null; }
    if (els.mobileLive) els.mobileLive.srcObject = null;
  }
  function ensureMobilePeer() {
    if (state.mobile.peer && !state.mobile.peer.destroyed) return state.mobile.peer;
    if (typeof Peer === 'undefined') throw new Error('PeerJS library not loaded.');
    const cfg = state.config || {};
    const peer = new Peer(undefined, {
      host: cfg.peer?.host || window.location.hostname,
      port: cfg.peer?.port || 443,
      path: cfg.peer?.path || '/peerjs',
      secure: cfg.peer?.secure !== false,
      config: { iceServers: cfg.iceServers || [] },
      debug: 0
    });
    state.mobile.peer = peer;
    peer.on('open', (id) => { if (els.mobilePeerLabel) els.mobilePeerLabel.textContent = `PEER ${id.slice(0, 8)}`; });
    peer.on('call', (call) => {
      try { call.answer(); } catch (err) { console.error('Failed to answer call', err); }
      state.mobile.call = call;
      call.on('stream', (remoteStream) => {
        state.mobile.stream = remoteStream;
        if (els.mobileLive) { els.mobileLive.srcObject = remoteStream; els.mobileLive.muted = true; els.mobileLive.play().catch(() => {}); }
        setMobileStatus('live', 'Live');
        syncMobileMotionDetection();
        if (els.mobileQrWrap) els.mobileQrWrap.style.display = 'none';
        toast('Mobile camera connected', 'Live phone stream is active.', 'INFO');
        setTimeout(() => sendMobileControl({ type: 'getStatus' }), 500);
        pollMobileTrackSettings();
      });
      call.on('close', () => handleMobileDisconnect('Call closed'));
      call.on('error', (err) => { console.error('[mobile] call error', err); handleMobileDisconnect('Call error'); });
    });
    peer.on('connection', (conn) => wireMobileDataConn(conn));
    peer.on('disconnected', () => { try { if (!peer.destroyed) peer.reconnect(); } catch (_) {} });
    peer.on('error', (err) => {
      console.error('[mobile] peer error', err);
      const msg = (err && err.type) ? `Peer error: ${err.type}` : 'Peer connection error';
      if (state.mobile.status !== 'live') { setMobileStatus('error', 'Error'); if (els.mobilePlaceholderText) els.mobilePlaceholderText.textContent = msg + '. Click Reconnect.'; }
    });
    return peer;
  }
  function renderMobileDevices() {
    if (!els.mobileDeviceBanner) return;
    const devices = state.mobileDevices || [];
    const active = devices[0];
    els.mobileDeviceBanner.hidden = !active;
    if (!active) return;
    els.mobileDeviceBannerTitle.textContent = `Reconnect ${active.name || active.deviceId}`;
    els.mobileDeviceBannerText.textContent = active.online
      ? 'Saved mobile camera online — tap to restore live video without re-pairing.'
      : 'Saved mobile camera paused — tap to restore with the same device identity.';
    els.mobileDeviceReconnectBtn.textContent = `Reconnect ${active.name || active.deviceId}`;
    if (els.mobileDeviceList) {
      els.mobileDeviceList.innerHTML = devices.map(d =>
        `<span class="mobile-device-chip ${d.online ? 'online' : ''}">${escapeHtml(d.name || d.deviceId)} · ${d.online ? 'ONLINE' : 'OFFLINE'}</span>`
      ).join('');
    }
  }

  function upsertMobileDevice(device) {
    if (!device || device.kind !== 'mobile') return;
    const idx = state.mobileDevices.findIndex(d => d.deviceId === device.deviceId);
    if (idx >= 0) state.mobileDevices[idx] = device;
    else state.mobileDevices.unshift(device);
    renderMobileDevices();
  }

  async function loadMobileDevices() {
    try {
      const devices = await api('/api/devices');
      state.mobileDevices = (Array.isArray(devices) ? devices : [])
        .filter(d => d && d.kind === 'mobile')
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
      renderMobileDevices();
    } catch (_) {}
  }

  async function createMobileCameraSession(deviceId) {
    try {
      if (!state.config || !state.config.peer) await loadConfig();
      const peer = ensureMobilePeer();
      const peerId = await waitForPeerOpen(peer);
      setMobileStatus('waiting', 'Waiting');
      if (els.mobilePlaceholderText) els.mobilePlaceholderText.textContent = 'Creating secure camera link...';
      const session = await api('/api/camera/session', {
        method: 'POST',
        body: JSON.stringify(deviceId ? { peerId, deviceId } : { peerId })
      });
      state.mobile.session = session;
      renderMobileQr(session.cameraUrl);
      if (els.mobilePlaceholderText) els.mobilePlaceholderText.textContent = 'Scan this QR code with the phone camera to connect.';
      if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = 'Waiting for phone to join...';
      toast('Mobile camera link ready', 'Scan the QR code with your phone.', 'INFO');
    } catch (err) {
      console.error('[mobile] create session failed', err);
      setMobileStatus('error', 'Error');
      toast('Mobile camera setup failed', err.message || 'Could not create session', 'CRITICAL');
      if (els.mobilePlaceholderText) els.mobilePlaceholderText.textContent = (err.message || 'Failed to create camera session') + ' Click Reconnect.';
    }
  }
  async function reconnectMobileCamera() {
    try { if (state.mobile.call) state.mobile.call.close(); } catch (_) {}
    try { if (state.mobile.dataConn) state.mobile.dataConn.close(); } catch (_) {}
    try { if (state.mobile.stream) state.mobile.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
    state.mobile.call = null; state.mobile.dataConn = null; state.mobile.stream = null; state.mobile.actual = null;
    if (els.mobileLive) els.mobileLive.srcObject = null;
    updateMobileActualUi(null, state.mobile.settings);
    await createMobileCameraSession();
  }
  async function applyMobileSettings() {
    readMobileSettingsUi();
    const payload = { type: 'setVideo', ...mobileSettingsToPayload(state.mobile.settings) };
    const ok = sendMobileControl(payload);
    if (ok) { toast('Settings sent', 'Requested camera settings change on phone.', 'INFO'); if (els.mobileSettingsStatus) els.mobileSettingsStatus.textContent = 'Settings sent to phone. Waiting for confirmation...'; }
    else toast('Not connected', 'No phone control channel. Connect a phone first.', 'WARN');
  }
  function takeMobileSnapshot() {
    const video = els.mobileLive;
    if (!video || !state.mobile.stream || state.mobile.status !== 'live') { toast('No mobile stream', 'Connect a mobile camera first.', 'WARN'); return; }
    const w = video.videoWidth || 1280; const h = video.videoHeight || 720;
    const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    const a = document.createElement('a'); a.href = dataUrl; a.download = `mobile_snapshot_${Date.now()}.jpg`; a.click();
    api('/api/camera-media/snapshot', { method: 'POST', body: JSON.stringify({ imageDataUrl: dataUrl, sourcePeerId: state.mobile.peer?.id || null, deviceId: 'mobile-cam-01', label: `${w}x${h}` }) })
      .then(() => { toast('Snapshot saved', 'Mobile camera snapshot saved to uploads.', 'INFO'); loadEvents(); })
      .catch((err) => { console.warn('Snapshot upload failed:', err.message); toast('Snapshot saved locally', 'Server save failed, but file was downloaded.', 'WARN'); });
  }
  async function startMobileRecording() {
    const stream = state.mobile.stream;
    if (!stream || state.mobile.status !== 'live') { toast('No mobile stream', 'Connect a mobile camera first.', 'WARN'); return; }
    if (typeof MediaRecorder === 'undefined') { toast('Recording unsupported', 'MediaRecorder is not supported in this browser.', 'WARN'); return; }
    const mimeCandidates = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'];
    let mimeType = ''; for (const m of mimeCandidates) { if (MediaRecorder.isTypeSupported(m)) { mimeType = m; break; } }
    try {
      state.mobile.recordedChunks = [];
      const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      state.mobile.recorder = rec;
      rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) state.mobile.recordedChunks.push(e.data); };
      rec.onstop = async () => {
        const blob = new Blob(state.mobile.recordedChunks, { type: mimeType || 'video/webm' });
        state.mobile.recordedChunks = []; state.mobile.recording = false;
        if (els.mobileRecordBtn) { els.mobileRecordBtn.textContent = 'Record clip'; els.mobileRecordBtn.classList.remove('recording'); }
        const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `mobile_clip_${Date.now()}.webm`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
        try {
          const csrf = getCsrfToken();
          const res = await fetch(`/api/camera-media/clip?deviceId=mobile-cam-01&sourcePeerId=${encodeURIComponent(state.mobile.peer?.id || '')}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': mimeType || 'video/webm', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: blob });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || 'Upload failed');
          toast('Clip saved', 'Mobile clip saved to uploads.', 'INFO'); loadEvents();
        } catch (err) { console.warn('Clip upload failed:', err.message); toast('Clip saved locally', 'Server upload failed, but clip was downloaded.', 'WARN'); }
      };
      rec.start(1000);
      state.mobile.recording = true;
      if (els.mobileRecordBtn) { els.mobileRecordBtn.textContent = 'Stop recording'; els.mobileRecordBtn.classList.add('recording'); }
      toast('Recording started', 'Mobile stream recording is in progress.', 'INFO');
    } catch (err) { console.error('MediaRecorder error', err); toast('Recording failed', err.message || 'Could not start recording.', 'CRITICAL'); }
  }
  function stopMobileRecording() { try { if (state.mobile.recorder && state.mobile.recorder.state !== 'inactive') state.mobile.recorder.stop(); } catch (err) { console.error('Stop recording error', err); } }
  async function toggleMobileRecording() { if (state.mobile.recording) { stopMobileRecording(); return; } await startMobileRecording(); }

  async function loadFeatureSettings() {
    const [systemRes, retentionRes, esp32CamRes, mobileCamRes] = await Promise.allSettled([
      api('/api/settings/system'),
      api('/api/admin/retention/status'),
      api('/api/settings/cameras/esp32-cam-01'),
      api('/api/settings/cameras/mobile-cam-01')
    ]);

    if (systemRes.status === 'fulfilled') {
      const s = systemRes.value;
      state.system = {
        relayTriggerSource: s.relayTriggerSource || 'esp32',
        relayDebounceMs: Number(s.relayDebounceMs || 3000),
        retentionDays: Number(s.retentionDays ?? 30),
        retentionDryRunDefault: !!s.retentionDryRunDefault,
        retentionEnabledDb: !!s.retentionEnabledDb,
        retentionEnv: s.retentionEnv || null
      };
      if (els.relaySourceSelect) els.relaySourceSelect.value = state.system.relayTriggerSource;
      if (els.relayDebounceInput) els.relayDebounceInput.value = String(state.system.relayDebounceMs);
      if (els.retentionDaysInput) els.retentionDaysInput.value = String(state.system.retentionDays);
      if (els.retentionDryRunSelect) els.retentionDryRunSelect.value = String(state.system.retentionDryRunDefault);
      if (els.retentionEnabledSelect) els.retentionEnabledSelect.value = String(state.system.retentionEnabledDb);
      if (els.retentionStatus && state.system.retentionEnv) {
        els.retentionStatus.textContent = `Schedule ${state.system.retentionEnv.cron} · env gate ${state.system.retentionEnv.enabled ? 'ON' : 'OFF'} · ${state.system.retentionEnv.dryRunDefault ? 'dry-run default' : 'live default'}`;
      }
    }

    if (esp32CamRes.status === 'fulfilled') {
      const s = esp32CamRes.value;
      if (els.esp32ResolutionSelect) els.esp32ResolutionSelect.value = (s.resolution || 'VGA').toUpperCase();
      if (els.esp32QualityInput) els.esp32QualityInput.value = String(s.jpegQuality ?? 12);
    }

    if (mobileCamRes.status === 'fulfilled') {
      const md = mobileCamRes.value.motionDetection || {};
      state.mobile.motion.settings = md;
      state.mobile.motion.enabled = !!md.enabled;
      if (els.mobileMotionEnabled) els.mobileMotionEnabled.checked = !!md.enabled;
      if (els.mobileMotionSensitivity) els.mobileMotionSensitivity.value = String(md.sensitivity ?? 45);
      if (els.mobileMotionCooldown) els.mobileMotionCooldown.value = String(md.cooldownMs ?? 3000);
      if (els.mobileMotionRecordClip) els.mobileMotionRecordClip.checked = !!md.recordClip;
      syncMobileMotionDetection();
    }

    if (retentionRes.status === 'fulfilled' && Array.isArray(retentionRes.value.lastRuns) && retentionRes.value.lastRuns.length && els.retentionStatus) {
      const last = retentionRes.value.lastRuns[0];
      els.retentionStatus.textContent = `${els.retentionStatus.textContent} · last run ${fmtRelative(last.startedAt)} (${last.status}, ${last.deleted || 0} deleted)`;
    }
  }

  async function saveSystemPolicy() {
    if (!els.relaySourceSelect || !els.relayDebounceInput) return;
    const source = String(els.relaySourceSelect.value);
    const debounceMs = Number(els.relayDebounceInput.value);
    if (!['esp32', 'mobile', 'both', 'none'].includes(source)) {
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = 'Invalid relay source.';
      return;
    }
    if (!Number.isFinite(debounceMs) || debounceMs < 250 || debounceMs > 60000) {
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = 'Debounce must be between 250 and 60000 ms.';
      return;
    }
    try {
      await api('/api/settings/system', { method: 'PATCH', body: JSON.stringify({ relayTriggerSource: source, relayDebounceMs: debounceMs }) });
      state.system.relayTriggerSource = source;
      state.system.relayDebounceMs = debounceMs;
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = `Policy saved · ${source} · ${debounceMs}ms debounce`;
      toast('Policy saved', 'Relay trigger policy updated.', 'INFO');
    } catch (err) {
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = err.message || 'Save failed';
    }
  }

  async function applyEsp32Resolution() {
    if (!els.esp32ResolutionSelect || !els.esp32QualityInput) return;
    const resolution = String(els.esp32ResolutionSelect.value);
    const jpegQuality = Number(els.esp32QualityInput.value);
    if (!Number.isFinite(jpegQuality) || jpegQuality < 10 || jpegQuality > 63) {
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = 'JPEG quality must be between 10 and 63.';
      return;
    }
    if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = 'Applying resolution…';
    try {
      const data = await api('/api/cameras/esp32-cam-01/esp32/resolution', {
        method: 'POST',
        body: JSON.stringify({ resolution, jpegQuality })
      });
      const applied = data.applied || {};
      if (els.systemSettingsStatus) {
        els.systemSettingsStatus.textContent = data.mode === 'cloud-queue'
          ? `Queued ${resolution} q=${jpegQuality}; ESP32 will apply on next poll.`
          : `Applied ${applied.frameSize || resolution} q=${applied.quality ?? jpegQuality}.`;
      }
      toast('Resolution update', data.mode === 'cloud-queue' ? 'Queued for ESP32.' : 'Applied on ESP32.', 'INFO');
    } catch (err) {
      if (els.systemSettingsStatus) els.systemSettingsStatus.textContent = err.message || 'Resolution update failed';
      toast('Resolution failed', err.message || 'Could not update ESP32', 'CRITICAL');
    }
  }

  async function saveRetentionPolicy() {
    if (!els.retentionDaysInput || !els.retentionDryRunSelect || !els.retentionEnabledSelect) return;
    const payload = {
      retentionDays: Number(els.retentionDaysInput.value),
      retentionDryRunDefault: els.retentionDryRunSelect.value === 'true',
      retentionEnabled: els.retentionEnabledSelect.value === 'true'
    };
    if (!Number.isFinite(payload.retentionDays) || payload.retentionDays < 0 || payload.retentionDays > 3650) {
      if (els.retentionStatus) els.retentionStatus.textContent = 'Retention must be between 0 and 3650 days.';
      return;
    }
    try {
      await api('/api/admin/retention/settings', { method: 'PATCH', body: JSON.stringify(payload) });
      state.system.retentionDays = payload.retentionDays;
      state.system.retentionDryRunDefault = payload.retentionDryRunDefault;
      state.system.retentionEnabledDb = payload.retentionEnabled;
      if (els.retentionStatus) els.retentionStatus.textContent = 'Retention policy saved. Live deletion still requires RETENTION_ENABLED=true on the server.';
      toast('Retention saved', 'Retention policy updated.', 'INFO');
    } catch (err) {
      if (els.retentionStatus) els.retentionStatus.textContent = err.message || 'Save failed';
    }
  }

  async function runRetentionNow(dryRun) {
    if (els.retentionStatus) els.retentionStatus.textContent = dryRun ? 'Running dry run…' : 'Running deletion…';
    try {
      const result = await api('/api/admin/retention/run', { method: 'POST', body: JSON.stringify({ dryRun }) });
      const run = result.run || {};
      if (els.retentionStatus) {
        els.retentionStatus.textContent = result.skipped
          ? `Skipped: ${result.reason}`
          : `${dryRun ? 'Dry run' : 'Run'} complete · scanned ${run.scanned || 0} · ${dryRun ? 'would delete' : 'deleted'} ${run.deleted || 0} · freed ${run.freedBytes || 0} bytes`;
      }
      toast(dryRun ? 'Dry run complete' : 'Retention run complete', `${run.deleted || 0} events processed.`, 'INFO');
    } catch (err) {
      if (els.retentionStatus) els.retentionStatus.textContent = err.message || 'Retention run failed';
    }
  }

  function readMobileMotionPolicy() {
    const sensitivity = Math.min(100, Math.max(1, Number(els.mobileMotionSensitivity?.value || 45)));
    const cooldownMs = Math.min(60000, Math.max(500, Number(els.mobileMotionCooldown?.value || 3000)));
    return {
      enabled: !!els.mobileMotionEnabled?.checked,
      sensitivity,
      minChangedRatio: Math.max(0.001, sensitivity / 5000),
      cooldownMs,
      recordClip: !!els.mobileMotionRecordClip?.checked,
      clipMs: 5000,
      zone: { enabled: false, x: 0, y: 0, w: 1, h: 1 }
    };
  }

  async function saveMobileMotionPolicy() {
    const policy = readMobileMotionPolicy();
    try {
      await api('/api/settings/cameras/mobile-cam-01', { method: 'PATCH', body: JSON.stringify({ motionDetection: policy }) });
      state.mobile.motion.settings = policy;
      state.mobile.motion.enabled = policy.enabled;
      syncMobileMotionDetection();
      if (els.mobileMotionStatus) els.mobileMotionStatus.textContent = `Motion policy saved · ${policy.enabled ? 'enabled' : 'disabled'} · sensitivity ${policy.sensitivity} · cooldown ${policy.cooldownMs}ms`;
      toast('Motion policy saved', policy.enabled ? 'Dashboard motion detection enabled.' : 'Dashboard motion detection disabled.', 'INFO');
    } catch (err) {
      if (els.mobileMotionStatus) els.mobileMotionStatus.textContent = err.message || 'Save failed';
    }
  }

  function motionSampleCanvas() {
    const m = state.mobile.motion;
    if (!m.canvas) {
      m.canvas = document.createElement('canvas');
      m.canvas.width = m.sampleW;
      m.canvas.height = m.sampleH;
      m.ctx = m.canvas.getContext('2d', { willReadFrequently: true });
    }
    return m.canvas;
  }

  function recordMotionClip(ms) {
    return new Promise((resolve) => {
      const stream = state.mobile.stream;
      if (!stream || typeof MediaRecorder === 'undefined' || state.mobile.recording) return resolve(null);
      const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
      const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
      let rec;
      try { rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); } catch (_) { return resolve(null); }
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      rec.onerror = () => resolve(null);
      rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: mimeType || 'video/webm' }) : null);
      try {
        rec.start();
        setTimeout(() => { try { if (rec.state !== 'inactive') rec.stop(); } catch (_) { resolve(null); } }, ms);
      } catch (_) { resolve(null); }
    });
  }

  async function uploadMobileMotionEvent(score) {
    const m = state.mobile.motion;
    if (m.uploading || state.mobile.status !== 'live') return;
    const video = els.mobileLive;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    m.uploading = true;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
      if (!imageBlob) return;

      const policy = m.settings || readMobileMotionPolicy();
      const clipBlob = policy.recordClip ? await recordMotionClip(Number(policy.clipMs || 5000)) : null;
      const fd = new FormData();
      fd.append('image', imageBlob, `motion_mobile_${Date.now()}.jpg`);
      fd.append('deviceId', 'mobile-cam-01');
      fd.append('source', 'mobile');
      fd.append('category', 'MOTION');
      fd.append('type', 'WARN');
      fd.append('message', `Motion detected by dashboard receiver (score ${Math.round(score * 100)}%)`);
      fd.append('motionScore', String(Math.round(score * 100)));
      fd.append('metadata', JSON.stringify({ detection: 'dashboard-canvas-frame-diff', motionScore: score, zone: policy.zone || null }));
      if (clipBlob) fd.append('clip', clipBlob, `clip_mobile_${Date.now()}.webm`);

      const result = await api('/api/cameras/mobile-cam-01/motion', { method: 'POST', body: fd });
      if (els.mobileMotionStatus) {
        els.mobileMotionStatus.textContent = `Motion saved · score ${Math.round(score * 100)}% · ${result?.event?._id ? String(result.event._id).slice(-8) : 'recorded'}`;
      }
      loadEvents();
    } catch (err) {
      console.warn('[mobile motion] upload failed', err);
      if (els.mobileMotionStatus) els.mobileMotionStatus.textContent = `Motion upload failed: ${err.message || 'unknown error'}`;
    } finally {
      m.uploading = false;
    }
  }

  function checkMobileMotionFrame() {
    const m = state.mobile.motion;
    if (!m.enabled || state.mobile.status !== 'live') return;
    const video = els.mobileLive;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const policy = m.settings || readMobileMotionPolicy();

    const canvas = motionSampleCanvas();
    const ctx = m.ctx;
    if (!ctx) return;
    const zone = policy.zone || {};
    const sx = Math.floor((zone.x || 0) * video.videoWidth);
    const sy = Math.floor((zone.y || 0) * video.videoHeight);
    const sw = Math.max(1, Math.floor((zone.w || 1) * video.videoWidth) - sx);
    const sh = Math.max(1, Math.floor((zone.h || 1) * video.videoHeight) - sy);
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, m.sampleW, m.sampleH);
    const pixels = ctx.getImageData(0, 0, m.sampleW, m.sampleH).data;
    const current = new Uint8Array(m.sampleW * m.sampleH);
    for (let i = 0, j = 0; i < pixels.length; i += 4, j++) current[j] = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;

    if (!m.prev) { m.prev = current; return; }
    let changed = 0;
    const pixelThreshold = Math.max(6, 110 - Number(policy.sensitivity || 45));
    for (let i = 0; i < current.length; i++) {
      if (Math.abs(current[i] - m.prev[i]) > pixelThreshold) changed++;
    }
    m.prev = current;
    const ratio = changed / current.length;
    const minRatio = Number(policy.minChangedRatio || 0.015);
    const now = Date.now();
    if (ratio >= minRatio && now - m.lastAt >= Number(policy.cooldownMs || 3000)) {
      m.lastAt = now;
      uploadMobileMotionEvent(ratio);
    }
  }

  function syncMobileMotionDetection() {
    const m = state.mobile.motion;
    if (m.timer) { clearInterval(m.timer); m.timer = null; }
    m.prev = null;
    if (m.enabled && state.mobile.status === 'live') {
      m.lastAt = Date.now() - Number(m.settings?.cooldownMs || 3000);
      m.timer = setInterval(checkMobileMotionFrame, 300);
      if (els.mobileMotionStatus) els.mobileMotionStatus.textContent = 'Motion detection active on received stream.';
    } else if (els.mobileMotionStatus) {
      els.mobileMotionStatus.textContent = m.enabled ? 'Waiting for mobile stream…' : 'Motion detection disabled.';
    }
  }

  // -------------------- Bindings --------------------
  function bindEvents() {
    // User menu / auth
    els.userMenuBtn?.addEventListener('click', (e) => { e.stopPropagation(); toggleUserMenu(); });
    document.addEventListener('click', (e) => {
      if (els.userMenu && !els.userMenu.contains(e.target)) toggleUserMenu(false);
    });
    els.logoutBtn?.addEventListener('click', logout);
    els.openChangePasswordBtn?.addEventListener('click', () => { toggleUserMenu(false); openChangePassword(); });
    els.closeChangePasswordBtn?.addEventListener('click', closeChangePassword);
    els.changePasswordModal?.addEventListener('click', (e) => { if (e.target === els.changePasswordModal) closeChangePassword(); });
    els.changePasswordForm?.addEventListener('submit', submitChangePassword);

    // Mobile camera
    els.addMobileCameraBtn?.addEventListener('click', () => createMobileCameraSession());
    els.reconnectMobileBtn?.addEventListener('click', reconnectMobileCamera);
    els.mobileDeviceReconnectBtn?.addEventListener('click', () => {
      const device = state.mobileDevices[0];
      createMobileCameraSession(device?.deviceId);
    });
    els.mobileSnapshotBtn?.addEventListener('click', takeMobileSnapshot);
    els.mobileRecordBtn?.addEventListener('click', toggleMobileRecording);
    els.mobileSettingsBtn?.addEventListener('click', () => {
      if (!els.mobileSettingsPanel) return;
      const show = els.mobileSettingsPanel.style.display === 'none' || !els.mobileSettingsPanel.style.display;
      els.mobileSettingsPanel.style.display = show ? 'block' : 'none';
    });
    els.mobileApplySettingsBtn?.addEventListener('click', applyMobileSettings);
    els.saveMobileMotionSettingsBtn?.addEventListener('click', saveMobileMotionPolicy);
    els.saveSystemSettingsBtn?.addEventListener('click', saveSystemPolicy);
    els.applyEsp32ResolutionBtn?.addEventListener('click', applyEsp32Resolution);
    els.saveRetentionSettingsBtn?.addEventListener('click', saveRetentionPolicy);
    els.runRetentionDryBtn?.addEventListener('click', () => runRetentionNow(true));
    els.runRetentionLiveBtn?.addEventListener('click', () => runRetentionNow(false));
    syncMobileSettingsUi();
    setMobileStatus('idle', 'Idle');

    els.armSwitch.addEventListener('click', toggleArm);

    els.relayToggle.addEventListener('click', () => {
      if (!state.device) return;
      const next = state.device.relay1?.state === 'ON' ? 'off' : 'on';
      setRelayState(next);
    });

    document.querySelectorAll('[data-pulse-ms]').forEach(btn => {
      btn.addEventListener('click', () => {
        const ms = Number(btn.getAttribute('data-pulse-ms')) || 3000;
        btn.classList.add('active-pulse');
        setTimeout(() => btn.classList.remove('active-pulse'), 350);
        setRelayState('pulse', ms);
      });
    });

    els.flashToggleBtn.addEventListener('click', toggleFlash);
    els.snapshotBtn.addEventListener('click', captureSnapshot);
    els.ackAllBtn.addEventListener('click', acknowledgeAll);
    els.ruleToggleBtn.addEventListener('click', toggleRule);

    // Zoom
    els.zoomRange.addEventListener('input', (e) => applyZoom(e.target.value));
    els.zoomInBtn.addEventListener('click', () => applyZoom(state.zoom + 0.2));
    els.zoomOutBtn.addEventListener('click', () => applyZoom(state.zoom - 0.2));
    els.videoFrame.addEventListener('wheel', (e) => {
      e.preventDefault();
      applyZoom(state.zoom + (e.deltaY < 0 ? 0.1 : -0.1));
    }, { passive: false });

    // Filters
    document.querySelectorAll('.filter-btn[data-filter]').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn[data-filter]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        state.filter = btn.getAttribute('data-filter');
        renderEvents();
      });
    });

    // Sound
    els.soundToggle.addEventListener('change', (e) => {
      state.soundEnabled = !!e.target.checked;
      if (state.soundEnabled) ensureAudio();
    });
    // Unlock audio context on first user interaction
    ['click', 'keydown', 'touchstart'].forEach(evt => {
      window.addEventListener(evt, ensureAudio, { once: false, passive: true });
    });

    // Modal
    els.modalBackdrop.addEventListener('click', closeModal);
    els.modalClose.addEventListener('click', closeModal);
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeModal(); closeChangePassword(); toggleUserMenu(false); }
    });
  }

  // -------------------- Boot --------------------
  async function boot() {
    tickClock();
    setInterval(tickClock, 1000);
    try { initChart(); } catch (e) { console.warn('Chart init failed:', e.message); }
    try { initSim(); } catch (e) { console.warn('Sim init failed:', e.message); }
    bindEvents();
    applyZoom(1);

    // Initial load
    setFooterStatus('Connecting...');
    await loadConfig();
    await refreshAll();
    loadMobileDevices();

    // Start stream attempt (MJPEG). Frame polling fallback will kick in if needed.
    startStream();
    // In cloud deployments, also start frame polling proactively after a short delay.
    setTimeout(() => {
      if (!state.streamActive) startFramePolling();
    }, 3500);

    // Real-time updates
    initSocket();

    // Polling fallback / freshness
    setInterval(() => { refreshDevice(); refreshStats(); }, 10000);
    setInterval(() => { refreshChart(); }, 30000);
    setInterval(() => {
      // refresh relative timestamps in event list occasionally by re-render
      if (state.events.length) renderEvents();
      // update uptime KPI
      const uptimeSec = Math.floor((Date.now() - state.dashboardStart) / 1000);
      els.kpiUptime.textContent = fmtUptime(uptimeSec);
      if (state.device) {
        els.metaHeartbeat.textContent = state.device.lastHeartbeat ? `${fmtRelative(state.device.lastHeartbeat)}` : 'No heartbeat';
      }
    }, 30000);

    setFooterStatus('Ready');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
