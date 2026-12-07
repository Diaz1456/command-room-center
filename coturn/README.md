# coturn (TURN/STUN) for AEGIS mobile camera WebRTC

The mobile camera feature uses WebRTC peer-to-peer media. STUN works for many networks, but **TURN is required** for reliable connections across strict NAT/mobile/corporate networks.

## Quick setup (Ubuntu/Debian VPS)
1. Install coturn: `sudo apt update && sudo apt install coturn`
2. Copy `turnserver.conf` to `/etc/coturn/turnserver.conf` and edit:
   - `realm`, `server-name`
   - `external-ip` / `relay-ip`
   - `user=` credentials (or use TURN REST auth)
   - TLS cert paths for `turns:` (recommended)
3. Enable coturn: edit `/etc/default/coturn` and set `TURNSERVER_ENABLED=1`
4. Open firewall ports:
   - `3478/udp`, `3478/tcp`
   - `5349/tcp` (TURN over TLS)
   - relay UDP range `49152-65535/udp` (or your configured range)
5. Restart: `sudo systemctl restart coturn`

## App env vars
Set these in Render/.env:
- `TURN_URL=turn:turn.yourdomain.com:3478` (or `turns:...:5349` for TLS)
- `TURN_USERNAME=aegis`
- `TURN_PASSWORD=...`

The backend exposes these via `/api/config` (dashboard) and `/api/camera/public-config` (sender page) so clients use your TURN server.
