# AEGIS // COMMAND

Full-stack Security Operations Center (SOC) web application for an ESP32-CAM + relay security node.

- **Backend:** Node.js + Express + MongoDB (Mongoose) + Socket.IO
- **Frontend:** Vanilla HTML/CSS/JS dashboard (dark tactical SOC UI)
- **Firmware:** Arduino C++ sketch for AI-Thinker ESP32-CAM (MJPEG stream, relay/flash control, heartbeat/alerts)

## Features

- Live command dashboard (`AEGIS // COMMAND`) with real-time updates
- ESP32-CAM MJPEG stream proxy (`/api/stream`) with automatic simulated-feed fallback
- Master **ARM / DISARM** control synced to MongoDB
- Relay command panel: ON/OFF toggle + momentary pulse actions (3s / 5s / 10s)
- Flash LED toggle and manual snapshot capture (saved to disk + logged in MongoDB)
- MongoDB-backed security event log with severity filters and acknowledgement workflow
- Real-time charts/counters (events per hour, critical unacked, relay activations, uptime)
- Automation rule engine (default: `CRITICAL` alert -> relay pulse 10s with cooldown)
- ESP32 heartbeat ingestion and offline detection
- ESP32 alert ingestion endpoint for motion/face/alarm events

## Project Structure

```text
aegis-command/
├── config/
│   └── db.js
├── firmware/
│   └── aegis_esp32cam/
│       └── aegis_esp32cam.ino
├── models/
│   ├── AutomationRule.js
│   ├── DeviceState.js
│   └── SecurityEvent.js
├── public/
│   ├── app.js
│   ├── index.html
│   └── styles.css
├── routes/
│   ├── automations.js
│   ├── devices.js
│   ├── esp32.js
│   └── events.js
├── services/
│   ├── automationService.js
│   ├── esp32Service.js
│   └── eventService.js
├── uploads/                 # saved snapshots
├── .env.example
├── package.json
├── server.js
└── README.md
```

## 1) Prerequisites

- Node.js 18+ (Node 20 recommended)
- MongoDB (local) **or** MongoDB Atlas
- Arduino IDE (or PlatformIO) for ESP32 firmware flashing
- AI-Thinker ESP32-CAM + USB-to-serial adapter

## 2) Backend Setup (Local)

```bash
cd aegis-command
npm install
cp .env.example .env
```

Edit `.env`:

```env
PORT=3000
MONGODB_URI=mongodb://127.0.0.1:27017/aegis_command
ESP32_IP=192.168.1.50
API_KEY=change-me-to-a-strong-key
```

Start MongoDB locally, then run:

```bash
npm run dev
# or
npm start
```

Open: [http://localhost:3000](http://localhost:3000)

## 3) Render / Cloud Deployment

This app is Render-friendly (single Express server serving API + frontend).

### Render settings
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Environment Variables:**
  - `MONGODB_URI` = your MongoDB Atlas URI
  - `API_KEY` = shared secret used by ESP32 heartbeat/alert posts
  - `ESP32_IP` = (optional) public/reachable ESP32 address (usually not reachable from cloud LAN devices)
  - `PUBLIC_BASE_URL` = your Render URL (optional)

> Note: If your ESP32-CAM is on a private LAN, a cloud-hosted backend cannot pull the MJPEG stream directly from it. In that setup:
> - run the backend on the same LAN for live stream proxy/control, **or**
> - expose the ESP32 via a secure tunnel/VPN, **or**
> - use the dashboard in simulated-feed mode while still receiving heartbeat/alert events from the ESP32.

## 4) ESP32-CAM Firmware Setup (AI-Thinker)

### Arduino IDE setup
1. Install ESP32 board support (Espressif ESP32 core).
2. Select board: **AI Thinker ESP32-CAM**.
3. Enable PSRAM (recommended).
4. Open `firmware/aegis_esp32cam/aegis_esp32cam.ino`.
5. Update these constants:
   - `WIFI_SSID`
   - `WIFI_PASSWORD`
   - `BACKEND_BASE_URL` (e.g. `http://192.168.1.10:3000` or your Render URL)
   - `API_KEY` (must match backend `.env`)
6. Flash the sketch.

### ESP32 endpoints (firmware)
- `GET /stream` (port **81**) -> MJPEG stream
- `GET /capture` -> single JPEG frame
- `GET /relay?state=on|off|pulse&ms=3000` -> relay control
- `GET /flash?state=on|off` -> onboard flash LED
- `GET /status` -> device JSON status

All control endpoints accept API key via:
- `X-API-Key: <key>` header (recommended), or
- `?api_key=<key>` query param

## 5) Relay Wiring / Safe GPIO Notes (Important)

The sketch defaults to:
- **Relay signal:** `GPIO 13`
- **Flash LED:** `GPIO 4` (onboard)

### Safe GPIO guidance (AI-Thinker ESP32-CAM)
- **GPIO 13** is a good default for relay control *if the SD card is not used*.
- **GPIO 12** is also available (SD data line) *if SD card is not used*, but it is a **boot strapping pin**.
  - If GPIO 12 is pulled high at boot, the ESP32 can boot with wrong flash voltage settings.
  - If you use GPIO 12, ensure the relay module input is **LOW at boot** (use proper pull-down / relay module that defaults LOW).
- Avoid **GPIO 0, 2, 14, 15** for relay control (boot/SD conflicts).
- Do **not** use **GPIO 16** (connected to PSRAM on many AI-Thinker boards).
- Avoid UART pins **GPIO 1 / 3**.

### Typical relay module wiring
- Relay module `VCC` -> 5V (or 3.3V depending on module)
- Relay module `GND` -> GND (common ground with ESP32)
- Relay module `IN` -> ESP32 `GPIO 13` (default)
- Use a relay module with proper input isolation/driver; do not drive a relay coil directly from GPIO.

## 6) Backend API (for testing/integration)

### Devices
- `GET /api/devices`
- `GET /api/devices/:deviceId`
- `PATCH /api/devices/:deviceId`
- `POST /api/devices/:deviceId/arm` `{ "armed": true|false }`
- `POST /api/devices/:deviceId/relay` `{ "state": "on"|"off"|"pulse", "pulseMs": 3000 }`
- `POST /api/devices/:deviceId/flash` `{ "state": "on"|"off" }`
- `POST /api/devices/:deviceId/snapshot`

### Events
- `GET /api/events?type=CRITICAL&category=MOTION&acknowledged=false`
- `GET /api/events/stats/summary`
- `GET /api/events/stats/hourly`
- `POST /api/events` (manual/test event)
- `PATCH /api/events/:id/ack`
- `POST /api/events/ack-all`

### ESP32 ingestion
- `POST /api/esp32/heartbeat`
- `POST /api/esp32/alert`

Example heartbeat payload:
```json
{
  "deviceId": "esp32-cam-01",
  "ip": "192.168.1.50",
  "rssi": -58,
  "uptimeSec": 1200,
  "firmwareVersion": "1.0.0",
  "armed": true,
  "relay1": { "state": "OFF" },
  "streamPort": 81
}
```

Example alert payload:
```json
{
  "deviceId": "esp32-cam-01",
  "type": "CRITICAL",
  "category": "MOTION",
  "message": "Motion detected at perimeter zone"
}
```

## 7) Automation Rules

A default rule is auto-created on first boot:
- **Trigger:** `CRITICAL` event (any category)
- **Action:** `RELAY_PULSE` on `relay1` for `10000ms`
- **Cooldown:** `30000ms`

You can manage rules via:
- `GET /api/automations`
- `POST /api/automations`
- `PATCH /api/automations/:id`
- `POST /api/automations/:id/toggle`
- `DELETE /api/automations/:id`

## 8) Local Development Notes

- The dashboard uses Socket.IO for real-time updates and falls back to polling.
- If the ESP32 is offline/unreachable, the UI switches to a **simulated feed** (canvas) so the dashboard remains demoable.
- Snapshots are stored in `uploads/` and served at `/uploads/...`.

## 9) Security Notes (Production)

- Change `API_KEY` to a strong secret.
- Put the app behind HTTPS (Render provides this).
- Restrict CORS/origins for production.
- Add authentication/authorization for operator actions (not included in this demo build).
- Treat ESP32 endpoints as LAN-only unless properly secured.

## 10) Mobile Camera (Phone Node)

A phone can act as a persistent mobile camera device alongside the ESP32-CAM:
- First pairing generates a stable `deviceId` + long-lived `deviceToken` (stored in `localStorage` and IndexedDB); the backend stores only a hashed token in `DeviceState`.
- `POST /api/mobile-camera/register`, `POST /api/mobile-camera/heartbeat` (every 10s), `POST /api/mobile-camera/alert` (JSON base64 or multipart snapshot, max ~1MB), `GET /api/mobile-camera/:deviceId`, `PATCH /api/mobile-camera/:deviceId/settings`, `POST /api/mobile-camera/:deviceId/disconnect`.
- Motion detection runs on the phone at 160×120 grayscale with connected-component filtering; alerts create `SecurityEvent` records, save snapshots under `uploads/snapshots/`, emit Socket.IO updates, and evaluate `AutomationRule`s through the same pipeline as ESP32.
- Reloading the page restores the same device identity; tap **Reconnect [Device Name]** to resume without re-scanning a QR. QR deep links embed `deviceId` when re-pairing from the dashboard.

### Known browser limits

- **Tab close / site navigation:** browsers terminate `getUserMedia` immediately; no web API can keep the camera running after the tab or PWA window is closed. The UI shows `Stream paused — tap to resume`, preserves `deviceId`/`deviceToken`, and the server marks the device offline after 25s without heartbeat.
- **Background tab / locked screen:** mobile browsers may suspend video tracks, timers, and Wake Lock. Tracks are stopped explicitly when hidden to avoid `NotReadableError` on return, then auto-resumed on `visibilitychange` / `pageshow` (bfcache).
- **Wake Lock:** `navigator.wakeLock.request('screen')` is advisory and can be denied or revoked by the OS/battery saver; it is re-acquired whenever the page becomes visible.
- **Notifications:** browser notification permission requires a prior user gesture; a resume notification is shown only if permission was already granted.
- **Permission revocation / HTTPS:** camera APIs require HTTPS (or localhost) and can be revoked at any time from browser settings; the UI switches to an explicit `CAMERA ERROR` state with a Retry action.

## License

MIT (or adapt as needed for your project).
