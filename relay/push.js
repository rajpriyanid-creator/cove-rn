/**
 * Zero-dependency Firebase Cloud Messaging (FCM) HTTP v1 sender.
 *
 * Security invariants:
 * - Configured strictly via FCM_SERVICE_ACCOUNT_JSON env var (never committed).
 * - Sends ONLY generic high-priority data messages — zero message text, zero
 *   sender name, zero keys, zero media URLs ever touch Google FCM servers.
 */
import crypto from 'node:crypto';

function base64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

export class FcmPushSender {
  constructor(serviceAccountJson) {
    this.enabled = false;
    this.account = null;
    this.cachedToken = null;
    this.tokenExpiresAt = 0;

    if (!serviceAccountJson || !serviceAccountJson.trim()) return;
    try {
      const parsed = JSON.parse(serviceAccountJson);
      if (parsed?.client_email && parsed?.private_key && parsed?.project_id) {
        this.account = parsed;
        this.enabled = true;
      }
    } catch {
      console.warn('FCM_SERVICE_ACCOUNT_JSON invalid — push disabled');
    }
  }

  async _getAccessToken() {
    const now = Date.now();
    if (this.cachedToken && this.tokenExpiresAt - now > 5 * 60 * 1000) {
      return this.cachedToken;
    }
    const iat = Math.floor(now / 1000);
    const exp = iat + 3600;
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(
      JSON.stringify({
        iss: this.account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat,
        exp,
      }),
    );
    const signingInput = `${header}.${claims}`;
    const sig = crypto
      .createSign('RSA-SHA256')
      .update(signingInput)
      .end()
      .sign(this.account.private_key);
    const assertion = `${signingInput}.${base64url(sig)}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(assertion)}`,
    });
    if (!res.ok) {
      throw new Error(`FCM OAuth token failed (${res.status})`);
    }
    const data = await res.json();
    this.cachedToken = data.access_token;
    this.tokenExpiresAt = now + (Number(data.expires_in) || 3600) * 1000;
    return this.cachedToken;
  }

  /**
   * Sends a strictly sanitized, content-free high-priority data push.
   * Allowed event types: 'new_message' | 'incoming_call' | 'missed_call'
   */
  async sendWakePush(fcmToken, eventType, extra = {}) {
    if (!this.enabled || !fcmToken || typeof fcmToken !== 'string') return { sent: false, reason: 'disabled' };
    if (!['new_message', 'incoming_call', 'missed_call'].includes(eventType)) {
      return { sent: false, reason: 'invalid_event' };
    }
    const data = { event: eventType, ts: String(Date.now()) };
    if (eventType === 'incoming_call' && typeof extra.callId === 'string') {
      data.callId = extra.callId.slice(0, 80);
    }

    const token = await this._getAccessToken();
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`;
    const body = {
      message: {
        token: fcmToken,
        android: {
          priority: 'HIGH',
          ttl: eventType === 'incoming_call' ? '45s' : '604800s',
        },
        data,
      },
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      return { sent: false, status: res.status };
    }
    return { sent: true };
  }
}
