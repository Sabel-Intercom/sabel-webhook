// Per-IP fixed-window rate limit on the Upstash Redis the trackers already use.
// Fails open: if Redis is unreachable the request is allowed (and logged), so a
// storage outage never blocks a real quote or calculator submission.
import { Redis } from '@upstash/redis';

let redis;

export function clientIp(req) {
  const h = (req && req.headers) || {};
  const fwd = String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(h['x-real-ip'] || '').trim() || '';
}

// true when this IP has made more than `limit` calls to `route` in the window.
export async function overLimit(req, route, { limit = 10, windowSec = 3600 } = {}) {
  const ip = clientIp(req);
  if (!ip) return false;
  try {
    redis = redis || Redis.fromEnv();
    const key = `rl:${route}:${ip}`;
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, windowSec);
    return n > limit;
  } catch (err) {
    console.error(`rate-limit unavailable for ${route}, allowing:`, err);
    return false;
  }
}
