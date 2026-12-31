# Cove Zero-Knowledge Relay

Minimal Node.js relay for pairing, encrypted envelope delivery (ciphertext only), encrypted media blob transfer (delete-on-ACK / 7-day TTL), presence, typing, and WebRTC signalling. State persists to `DATA_DIR/relay_state.json`.

## Live Deployment

Default server baked into the Android app: `https://cove-rn.onrender.com`

## Cellular / Mobile Data Video & Audio Calls (TURN Server)

Public STUN fails on symmetric carrier 4G/5G NAT (~20–30% of mobile calls). Add a free **Metered Open Relay** (20 GB/mo free at https://www.metered.ca/tools/openrelay/) in Render **Environment Variables**:

- **Option A (static credentials — Metered Open Relay):**
  - `TURN_URLS=turn:a.relay.metered.ca:80,turn:a.relay.metered.ca:443?transport=tcp,turns:a.relay.metered.ca:443?transport=tcp`
  - `TURN_USERNAME=<your metered username>`
  - `TURN_CREDENTIAL=<your metered credential>`
- **Option B (self-hosted coturn HMAC secret):**
  - `TURN_URL=turns:your-turn.example:443`
  - `TURN_SECRET=<your shared secret>`

## Automated Test

```bash
cd relay
npm install --omit=dev
node --test test_relay.mjs
```
