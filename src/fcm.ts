import type { Env } from './types';
import { fail, hash } from './security';
import { validBrowserKey } from './realtime';

// FCM push for the native Android app. The service account JSON arrives via
// env.FCM_SERVICE_ACCOUNT (a JSON string); without it FCM stays disabled and
// web push keeps working as before.
interface ServiceAccount { project_id: string; client_email: string; private_key: string; token_uri?: string }
let cachedToken: { value: string; expires: number } | null = null;

function serviceAccount(env: Env): ServiceAccount | null {
  const raw = (env as unknown as { FCM_SERVICE_ACCOUNT?: string }).FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ServiceAccount;
    return parsed.project_id && parsed.client_email && parsed.private_key ? parsed : null;
  } catch { return null; }
}

function b64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function accessToken(env: Env, sa: ServiceAccount): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now() + 60000) return cachedToken.value;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64url(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  })));
  const unsigned = `${header}.${claims}`;
  const pem = sa.private_key.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  const keyBytes = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', keyBytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${b64url(new Uint8Array(signature))}`;
  const response = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })
  });
  if (!response.ok) throw new Error('FCM token exchange failed');
  const data = await response.json() as { access_token: string; expires_in: number };
  cachedToken = { value: data.access_token, expires: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}

export async function fcmRoutes(request: Request, env: Env, path: string, principal: string, token: string): Promise<Response | null> {
  if (path !== '/push/fcm-token') return null;
  if (request.method === 'POST') {
    let body: { token?: unknown };
    try { body = await request.json(); } catch { fail(400, 'invalid_body', 'Send a JSON body.'); }
    const fcmToken = body.token;
    if (typeof fcmToken !== 'string' || fcmToken.length < 20 || fcmToken.length > 512) fail(400, 'invalid_token', 'Invalid FCM token.');
    await env.DB.prepare(`INSERT INTO fcm_tokens(token_hash, principal_id, token_id, fcm_token, updated_at)
      VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT(token_hash) DO UPDATE SET principal_id = excluded.principal_id, token_id = excluded.token_id, fcm_token = excluded.fcm_token, updated_at = excluded.updated_at`)
      .bind(await hash(fcmToken as string), principal, token, fcmToken).run();
    return Response.json({ ok: true, fcm_configured: !!serviceAccount(env) }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  }
  if (request.method === 'DELETE') {
    await env.DB.prepare('DELETE FROM fcm_tokens WHERE principal_id = ? AND token_id = ?').bind(principal, token).run();
    return Response.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } });
  }
  fail(405, 'method_not_allowed', 'Use POST or DELETE.');
}

export async function notifyFcm(env: Env, recipients: string[], thread: string, title: string, body: string): Promise<void> {
  const sa = serviceAccount(env);
  if (!sa || !recipients.length) return;
  const { results } = await env.DB.prepare(`SELECT f.* FROM fcm_tokens f JOIN principals p ON p.id = f.principal_id
    WHERE f.principal_id IN (${recipients.map(() => '?').join(',')}) AND p.active = 1 AND p.kind IN ('owner', 'human')
    ORDER BY f.updated_at DESC LIMIT 32`).bind(...recipients).all<{ token_hash: string; principal_id: string; token_id: string; fcm_token: string }>();
  if (!results.length) return;
  const bearer = await accessToken(env, sa);
  await Promise.all(results.map(async row => {
    try {
      if (!await validBrowserKey(env, row.principal_id, row.token_id)) {
        await env.DB.prepare('DELETE FROM fcm_tokens WHERE token_hash = ?').bind(row.token_hash).run();
        return;
      }
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          message: {
            token: row.fcm_token,
            notification: { title, body },
            data: { thread_id: thread },
            android: { priority: 'HIGH', notification: { channel_id: 'messages', tag: thread } }
          }
        }),
        signal: AbortSignal.timeout(5000)
      });
      if (response.status === 404 || response.status === 400) {
        await env.DB.prepare('DELETE FROM fcm_tokens WHERE token_hash = ?').bind(row.token_hash).run();
      }
    } catch { console.warn(JSON.stringify({ code: 'fcm_push_deferred' })); }
  }));
}
