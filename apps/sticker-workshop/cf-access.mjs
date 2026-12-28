import { createPublicKey, verify } from 'node:crypto';

const CACHE_TTL_MS = 10 * 60_000;

function b64urlToBuf(input) {
  const pad = (4 - (input.length % 4)) % 4;
  return Buffer.from(input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(pad), 'base64');
}

export function createCfAccessVerifier(config) {
  const team = (config.teamName || '').trim();
  const aud = (config.aud || '').trim();
  const allowedEmails = new Set(
    (config.adminEmails || []).map((e) => e.trim().toLowerCase()).filter(Boolean),
  );
  const fetchImpl = config.fetchImpl || fetch;
  let cache = { keys: [], expiresAt: 0 };

  async function loadKeys(force = false) {
    if (!force && cache.keys.length && cache.expiresAt > Date.now()) return cache.keys;
    const url = `https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw Error('cf_certs_unavailable');
    const data = await res.json();
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    cache = { keys, expiresAt: Date.now() + CACHE_TTL_MS };
    return keys;
  }

  return {
    enabled: Boolean(team && aud),
    async verifyJwt(jwt, nowSec = Math.floor(Date.now() / 1000)) {
      if (!team || !aud || typeof jwt !== 'string') return null;
      const parts = jwt.trim().split('.');
      if (parts.length !== 3) return null;
      let header;
      let payload;
      try {
        header = JSON.parse(b64urlToBuf(parts[0]).toString('utf8'));
        payload = JSON.parse(b64urlToBuf(parts[1]).toString('utf8'));
      } catch {
        return null;
      }
      if (header?.alg !== 'RS256' || typeof header?.kid !== 'string') return null;
      const expectedIss = `https://${team}.cloudflareaccess.com`;
      const audList = Array.isArray(payload?.aud) ? payload.aud : typeof payload?.aud === 'string' ? [payload.aud] : [];
      if (payload?.iss !== expectedIss || !audList.includes(aud)) return null;
      if (typeof payload?.exp !== 'number' || payload.exp <= nowSec) return null;
      if (typeof payload?.nbf === 'number' && payload.nbf > nowSec + 60) return null;

      let keys = await loadKeys(false);
      let jwk = keys.find((k) => k.kid === header.kid);
      if (!jwk) {
        keys = await loadKeys(true);
        jwk = keys.find((k) => k.kid === header.kid);
      }
      if (!jwk) return null;

      const pubKey = createPublicKey({ key: jwk, format: 'jwk' });
      const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
      const sig = b64urlToBuf(parts[2]);
      if (!verify('RSA-SHA256', signingInput, pubKey, sig)) return null;

      const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
      if (!email) return null;
      if (allowedEmails.size > 0 && !allowedEmails.has(email)) return null;
      return { email };
    },
  };
}
