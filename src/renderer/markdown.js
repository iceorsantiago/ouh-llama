// Markdown for model replies (Day 11). Parser and sanitizer are vendored (src/renderer/vendor, no CDN; see
// README.md, Licenses, for versions). Rules:
// - raw HTML in model text is shown as text, never parsed as HTML;
// - images in model text are never loaded: they become a text label ("Image: alt");
// - links keep their href only for http(s); anything else (javascript:, data:, file:, mailto:) becomes plain text,
//   and app.js asks before opening a link in the system browser;
// - code blocks get a language label and a Copy button (wired by app.js through event delegation);
// - DOMPurify runs last with an allowlist, so even a parser bug cannot produce a script, handler, style or frame.
import { Marked } from './vendor/marked.esm.js';
import DOMPurify from './vendor/purify.es.mjs';

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const SAFE_URL = /^https?:\/\/[^\s]+$/i;
/** http(s), parseable, with a host and no user:password@ part (which can disguise the real host). */
function safeUrl(url) {
  if (typeof url !== 'string' || url.length > 2048 || !SAFE_URL.test(url)) return false;
  try { const u = new URL(url); return ['http:', 'https:'].includes(u.protocol) && !!u.hostname && !u.username && !u.password; } catch { return false; }
}
const LANG = /^[A-Za-z0-9_+#.-]{1,24}$/;

const marked = new Marked({
  gfm: true,
  breaks: false,
  async: false,
  // Only ~~double~~ tildes strike text through. GFM also accepts ~single~ ones, which turned replies quoting paths
  // like "~/projects/a and ~/projects/b" into struck-through text; a lone ~ stays a plain character.
  tokenizer: {
    del(src) {
      if (src.startsWith('~') && !src.startsWith('~~')) return { type: 'text', raw: '~', text: '~', escaped: false };
      return false;
    }
  },
  renderer: {
    html({ text }) { return escapeHtml(text); },
    image({ text }) { return `<span class="md-image">Image: ${escapeHtml(text || 'no description')}</span>`; },
    checkbox({ checked }) { return checked ? '☑ ' : '☐ '; },
    code({ text, lang }) {
      const label = (lang || '').trim().split(/\s+/)[0];
      const safe = LANG.test(label) ? label : '';
      return `<pre title="${escapeHtml(safe)}"><code>${escapeHtml(text.replace(/\n$/, ''))}</code></pre>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const url = String(href || '').trim();
      if (!safeUrl(url)) return text;
      return `<a href="${escapeHtml(url)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</a>`;
    }
  }
});

const PURIFY = {
  ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 's', 'code', 'pre', 'blockquote',
    'ul', 'ol', 'li', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span'],
  ALLOWED_ATTR: ['href', 'title', 'class', 'start', 'align'],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
  RETURN_DOM_FRAGMENT: true
};

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const href = node.getAttribute('href') || '';
    if (!safeUrl(href)) node.removeAttribute('href');
    else node.setAttribute('rel', 'noreferrer noopener');
  }
  if (node.hasAttribute?.('class') && node.tagName !== 'SPAN') node.removeAttribute('class');
  if (node.tagName === 'SPAN' && node.getAttribute('class') !== 'md-image') node.removeAttribute('class');
});

/**
 * Renders model Markdown to a sanitized DocumentFragment. Code blocks are wrapped with a header holding the
 * language label and a Copy button (data-copy); the code text itself stays in <pre><code>.
 * @param {string} text
 * @returns {DocumentFragment}
 */
export function renderMarkdown(text) {
  let html;
  try { html = marked.parse(String(text || '')); } catch { html = `<p>${escapeHtml(text)}</p>`; }
  const frag = DOMPurify.sanitize(html, PURIFY);
  for (const pre of frag.querySelectorAll('pre')) {
    // The parser put the (checked) language in the title; it becomes the label.
    const lang = LANG.test(pre.getAttribute('title') || '') ? pre.getAttribute('title') : '';
    pre.removeAttribute('title');
    const box = document.createElement('div');
    box.className = 'code-block';
    const head = document.createElement('div');
    head.className = 'code-head';
    const label = document.createElement('span');
    label.className = 'code-lang';
    label.textContent = lang || 'text';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'code-copy';
    copy.dataset.copy = 'code';
    copy.textContent = 'Copy';
    copy.setAttribute('aria-label', `Copy ${lang || 'code'}`);
    head.append(label, copy);
    pre.replaceWith(box);
    box.append(head, pre);
  }
  // Drop whitespace-only text nodes at the edges, so textContent is the reply's text.
  while (frag.lastChild?.nodeType === 3 && !frag.lastChild.textContent.trim()) frag.lastChild.remove();
  while (frag.firstChild?.nodeType === 3 && !frag.firstChild.textContent.trim()) frag.firstChild.remove();
  return frag;
}

/** True for a URL the app may offer to open in the system browser. */
export const isSafeLink = safeUrl;
