// Launches the real Electron app in a throwaway HOME, drives it over the Chrome DevTools Protocol and
// checks startup, the renderer sandbox, the CSP and navigation lockdown.
// Harness in harness.mjs (adapted from an earlier Electron app test/e2e/smoke.mjs).
//
//   node test/e2e/csp.mjs                    visible window on the current Wayland/X11 session
//   LC_E2E_HEADLESS=1 node test/e2e/csp.mjs  no window (Chromium's headless Ozone backend)
//   LC_E2E_KEEP=1 ...                        keep the temporary HOME for inspection
import fs from 'node:fs';
import path from 'node:path';
import { createReport, tempHome, baseEnv, launch, cdp, waitFor, removeHome } from './harness.mjs';

const HOME = tempHome();
const { check, finish } = createReport();

let app;
try {
  app = launch(baseEnv(HOME));
  const page = await cdp(await app.ws);

  check('app starts and its same-origin module script runs under the CSP', await waitFor(() => page.evaluate("return document.documentElement.dataset.ready === 'true'")));
  check('window title is Ouh Llama', (await page.evaluate('return document.title')) === 'Ouh Llama');

  const sandbox = await page.evaluate("return { require: typeof require, process: typeof process, module: typeof module, bridge: Object.keys(window).filter((k) => /electron|ipc/i.test(k)) }");
  check('renderer has no Node globals and no Electron objects', sandbox.require === 'undefined' && sandbox.process === 'undefined' && sandbox.module === 'undefined' && sandbox.bridge.length === 0, JSON.stringify(sandbox));
  const bridge = await page.evaluate(`const a = window.localChat; return { top: Object.keys(a).sort(), chat: Object.keys(a.chat).sort(), store: Object.keys(a.store).sort(), models: Object.keys(a.models).sort(), images: Object.keys(a.images).sort(), agent: Object.keys(a.agent).sort(), frozen: Object.isFrozen(a) && Object.isFrozen(a.chat) && Object.isFrozen(a.store) && Object.isFrozen(a.models) && Object.isFrozen(a.images), ipcRenderer: typeof a.ipcRenderer, invoke: typeof a.invoke }`);
  check('preload exposes only the narrow localChat bridge', JSON.stringify(bridge.top) === '["agent","chat","copyText","images","models","openExternal","setTheme","status","store","timeZoneLocation","windowControl"]' && JSON.stringify(bridge.images) === '["add","get","pick"]' && JSON.stringify(bridge.agent) === '["approve","checkPath","pathForFile","pickFolder"]' && JSON.stringify(bridge.models) === '["cancel","onEvent","ps","pull"]' && JSON.stringify(bridge.chat) === '["export","onEvent","send","stop"]' && JSON.stringify(bridge.store) === '["load","open","recover","remove","save","search","settings"]' && bridge.frozen && bridge.ipcRenderer === 'undefined' && bridge.invoke === 'undefined', JSON.stringify(bridge));

  const inline = await page.evaluate(`
    const violations = [];
    document.addEventListener('securitypolicyviolation', (e) => violations.push(e.effectiveDirective));
    const s = document.createElement('script');
    s.textContent = 'window.__inlineRan = true';
    document.body.append(s);
    const d = document.createElement('div');
    d.setAttribute('onclick', 'window.__handlerRan = true');
    document.body.append(d); d.click();
    const st = document.createElement('style');
    st.textContent = 'body { outline: 9px solid red }';
    document.head.append(st);
    let evalBlocked = false;
    try { setTimeout('window.__timerRan = true', 0); } catch { evalBlocked = true; }
    await new Promise((r) => setTimeout(r, 400));
    return { inline: !!window.__inlineRan, handler: !!window.__handlerRan, timer: !!window.__timerRan,
             style: getComputedStyle(document.body).outlineWidth, violations };`);
  check('CSP blocks an inline <script>', !inline.inline && inline.violations.some((v) => v.startsWith('script-src')), inline.violations.join(','));
  check('CSP blocks inline event handlers', !inline.handler && inline.violations.includes('script-src-attr'));
  check('CSP blocks string evaluation (setTimeout with a string)', !inline.timer);
  check('CSP blocks inline <style>', inline.style !== '9px' && inline.violations.includes('style-src-elem'));

  const net = await page.evaluate(`
    const violations = [];
    document.addEventListener('securitypolicyviolation', (e) => violations.push(e.effectiveDirective));
    let fetchBlocked = false;
    try { await fetch('http://127.0.0.1:9/api/version'); } catch { fetchBlocked = true; }
    await new Promise((r) => setTimeout(r, 200));
    return { fetchBlocked, violations };`);
  check('renderer cannot reach the network (connect-src none)', net.fetchBlocked && net.violations.includes('connect-src'));

  check('window.open is denied', (await page.evaluate("return window.open('http://127.0.0.1:9/') === null")));
  await page.evaluate("location.href = 'http://127.0.0.1:9/'; return true");
  await new Promise((r) => setTimeout(r, 600));
  check('navigation away from the app page is blocked', /\/src\/renderer\/index\.html$/.test(await page.evaluate('return location.href')));

  page.close();
  await app.exited;

  const logFile = path.join(HOME, '.local', 'state', 'local-chat', 'logs', 'main.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  check('main log written in the isolated HOME with start and quit', /"msg":"start"/.test(logText) && /"msg":"quit"/.test(logText), logFile.replace(HOME, '~'));
  check('blocked navigation logged by scheme only', /"msg":"navigation blocked","scheme":"http"/.test(logText) && !logText.includes('127.0.0.1'));
  check('Electron profile lives in ~/.config/local-chat', fs.existsSync(path.join(HOME, '.config', 'local-chat')) && !fs.existsSync(path.join(HOME, '.config', 'Ouh Llama')));
  check('no uncaught page errors', page.problems.length === 0, page.problems.slice(0, 2).join(' | '));
} catch (error) {
  check('e2e run completed', false, error.message);
  app?.killTree();
} finally {
  if (!process.env.LC_E2E_KEEP) await removeHome(HOME);
  process.exit(finish());
}
