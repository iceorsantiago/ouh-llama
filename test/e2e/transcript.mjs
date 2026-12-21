// Rich chat e2e (Days 11–12): Markdown renders and malicious Markdown stays inert; links open only after a
// confirmation and only for http(s); code blocks have a language label and Copy; the transcript follows a
// streaming reply until the reader scrolls up, then holds still with "Jump to latest".
//   LC_E2E_HEADLESS=1 node test/e2e/transcript.mjs     (LC_E2E_SHOTS=<dir> saves screenshots)
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, sleep, removeHome } from './harness.mjs';
import { startMockOllama } from './mock-ollama.mjs';

const HOME = tempHome();
const SHOTS = process.env.LC_E2E_SHOTS;
const { check, finish } = createReport();
const mock = await startMockOllama();

// Extra payloads rendered directly through markdown.js and attached to the live document.
const PAYLOADS = [
  '<img src=x onerror=window.__pwned=101>', '<svg><script>window.__pwned=102</script></svg>', '<a href="javascript:window.__pwned=103">x</a>',
  '[x](javascript:window.__pwned=104 "t")', '[x](  javascript:window.__pwned=105)', '[x](java\tscript:window.__pwned=106)',
  '[x](vbscript:msgbox(1))', '[x](//example.com/a)', '[x](HTTPS://EXAMPLE.COM/ok)', '<iframe srcdoc="<script>parent.__pwned=107</script>">',
  '<video><source onerror="window.__pwned=108"></video>', '<body onload=window.__pwned=109>', '<input autofocus onfocus=window.__pwned=110>',
  '<textarea><img src=x onerror=window.__pwned=111></textarea>', '<noscript><p title="</noscript><img src=x onerror=window.__pwned=112>">',
  '<a href="https://ok.example" style="position:fixed;inset:0">overlay</a>', '`<img src=x onerror=window.__pwned=113>`',
  '```html\n<img src=x onerror=window.__pwned=114>\n```', '![x](javascript:window.__pwned=115)', '<link rel=stylesheet href=https://example.com/x.css>',
  '[x](https://user:pass@example.com/)', '<https://example.com/auto>', '<template><img src=x onerror=window.__pwned=116></template>'
];

let app;
try {
  app = launch(baseEnv(HOME, mock.url));
  const page = await cdp(await app.ws);
  await page.viewport(1100, 640);
  const q = (expr) => page.evaluate(`return ${expr}`);
  const shot = async (name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot(path.join(SHOTS, name)); } };
  const body = `document.querySelector('.msg.assistant:last-of-type .body')`;
  const idle = () => waitFor(() => q("document.getElementById('send').getAttribute('aria-label') === 'Send'"), 30000);
  check('app is ready', await waitFor(() => q("document.documentElement.dataset.ready === 'true'")));

  // ---- Day 11: Markdown
  await page.evaluate("document.getElementById('input').focus(); return true");
  await page.type('show me markdown please');
  await page.key('Enter', { text: '\r' });
  await waitFor(() => q("document.querySelectorAll('.msg.assistant .body *').length > 0"), 5000);
  // Count body re-renders while the reply streams.
  await page.evaluate(`window.__paints = 0; window.__t0 = performance.now();
    new MutationObserver((list) => { for (const m of list) if (m.target.classList?.contains('body')) window.__paints++; }).observe(document.getElementById('messages'), { childList: true, subtree: true }); return true`);
  check('markdown reply finishes', await idle());
  const paints = await page.evaluate('return { paints: window.__paints, ms: performance.now() - window.__t0 }');
  check('while streaming, the body is re-rendered at most once per frame', paints.paints > 1 && paints.paints <= Math.ceil(paints.ms / 16) + 2, JSON.stringify(paints));
  check('Markdown renders: heading, bold, italic, inline code', await q(`${body}.querySelector('h1')?.textContent === 'Heading' && ${body}.querySelector('strong')?.textContent === 'bold' && ${body}.querySelector('em')?.textContent === 'italic' && ${body}.querySelector(':not(pre) > code')?.textContent === 'inline code'`));
  check('code block has a language label and a Copy button', await q(`${body}.querySelector('.code-block .code-lang')?.textContent === 'js' && ${body}.querySelector('.code-block .code-copy')?.textContent === 'Copy'`));
  check('code block keeps an injected closing tag as text', (await q(`${body}.querySelector('.code-block code').textContent`)).includes('</code></pre><script>window.__pwned = 1</script>'));
  const bad = await q(`[...${body}.querySelectorAll('script,img,iframe,svg,style,form,object,embed,base,meta,math,details,input,link,video,audio,source,textarea,template')].map((n) => n.tagName)`);
  check('no active or loading elements reach the DOM', bad.length === 0, bad.join(','));
  check('no element in the reply has an event-handler or style attribute', await q(`[...${body}.querySelectorAll('*')].every((n) => [...n.attributes].every((a) => !/^on/i.test(a.name) && a.name !== 'style'))`));
  const hrefs = await q(`[...${body}.querySelectorAll('a')].map((a) => a.getAttribute('href'))`);
  check('only http(s) links keep an href', JSON.stringify(hrefs) === JSON.stringify(['https://example.com/docs?q=1', 'http://www.example.org']), JSON.stringify(hrefs));
  check('javascript:, data:, file: and mailto: links show as plain text', await q(`['js link', 'JS upper', 'entity js', 'data link', 'file link', 'mail', 'ref link'].every((t) => ${body}.textContent.includes(t)) && ![...${body}.querySelectorAll('a')].some((a) => /js link|data link|file link|mail/.test(a.textContent))`));
  check('raw HTML from the model is shown as text', await q(`${body}.textContent.includes('<script>window.__pwned = 8</script>') && ${body}.textContent.includes('<iframe src="https://example.com"></iframe>')`));
  check('a remote image is not loaded: it becomes a label', await q(`${body}.querySelector('.md-image')?.textContent === 'Image: remote image'`));
  check('task lists and tables render without inputs', await q(`${body}.textContent.includes('☐ task') && ${body}.textContent.includes('☑ done task') && !!${body}.querySelector('table td')`));
  await sleep(300);
  check('nothing from the reply ran', (await q('typeof window.__pwned')) === 'undefined');
  check('the mock only ever saw /api requests', mock.requests.every((r) => r.url.startsWith('/api/')));
  await shot('markdown.png');

  const direct = await page.evaluate(`const { renderMarkdown } = await import('./markdown.js');
    const host = document.createElement('div'); document.body.append(host);
    const payloads = ${JSON.stringify(PAYLOADS)};
    for (const p of payloads) host.append(renderMarkdown(p));
    await new Promise((r) => setTimeout(r, 500));
    const out = { pwned: typeof window.__pwned, tags: [...host.querySelectorAll('script,img,iframe,svg,style,video,source,input,textarea,link,template,noscript')].map((n) => n.tagName),
      handlers: [...host.querySelectorAll('*')].some((n) => [...n.attributes].some((a) => /^on/i.test(a.name) || a.name === 'style' || a.name === 'srcdoc')),
      hrefs: [...host.querySelectorAll('a')].map((a) => a.getAttribute('href')) };
    host.remove(); return out;`);
  check(`${PAYLOADS.length} more payloads rendered into the live page stay inert`, direct.pwned === 'undefined' && direct.tags.length === 0 && !direct.handlers, JSON.stringify(direct));
  check('their links are http(s) only and never carry credentials', direct.hrefs.every((h) => /^https?:\/\//i.test(h)) && !direct.hrefs.some((h) => h.includes('@')) && direct.hrefs.includes('HTTPS://EXAMPLE.COM/ok'), JSON.stringify(direct.hrefs));

  // Links ask first.
  await page.evaluate(`${body}.querySelector('a[href^="https://example.com/docs"]').click(); return true`);
  check('clicking a link opens a confirmation showing the exact address', await waitFor(() => q("document.getElementById('confirm-link').open && document.getElementById('link-url').textContent === 'https://example.com/docs?q=1'"), 2000));
  check('Cancel has focus in the link confirmation', (await q('document.activeElement.id')) === 'link-cancel');
  await shot('link-confirm.png');
  await page.key('Escape');
  check('Escape closes it without opening anything', await waitFor(() => q("!document.getElementById('confirm-link').open"), 2000));
  await page.evaluate(`${body}.querySelector('a[href^="http://www.example.org"]').click(); return true`);
  await waitFor(() => q("document.getElementById('confirm-link').open"), 2000);
  await page.evaluate("document.getElementById('link-open').click(); return true");
  check('Open link hands the address to the system browser and says so', await waitFor(() => q("document.getElementById('live').textContent === 'Opened in your browser'"), 3000));
  check('the page never navigated', /\/src\/renderer\/index\.html$/.test(await q('location.href')));
  const ext = await page.evaluate("const r = await window.localChat.openExternal('javascript:alert(1)'); const f = await window.localChat.openExternal('file:///etc/passwd'); return [r.ok, f.ok]");
  check('main refuses non-http(s) links even if the renderer asks', ext[0] === false && ext[1] === false);

  await page.evaluate(`${body}.querySelector('.code-copy').click(); return true`);
  check('code Copy says Copied', await waitFor(() => q(`${body}.querySelector('.code-copy').textContent === 'Copied'`), 2000));

  // ---- Day 12: transcript UX
  check('reply text has a readable width (about 70 characters)', await q(`parseFloat(getComputedStyle(${body}).maxWidth) <= 720 && parseFloat(getComputedStyle(${body}).maxWidth) >= 480`), await q(`getComputedStyle(${body}).maxWidth`));
  const meta = await q(`document.querySelector('.msg.assistant:last-of-type .meta').textContent`);
  check('each reply is labelled with its model and mode', /^qwen3\.5:4b · Everyday · \d+ tok\/s$/.test(meta), meta);
  check('a finished reply has Copy and (last) Retry', await q(`[...document.querySelectorAll('.msg.assistant:last-of-type .reply-actions button')].map((b) => b.textContent).join(',') === 'Copy,Retry'`));
  await page.evaluate("document.querySelector('.msg.assistant:last-of-type .copy-reply').click(); return true");
  check('Copy reply says Copied', await waitFor(() => q("document.querySelector('.msg.assistant:last-of-type .copy-reply').textContent === 'Copied'"), 2000));

  await page.type('a long answer please');
  await page.key('Enter', { text: '\r' });
  const dist = "(() => { const t = document.getElementById('transcript'); return t.scrollHeight - t.scrollTop - t.clientHeight; })()";
  await waitFor(() => q(`document.getElementById('transcript').scrollHeight > document.getElementById('transcript').clientHeight + 300`), 15000);
  check('while it streams, the view follows the bottom', (await q(dist)) < 30 && (await q("document.getElementById('jump-latest').hidden")), String(await q(dist)));
  const rect = await q("(() => { const r = document.getElementById('transcript').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: rect.x, y: rect.y, deltaX: 0, deltaY: -500 });
  await sleep(300);
  const held = await q("({ top: document.getElementById('transcript').scrollTop, h: document.getElementById('transcript').scrollHeight })");
  await sleep(1500);
  const later = await q("({ top: document.getElementById('transcript').scrollTop, h: document.getElementById('transcript').scrollHeight, busy: document.getElementById('send').getAttribute('aria-label') === 'Stop' })");
  check('scrolling up during a stream holds the position while the reply grows', later.busy && later.h > held.h && Math.abs(later.top - held.top) <= 1, `${JSON.stringify(held)} → ${JSON.stringify(later)}`);
  check('"Jump to latest" appears', await q("!document.getElementById('jump-latest').hidden"));
  await shot('jump-to-latest.png');
  await page.evaluate("document.getElementById('jump-latest').click(); return true");
  await sleep(600);
  check('Jump to latest returns to the bottom and follows again', (await q(dist)) < 30 && (await q("document.getElementById('jump-latest').hidden")) && (await q("document.getElementById('send').getAttribute('aria-label') === 'Stop'")), String(await q(dist)));
  check('long reply finishes', await idle());
  check('…still at the bottom when it ends', (await q(dist)) < 30);
  await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: rect.x, y: rect.y, deltaX: 0, deltaY: -800 });
  await sleep(300);
  await page.evaluate("document.querySelector('.msg.assistant:last-of-type .retry').scrollIntoView(); document.querySelector('.msg.assistant .copy-reply').click(); return true");
  check('Retry only on the last reply; earlier replies keep Copy', await q("document.querySelectorAll('.retry').length === 1 && document.querySelectorAll('.copy-reply').length === 2"));
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
  page.close();
  await app.exited;
  const logText = fs.readFileSync(path.join(HOME, '.local/state/local-chat/logs/main.log'), 'utf8');
  check('the confirmed link is logged by scheme only', /"msg":"external link","scheme":"http","status":"test"/.test(logText) && !logText.includes('example'));
} catch (error) {
  check('e2e run completed', false, error.stack || error.message);
  app?.killTree();
} finally {
  await mock.close();
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
