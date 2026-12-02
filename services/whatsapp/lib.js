// Pure helpers of the bridge (no WhatsApp client), covered by test.js.

const SESSION_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A session id is a short slug: it names the LocalAuth folder on disk. */
function validSessionId(id) {
  return typeof id === 'string' && SESSION_ID.test(id);
}

/** `to` from the backend: a chat id ("...@c.us", "...@lid", "...@g.us") or a number in any format. */
function toChatId(to) {
  const s = String(to ?? '').trim();
  if (s.includes('@')) return s;
  const digits = s.replace(/\D/g, '');
  return digits ? `${digits}@c.us` : null;
}

/**
 * One page of a chat's history, newest last (as the inbox shows it).
 * `msgs`: what was fetched, oldest first. `fetchedAll`: the phone has nothing older than `msgs`.
 * `before`: unix seconds; only messages older than it.
 */
function pageMessages(msgs, limit, before, fetchedAll) {
  const older = before ? msgs.filter((m) => m.timestamp < before) : msgs;
  const page = older.slice(-limit);
  const hasMore = older.length > page.length || !fetchedAll;
  return { page, hasMore, historyEnd: fetchedAll && older.length <= page.length };
}

/** Directory search over chats and contacts: text in name/number, or digits in the number. */
function matchesDirectory(entry, { q, digits, exact }) {
  const number = String(entry.number || '');
  if (digits) {
    if (exact ? number !== digits : !number.includes(digits)) return false;
  }
  if (q) {
    const hay = `${entry.name || ''} ${number}`.toLowerCase();
    if (!hay.includes(q.toLowerCase())) return false;
  }
  return Boolean(digits || q);
}

module.exports = { validSessionId, toChatId, pageMessages, matchesDirectory };
