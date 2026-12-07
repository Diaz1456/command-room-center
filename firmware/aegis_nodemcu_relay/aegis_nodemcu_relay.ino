/**
 * AEGIS // COMMAND - NodeMCU (ESP8266) Relay Controller
 *
 * Role:
 * - Connects to Wi-Fi
 * - Polls the Render/backend for relay commands
 * - Triggers a relay module (active HIGH/LOW configurable)
 * - Reports command ACK back to backend
 *
 * This is designed for the setup where:
 * - ESP32-CAM handles camera + uploads frames/alerts to the website
 * - NodeMCU handles the relay (separate device)
 *
 * Board (Arduino IDE): "NodeMCU 1.0 (ESP-12E Module)" or similar ESP8266
 */

#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>

// ===========================
// Wi-Fi / Backend Config
// ===========================
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// Render/backend base URL (no trailing slash)
const char* BACKEND_BASE_URL = "https://your-app.onrender.com";

// Must match backend API_KEY
const char* API_KEY = "change-me-to-a-strong-key";

// Must match backend RELAY_DEVICE_ID / default
const char* DEVICE_ID = "nodemcu-relay-01";

// ===========================
// Relay Config
// ===========================
// Common NodeMCU pins: D1(GPIO5), D2(GPIO4), D5(GPIO14), D6(GPIO12), D7(GPIO13)
// Avoid D3/D4/D8 boot-sensitive pins for relay outputs when possible.
#define RELAY_PIN D1
#define RELAY_ACTIVE_HIGH true  // set false for active-low relay boards

const uint32_t POLL_INTERVAL_MS = 3000;
const uint32_t HEARTBEAT_INTERVAL_MS = 15000;

bool relayOn = false;
unsigned long lastPollMs = 0;
unsigned long lastHeartbeatMs = 0;

void setRelay(bool on) {
  relayOn = on;
  bool level = RELAY_ACTIVE_HIGH ? on : !on;
  digitalWrite(RELAY_PIN, level ? HIGH : LOW);
}

bool postJson(const String& url, const String& payload, int &httpCodeOut) {
  if (WiFi.status() != WL_CONNECTED) return false;

  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;

  if (url.startsWith("https://")) {
    secureClient.setInsecure(); // demo simplicity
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

  Serial.printf("[HTTP] POST %s -> %d\n", url.c_str(), code);
  if (code > 0 && code >= 400) {
    Serial.println(resp.substring(0, 160));
  }
  return (code > 0 && code < 300);
}

bool getJson(const String& url, String& bodyOut, int& codeOut) {
  if (WiFi.status() != WL_CONNECTED) return false;

  HTTPClient http;
  WiFiClientSecure secureClient;
  WiFiClient plainClient;

  if (url.startsWith("https://")) {
    secureClient.setInsecure();
    secureClient.setTimeout(10000);
    http.begin(secureClient, url);
  } else {
    http.begin(plainClient, url);
  }

  http.addHeader("X-API-Key", API_KEY);
  http.setTimeout(10000);

  codeOut = http.GET();
  if (codeOut <= 0) {
    http.end();
    return false;
  }
  bodyOut = http.getString();
  http.end();
  bodyOut.trim();
  return true;
}

void sendHeartbeat() {
  if (WiFi.status() != WL_CONNECTED) return;
  StaticJsonDocument<256> doc;
  doc["deviceId"] = DEVICE_ID;
  doc["ip"] = WiFi.localIP().toString();
  doc["rssi"] = WiFi.RSSI();
  doc["uptimeSec"] = (uint32_t)(millis() / 1000);
  doc["firmwareVersion"] = "nodemcu-relay-1.0.0";
  doc["relay1"]["state"] = relayOn ? "ON" : "OFF";

  String payload;
  serializeJson(doc, payload);
  int code = 0;
  postJson(String(BACKEND_BASE_URL) + "/api/esp32/heartbeat", payload, code);
}

void ackCommand(const String& commandId, bool ok, const String& error = "", const String& result = "") {
  StaticJsonDocument<256> doc;
  doc["ok"] = ok;
  if (error.length()) doc["error"] = error;
  if (result.length()) doc["result"] = result;
  doc["relay1"] = relayOn ? "ON" : "OFF";
  String payload;
  serializeJson(doc, payload);
  int code = 0;
  postJson(String(BACKEND_BASE_URL) + "/api/esp32/commands/" + commandId + "/ack", payload, code);
}

void executeRelayCommand(const String& commandId, JsonObject payload) {
  const char* state = payload["state"] | "off";
  String s = String(state);
  s.toLowerCase();

  if (s == "on") {
    setRelay(true);
    ackCommand(commandId, true, "", "relay=ON");
    return;
  }
  if (s == "off") {
    setRelay(false);
    ackCommand(commandId, true, "", "relay=OFF");
    return;
  }
  if (s == "pulse") {
    uint32_t ms = payload["pulseMs"] | 3000;
    ms = constrain(ms, 250, 30000);
    setRelay(true);
    delay(ms);
    setRelay(false);
    ackCommand(commandId, true, "", "relay=PULSE");
    return;
  }

  ackCommand(commandId, false, "invalid relay state");
}

void pollCommands() {
  if (WiFi.status() != WL_CONNECTED) return;
  String body;
  int code = 0;
  String url = String(BACKEND_BASE_URL) + "/api/esp32/commands/next?deviceId=" + String(DEVICE_ID);
  if (!getJson(url, body, code)) {
    Serial.println("[CMD] Poll request failed");
    return;
  }
  if (code != 200) {
    Serial.printf("[CMD] Poll failed (code=%d)\n", code);
    if (body.length()) Serial.println(body.substring(0, 160));
    return;
  }
  if (body.length() == 0) return;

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

  Serial.printf("[CMD] %s %s\n", type.c_str(), commandId.c_str());
  if (type == "RELAY") {
    executeRelayCommand(commandId, payload);
  } else {
    ackCommand(commandId, false, "unsupported command type");
  }
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.printf("[WIFI] Connecting to %s\n", WIFI_SSID);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 15000) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Connected. IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("[WIFI] Connect failed (will retry in loop)");
  }
}

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.println();
  Serial.println("=== AEGIS // NODEMCU RELAY BOOT ===");

  pinMode(RELAY_PIN, OUTPUT);
  setRelay(false);

  connectWiFi();
  sendHeartbeat();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }

  unsigned long now = millis();
  if (now - lastPollMs >= POLL_INTERVAL_MS) {
    lastPollMs = now;
    pollCommands();
  }
  if (now - lastHeartbeatMs >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatMs = now;
    sendHeartbeat();
  }

  delay(10);
}
