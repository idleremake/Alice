export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function mention(firstName, userId) {
  return `<a href="tg://user?id=${userId}">${escapeHtml(firstName)}</a>`;
}

export function parseCommand(text) {
  if (!text || !text.startsWith('/')) return null;
  const [raw, ...rest] = text.trim().split(/\s+/);
  const command = raw.slice(1).split('@')[0].toLowerCase();
  return { command, args: rest, argText: rest.join(' ') };
}

export function randomId(length = 7) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

export function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function isGroup(chat) {
  return chat && (chat.type === 'group' || chat.type === 'supergroup');
}

export function displayName(user) {
  return user?.first_name || user?.username || 'Player';
}
