(() => {
  'use strict';

  const store = window.AegisCameraStore;
  const qs = new URLSearchParams(window.location.search);
  const token = qs.get('token') || '';
  const targetPeerId = qs.get('peer') || '';
  const deepLinkDeviceId = qs.get('device') || '';

  const els = {
    statusDot: document.getElementById('cameraStatusDot'),
    statusText: document.getElementById('cameraStatusText'),
    sub: document.getElementById('cameraSub'),
    overlay: document.getElementById('cameraOverlay'),
    overlayMsg: document.getElementById('cameraOverlayMsg'),
    preview: document.getElementById('localPreview'),
    videoWrap: document.getElementById('cameraVideoWrap'),
    hud: document.getElementById('cameraHud'),
    hudLatency: document.getElementById('hudLatency'),
    hudOnline: document.getElementById('hudOnline'),
    hudMotionBox: document.getElementById('hudMotionBox'),
    mobileDeviceId: document.getElementById('mobileDeviceId'),
    targetPeer: document.getElementById('targetPeer'),
    actualRes: document.getElementById('actualRes'),
    actualFps: document.getElementById('actualFps'),
    actualCamera: document.getElementById('actualCamera'),
    motionCount: document.getElementById('motionCount'),
    facing: document.getElementById('cameraFacing'),
    device: document.getElementById('cameraDevice'),
    resolution: document.getElementById('cameraResolution'),
    fps: document.getElementById('cameraFps'),
    applyBtn: document.getElementById('applyCameraBtn'),
    switchBtn: document.getElementById('switchFacingBtn'),
    snapshotBtn: document.getElementById('snapshotBtn'),
    motionToggleBtn: document.getElementById('motionToggleBtn'),
    motionDrawer: document.getElementById('motionDrawer'),
    motionEnabled: document.getElementById('motionEnabled'),
    motionSensitivity: document.getElementById('motionSensitivity'),
    motionMinBlob: document.getElementById('motionMinBlob'),
    motionCooldown: document.getElementById('motionCooldown'),
    motionThreshold: document.getElementById('motionThreshold'),
    motionRoiEnabled: document.getElementById('motionRoiEnabled'),
    sensitivityVal: document.getElementById('sensitivityVal'),
    minBlobVal: document.getElementById('minBlobVal'),
    cooldownVal: document.getElementById('cooldownVal'),
    thresholdVal: document.getElementById('thresholdVal'),
    saveMotionBtn: document.getElementById('saveMotionBtn'),
    reconnectBanner: document.getElementById('reconnectBanner'),
    reconnectBannerTitle: document.getElementById('reconnectBannerTitle'),
    reconnectBannerText: document.getElementById('reconnectBannerText'),
    reconnectCountdown: document.getElementById('reconnectCountdown'),
    reconnectNowBtn: document.getElementById('reconnectNowBtn'),
    forgetDeviceBtn: document.getElementById('forgetDeviceBtn'),
    err: document.getElementById('cameraError'),
    hint: document.getElementById('cameraHint'),
    liveBadge: document.getElementById('camLiveBadge')
  };

  const PRESETS = store.PRESETS;
  let peer = null;
  let mediaConn = null;
  let dataConn = null;
  let verified = false;
  let peerConfig = null;
  let applying = false;

  function setStatus(kind, text, sub) {
    els.statusText.textContent = text;
    if (sub) els.sub.textContent = sub;
    els.statusDot.className = 'dot ' + (
      kind === 'live' ? 'dot-online' :
      kind === 'warn' ? 'dot-amber' : 'dot-offline'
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

  function hideOverlay() {
    els.overlay.style.display = 'none';
  }

  function setUiFromSettings(settings) {
    els.facing.value = settings.facingMode;
    els.resolution.value = PRESETS[settings.resolution] ? settings.resolution : '1280x720';
    els.fps.value = String(settings.frameRate || 30);
    els.motionEnabled.checked = settings.motionEnabled !== false;
    els.motionSensitivity.value = String(settings.sensitivity || 50);
    els.motionMinBlob.value = String(settings.minBlobArea || 18);
    els.motionCooldown.value = String(settings.cooldownSec || 5);
    els.motionThreshold.value = String(settings.pixelDiffThreshold || 28);
    els.motionRoiEnabled.checked = Boolean(settings.roi);
    updateMotionLabels();
  }

  function updateMotionLabels() {
    els.sensitivityVal.textContent = els.motionSensitivity.value;
    els.minBlobVal.textContent = els.motionMinBlob.value;
    els.cooldownVal.textContent = els.motionCooldown.value;
    els.thresholdVal.textContent = els.motionThreshold.value;
  }

  function readUiToSettings() {
    return {
      facingMode: els.facing.value === 'user' ? 'user' : 'environment',
      resolution: PRESETS[els.resolution.value] ? els.resolution.value : '1280x720',
      frameRate: [15, 24, 30].includes(Number(els.fps.value)) ? Number(els.fps.value) : 30,
      deviceId: els.device.value || ''
    };
  }

  function getActualSettings() {
    const stream = store.getState().stream;
    if (!stream) return null;
    const track = stream.getVideoTracks()[0];
    if (!track) return null;
    const s = track.getSettings ? track.getSettings() : {};
    const settings = store.getState().settings;
    return {
      width: s.width || 0,
      height: s.height || 0,
      frameRate: s.frameRate ? Math.round(s.frameRate) : 0,
      facingMode: s.facingMode || settings.facingMode || '',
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
    els.actualCamera.textContent = s.facingMode || (store.getState().settings.deviceId ? 'device' : '—');
    sendData({ type: 'status', status: 'live', actual: s, settings: { ...store.getState().settings } });
  }

  async function enumerateCameras() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter(d => d.kind === 'videoinput');
      const prev = els.device.value;
      els.device.innerHTML = '<option value="">Auto (by facing mode)</option>';
      cams.forEach((cam, i) => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = cam.label || `Camera ${i + 1}`;
        els.device.appendChild(opt);
      });
      if (prev && cams.some(c => c.deviceId === prev)) els.device.value = prev;
    } catch (_) {}
  }

  function sendData(payload) {
    if (dataConn && dataConn.open) {
      try { dataConn.send(payload); } catch (_) {}
    }
  }

  function placePeerCall(stream) {
    if (!verified || !peer || !targetPeerId || !stream) return;
    try { if (mediaConn) mediaConn.close(); } catch (_) {}
    mediaConn = null;
    mediaConn = peer.call(targetPeerId, stream, { metadata: { role: 'mobile-camera' } });
    wireMediaCall(mediaConn);
  }

  function wireMediaCall(call) {
    if (!call) return;
    call.on('close', () => {
      setStatus('warn', 'RECONNECTING', 'Dashboard call closed. Waiting for reconnect…');
      sendData({ type: 'status', status: 'disconnected' });
    });
    call.on('error', () => {
      setStatus('warn', 'RECONNECTING', 'Media connection issue…');
    });
  }

  // Single shared PeerJS connection; handlers bound once to prevent duplicates on restart.
  function wireDataConnection(conn) {
    if (!conn || dataConn === conn) return;
    if (dataConn) { try { dataConn.close(); } catch (_) {} }
    dataConn = conn;
    conn.on('open', () => {
      els.hint.textContent = 'Connected to dashboard controls.';
      sendData({ type: 'hello', role: 'sender', settings: { ...store.getState().settings }, actual: getActualSettings() });
      updateActualUi();
    });
    conn.on('data', async (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'setVideo') {
        const patch = {};
        if (msg.facingMode === 'user' || msg.facingMode === 'environment') patch.facingMode = msg.facingMode;
        if (typeof msg.width === 'number' && typeof msg.height === 'number') {
          const key = `${msg.width}x${msg.height}`;
          patch.resolution = PRESETS[key] ? key : store.getState().settings.resolution;
        } else if (msg.resolution === 'auto') {
          patch.resolution = 'auto';
        }
        if ([15, 24, 30].includes(Number(msg.frameRate))) patch.frameRate = Number(msg.frameRate);
        if (typeof msg.deviceId === 'string') patch.deviceId = msg.deviceId;
        setUiFromSettings({ ...store.getState().settings, ...patch });
        await applyCameraSettings(patch);
      }
      if (msg.type === 'getStatus') updateActualUi();
    });
    conn.on('close', () => {
      if (dataConn === conn) dataConn = null;
      els.hint.textContent = 'Dashboard control channel disconnected.';
    });
    conn.on('error', () => {});
  }

  function ensurePeer() {
    if (peer || !peerConfig || !targetPeerId) return Promise.resolve(peer);
    return new Promise((resolve, reject) => {
      const p = new window.Peer(undefined, {
        host: peerConfig.peer?.host || window.location.hostname,
        port: peerConfig.peer?.port || 443,
        path: peerConfig.peer?.path || '/peerjs',
        secure: peerConfig.peer?.secure !== false,
        config: { iceServers: peerConfig.iceServers || [] },
        debug: 0
      });
      const timeout = setTimeout(() => {
        try { p.destroy(); } catch (_) {}
        reject(new Error('Signaling connection timed out.'));
      }, 15000);
      p.on('open', () => { clearTimeout(timeout); peer = p; resolve(p); });
      p.on('error', (err) => {
        clearTimeout(timeout);
        if (!peer) reject(new Error('Signaling error: ' + (err && err.type ? err.type : 'connection failed')));
      });
      p.on('disconnected', () => { try { p.reconnect(); } catch (_) {} });
    });
  }

  async function verifyToken() {
    const qsAppend = deepLinkDeviceId ? `&device=${encodeURIComponent(deepLinkDeviceId)}` : '';
    const res = await fetch(`/api/camera/verify?token=${encodeURIComponent(token)}&peer=${encodeURIComponent(targetPeerId)}${qsAppend}`, {
      credentials: 'same-origin'
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || 'Invalid or expired camera link.');
    return data;
  }

  async function fetchPeerConfig() {
    const res = await fetch('/api/camera/public-config', { credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('Could not load camera configuration.');
    return data;
  }

  function renderStoreState(evt) {
    const s = evt.state;
    if (s.identity) els.mobileDeviceId.textContent = s.identity.deviceId;
    els.targetPeer.textContent = targetPeerId || '—';
    els.motionCount.textContent = String(s.motion.detectedCount || 0);
    els.hudLatency.textContent = s.latencyMs != null ? `${s.latencyMs} ms` : '— ms';
    els.hudOnline.textContent = s.online ? 'ONLINE' : 'OFFLINE';

    const bannerNeedsAction = ['paused', 'reconnecting', 'error'].includes(s.status);
    els.reconnectBanner.hidden = !bannerNeedsAction;
    if (bannerNeedsAction) {
      const name = s.identity?.name || 'this device';
      if (s.status === 'paused') {
        els.reconnectBannerTitle.textContent = `Stream paused — ${name}`;
        els.reconnectBannerText.textContent = 'Tab was backgrounded or closed. Tap to resume the same device.';
      } else if (s.status === 'reconnecting') {
        els.reconnectBannerTitle.textContent = `Reconnecting ${name}`;
        els.reconnectBannerText.textContent = s.error || 'Attempting to restore camera and heartbeat…';
      } else {
        els.reconnectBannerTitle.textContent = `Reconnect ${name}`;
        els.reconnectBannerText.textContent = s.error || 'Camera needs permission or a retry.';
      }
      els.hud.hidden = true;
    } else {
      els.hud.hidden = s.status !== 'streaming';
    }

    if (s.status === 'streaming') {
      hideOverlay();
      setStatus('live', 'LIVE', verified ? 'Camera is streaming to the dashboard.' : 'Mobile camera active. Motion alerts report to command.');
      showError('');
      els.hud.hidden = false;
    } else if (s.status === 'acquiring') {
      showOverlay('Starting camera…');
      setStatus('warn', 'ACQUIRING', 'Requesting camera access…');
    } else if (s.status === 'paused') {
      showOverlay('Stream paused. Tap Reconnect to resume.');
      setStatus('warn', 'PAUSED', 'Tab was backgrounded or closed. Tap to resume.');
    } else if (s.status === 'reconnecting') {
      showOverlay('Reconnecting…');
      setStatus('warn', 'RECONNECTING', s.error || 'Retrying camera and heartbeat…');
      showError(s.error || '');
    } else if (s.status === 'error') {
      showOverlay(s.error || 'Camera error.');
      setStatus('error', 'CAMERA ERROR', s.error || 'Could not start camera.');
      showError(s.error || '');
    }
  }

  function renderMotionBox(box) {
    if (!box) { els.hudMotionBox.hidden = true; return; }
    els.hudMotionBox.hidden = false;
    els.hudMotionBox.style.left = `${(box.x * 100).toFixed(2)}%`;
    els.hudMotionBox.style.top = `${(box.y * 100).toFixed(2)}%`;
    els.hudMotionBox.style.width = `${(box.w * 100).toFixed(2)}%`;
    els.hudMotionBox.style.height = `${(box.h * 100).toFixed(2)}%`;
  }

  async function applyCameraSettings(patch = {}) {
    if (applying) return;
    applying = true;
    els.applyBtn.disabled = true;
    try {
      await store.updateSettings(patch);
      await enumerateCameras();
      updateActualUi();
      sendData({ type: 'settings-applied', ok: true, actual: getActualSettings(), settings: { ...store.getState().settings } });
    } catch (err) {
      showError(err.message || 'Could not apply camera settings.');
    } finally {
      applying = false;
      els.applyBtn.disabled = false;
    }
  }

  function bindUi() {
    store.subscribe((evt) => {
      if (evt.type === 'init' || evt.type === 'state' || evt.type === 'settings') {
        setUiFromSettings(evt.state.settings);
      }
      if (evt.type === 'stream') {
        els.preview.srcObject = evt.state.stream;
        placePeerCall(evt.state.stream);
        enumerateCameras();
      }
      if (evt.type === 'stream-stopped') {
        els.preview.srcObject = null;
        try { if (mediaConn) mediaConn.close(); } catch (_) {}
        mediaConn = null;
      }
      if (evt.type === 'motion-box') renderMotionBox(evt.detail);
      if (evt.type === 'countdown') {
        els.reconnectCountdown.textContent = evt.detail > 0 ? `Retry in ${evt.detail}s` : 'Retrying now…';
      } else if (evt.state.status !== 'reconnecting') {
        els.reconnectCountdown.textContent = '';
      }
      renderStoreState(evt);
    });

    els.applyBtn.addEventListener('click', async () => {
      await applyCameraSettings(readUiToSettings());
    });

    els.switchBtn.addEventListener('click', async () => {
      const next = store.getState().settings.facingMode === 'user' ? 'environment' : 'user';
      await applyCameraSettings({ facingMode: next, deviceId: '' });
    });

    els.facing.addEventListener('change', readUiToSettings);
    els.resolution.addEventListener('change', readUiToSettings);
    els.fps.addEventListener('change', readUiToSettings);
    els.device.addEventListener('change', readUiToSettings);

    els.motionToggleBtn.addEventListener('click', () => {
      els.motionDrawer.hidden = !els.motionDrawer.hidden;
    });

    [els.motionSensitivity, els.motionMinBlob, els.motionCooldown, els.motionThreshold].forEach(input => {
      input.addEventListener('input', updateMotionLabels);
    });
    [els.motionSensitivity, els.motionMinBlob, els.motionCooldown, els.motionThreshold, els.motionEnabled, els.motionRoiEnabled].forEach(input => {
      input.addEventListener('change', updateMotionLabels);
    });

    els.saveMotionBtn.addEventListener('click', async () => {
      const roi = els.motionRoiEnabled.checked ? { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } : null;
      await store.updateSettings({
        motionEnabled: els.motionEnabled.checked,
        sensitivity: Number(els.motionSensitivity.value),
        minBlobArea: Number(els.motionMinBlob.value),
        cooldownSec: Number(els.motionCooldown.value),
        pixelDiffThreshold: Number(els.motionThreshold.value) || 0,
        roi
      });
      els.hint.textContent = 'Motion settings saved to this device and the server.';
    });

    els.snapshotBtn.addEventListener('click', async () => {
      const snapshot = store.captureSnapshotDataUrl();
      if (!snapshot) { showError('Camera is not ready for a snapshot.'); return; }
      const identity = store.getState().identity;
      if (!identity) return;
      try {
        const res = await fetch('/api/mobile-camera/alert', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', 'x-device-token': identity.deviceToken },
          body: JSON.stringify({
            deviceId: identity.deviceId,
            type: 'INFO',
            category: 'MOTION',
            message: `Manual snapshot from ${identity.name}`,
            snapshot,
            timestamp: new Date().toISOString()
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Snapshot upload failed.');
        els.hint.textContent = 'Snapshot saved to the event log.';
      } catch (err) {
        showError(err.message);
      }
    });

    els.reconnectNowBtn.addEventListener('click', () => {
      store.reconnectNow();
    });

    els.forgetDeviceBtn.addEventListener('click', async () => {
      if (!window.confirm('Forget this mobile camera identity on this phone?')) return;
      await store.forgetDevice();
      window.location.reload();
    });
  }

  async function main() {
    bindUi();
    setStatus('warn', 'VERIFYING', 'Checking secure camera link…');
    showOverlay('Checking secure camera link…');

    if (token && targetPeerId) {
      try {
        await verifyToken();
        verified = true;
        setStatus('warn', 'VERIFIED', 'Link verified. Loading signaling configuration…');
        peerConfig = await fetchPeerConfig();
        try {
          await ensurePeer();
          peer.on('connection', (conn) => wireDataConnection(conn));
          peer.on('error', () => {});
          peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) {} });
          const conn = peer.connect(targetPeerId, { reliable: true, metadata: { role: 'mobile-camera' } });
          wireDataConnection(conn);
        } catch (err) {
          verified = false;
          els.hint.textContent = 'Live dashboard link unavailable; camera still reports motion to command. ' + err.message;
        }
      } catch (err) {
        verified = false;
        els.hint.textContent = 'Saved device link expired or was already used. Tap Reconnect to resume with saved identity, or scan a fresh QR from the dashboard.';
        console.warn('[camera] token verify skipped:', err.message);
      }
    } else {
      els.hint.textContent = 'Saved mobile camera mode — motion alerts report to command. Scan the dashboard QR to attach live video.';
    }

    // One-tap resume with preserved deviceId + deviceToken; no QR/IP re-entry needed.
    await store.start({ deviceId: deepLinkDeviceId });

    setInterval(updateActualUi, 3000);
  }

  // Browser limitation: on hard tab close the browser terminates getUserMedia
  // and blocks async disconnect calls. cameraStore stops tracks synchronously
  // and the server's 25s heartbeat staleness rule marks this mobile device offline.
  main();
})();
