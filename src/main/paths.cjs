// Where Ouh Llama keeps things on Linux, following the XDG Base Directory spec.
// Pure function of (env, home) so it can be tested without Electron.
// Ported from an earlier Electron app src/main/paths.cjs.
const os = require('node:os');
const path = require('node:path');

const APP_ID = 'local-chat';

function xdg(env, home) {
  // A relative XDG value is invalid per the spec and is ignored.
  const pick = (name, fallback) => (env[name] && path.isAbsolute(env[name]) ? env[name] : path.join(home, fallback));
  return {
    config: pick('XDG_CONFIG_HOME', '.config'),
    data: pick('XDG_DATA_HOME', '.local/share'),
    state: pick('XDG_STATE_HOME', '.local/state'),
    cache: pick('XDG_CACHE_HOME', '.cache')
  };
}

/** @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts] */
function resolvePaths({ env = process.env, home = os.homedir() } = {}) {
  const base = xdg(env, home);
  const data = env.LC_DATA_DIR && path.isAbsolute(env.LC_DATA_DIR) ? env.LC_DATA_DIR : path.join(base.data, APP_ID);
  return {
    // Electron's own profile (Chromium caches, Local Storage) lives here instead of "~/.config/Ouh Llama".
    config: path.join(base.config, APP_ID),
    data,
    // Store layout used from Day 6: an index, one file per conversation, content-addressed images.
    index: path.join(data, 'index.json'),
    conversations: path.join(data, 'conversations'),
    images: path.join(data, 'images'),
    snapshots: path.join(data, 'snapshots'),
    logs: path.join(base.state, APP_ID, 'logs'),
    cache: path.join(base.cache, APP_ID)
  };
}

module.exports = { APP_ID, resolvePaths };
