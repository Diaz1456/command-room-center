/**
 * AEGIS // COMMAND - ESP32-CAM Firmware (AI-Thinker)
 *
 * Features:
 * - Wi-Fi connection
 * - MJPEG stream endpoint:  http://<device-ip>:81/stream
 * - Single JPEG capture:    http://<device-ip>/capture
 * - Relay control endpoint: http://<device-ip>/relay?state=on|off|pulse&ms=3000
 * - Flash control endpoint: http://<device-ip>/flash?state=on|off
 * - Status endpoint:        http://<device-ip>/status
 * - Periodic heartbeat POST to Node.js backend (/api/esp32/heartbeat)
 * - Optional motion/face alert POST to backend (/api/esp32/alert)
 *
 * SAFE PIN NOTES (AI-Thinker ESP32-CAM):
 * - GPIO 4  : onboard flash LED (safe for output, but very bright)
 * - GPIO 12 : available on SD card slot (HS2_DATA2) if SD card is NOT used.
 *             IMPORTANT: GPIO 12 is a boot strapping pin (MTDI). If pulled HIGH at boot,
 *             flash voltage can be misconfigured. Use a pull-down resistor on the relay module
 *             input line / ensure it is LOW at boot. Prefer GPIO 13 when possible.
 * - GPIO 13 : available on SD card slot (HS2_DATA3) if SD card is NOT used. Safer choice.
 * - GPIO 1/3 : UART TX/RX (avoid; used for serial)
 * - GPIO 0  : boot mode pin (avoid for relay)
 * - GPIO 2, 14, 15 : used by SD card; also strap pins on some boards (avoid)
 * - GPIO 16 : PSRAM on many AI-Thinker boards (DO NOT USE)
 *
 * This sketch defaults to GPIO 13 for relay control and does NOT use the SD card.
 *
 * Board: "AI Thinker ESP32-CAM"
 * PSRAM: Enabled (recommended)
 */

#include "esp_camera.h"
#include <WiFi.h>
#include <WebServer.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_http_server.h> // not used directly, but ensures esp_camera types

// ===========================
// Wi-Fi / Backend Config
// ===========================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// Backend (Node.js + MongoDB) base URL, e.g. "http://192.168.1.10:3000"
// For Render deployment use your https URL.
const char* BACKEND_BASE_URL = "http://192.168.1.10:3000";

// Shared API key (must match API_KEY in backend .env)
const char* API_KEY = "change-me-to-a-strong-key";

// Device identity
const char* DEVICE_ID = "esp32-cam-01";
const char* FIRMWARE_VERSION = "1.0.0";

// ===========================
// Pin Definitions (AI Thinker)
// ===========================
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27

#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22

// Onboard flash LED
#define FLASH_LED_PIN      4

// Relay output pin (SAFE DEFAULT: GPIO 13, SD card must NOT be used)
// Alternative: GPIO 12 (also SD data line) BUT beware boot strap behavior.
#define RELAY_PIN         13
#define RELAY_ACTIVE_HIGH true  // set false if your relay module is active-low

// ===========================
// Behavior Config
// ===========================
const uint32_t HEARTBEAT_INTERVAL_MS = 15000;
const uint32_t COMMAND_POLL_INTERVAL_MS = 5000;
const uint32_t FRAME_UPLOAD_INTERVAL_MS = 3000; // cloud mode "live" frame push (ms)
const uint32_t WIFI_RETRY_MS         = 5000;
const uint16_t STREAM_PORT           = 81;

// Cloud mode frame uploads:
// true  = periodic frames to /api/esp32/frame (near-live dashboard, more bandwidth/storage)
// false = motion-only snapshots to /api/esp32/motion (recommended for 512MB Mongo/low bandwidth)
const bool ENABLE_CLOUD_FRAME_UPLOAD = false;
const bool ENABLE_MOTION_SNAPSHOT_UPLOAD = true;

// Motion detection (frame-diff on JPEG buffer sample; simple demo heuristic).
// Enabled so the camera captures/uploads a snapshot when motion is detected.
const bool ENABLE_MOTION_DETECTION = true;
const uint32_t MOTION_CHECK_INTERVAL_MS = 3000;
const int MOTION_THRESHOLD = 18;         // lower = more sensitive
const uint32_t MOTION_COOLDOWN_MS = 20000; // min time between motion snapshot uploads

// Feature 2: server decides whether relay should be triggered for motion.
// When true, firmware posts motion event and only actuates local relay if server responds triggerRelay=true.
// (In NodeMCU relay topology, server triggers NodeMCU directly; this flag still prevents any local self-trigger.)
#define RELAY_SERVER_DECIDES 1

// Feature 1: NVS keys for persisted camera settings
static const char* NVS_NS = "aegis-cam";
static const char* NVS_KEY_FS = "frameSize";
static const char* NVS_KEY_Q = "jpegQ";

// ===========================
// Globals
// ===========================
WebServer server(80);
WiFiServer streamServer(STREAM_PORT);
Preferences prefs;

bool relayStateOn = false;
bool flashStateOn = false;
bool systemArmed = true; // local mirror; backend is source of truth

unsigned long lastHeartbeatMs = 0;
unsigned long lastCommandPollMs = 0;
unsigned long lastFrameUploadMs = 0;
unsigned long lastWifiAttemptMs = 0;
unsigned long lastMotionCheckMs = 0;
unsigned long lastMotionAlertMs = 0;
unsigned long lastConfigSyncMs = 0;

// For simple frame-diff motion detection
static uint8_t *prevFrame = nullptr;
static size_t prevFrameLen = 0;

String currentResolution = "VGA";
int currentJpegQuality = 12;

// ===========================
// Forward declarations
// ===========================
bool postJson(const String& url, const String& payload, int &httpCodeOut, bool quiet);
void syncCameraConfigFromBackend();
void sendCommandAck(const String& commandId, bool ok, const String& errMsg, const String& resultJson);
void uploadFrameToBackend(bool motionTriggered);
String base64EncodeJpeg(const uint8_t* buf, size_t len);
bool applyCameraSettings(const String& resolution, int jpegQuality, bool persist);

// ===========================
// Helpers
// ===========================
bool checkApiKey() {
  // If no API key is configured, allow (dev mode). Otherwise require match.
  if (strlen(API_KEY) == 0) return true;

  // Accept key via header "X-API-Key" or query param "api_key"
  if (server.hasHeader("X-API-Key")) {
    if (server.header("X-API-Key") == API_KEY) return true;
  }
  if (server.hasArg("api_key")) {
    if (server.arg("api_key") == API_KEY) return true;
  }
  return false;
}

void setCorsHeaders() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers", "Content-Type, X-API-Key");
}

void sendJson(int code, const String& json) {
  setCorsHeaders();
  server.send(code, "application/json", json);
}

void handleOptions() {
  setCorsHeaders();
  server.send(204);
}

void setRelay(bool on) {
  relayStateOn = on;
  bool level = RELAY_ACTIVE_HIGH ? on : !on;
  digitalWrite(RELAY_PIN, level ? HIGH : LOW);
}

void setFlash(bool on) {
  flashStateOn = on;
  digitalWrite(FLASH_LED_PIN, on ? HIGH : LOW);
}

String deviceIp() {
  if (WiFi.status() == WL_CONNECTED) return WiFi.localIP().toString();
  return "";
}

// ===========================
// Camera
// ===========================
framesize_t resolutionToFrameSize(const String& resolution, framesize_t fallback) {
  String r = resolution; r.toUpperCase();
  if (r == "QQVGA") return FRAMESIZE_QQVGA;
  if (r == "HQVGA") return FRAMESIZE_HQVGA;
  if (r == "QVGA")  return FRAMESIZE_QVGA;
  if (r == "CIF")   return FRAMESIZE_CIF;
  if (r == "VGA")   return FRAMESIZE_VGA;
  if (r == "SVGA")  return FRAMESIZE_SVGA;
  if (r == "XGA")   return FRAMESIZE_XGA;
  if (r == "SXGA")  return FRAMESIZE_SXGA;
  if (r == "UXGA")  return FRAMESIZE_UXGA;
  return fallback;
}

String frameSizeToResolution(framesize_t fs) {
  switch (fs) {
    case FRAMESIZE_QQVGA: return "QQVGA";
    case FRAMESIZE_HQVGA: return "HQVGA";
    case FRAMESIZE_QVGA:  return "QVGA";
    case FRAMESIZE_CIF:   return "CIF";
    case FRAMESIZE_VGA:   return "VGA";
    case FRAMESIZE_SVGA:  return "SVGA";
    case FRAMESIZE_XGA:   return "XGA";
    case FRAMESIZE_SXGA:  return "SXGA";
    case FRAMESIZE_UXGA:  return "UXGA";
    default: return "VGA";
  }
}

void loadPersistedCameraSettings(framesize_t &fs, int &q) {
  prefs.begin(NVS_NS, true);
  int savedFs = prefs.getInt(NVS_KEY_FS, (int)fs);
  int savedQ = prefs.getInt(NVS_KEY_Q, q);
  prefs.end();
  if (savedFs >= (int)FRAMESIZE_QQVGA && savedFs <= (int)FRAMESIZE_UXGA) fs = (framesize_t)savedFs;
  if (savedQ >= 4 && savedQ <= 63) q = savedQ;
}

void persistCameraSettings(framesize_t fs, int q) {
  prefs.begin(NVS_NS, false);
  prefs.putInt(NVS_KEY_FS, (int)fs);
  prefs.putInt(NVS_KEY_Q, q);
  prefs.end();
}

bool applyCameraSettings(const String& resolution, int jpegQuality, bool persist) {
  sensor_t *s = esp_camera_sensor_get();
  if (!s) return false;
  framesize_t fs = resolutionToFrameSize(resolution, s->status.framesize);
  int q = jpegQuality;
  if (q < 4) q = 4;
  if (q > 63) q = 63;
  if (s->set_framesize(s, fs) != 0) return false;
  if (s->set_quality(s, q) != 0) return false;
  currentResolution = frameSizeToResolution(fs);
  currentJpegQuality = q;
  if (persist) persistCameraSettings(fs, q);
  Serial.printf("[CAM] Applied %s q=%d%s\n", currentResolution.c_str(), currentJpegQuality, persist ? " (saved)" : "");
  return true;
}

bool initCamera() {
  camera_config_t config;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer   = LEDC_TIMER_0;
  config.pin_d0       = Y2_GPIO_NUM;
  config.pin_d1       = Y3_GPIO_NUM;
  config.pin_d2       = Y4_GPIO_NUM;
  config.pin_d3       = Y5_GPIO_NUM;
  config.pin_d4       = Y6_GPIO_NUM;
  config.pin_d5       = Y7_GPIO_NUM;
  config.pin_d6       = Y8_GPIO_NUM;
  config.pin_d7       = Y9_GPIO_NUM;
  config.pin_xclk     = XCLK_GPIO_NUM;
  config.pin_pclk     = PCLK_GPIO_NUM;
  config.pin_vsync    = VSYNC_GPIO_NUM;
  config.pin_href     = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn     = PWDN_GPIO_NUM;
  config.pin_reset    = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;

  // Frame size / quality tradeoff for stability
  if (psramFound()) {
    config.frame_size = FRAMESIZE_QVGA;  // safe default for cloud uploads
    config.jpeg_quality = 12;
    config.fb_count = 2;
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_LATEST;
  } else {
    config.frame_size = FRAMESIZE_QVGA;  // 320x240
    config.jpeg_quality = 15;
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_DRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  }

  loadPersistedCameraSettings(config.frame_size, config.jpeg_quality);
  currentResolution = frameSizeToResolution(config.frame_size);
  currentJpegQuality = config.jpeg_quality;

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[CAM] Init failed: 0x%x\n", err);
    return false;
  }

  sensor_t *s = esp_camera_sensor_get();
  if (s) {
    // Basic tuning for indoor security use
    s->set_brightness(s, 0);
    s->set_contrast(s, 0);
    s->set_saturation(s, 0);
    s->set_special_effect(s, 0);
    s->set_whitebal(s, 1);
    s->set_awb_gain(s, 1);
    s->set_wb_mode(s, 0);
    s->set_exposure_ctrl(s, 1);
    s->set_aec2(s, 1);
    s->set_gain_ctrl(s, 1);
    s->set_lenc(s, 1);
    s->set_hmirror(s, 0);
    s->set_vflip(s, 0);
    s->set_framesize(s, config.frame_size);
    s->set_quality(s, config.jpeg_quality);
  }

  Serial.printf("[CAM] Camera initialized (%s q=%d)\n", currentResolution.c_str(), currentJpegQuality);
  return true;
}

// ===========================
// HTTP Handlers (port 80)
// ===========================
void handleRoot() {
  String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                "<title>AEGIS-CAM</title></head><body style='font-family:monospace;background:#0b1018;color:#e6edf7;padding:24px'>"
                "<h2>AEGIS // ESP32-CAM</h2>"
                "<p>Device: " + String(DEVICE_ID) + "</p>"
                "<p>IP: " + deviceIp() + "</p>"
                "<p>Armed: " + String(systemArmed ? "true" : "false") + "</p>"
                "<p>Relay: " + String(relayStateOn ? "ON" : "OFF") + "</p>"
                "<p>Flash: " + String(flashStateOn ? "ON" : "OFF") + "</p>"
                "<p><a style='color:#38d6d6' href='/capture'>/capture</a> | "
                "<a style='color:#38d6d6' href='/status'>/status</a> | "
                "<a style='color:#38d6d6' href='http://" + deviceIp() + ":81/stream'>/stream (port 81)</a></p>"
                "</body></html>";
  setCorsHeaders();
  server.send(200, "text/html", html);
}

void handleStatus() {
  StaticJsonDocument<512> doc;
  doc["ok"] = true;
  doc["deviceId"] = DEVICE_ID;
  doc["ip"] = deviceIp();
  doc["firmwareVersion"] = FIRMWARE_VERSION;
  doc["armed"] = systemArmed;
  doc["relay1"] = relayStateOn ? "ON" : "OFF";
  doc["flash"] = flashStateOn ? "ON" : "OFF";
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeSec"] = (uint32_t)(millis() / 1000);
  doc["streamPort"] = STREAM_PORT;
  doc["resolution"] = currentResolution;
  doc["jpegQuality"] = currentJpegQuality;

  String out;
  serializeJson(doc, out);
  sendJson(200, out);
}

void handleCapture() {
  if (!checkApiKey()) { sendJson(401, "{\"error\":\"unauthorized\"}"); return; }

  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) {
    sendJson(500, "{\"error\":\"camera capture failed\"}");
    return;
  }

  WiFiClient client = server.client();
  client.println("HTTP/1.1 200 OK");
  client.println("Content-Type: image/jpeg");
  client.println("Content-Disposition: inline; filename=capture.jpg");
  client.println("Access-Control-Allow-Origin: *");
  client.println("Content-Length: " + String(fb->len));
  client.println("Connection: close");
  client.println();
  client.write(fb->buf, fb->len);

  esp_camera_fb_return(fb);
}

void handleRelay() {
  if (!checkApiKey()) { sendJson(401, "{\"error\":\"unauthorized\"}"); return; }
  if (!server.hasArg("state")) { sendJson(400, "{\"error\":\"missing state param (on|off|pulse)\"}"); return; }

  String state = server.arg("state");
  state.toLowerCase();

  if (state == "on") {
    setRelay(true);
    sendJson(200, "{\"ok\":true,\"relay1\":\"ON\"}");
    return;
  }

  if (state == "off") {
    setRelay(false);
    sendJson(200, "{\"ok\":true,\"relay1\":\"OFF\"}");
    return;
  }

  if (state == "pulse") {
    uint32_t ms = server.hasArg("ms") ? (uint32_t)server.arg("ms").toInt() : 3000;
    ms = constrain(ms, 250, 30000);
    setRelay(true);
    delay(ms); // simple blocking pulse; acceptable for this use case
    setRelay(false);

    String out = "{\"ok\":true,\"relay1\":\"OFF\",\"pulsedMs\":" + String(ms) + "}";
    sendJson(200, out);
    return;
  }

  sendJson(400, "{\"error\":\"invalid state (use on|off|pulse)\"}");
}

void handleFlash() {
  if (!checkApiKey()) { sendJson(401, "{\"error\":\"unauthorized\"}"); return; }
  if (!server.hasArg("state")) { sendJson(400, "{\"error\":\"missing state param (on|off)\"}"); return; }

  String state = server.arg("state");
  state.toLowerCase();

  if (state == "on") { setFlash(true); sendJson(200, "{\"ok\":true,\"flash\":\"ON\"}"); return; }
  if (state == "off") { setFlash(false); sendJson(200, "{\"ok\":true,\"flash\":\"OFF\"}"); return; }

  sendJson(400, "{\"error\":\"invalid state (use on|off)\"}");
}

void handleSetResolution() {
  if (!checkApiKey()) { sendJson(401, "{\"error\":\"unauthorized\"}"); return; }

  String resolution = server.hasArg("resolution") ? server.arg("resolution") : currentResolution;
  int quality = server.hasArg("quality") ? server.arg("quality").toInt() : currentJpegQuality;
  bool persist = true;
  if (server.hasArg("persist")) persist = !(server.arg("persist") == "false" || server.arg("persist") == "0");

  bool ok = applyCameraSettings(resolution, quality, persist);
  if (!ok) {
    sendJson(400, "{\"ok\":false,\"error\":\"failed to apply camera settings\"}");
    return;
  }

  String out = "{";
  out += "\"ok\":true,";
  out += "\"resolution\":\"" + currentResolution + "\",";
  out += "\"jpegQuality\":" + String(currentJpegQuality) + ",";
  out += "\"persisted\":" + String(persist ? "true" : "false");
  out += "}";
  sendJson(200, out);
}

void handleNotFound() {
  setCorsHeaders();
  sendJson(404, "{\"error\":\"not found\"}");
}

// ===========================
// MJPEG Stream (port 81)
// ===========================
void handleStreamClient(WiFiClient client) {
  // Minimal MJPEG stream handler
  String response = "HTTP/1.1 200 OK\r\n";
  response += "Content-Type: multipart/x-mixed-replace; boundary=frame\r\n";
  response += "Access-Control-Allow-Origin: *\r\n";
  response += "Cache-Control: no-cache, no-store, must-revalidate\r\n";
  response += "Pragma: no-cache\r\n\r\n";
  client.print(response);

  while (client.connected()) {
    camera_fb_t *fb = esp_camera_fb_get();
    if (!fb) {
      Serial.println("[STREAM] Frame capture failed");
      break;
    }

    client.print("--frame\r\n");
    client.print("Content-Type: image/jpeg\r\n");
    client.print("Content-Length: " + String(fb->len) + "\r\n\r\n");
    client.write(fb->buf, fb->len);
    client.print("\r\n");

    esp_camera_fb_return(fb);

    if (!client.connected()) break;
    // Small yield to keep Wi-Fi stack happy
    delay(10);
  }

  client.stop();
  Serial.println("[STREAM] Client disconnected");
}

void streamTask() {
  WiFiClient client = streamServer.available();
  if (client) {
    Serial.println("[STREAM] Client connected");
    handleStreamClient(client);
  }
}

// ===========================
// Backend Integration
// ===========================
bool postJson(const String& url, const String& payload, int &httpCodeOut, bool quiet) {
  if (WiFi.status() != WL_CONNECTED) return false;

  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;

  if (url.startsWith("https://")) {
    secureClient.setInsecure(); // simple for demo; use cert pinning in production
    secureClient.setTimeout(10000);
    http.begin(secureClient, url);
  } else {
    http.begin(plainClient, url);
  }

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-API-Key", API_KEY);
  http.setTimeout(10000);

  int code = http.POST(payload);
  httpCodeOut = code;
  String resp = http.getString();
  http.end();

  if (!quiet) {
    Serial.printf("[HTTP] POST %s -> %d\n", url.c_str(), code);
  } else if (code < 0 || code >= 400) {
    Serial.printf("[HTTP] POST %s -> %d\n", url.c_str(), code);
  }
  if (code > 0 && code >= 400) {
    Serial.println(resp.substring(0, 160));
  }
  return (code > 0 && code < 300);
}

void syncCameraConfigFromBackend() {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/config?deviceId=" + String(DEVICE_ID);
  if (url.startsWith("https://")) {
    secureClient.setInsecure();
    secureClient.setTimeout(10000);
    http.begin(secureClient, url);
  } else {
    http.begin(plainClient, url);
  }
  http.addHeader("X-API-Key", API_KEY);
  http.setTimeout(10000);

  int code = http.GET();
  if (code == 200) {
    String body = http.getString();
    StaticJsonDocument<384> doc;
    DeserializationError err = deserializeJson(doc, body);
    if (!err) {
      String resolution = String((const char*)(doc["resolution"] | currentResolution.c_str()));
      int q = doc["jpegQuality"] | currentJpegQuality;
      if (resolution != currentResolution || q != currentJpegQuality) {
        if (applyCameraSettings(resolution, q, true)) {
          Serial.printf("[CFG] Applied backend settings: %s q=%d
", currentResolution.c_str(), currentJpegQuality);
        }
      }
    }
  } else if (code < 0 || code >= 400) {
    Serial.printf("[CFG] Fetch failed (code=%d)
", code);
  }
  http.end();
}

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;

  StaticJsonDocument<384> doc;
  doc["deviceId"] = DEVICE_ID;
  doc["ip"] = deviceIp();
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeSec"] = (uint32_t)(millis() / 1000);
  doc["firmwareVersion"] = FIRMWARE_VERSION;
  doc["armed"] = systemArmed;
  doc["relay1"]["state"] = relayStateOn ? "ON" : "OFF";
  doc["streamPort"] = STREAM_PORT;

  String payload;
  serializeJson(doc, payload);

  int code = 0;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/heartbeat";
  bool ok = postJson(url, payload, code, false);
  if (!ok) {
    Serial.printf("[HEARTBEAT] Failed (code=%d)\n", code);
  }
}

void sendAlert(const char* type, const char* category, const char* message) {
  if (WiFi.status() != WL_CONNECTED) return;

  StaticJsonDocument<512> doc;
  doc["deviceId"] = DEVICE_ID;
  doc["type"] = type;         // INFO / WARN / CRITICAL
  doc["category"] = category; // MOTION / FACE / ALARM etc.
  doc["message"] = message;
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeSec"] = (uint32_t)(millis() / 1000);

  String payload;
  serializeJson(doc, payload);

  int code = 0;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/alert";
  bool ok = postJson(url, payload, code, false);
  if (!ok) {
    Serial.printf("[ALERT] Failed (code=%d)\n", code);
  }
}

// ===========================
// Cloud Command Polling (Render mode)
// ===========================
// In cloud mode, Render cannot reach the ESP32's private LAN IP.
// The ESP32 polls the backend for pending commands and executes them locally.

void sendCommandAck(const String& commandId, bool ok, const String& errMsg, const String& resultJson) {
  StaticJsonDocument<512> doc;
  doc["ok"] = ok;
  if (!ok && errMsg.length() > 0) doc["error"] = errMsg;
  if (resultJson.length() > 0) {
    // resultJson is a small JSON string; embed as raw string value for simplicity
    doc["result"] = resultJson;
  }
  String payload;
  serializeJson(doc, payload);
  int code = 0;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/commands/" + commandId + "/ack";
  postJson(url, payload, code, false);
}

String base64EncodeJpeg(const uint8_t* buf, size_t len) {
  static const char* b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  String out;
  out.reserve((len * 4) / 3 + 8);
  size_t i = 0;
  while (i < len) {
    uint32_t octet_a = i < len ? buf[i++] : 0;
    uint32_t octet_b = i < len ? buf[i++] : 0;
    uint32_t octet_c = i < len ? buf[i++] : 0;
    uint32_t triple = (octet_a << 16) + (octet_b << 8) + octet_c;
    out += b64[(triple >> 18) & 0x3F];
    out += b64[(triple >> 12) & 0x3F];
    out += (i - 2 < len) ? b64[(triple >> 6) & 0x3F] : '=';
    out += (i - 1 < len) ? b64[triple & 0x3F] : '=';
  }
  return out;
}

void uploadSnapshotToBackend(const String& reason) {
  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) {
    Serial.println("[SNAP] Capture failed");
    return;
  }

  String imageBase64 = base64EncodeJpeg(fb->buf, fb->len);
  esp_camera_fb_return(fb);

  // Build JSON payload (note: large payload; keep snapshots VGA/QVGA)
  String payload = "{";
  payload += "\"deviceId\":\"" + String(DEVICE_ID) + "\",";
  payload += "\"message\":\"Snapshot uploaded by ESP32 (" + reason + ")\",";
  payload += "\"imageBase64\":\"" + imageBase64 + "\"";
  payload += "}";

  int code = 0;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/snapshot";
  bool ok = postJson(url, payload, code, false);
  if (!ok) {
    Serial.printf("[SNAP] Upload failed (code=%d)\n", code);
  } else {
    Serial.println("[SNAP] Uploaded snapshot to backend");
  }
}

void uploadFrameToBackend(bool motionTriggered) {
  if (WiFi.status() != WL_CONNECTED) return;

  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) {
    Serial.println("[FRAME] Capture failed");
    return;
  }

  // Keep payload manageable; if frame is too large, skip this cycle.
  size_t maxLen = motionTriggered ? 80000 : 60000;
  if (fb->len > maxLen) {
    esp_camera_fb_return(fb);
    Serial.println("[FRAME] Skipped (frame too large)");
    return;
  }

  String imageBase64 = base64EncodeJpeg(fb->buf, fb->len);
  esp_camera_fb_return(fb);

  String payload = "{";
  payload += "\"deviceId\":\"" + String(DEVICE_ID) + "\",";
  payload += "\"rssi\":" + String(WiFi.RSSI()) + ",";
  payload += "\"uptimeSec\":" + String((uint32_t)(millis() / 1000)) + ",";
  if (motionTriggered) {
    payload += "\"message\":\"Motion detected - snapshot captured\",";
  }
  payload += "\"imageBase64\":\"" + imageBase64 + "\"";
  payload += "}";

  int code = 0;
  String endpoint = motionTriggered ? String("/api/esp32/motion") : String("/api/esp32/frame");
  String url = String(BACKEND_BASE_URL) + endpoint;
  bool ok = postJson(url, payload, code, !motionTriggered);
  if (!ok) {
    Serial.printf("[%s] Upload failed (code=%d)\n", motionTriggered ? "MOTION" : "FRAME", code);
  } else if (motionTriggered) {
    Serial.println("[MOTION] Snapshot uploaded");
  }
}

void executeCommand(const String& commandId, const String& type, JsonObject payload) {
  Serial.printf("[CMD] Executing %s (%s)\n", type.c_str(), commandId.c_str());

  if (type == "RELAY") {
    String state = String((const char*)(payload["state"] | "off"));
    state.toLowerCase();
    uint32_t ms = (uint32_t)(payload["pulseMs"] | 3000);
    ms = constrain(ms, 250, 30000);

    if (state == "on") {
      setRelay(true);
      sendCommandAck(commandId, true, "", "relay=ON");
    } else if (state == "off") {
      setRelay(false);
      sendCommandAck(commandId, true, "", "relay=OFF");
    } else if (state == "pulse") {
      setRelay(true);
      delay(ms);
      setRelay(false);
      sendCommandAck(commandId, true, "", "relay=PULSE");
    } else {
      sendCommandAck(commandId, false, "invalid relay state", "");
    }
    return;
  }

  if (type == "FLASH") {
    String state = String((const char*)(payload["state"] | "off"));
    state.toLowerCase();
    bool on = (state == "on");
    setFlash(on);
    sendCommandAck(commandId, true, "", on ? "flash=ON" : "flash=OFF");
    return;
  }

  if (type == "CAPTURE") {
    // Upload snapshot then ack
    uploadSnapshotToBackend("command");
    sendCommandAck(commandId, true, "", "snapshot=uploaded");
    return;
  }

  if (type == "SET_RESOLUTION") {
    String resolution = String((const char*)(payload["resolution"] | "VGA"));
    int quality = (int)(payload["jpegQuality"] | currentJpegQuality);
    bool ok = applyCameraSettings(resolution, quality, true);
    if (ok) {
      String result = String("{\"resolution\":\"") + currentResolution + "\",\"jpegQuality\":" + String(currentJpegQuality) + "}";
      sendCommandAck(commandId, true, "", result);
    } else {
      sendCommandAck(commandId, false, "failed to apply resolution", "");
    }
    return;
  }

  sendCommandAck(commandId, false, "unknown command type", "");
}

void pollCommands() {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;

  String url = String(BACKEND_BASE_URL) + "/api/esp32/commands/next?deviceId=" + String(DEVICE_ID);
  if (url.startsWith("https://")) {
    secureClient.setInsecure();
    http.begin(secureClient, url);
  } else {
    http.begin(plainClient, url);
  }
  http.addHeader("X-API-Key", API_KEY);
  http.setTimeout(8000);

  int code = http.GET();
  if (code != 200) {
    String errBody = http.getString();
    http.end();
    if (code != 204) {
      Serial.printf("[CMD] Poll failed (code=%d)\n", code);
      if (errBody.length() > 0) {
        Serial.println(errBody.substring(0, 160));
      }
    }
    return;
  }

  String body = http.getString();
  http.end();
  body.trim();

  if (body.length() == 0) {
    return;
  }

  StaticJsonDocument<768> doc;
  DeserializationError err = deserializeJson(doc, body);
  if (err) {
    Serial.print("[CMD] JSON parse error: ");
    Serial.println(err.c_str());
    Serial.println(body.substring(0, 160));
    return;
  }

  if (!doc["command"] || doc["command"].isNull()) return;

  JsonObject cmd = doc["command"].as<JsonObject>();
  String commandId = String((const char*)(cmd["id"] | ""));
  String type = String((const char*)(cmd["type"] | ""));
  JsonObject payload = cmd["payload"].as<JsonObject>();

  if (commandId.length() == 0 || type.length() == 0) return;
  executeCommand(commandId, type, payload);
}

// ===========================
// Optional Motion Detection
// ===========================
// Lightweight frame difference on a tiny grayscale sample buffer.
// Not a production-grade PIR/CV pipeline, but useful as a demo hook.
bool checkMotion() {
  if (!ENABLE_MOTION_DETECTION) return false;
  if (!systemArmed) return false;

  camera_fb_t *fb = esp_camera_fb_get();
  if (!fb) return false;

  // Sample the JPEG buffer bytes directly as a crude proxy (cheap).
  // For real motion detection, decode to grayscale or use a PIR sensor.
  const size_t sampleLen = min((size_t)1024, fb->len);
  bool motion = false;

  if (prevFrame == nullptr) {
    prevFrame = (uint8_t*)malloc(sampleLen);
    if (prevFrame) {
      memcpy(prevFrame, fb->buf, sampleLen);
      prevFrameLen = sampleLen;
    }
    esp_camera_fb_return(fb);
    return false;
  }

  uint32_t deltaSum = 0;
  for (size_t i = 0; i < sampleLen; i += 4) {
    int d = (int)fb->buf[i] - (int)prevFrame[i];
    if (d < 0) d = -d;
    deltaSum += d;
  }
  uint32_t avgDelta = deltaSum / (sampleLen / 4);

  // Update previous sample
  memcpy(prevFrame, fb->buf, sampleLen);
  prevFrameLen = sampleLen;

  esp_camera_fb_return(fb);

  if (avgDelta > (uint32_t)MOTION_THRESHOLD) {
    Serial.printf("[MOTION] avgDelta=%u\n", avgDelta);
    motion = true;
  }
  return motion;
}

// ===========================
// Wi-Fi
// ===========================
void connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  unsigned long now = millis();
  if (now - lastWifiAttemptMs < WIFI_RETRY_MS && lastWifiAttemptMs != 0) return;
  lastWifiAttemptMs = now;

  Serial.printf("[WIFI] Connecting to %s\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  // Non-blocking-ish wait (short)
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 8000) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Connected. IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("[WIFI] Connect failed (will retry)");
  }
}

// ===========================
// Setup / Loop
// ===========================
void setup() {
  Serial.begin(115200);
  Serial.setDebugOutput(false);
  delay(200);
  Serial.println();
  Serial.println("=== AEGIS // ESP32-CAM BOOT ===");

  // Pins
  pinMode(FLASH_LED_PIN, OUTPUT);
  setFlash(false);

  pinMode(RELAY_PIN, OUTPUT);
  setRelay(false); // ensure relay is OFF at boot

  // Camera
  if (!initCamera()) {
    Serial.println("[BOOT] Camera init failed. Rebooting in 5s...");
    delay(5000);
    ESP.restart();
  }

  // Wi-Fi
  connectWiFi();

  // HTTP routes (control server on port 80)
  server.on("/", HTTP_GET, handleRoot);
  server.on("/status", HTTP_GET, handleStatus);
  server.on("/capture", HTTP_GET, handleCapture);
  server.on("/relay", HTTP_GET, handleRelay);
  server.on("/flash", HTTP_GET, handleFlash);
  server.on("/setResolution", HTTP_GET, handleSetResolution);
  server.on("/setResolution", HTTP_POST, handleSetResolution);

  // CORS preflight
  server.on("/status", HTTP_OPTIONS, handleOptions);
  server.on("/capture", HTTP_OPTIONS, handleOptions);
  server.on("/relay", HTTP_OPTIONS, handleOptions);
  server.on("/flash", HTTP_OPTIONS, handleOptions);
  server.on("/setResolution", HTTP_OPTIONS, handleOptions);

  // Register header for API key reads
  const char* headerKeys[] = {"X-API-Key"};
  server.collectHeaders(headerKeys, 1);

  server.onNotFound(handleNotFound);
  server.begin();
  Serial.println("[HTTP] Control server started on port 80");

  // Stream server on port 81
  streamServer.begin();
  Serial.println("[HTTP] MJPEG stream server started on port 81");

  // Initial heartbeat
  if (WiFi.status() == WL_CONNECTED) {
    sendHeartbeat();
    lastHeartbeatMs = millis();
  }

  Serial.println("[BOOT] Ready.");
  Serial.print("[BOOT] Stream URL: http://");
  Serial.print(deviceIp());
  Serial.println(":81/stream");
}

void loop() {
  server.handleClient();
  streamTask();

  // Wi-Fi keepalive
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }

  unsigned long now = millis();

  if (WiFi.status() == WL_CONNECTED && (lastConfigSyncMs == 0 || now - lastConfigSyncMs >= 60000)) {
    lastConfigSyncMs = now;
    syncCameraConfigFromBackend();
  }

  // Heartbeat
  if (WiFi.status() == WL_CONNECTED && (now - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS)) {
    lastHeartbeatMs = now;
    sendHeartbeat();
  }

  // Poll backend for pending commands (needed for Render/cloud mode)
  if (WiFi.status() == WL_CONNECTED && (now - lastCommandPollMs >= COMMAND_POLL_INTERVAL_MS)) {
    lastCommandPollMs = now;
    pollCommands();
  }

  // Push frames to backend for Render dashboard "live" view
  if (ENABLE_CLOUD_FRAME_UPLOAD && WiFi.status() == WL_CONNECTED && (now - lastFrameUploadMs >= FRAME_UPLOAD_INTERVAL_MS)) {
    lastFrameUploadMs = now;
    uploadFrameToBackend(false);
  }

  // Motion detection -> upload snapshot + create event
  if (ENABLE_MOTION_DETECTION && ENABLE_MOTION_SNAPSHOT_UPLOAD && (now - lastMotionCheckMs >= MOTION_CHECK_INTERVAL_MS)) {
    lastMotionCheckMs = now;
    if (checkMotion() && (now - lastMotionAlertMs >= MOTION_COOLDOWN_MS)) {
      lastMotionAlertMs = now;
      uploadFrameToBackend(true); // uploads to /api/esp32/motion and saves snapshot
    }
  }

  delay(2);
}
