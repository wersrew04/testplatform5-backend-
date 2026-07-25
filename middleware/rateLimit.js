// Lightweight in-memory rate limiter — no external dependency required.
// Tracks attempts per IP within a sliding time window. Good enough to slow
// down brute-force login/register attempts on a single-process deployment.
// (If the app ever runs across multiple processes/servers, a shared store
// like Redis would be needed instead.)

const attempts = new Map(); // key -> [timestamps]

function rateLimit({ windowMs, max, message, keyFn }) {
  return (req, res, next) => {
    const key = keyFn ? `${keyFn(req)}:${req.path}` : `${req.ip}:${req.path}`;
    const now = Date.now();
    const timestamps = (attempts.get(key) || []).filter((t) => now - t < windowMs);

    if (timestamps.length >= max) {
      const retryAfterSec = Math.ceil((windowMs - (now - timestamps[0])) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      return res.status(429).json({
        error: message || `Juda ko'p urinish. ${retryAfterSec} soniyadan so'ng qayta urinib ko'ring.`,
      });
    }

    timestamps.push(now);
    attempts.set(key, timestamps);
    next();
  };
}

// Periodically clear old entries so the Map doesn't grow forever
setInterval(() => {
  const now = Date.now();
  for (const [key, timestamps] of attempts.entries()) {
    const fresh = timestamps.filter((t) => now - t < 30 * 60 * 1000);
    if (fresh.length === 0) attempts.delete(key);
    else attempts.set(key, fresh);
  }
}, 5 * 60 * 1000).unref();

module.exports = { rateLimit };
