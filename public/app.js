/**
 * AEGIS // COMMAND - Frontend Controller
 * Handles live device state, Socket.IO updates, relay/arm controls,
 * charts, event log, snapshot modal, and simulated camera fallback.
 */
(() => {
  'use strict';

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
    audioCtx: null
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
    footerLatency: $('footerLatency')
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

  async function api(path, options = {}) {
    const start = performance.now();
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    state.lastLatencyMs = Math.round(performance.now() - start);
    els.footerLatency.textContent = `API ${state.lastLatencyMs}ms`;
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.text();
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
    await Promise.allSettled([refreshDevice(), refreshStats(), loadEvents(), refreshChart(), loadRule()]);
  }

  async function loadConfig() {
    try {
      const cfg = await api('/api/config');
      state.config = cfg;
      return cfg;
    } catch (_) {
      state.config = {};
      return state.config;
    }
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

  // -------------------- Bindings --------------------
  function bindEvents() {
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
      if (e.key === 'Escape') closeModal();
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
