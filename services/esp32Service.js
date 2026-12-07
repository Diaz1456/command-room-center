/**
 * ESP32 communication helpers.
 * The backend proxies/relays commands to the ESP32-CAM so the browser
 * doesn't need direct network access to the device (and API key stays server-side).
 */

const DEFAULT_TIMEOUT_MS = 4000;

function getBaseUrl(device) {
  const ip = device?.ip || process.env.ESP32_IP;
  if (!ip) return null;
  return ip.startsWith('http') ? ip : `http://${ip}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function sendRelayCommand(device, { state, pulseMs } = {}) {
  const base = getBaseUrl(device);
  if (!base) return { ok: false, simulated: true, reason: 'No ESP32_IP configured' };

  const url = new URL(`${base}/relay`);
  if (state) url.searchParams.set('state', state);
  if (pulseMs) url.searchParams.set('ms', String(pulseMs));

  try {
    const res = await fetchWithTimeout(url.toString(), {
      method: 'GET',
      headers: { 'X-API-Key': process.env.API_KEY || '' }
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, simulated: false };
  } catch (err) {
    return { ok: false, simulated: false, error: err.message };
  }
}

async function sendFlashCommand(device, { state }) {
  const base = getBaseUrl(device);
  if (!base) return { ok: false, simulated: true, reason: 'No ESP32_IP configured' };

  const url = new URL(`${base}/flash`);
  url.searchParams.set('state', state);

  try {
    const res = await fetchWithTimeout(url.toString(), {
      method: 'GET',
      headers: { 'X-API-Key': process.env.API_KEY || '' }
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { ok: res.ok, status: res.status, data, simulated: false };
  } catch (err) {
    return { ok: false, simulated: false, error: err.message };
  }
}

async function captureSnapshot(device) {
  const base = getBaseUrl(device);
  if (!base) return { ok: false, simulated: true, reason: 'No ESP32_IP configured' };

  try {
    const res = await fetchWithTimeout(`${base}/capture`, {
      method: 'GET',
      headers: { 'X-API-Key': process.env.API_KEY || '' }
    }, 8000);
    if (!res.ok) return { ok: false, status: res.status };
    const arrayBuffer = await res.arrayBuffer();
    return { ok: true, buffer: Buffer.from(arrayBuffer), contentType: res.headers.get('content-type') || 'image/jpeg' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { sendRelayCommand, sendFlashCommand, captureSnapshot, getBaseUrl };
