(function () {
  'use strict';

  const LS_IDENTITY = 'aegis.mobileCamera.identity.v2';
  const LS_SETTINGS = 'aegis.mobileCamera.settings.v2';
  const IDB_NAME = 'aegis-mobile-camera';
  const IDB_STORE = 'identity';
  const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000];
  const HEARTBEAT_MS = 10000;
  const DETECT_W = 160;
  const DETECT_H = 120;
  const DETECT_INTERVAL_MS = 120;

  const DEFAULT_SETTINGS = {
    facingMode: 'environment',
    resolution: '1280x720',
    frameRate: 30,
    deviceId: '',
    motionEnabled: true,
    sensitivity: 50,
    pixelDiffThreshold: 28,
    minBlobArea: 18,
    cooldownSec: 5,
    roi: null
  };

  const PRESETS = {
    '640x480': { width: 640, height: 480 },
    '1280x720': { width: 1280, height: 720 },
    '1920x1080': { width: 1920, height: 1080 },
    auto: null
  };

  let state = {
    identity: null,
    status: 'idle',
    reason: '',
    error: '',
    stream: null,
    settings: { ...DEFAULT_SETTINGS },
    online: navigator.onLine,
    wakeLockActive: false,
    latencyMs: null,
    reconnect: { attempt: 0, nextRetryAt: 0 },
    motion: { lastScore: 0, lastBox: null, lastAlertAt: 0, detectedCount: 0 },
    started: false,
    pausedForBackground: false
  };

  const listeners = new Set();
  let timer = null;
  let countdownTimer = null;
  let heartbeatTimer = null;
  let wakeLock = null;
  let permissionStatus = null;
  let rafId = null;
  let lastDetectAt = 0;
  let alertInFlight = false;
  let stableSince = 0;
  let starting = false;
  let boundEvents = false;

  const grayA = new Uint8Array(DETECT_W * DETECT_H);
  const grayB = new Uint8Array(DETECT_W * DETECT_H);
  const visited = new Uint8Array(DETECT_W * DETECT_H);
  const queue = new Int32Array(DETECT_W * DETECT_H);
  let hasPreviousFrame = false;
  let detectCanvas = null;
  let detectCtx = null;
  let snapCanvas = null;
  let snapCtx = null;

  function emit(type, detail) {
    for (const fn of listeners) {
      try { fn({ type, state: getState(), detail }); } catch (_) {}
    }
  }

  function subscribe(fn) {
    listeners.add(fn);
    fn({ type: 'init', state: getState(), detail: null });
    return () => listeners.delete(fn);
  }

  function getState() {
    return { ...state, settings: { ...state.settings }, identity: state.identity ? { ...state.identity } : null };
  }

  function setState(patch, eventType = 'state') {
    state = { ...state, ...patch };
    emit(eventType, patch);
  }

  function randomHex(bytes = 16) {
    const arr = new Uint8Array(bytes);
    crypto.getRandomValues(arr);
    return Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  }

  function makeDeviceId() {
    return `mobile-${randomHex(6)}`;
  }

  function loadLocalIdentity() {
    try {
      const raw = localStorage.getItem(LS_IDENTITY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.deviceId === 'string' && typeof parsed.deviceToken === 'string') return parsed;
    } catch (_) {}
    return null;
  }

  function saveLocalIdentity(identity) {
    try { localStorage.setItem(LS_IDENTITY, JSON.stringify(identity)); } catch (_) {}
    openIdb().then(db => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(identity, 'primary');
      } catch (_) {}
    }).catch(() => {});
  }

  function loadIdbIdentity() {
    return openIdb().then(db => new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get('primary');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    })).catch(() => null);
  }

  function openIdb() {
    return new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('IndexedDB unavailable'));
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function clearIdentityStorage() {
    try { localStorage.removeItem(LS_IDENTITY); } catch (_) {}
    openIdb().then(db => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete('primary');
      } catch (_) {}
    }).catch(() => {});
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(LS_SETTINGS);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch (_) { return { ...DEFAULT_SETTINGS }; }
  }

  function saveSettingsLocal() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(state.settings)); } catch (_) {}
  }

  function humanCameraError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Camera permission denied. Allow camera access in browser settings and retry.';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No camera found on this device.';
    if (name === 'NotReadableError' || name === 'TrackStartError') return 'Camera is in use by another app or could not be started.';
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') return 'Requested camera settings are not supported on this device.';
    if (name === 'SecurityError') return 'Camera requires HTTPS. Open this page over a secure connection.';
    if (name === 'NotSupportedError') return 'Camera API not supported in this browser.';
    return (err && err.message) ? err.message : 'Camera error.';
  }

  async function api(path, options = {}) {
    const started = performance.now();
    const res = await fetch(path, { credentials: 'same-origin', ...options });
    const data = await res.json().catch(() => ({}));
    state.latencyMs = Math.round(performance.now() - started);
    if (!res.ok || data.ok === false) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function ensureIdentity(deepLinkDeviceId) {
    if (state.identity) return state.identity;
    let identity = loadLocalIdentity();
    if (!identity) identity = await loadIdbIdentity();

    if (!identity) {
      const deviceId = (typeof deepLinkDeviceId === 'string' && /^[A-Za-z0-9._:-]{4,128}$/.test(deepLinkDeviceId))
        ? deepLinkDeviceId
        : makeDeviceId();
      identity = {
        deviceId,
        deviceToken: randomHex(24),
        name: `Mobile Camera ${deviceId.slice(-6)}`
      };
    }

    const data = await api('/api/mobile-camera/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: identity.deviceId,
        name: identity.name,
        token: identity.deviceToken,
        capabilities: { motion: true, facing: ['user', 'environment'], resolution: Object.keys(PRESETS) },
        settings: state.settings
      })
    });

    identity = { ...identity, deviceToken: data.deviceToken || identity.deviceToken };
    saveLocalIdentity(identity);
    window.AegisPwa?.rememberDevice?.(identity);
    if (data.device?.mobileSettings) {
      state.settings = { ...state.settings, ...data.device.mobileSettings, deviceId: state.settings.deviceId || '' };
      saveSettingsLocal();
    }
    setState({ identity });
    return identity;
  }

  function buildConstraints(settings) {
    const preset = PRESETS[settings.resolution];
    const video = {
      width: preset ? { ideal: preset.width } : { ideal: 1280 },
      height: preset ? { ideal: preset.height } : { ideal: 720 },
      frameRate: { ideal: Number(settings.frameRate) || 30 }
    };
    if (settings.deviceId) video.deviceId = { exact: settings.deviceId };
    else video.facingMode = { ideal: settings.facingMode || 'environment' };
    return { video, audio: false };
  }

  function stopStream() {
    const old = state.stream;
    if (old) {
      old.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
    }
    if (state.stream) setState({ stream: null }, 'stream-stopped');
  }

  async function releaseWakeLock() {
    if (wakeLock) {
      try { await wakeLock.release(); } catch (_) {}
      wakeLock = null;
    }
    if (state.wakeLockActive) setState({ wakeLockActive: false });
  }

  // Browser limitation: screen wake lock is only granted while the page is visible
  // and may be revoked by the OS/battery saver; always re-request on visibilitychange.
  async function acquireWakeLock() {
    if (!('wakeLock' in navigator)) return;
    if (wakeLock) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
        if (state.wakeLockActive) setState({ wakeLockActive: false });
      }, { once: true });
      setState({ wakeLockActive: true });
    } catch (_) {}
  }

  function clearTimers() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function stopDetector() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    hasPreviousFrame = false;
    grayA.fill(0);
    grayB.fill(0);
    setState({ motion: { ...state.motion, lastBox: null } });
  }

  function startDetector() {
    stopDetector();
    if (!state.settings.motionEnabled) return;
    if (!detectCanvas) {
      detectCanvas = document.createElement('canvas');
      detectCanvas.width = DETECT_W;
      detectCanvas.height = DETECT_H;
      detectCtx = detectCanvas.getContext('2d', { willReadFrequently: true });
    }
    const tick = () => {
      if (state.status !== 'streaming' || !state.stream) return;
      rafId = requestAnimationFrame(tick);
      const now = performance.now();
      if (now - lastDetectAt < DETECT_INTERVAL_MS) return;
      lastDetectAt = now;
      analyzeFrame();
    };
    rafId = requestAnimationFrame(tick);
  }

  function analyzeFrame() {
    const video = document.getElementById('localPreview');
    if (!video || video.readyState < 2 || !video.videoWidth) return;

    const roi = state.settings.roi;
    const x0 = roi ? Math.max(0, Math.floor(roi.x * DETECT_W)) : 0;
    const y0 = roi ? Math.max(0, Math.floor(roi.y * DETECT_H)) : 0;
    const x1 = roi ? Math.min(DETECT_W, Math.ceil((roi.x + roi.w) * DETECT_W)) : DETECT_W;
    const y1 = roi ? Math.min(DETECT_H, Math.ceil((roi.y + roi.h) * DETECT_H)) : DETECT_H;

    detectCtx.drawImage(video, 0, 0, DETECT_W, DETECT_H);
    const data = detectCtx.getImageData(0, 0, DETECT_W, DETECT_H).data;
    const current = grayB;
    for (let i = 0, p = 0; i < current.length; i++, p += 4) {
      current[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }

    if (!hasPreviousFrame) {
      grayA.set(current);
      hasPreviousFrame = true;
      return;
    }

    const sensitivity = Math.min(100, Math.max(1, Number(state.settings.sensitivity) || 50));
    const threshold = Math.min(255, Math.max(4, Math.round(Number(state.settings.pixelDiffThreshold) || (58 - sensitivity * 0.52))));
    const minBlobArea = Math.min(5000, Math.max(1, Number(state.settings.minBlobArea) || 18));
    visited.fill(0);

    let bestArea = 0;
    let best = null;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = y * DETECT_W + x;
        if (visited[idx]) continue;
        if (Math.abs(current[idx] - grayA[idx]) <= threshold) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = idx;
        visited[idx] = 1;
        let area = 0;
        let minX = x;
        let minY = y;
        let maxX = x;
        let maxY = y;

        while (head < tail) {
          const at = queue[head++];
          const ax = at % DETECT_W;
          const ay = (at / DETECT_W) | 0;
          area++;
          if (ax < minX) minX = ax;
          if (ax > maxX) maxX = ax;
          if (ay < minY) minY = ay;
          if (ay > maxY) maxY = ay;

          if (ax > x0) { const n = at - 1; if (!visited[n] && Math.abs(current[n] - grayA[n]) > threshold) { visited[n] = 1; queue[tail++] = n; } }
          if (ax + 1 < x1) { const n = at + 1; if (!visited[n] && Math.abs(current[n] - grayA[n]) > threshold) { visited[n] = 1; queue[tail++] = n; } }
          if (ay > y0) { const n = at - DETECT_W; if (!visited[n] && Math.abs(current[n] - grayA[n]) > threshold) { visited[n] = 1; queue[tail++] = n; } }
          if (ay + 1 < y1) { const n = at + DETECT_W; if (!visited[n] && Math.abs(current[n] - grayA[n]) > threshold) { visited[n] = 1; queue[tail++] = n; } }
        }

        if (area >= minBlobArea && area > bestArea) {
          bestArea = area;
          best = {
            x: minX / DETECT_W,
            y: minY / DETECT_H,
            w: Math.max(1, maxX - minX + 1) / DETECT_W,
            h: Math.max(1, maxY - minY + 1) / DETECT_H,
            area
          };
        }
      }
    }

    grayA.set(current);
    state.motion.lastScore = Math.min(100, (bestArea / ((x1 - x0) * (y1 - y0))) * 100);
    if (!best) {
      if (state.motion.lastBox) setState({ motion: { ...state.motion, lastBox: null } });
      return;
    }

    const now = Date.now();
    const cooldownMs = Math.min(300, Math.max(1, Number(state.settings.cooldownSec) || 5)) * 1000;
    setState({ motion: { ...state.motion, lastBox: best } });
    emit('motion-box', best);
    if (alertInFlight || now - state.motion.lastAlertAt < cooldownMs) return;
    sendMotionAlert(best, now).catch(err => emit('error', err.message));
  }

  function captureSnapshotDataUrl() {
    const video = document.getElementById('localPreview');
    if (!video || video.readyState < 2 || !video.videoWidth) return null;
    if (!snapCanvas) { snapCanvas = document.createElement('canvas'); snapCtx = snapCanvas.getContext('2d'); }
    const scale = Math.min(1, 640 / video.videoWidth);
    snapCanvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    snapCanvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    snapCtx.drawImage(video, 0, 0, snapCanvas.width, snapCanvas.height);
    return snapCanvas.toDataURL('image/jpeg', 0.72);
  }

  async function sendMotionAlert(box, now) {
    const identity = state.identity;
    if (!identity) return;
    const snapshot = captureSnapshotDataUrl();
    if (!snapshot) return;
    alertInFlight = true;
    try {
      // Client clock may be skewed; send it in metadata only. Server stamps event.timestamp.
      const res = await api('/api/mobile-camera/alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-token': identity.deviceToken },
        body: JSON.stringify({
          deviceId: identity.deviceId,
          type: 'WARN',
          confidence: Number(state.motion.lastScore.toFixed(2)),
          snapshot,
          timestamp: new Date(now).toISOString(),
          metadata: { box, sensitivity: state.settings.sensitivity, sourceApp: 'aegis-mobile-camera' }
        })
      });
      setState({ motion: { ...state.motion, lastAlertAt: now, detectedCount: state.motion.detectedCount + 1 } });
      emit('motion-alert', res);
    } finally {
      alertInFlight = false;
    }
  }

  async function sendHeartbeat() {
    const identity = state.identity;
    if (!identity || !state.online) return;
    try {
      await api('/api/mobile-camera/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-token': identity.deviceToken },
        body: JSON.stringify({ deviceId: identity.deviceId })
      });
    } catch (_) {}
  }

  function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    sendHeartbeat();
    heartbeatTimer = setInterval(sendHeartbeat, HEARTBEAT_MS);
  }

  function scheduleReconnect(err) {
    clearTimers();
    stopStream();
    stopDetector();
    releaseWakeLock();
    const attempt = Math.min(state.reconnect.attempt + 1, BACKOFF_MS.length);
    const delay = BACKOFF_MS[attempt - 1];
    const nextRetryAt = Date.now() + delay;
    setState({
      status: 'reconnecting',
      reason: 'network-or-camera',
      error: err || '',
      reconnect: { attempt, nextRetryAt }
    }, 'reconnecting');
    countdownTimer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((state.reconnect.nextRetryAt - Date.now()) / 1000));
      emit('countdown', remaining);
      if (remaining <= 0 && countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    }, 250);
    timer = setTimeout(() => { start({ reconnect: true }); }, delay);
  }

  function pauseForBackground() {
    // Browser limitation: a hidden tab / backgrounded PWA cannot reliably keep
    // getUserMedia alive or post heartbeats. Stop tracks explicitly to avoid
    // "camera in use" errors on resume, and show an honest paused banner.
    clearTimers();
    stopDetector();
    stopStream();
    releaseWakeLock();
    state.pausedForBackground = true;
    state.reconnect.attempt = 0;
    setState({
      status: 'paused',
      reason: 'background',
      error: '',
      reconnect: { attempt: 0, nextRetryAt: 0 }
    }, 'paused');
    window.AegisPwa?.notifyPaused?.(state.identity);
  }

  async function start(options = {}) {
    if (starting) return getState();
    starting = true;
    clearTimers();

    try {
      if (!state.started) {
        state.started = true;
        bindEvents();
      }
      setState({ status: 'acquiring', error: '', reason: '' }, 'acquiring');
      const identity = await ensureIdentity(options.deviceId);
      if (options.reconnect) {
        setState({ status: 'acquiring', reconnect: { attempt: state.reconnect.attempt, nextRetryAt: 0 } });
      }

      stopStream();
      const constraints = buildConstraints(state.settings);
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (err) {
        if (err && (err.name === 'OverconstrainedError' || err.name === 'ConstraintNotSatisfiedError')) {
          const relaxed = buildConstraints({ ...state.settings, deviceId: '', resolution: 'auto', frameRate: 15 });
          stream = await navigator.mediaDevices.getUserMedia(relaxed);
        } else {
          throw err;
        }
      }

      // Single owner for tracks: stop any old stream before publishing the new one.
      stream.getVideoTracks().forEach(track => {
        track.addEventListener('ended', () => {
          if (state.stream && state.stream.getVideoTracks().includes(track) && state.status === 'streaming') {
            scheduleReconnect('Camera track ended unexpectedly.');
          }
        }, { once: true });
      });

      stableSince = Date.now();
      state.reconnect.attempt = 0;
      state.pausedForBackground = false;
      setState({ stream, status: 'streaming', error: '', reason: '', reconnect: { attempt: 0, nextRetryAt: 0 } }, 'stream');
      emit('stream-ready', stream);
      startHeartbeat();
      startDetector();
      acquireWakeLock();
      return getState();
    } catch (err) {
      const message = humanCameraError(err);
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        setState({ status: 'error', error: message, reason: 'permission' }, 'error');
      } else {
        scheduleReconnect(message);
      }
      return getState();
    } finally {
      starting = false;
    }
  }

  function reconnectNow() {
    if (state.status === 'streaming' || state.status === 'acquiring') return start();
    state.reconnect.attempt = 0;
    return start({ reconnect: false });
  }

  async function stop() {
    clearTimers();
    stopDetector();
    stopStream();
    await releaseWakeLock();
    state.started = false;
    state.reconnect.attempt = 0;
    setState({ status: 'idle', reason: 'manual', error: '', reconnect: { attempt: 0, nextRetryAt: 0 } }, 'idle');
  }

  async function forgetDevice() {
    const identity = state.identity;
    await stop();
    if (identity) {
      // Best-effort disconnect; server stale timer (25s) is the fallback when offline.
      try {
        await api(`/api/mobile-camera/${encodeURIComponent(identity.deviceId)}/disconnect`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-device-token': identity.deviceToken },
          body: JSON.stringify({ deviceId: identity.deviceId })
        });
      } catch (_) {}
    }
    clearIdentityStorage();
    setState({ identity: null, motion: { lastScore: 0, lastBox: null, lastAlertAt: 0, detectedCount: 0 } }, 'identity-cleared');
  }

  async function updateSettings(patch) {
    state.settings = { ...state.settings, ...patch };
    saveSettingsLocal();
    if (state.identity) {
      try {
        await api(`/api/mobile-camera/${encodeURIComponent(state.identity.deviceId)}/settings`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-device-token': state.identity.deviceToken },
          body: JSON.stringify(state.settings)
        });
      } catch (_) {}
    }
    const needsRestart = ['facingMode', 'resolution', 'frameRate', 'deviceId'].some(k => k in patch);
    if (needsRestart && state.status === 'streaming') return start();
    if ('motionEnabled' in patch) {
      if (state.settings.motionEnabled) startDetector(); else stopDetector();
    }
    setState({ settings: { ...state.settings } }, 'settings');
    return getState();
  }

  function bindEvents() {
    if (boundEvents) return;
    boundEvents = true;
    state.settings = loadSettings();

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (state.status === 'streaming' || state.status === 'acquiring' || state.status === 'reconnecting') pauseForBackground();
      } else {
        acquireWakeLock();
        if (state.status === 'paused') {
          // One-tap resume on return; auto-retry is acceptable because permission was already granted.
          reconnectNow();
        } else if (state.status === 'reconnecting') {
          reconnectNow();
        }
      }
    });

    // Browser limitation: bfcache restores a frozen page without re-running init.
    window.addEventListener('pageshow', (event) => {
      if (event.persisted === true && state.started && state.status !== 'streaming') reconnectNow();
    });

    window.addEventListener('online', () => {
      setState({ online: true });
      if (state.status === 'reconnecting' || state.status === 'paused') reconnectNow();
    });
    window.addEventListener('offline', () => {
      setState({ online: false });
      if (state.status === 'streaming') {
        setState({ status: 'reconnecting', reason: 'offline', error: 'Network offline. Waiting to reconnect…' }, 'reconnecting');
      }
    });

    // Browser limitation: no reliable way to keep camera or notify server after tab close.
    // Stop tracks synchronously and let the 25s server staleness rule mark the device offline.
    window.addEventListener('beforeunload', () => {
      clearTimers();
      stopDetector();
      stopStream();
      if (wakeLock) { try { wakeLock.release(); } catch (_) {} wakeLock = null; }
    });

    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'camera' }).then(status => {
        permissionStatus = status;
        status.addEventListener('change', () => {
          if (status.state === 'denied' && state.status !== 'idle') {
            clearTimers();
            stopDetector();
            stopStream();
            setState({ status: 'error', reason: 'permission', error: 'Camera permission revoked. Allow camera access and tap Retry.' }, 'error');
          }
        });
      }).catch(() => {});
    }
  }

  window.AegisCameraStore = {
    subscribe,
    getState,
    start,
    stop,
    reconnectNow,
    forgetDevice,
    updateSettings,
    captureSnapshotDataUrl,
    ensureIdentity,
    bindEvents,
    PRESETS,
    DEFAULT_SETTINGS
  };
})();
