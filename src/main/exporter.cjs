// Export (Day 9): a saved conversation as Markdown (for reading) or JSON (complete, for keeping). Pure functions;
// main.cjs asks where to save with the system dialog and writes the file.

/** A file name from the chat title: letters, digits, spaces and a few marks, at most 80 characters. */
function fileName(title, ext) {
  const base = [...String(title || '').normalize('NFC').replace(/[^\p{L}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  return `${base || 'Ouh Llama'}.${ext}`;
}

const STATUS_NOTE = { stopped: 'Stopped before the end.', error: 'The reply failed' };

/** @param {object} rec a conversation record from the store */
function toMarkdown(rec, { exportedAt = new Date() } = {}) {
  const out = [`# ${rec.title || 'Chat'}`, '', `_Exported from Ouh Llama on ${exportedAt.toISOString().slice(0, 10)} · ${rec.messages.length} messages_`, ''];
  for (const m of rec.messages) {
    if (m.role === 'user') {
      out.push('## You', '');
      if (m.images?.length) out.push(`_${m.images.length} ${m.images.length === 1 ? 'image' : 'images'} attached (kept in Ouh Llama's data folder)_`, '');
      if (m.content) out.push(m.content, '');
      continue;
    }
    out.push(`## ${[m.model, m.modeId].filter(Boolean).join(' · ') || 'Assistant'}`, '');
    if (m.thinking) out.push('<details><summary>Thinking</summary>', '', m.thinking, '', '</details>', '');
    if (m.content) out.push(m.content, '');
    if (m.status === 'stopped') out.push(`> ${STATUS_NOTE.stopped}`, '');
    if (m.status === 'error') out.push(`> ${STATUS_NOTE.error}: ${m.error?.message || 'unknown error'}`, '');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

/** Everything the store keeps for the chat, with a format marker so it can be read back later. */
function toJson(rec, { exportedAt = new Date() } = {}) {
  return `${JSON.stringify({ format: 'local-chat-export', version: 1, exportedAt: exportedAt.toISOString(), conversation: rec }, null, 2)}\n`;
}

module.exports = { fileName, toMarkdown, toJson };
