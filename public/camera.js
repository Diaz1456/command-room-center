(() => {
  'use strict';

  const qs = new URLSearchParams(window.location.search);
  const token = qs.get('token') || '';
  const targetPeerId = qs.get('peer') || '';

  const els = {
    statusDot: document.getElementById('cameraStatusDot'),
    statusText: document.getElementById('cameraStatusText'),
    statusPill: document.getElementById('cameraStatusPill'),
    sub: document.getElementById('cameraSub'),
    overlay: document.getElementById('cameraOverlay'),
    overlayMsg: document.getElementById('cameraOverlayMsg'),
    preview: document.getElementById('localPreview'),
    targetPeer: document.getElementById('targetPeer'),
    actualRes: document.getElementById('actualRes'),
    actualFps: document.getElementById('actualFps'),
    actualCamera: document.getElementById('actualCamera'),
    facing: document.getElementById('cameraFacing'),
    device: document.getElementById('cameraDevice'),
    resolution: document.getElementById('cameraResolution'),
    fps: document.getElementById('cameraFps'),
    applyBtn: document.getElementById('applyCameraBtn'),
    switchBtn: document.getElementById('switchFacingBtn'),
    err: document.getElementById('cameraError'),
    hint: document.getElementById('cameraHint'),
    liveBadge: document.getElementById('camLiveBadge')
  };

  const STORAGE_KEY = 'aegis.mobileCamera.settings';
  const PRESETS = {
    '640x480': { width: 640, height: 480 },
    '1280x720': { width: 1280, height: 720 },
    '1920x1080': { width: 1920, height: 1080 },
    'auto': null
  };
  const FALLBACK_ORDER = ['1920x1080', '1280x720', '640x480', 'auto'];

  let peer = null;
  let mediaConn = null; // outgoing media call
  let dataConn = null;  // data channel (incoming from receiver or outgoing)
  let localStream = null;
  let currentSettings = loadSettings();
  let applying = false;
  let verified = false;

  function loadSettings() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        return {
          facingMode: p.facingMode === 'user' ? 'user' : 'environment',
          resolution: PRESETS[p.resolution] ? p.resolution : '1280x720',
          frameRate: [15, 24, 30].includes(Number(p.frameRate)) ? Number(p.frameRate) : 30,
          deviceId: typeof p.deviceId === 'string' ? p.deviceId : ''
        };
      }
    } catch (_) {}
    return { facingMode: 'environment', resolution: '1280x720', frameRate: 30, deviceId: '' };
  }

  function saveSettings() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(currentSettings)); } catch (_) {}
  }

  function setStatus(kind, text, sub) {
    els.statusText.textContent = text;
    if (sub) els.sub.textContent = sub;
    els.statusDot.className = 'dot ' + (
      kind === 'live' ? 'dot-online' :
      kind === 'warn' ? 'dot-amber' :
      kind === 'error' ? 'dot-offline' : 'dot-offline'
    );
    els.liveBadge.textContent = kind === 'live' ? 'LIVE' : (kind === 'warn' ? 'CONNECTING' : 'IDLE');
    els.liveBadge.className = 'badge ' + (kind === 'live' ? 'badge-ok' : kind === 'warn' ? 'badge-warn' : 'badge-muted');
  }

  function showError(msg) {
    els.err.textContent = msg || '';
    els.err.style.display = msg ? 'block' : 'none';
  }

  function showOverlay(msg) {
    els.overlayMsg.textContent = msg;
    els.overlay.style.display = 'flex';
  }
  function hideOverlay() { els.overlay.style.display = 'none'; }

  function setUiFromSettings() {
    els.facing.value = currentSettings.facingMode;
    els.resolution.value = currentSettings.resolution;
    els.fps.value = String(currentSettings.frameRate);
    if (currentSettings.deviceId) els.device.value = currentSettings.deviceId;
  }

  function readUiToSettings() {
    currentSettings.facingMode = els.facing.value === 'user' ? 'user' : 'environment';
    currentSettings.resolution = PRESETS[els.resolution.value] ? els.resolution.value : '1280x720';
    currentSettings.frameRate = [15, 24, 30].includes(Number(els.fps.value)) ? Number(els.fps.value) : 30;
    currentSettings.deviceId = els.device.value || '';
    saveSettings();
  }

  function getConstraints(settings) {
    const preset = PRESETS[settings.resolution];
    const video = {};
    if (preset) {
      video.width = { ideal: preset.width };
      video.height = { ideal: preset.height };
    }
    if (settings.frameRate) video.frameRate = { ideal: Number(settings.frameRate) };
    if (settings.deviceId) {
      video.deviceId = { exact: settings.deviceId };
    } else {
      video.facingMode = { ideal: settings.facingMode };
    }
    return { video, audio: false };
  }

  function stopLocalStream() {
    if (localStream) {
      localStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      localStream = null;
    }
  }

  async function enumerateCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter(d => d.kind === 'videoinput');
      const prev = els.device.value;
      // Keep first option (auto)
      els.device.innerHTML = '<option value="">Auto (by facing mode)</option>';
      cams.forEach((cam, i) => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `Camera ${i + 1}`;
        els.device.appendChild(opt);
      });
      if (prev && cams.some(c => c.deviceId === prev)) {
        els.device.value = prev;
        currentSettings.deviceId = prev;
      } else if (currentSettings.deviceId && cams.some(c => c.deviceId === currentSettings.deviceId)) {
        els.device.value = currentSettings.deviceId;
      }
    } catch (_) {
      // ignore
    }
  }

  function getActualSettings() {
    if (!localStream) return null;
    const track = localStream.getVideoTracks()[0];
    if (!track) return null;
    const s = track.getSettings ? track.getSettings() : {};
    return {
      width: s.width || 0,
      height: s.height || 0,
      frameRate: s.frameRate ? Math.round(s.frameRate) : 0,
      facingMode: s.facingMode || currentSettings.facingMode || '',
      deviceId: s.deviceId || ''
    };
  }

  function updateActualUi() {
    const s = getActualSettings();
    if (!s) {
      els.actualRes.textContent = '—';
      els.actualFps.textContent = '—';
      els.actualCamera.textContent = '—';
      return;
    }
    els.actualRes.textContent = (s.width && s.height) ? `${s.width}×${s.height}` : '—';
    els.actualFps.textContent = s.frameRate ? `${s.frameRate} fps` : '—';
    els.actualCamera.textContent = s.facingMode || (currentSettings.deviceId ? 'device' : '—');
    sendData({ type: 'status', status: 'live', actual: s, settings: { ...currentSettings } });
  }

  function sendData(payload) {
    try {
      if (dataConn && dataConn.open) dataConn.send(payload);
    } catch (_) {}
  }

  async function getStreamWithFallback(settings) {
    const attempts = [];
    const requested = settings.resolution;
    // Try requested first, then lower presets
    const order = [requested, ...FALLBACK_ORDER.filter(x => x !== requested)];
    let lastErr = null;

    for (const resKey of order) {
      const attemptSettings = { ...settings, resolution: resKey };
      const constraints = getConstraints(attemptSettings);
      try {
        const stream = await navigator.mediaDevices.getUserMedia(constraints);
        return { stream, usedResolution: resKey, constraints };
      } catch (err) {
        lastErr = err;
        // If deviceId exact failed, retry without deviceId using facingMode
        if (attemptSettings.deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
          try {
            const fallback = { ...attemptSettings, deviceId: '' };
            const stream = await navigator.mediaDevices.getUserMedia(getConstraints(fallback));
            // keep deviceId cleared
            currentSettings.deviceId = '';
            els.device.value = '';
            return { stream, usedResolution: resKey, constraints: getConstraints(fallback) };
          } catch (e2) { lastErr = e2; }
        }
        // continue to lower resolution
      }
    }
    throw lastErr || new Error('Could not start camera');
  }

  async function applyCameraSettings(fromRemote) {
    if (applying) return;
    applying = true;
    els.applyBtn.disabled = true;
    showError('');
    setStatus('warn', 'STARTING CAMERA', fromRemote ? 'Applying settings requested by dashboard…' : 'Requesting camera access…');
    showOverlay('Starting camera…');

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('Camera API not available. Use HTTPS and a supported browser.'), { name: 'NotSupportedError' });
      }
      if (!window.isSecureContext) {
        throw Object.assign(new Error('Camera requires HTTPS (secure context).'), { name: 'SecurityError' });
      }

      const oldStream = localStream;
      const { stream, usedResolution } = await getStreamWithFallback(currentSettings);
      localStream = stream;
      els.preview.srcObject = stream;

      // If we fell back, reflect actual resolution choice
      if (usedResolution !== currentSettings.resolution) {
        showError(`Requested resolution unavailable; fell back to ${usedResolution}.`);
        // don't permanently overwrite user's preference unless auto; keep selection but inform
      }

      // Replace tracks on active call if possible
      if (mediaConn && mediaConn.peerConnection) {
        const senders = mediaConn.peerConnection.getSenders ? mediaConn.peerConnection.getSenders() : [];
        const newVideoTrack = stream.getVideoTracks()[0];
        const videoSender = senders.find(s => s.track && s.track.kind === 'video') || senders.find(s => s.track == null || (s.track && s.track.kind === 'video'));
        if (videoSender && newVideoTrack && videoSender.replaceTrack) {
          await videoSender.replaceTrack(newVideoTrack);
        } else if (verified && peer && targetPeerId) {
          // Fallback: re-call
          try { mediaConn.close(); } catch (_) {}
          mediaConn = peer.call(targetPeerId, stream, { metadata: { role: 'mobile-camera' } });
          wireMediaCall(mediaConn);
        }
      } else if (verified && peer && targetPeerId) {
        // First call
        mediaConn = peer.call(targetPeerId, stream, { metadata: { role: 'mobile-camera' } });
        wireMediaCall(mediaConn);
      }

      // Stop old tracks after replacement/call
      if (oldStream) {
        oldStream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      }

      await enumerateCameras();
      // Update deviceId from actual track if auto
      const actual = getActualSettings();
      if (actual && actual.deviceId && !currentSettings.deviceId) {
        // keep auto selection in UI, but remember actual for display only
      }

      hideOverlay();
      setStatus('live', 'LIVE', 'Camera is streaming to the dashboard.');
      updateActualUi();
      saveSettings();
      sendData({ type: 'settings-applied', ok: true, actual: getActualSettings(), settings: { ...currentSettings } });
    } catch (err) {
      console.error('[camera] getUserMedia error', err);
      const msg = humanCameraError(err);
      showError(msg);
      showOverlay(msg);
      setStatus('error', 'CAMERA ERROR', 'Could not start camera.');
      sendData({ type: 'settings-applied', ok: false, error: msg });
    } finally {
      applying = false;
      els.applyBtn.disabled = false;
    }
  }

  function humanCameraError(err) {
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Camera permission denied. Allow camera access in browser settings and retry.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No camera found on this device.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Camera is in use by another app or could not be started.';
    }
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return 'Requested camera settings are not supported on this device.';
    }
    if (name === 'SecurityError') {
      return 'Camera requires HTTPS. Open this page over a secure connection.';
    }
    if (name === 'NotSupportedError') {
      return 'Camera API not supported in this browser.';
    }
    return (err && err.message) ? err.message : 'Camera error.';
  }

  function wireMediaCall(call) {
    if (!call) return;
    call.on('close', () => {
      setStatus('warn', 'DISCONNECTED', 'Dashboard disconnected. Waiting for reconnect.');
      sendData({ type: 'status', status: 'disconnected' });
    });
    call.on('error', (err) => {
      console.error('[camera] media call error', err);
      setStatus('warn', 'RECONNECTING', 'Media connection issue.');
    });
  }

  function wireDataConnection(conn) {
    dataConn = conn;
    if (!conn) return;
    conn.on('open', () => {
      els.hint.textContent = 'Connected to dashboard controls.';
      sendData({ type: 'hello', role: 'sender', settings: { ...currentSettings }, actual: getActualSettings() });
      updateActualUi();
    });
    conn.on('data', async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'setVideo') {
        const next = { ...currentSettings };
        if (msg.facingMode === 'user' || msg.facingMode === 'environment') next.facingMode = msg.facingMode;
        if (typeof msg.width === 'number' && typeof msg.height === 'number') {
          const key = `${msg.width}x${msg.height}`;
          next.resolution = PRESETS[key] ? key : next.resolution;
        } else if (msg.resolution === 'auto') {
          next.resolution = 'auto';
        }
        if ([15,24,30].includes(Number(msg.frameRate))) next.frameRate = Number(msg.frameRate);
        if (typeof msg.deviceId === 'string') next.deviceId = msg.deviceId;
        currentSettings = next;
        setUiFromSettings();
        saveSettings();
        await applyCameraSettings(true);
      }
      if (msg.type === 'getStatus') {
        updateActualUi();
      }
    });
    conn.on('close', () => {
      if (dataConn === conn) dataConn = null;
      els.hint.textContent = 'Dashboard control channel disconnected.';
    });
    conn.on('error', (err) => console.warn('[camera] data conn error', err));
  }

  async function verifyToken() {
    if (!token || !targetPeerId) {
      throw new Error('Missing camera link parameters. Scan a fresh QR code from the dashboard.');
    }
    const res = await fetch(`/api/camera/verify?token=${encodeURIComponent(token)}&peer=${encodeURIComponent(targetPeerId)}`, {
      method: 'GET',
      credentials: 'same-origin'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Invalid or expired camera link.');
    }
    return data;
  }

  async function fetchPeerConfig() {
    const res = await fetch('/api/camera/public-config', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('Could not load camera configuration.');
    return data;
  }

  async function startPeer(config) {
    return new Promise((resolve, reject) => {
      const peerConfig = {
        host: config.peer?.host || window.location.hostname,
        port: config.peer?.port || 443,
        path: config.peer?.path || '/peerjs',
        secure: config.peer?.secure !== false,
        config: { iceServers: config.iceServers || [] },
        debug: 0
      };
      const p = new window.Peer(undefined, peerConfig);
      const timeout = setTimeout(() => {
        try { p.destroy(); } catch (_) {}
        reject(new Error('Signaling connection timed out.'));
      }, 15000);

      p.on('open', (id) => {
        clearTimeout(timeout);
        resolve(p);
      });
      p.on('error', (err) => {
        clearTimeout(timeout);
        console.error('[camera] peer error', err);
        reject(new Error('Signaling error: ' + (err && err.type ? err.type : 'connection failed')));
      });
      p.on('disconnected', () => {
        try { p.reconnect(); } catch (_) {}
      });
    });
  }

  function bindUi() {
    setUiFromSettings();
    els.targetPeer.textContent = targetPeerId || '—';

    els.applyBtn.addEventListener('click', async () => {
      readUiToSettings();
      await applyCameraSettings(false);
    });

    els.switchBtn.addEventListener('click', async () => {
      currentSettings.facingMode = currentSettings.facingMode === 'user' ? 'environment' : 'user';
      currentSettings.deviceId = ''; // facingMode switch should use facingMode, not fixed device
      setUiFromSettings();
      saveSettings();
      await applyCameraSettings(false);
    });

    els.facing.addEventListener('change', () => { readUiToSettings(); });
    els.resolution.addEventListener('change', () => { readUiToSettings(); });
    els.fps.addEventListener('change', () => { readUiToSettings(); });
    els.device.addEventListener('change', () => { readUiToSettings(); });
  }

  async function main() {
    bindUi();
    setStatus('warn', 'VERIFYING', 'Checking secure camera link…');
    showOverlay('Verifying secure link…');

    try {
      await verifyToken();
      verified = true;
      setStatus('warn', 'VERIFIED', 'Link verified. Loading camera configuration…');
      const config = await fetchPeerConfig();
      setStatus('warn', 'CONNECTING', 'Connecting to signaling server…');
      peer = await startPeer(config);

      // Accept data connection from dashboard if it initiates (dashboard also connects)
      peer.on('connection', (conn) => {
        wireDataConnection(conn);
      });
      peer.on('error', (err) => {
        console.warn('[camera] peer runtime error', err);
      });
      peer.on('disconnected', () => {
        setStatus('warn', 'RECONNECTING', 'Signaling disconnected. Trying to reconnect…');
        try { peer.reconnect(); } catch (_) {}
      });

      // Start camera and place call
      await applyCameraSettings(false);

      // Also open a data channel proactively so dashboard can send settings even before answering details
      try {
        const conn = peer.connect(targetPeerId, { reliable: true, metadata: { role: 'mobile-camera' } });
        wireDataConnection(conn);
      } catch (e) {
        // receiver may connect back instead
      }

      // Periodic actual settings refresh
      setInterval(updateActualUi, 3000);
    } catch (err) {
      console.error('[camera] init failed', err);
      showError(err.message || 'Failed to start mobile camera.');
      showOverlay(err.message || 'Failed to start mobile camera.');
      setStatus('error', 'LINK ERROR', 'This camera link cannot be used.');
    }
  }

  // Cleanup
  window.addEventListener('beforeunload', () => {
    try { if (mediaConn) mediaConn.close(); } catch (_) {}
    try { if (dataConn) dataConn.close(); } catch (_) {}
    try { if (peer) peer.destroy(); } catch (_) {}
    stopLocalStream();
  });

  main();
})();
