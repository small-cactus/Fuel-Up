// Private authentication & HMAC-SHA256 session cookie helpers for the Fuel Up telemetry dashboard.

const COOKIE_NAME = 'fuelup_dash';
const SESSION_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export async function createSessionCookieHeader(secret, { secure = true } = {}) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const sig = await hmacHex(secret, `v1:${exp}`);
  const value = `${exp}.${sig}`;
  const attrs = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookieHeader({ secure = true } = {}) {
  const attrs = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

async function verifySessionCookie(cookieHeader, secret) {
  const cookies = parseCookies(cookieHeader);
  const raw = cookies[COOKIE_NAME];
  if (!raw) return false;
  const parts = raw.split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  const providedSig = parts[1];
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = await hmacHex(secret, `v1:${exp}`);
  return timingSafeEqual(providedSig, expectedSig);
}

export async function isDashboardAuthorized(request, env) {
  const secret = String(env?.DASHBOARD_SECRET || '').trim();
  if (!secret) return false;

  const authHeader = request.headers.get('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeEqual(token, secret)) return true;
  }

  const keyHeader = (request.headers.get('x-dashboard-key') || '').trim();
  if (keyHeader && timingSafeEqual(keyHeader, secret)) return true;

  const cookieHeader = request.headers.get('cookie') || '';
  if (cookieHeader && (await verifySessionCookie(cookieHeader, secret))) return true;

  return false;
}

export function verifyDashboardSecret(candidate, env) {
  const secret = String(env?.DASHBOARD_SECRET || '').trim();
  if (!secret || typeof candidate !== 'string') return false;
  return timingSafeEqual(candidate.trim(), secret);
}

export function renderLoginHtml({ error = false } = {}) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Fuel Up</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      height: 100%;
      background: #ffffff;
      color: #1d1d1f;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", system-ui, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main {
      min-height: 100%;
      display: grid;
      place-items: center;
      padding: 24px;
    }
    .panel {
      width: 100%;
      max-width: 340px;
      background: #f5f5f7;
      border-radius: 16px;
      padding: 28px 24px 24px;
    }
    .head {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 18px;
    }
    .mark {
      width: 28px;
      height: 28px;
      border-radius: 7px;
      background: linear-gradient(145deg, #ffba08 0%, #f45d01 100%);
      color: #fff;
      font-weight: 700;
      font-size: 14px;
      display: grid;
      place-items: center;
    }
    h1 {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #1d1d1f;
    }
    form {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    input {
      width: 100%;
      height: 40px;
      padding: 0 12px;
      border-radius: 9px;
      border: 1px solid rgba(0, 0, 0, 0.14);
      background: #ffffff;
      color: #1d1d1f;
      font: inherit;
      font-size: 14px;
      outline: none;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    input:focus {
      border-color: #0071e3;
      box-shadow: 0 0 0 3px rgba(0, 113, 227, 0.15);
    }
    button {
      height: 40px;
      border: none;
      border-radius: 9px;
      background: #0071e3;
      color: #ffffff;
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      cursor: pointer;
      transition: background 140ms ease;
    }
    button:hover { background: #0077ed; }
    .err {
      font-size: 12.5px;
      color: #d70015;
    }
  </style>
</head>
<body>
  <main>
    <div class="panel">
      <div class="head">
        <div class="mark">F</div>
        <h1>Fuel Up</h1>
      </div>
      <form method="POST" action="/dashboard/auth">
        <input type="password" name="key" placeholder="Access key" autocomplete="current-password" autofocus required />
        ${error ? '<div class="err">Invalid access key.</div>' : ''}
        <button type="submit">Continue</button>
      </form>
    </div>
  </main>
</body>
</html>`;
}
