# Cove Zero-Knowledge Relay

Minimal Node.js relay for pairing, encrypted envelope delivery (ciphertext only), presence, typing, and WebRTC signalling.

## Free Deploy on Render (1 Minute)

1. Go to **https://dashboard.render.com** → **New → Web Service**.
2. Connect `rajpriyanid-creator/cove-rn`.
3. Set **Root Directory:** `relay` | **Build:** `npm install --omit=dev` | **Start:** `npm start`.
4. Copy the generated `https://cove-relay-xxxx.onrender.com` URL.
5. Paste it once into Cove (**Chat → Connect Server** or **Profile → Server Connection**) — the app registers automatically.

Optional TURN env vars for strict carrier NAT calls: `TURN_URL`, `TURN_SECRET`.
