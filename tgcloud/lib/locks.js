import { cache } from 'sdk';

/** Short-lived lock so two runs cannot post the same phase result. */
export async function withLock(key, ttl, fn) {
  const acquired = await cache.add(key, 1, { ttl });
  if (!acquired) return { ran: false };
  try {
    const value = await fn();
    return { ran: true, value };
  } finally {
    await cache.delete(key);
  }
}

export async function markOnce(key, ttl = 3600) {
  return cache.add(key, 1, { ttl });
}

export async function clearOnce(key) {
  return cache.delete(key);
}
