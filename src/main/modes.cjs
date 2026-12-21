// The four presets, copied exactly from the GTK prototype (~/.local/share/ollama-chat/chat.py, MODES) and the
// front-end spec's mode menu. Tags and think flags must not drift: test/unit/modes.test.cjs pins them.

/** @typedef {{id: string, label: string, model: string, think: boolean, use: string}} Mode */

/** @type {readonly Mode[]} */
const MODES = Object.freeze([
  { id: 'instant', label: 'Instant', model: 'qwen3.5:2b', think: false, use: 'Quick replies, translations, short drafts' },
  { id: 'everyday', label: 'Everyday', model: 'qwen3.5:4b', think: false, use: 'General chat, writing, screenshots, coding' },
  { id: 'everyday-think', label: 'Everyday · Think', model: 'qwen3.5:4b', think: true, use: 'Math and multi-step tasks' },
  { id: 'high-effort', label: 'High Effort', model: 'qwen3.5:9b', think: true, use: 'Harder questions · slower, partly on CPU' }
].map((m) => Object.freeze(m)));

const DEFAULT_MODE = 'everyday';

/** @param {string} id @returns {Mode | undefined} */
const modeById = (id) => MODES.find((m) => m.id === id);

// Ollama capability → chip shown in the mode menu. `tools` would be the agent chip, hidden until agent mode is
// approved (docs/design/DESIGN.md); `embedding`, `insert` and anything unknown are not chat features.
const CHIPS = [['completion', 'text'], ['vision', 'images'], ['thinking', 'thinking'], ['tools', 'agent']];

/** @param {string[]} capabilities @returns {string[]} */
const chipsFor = (capabilities) => CHIPS.filter(([cap]) => capabilities.includes(cap)).map(([, chip]) => chip);

/**
 * The presets as the renderer sees them, with install state and chips. A preset that wants thinking on a model
 * without the `thinking` capability is flagged, so the UI can say so instead of sending a request Ollama rejects.
 * @param {string[]} installed model names from /api/tags
 * @param {Record<string, string[] | undefined>} capabilities model → capabilities from /api/show
 */
function describeModes(installed, capabilities) {
  return MODES.map((m) => {
    const caps = capabilities[m.model];
    return {
      ...m,
      installed: installed.includes(m.model),
      chips: caps ? chipsFor(caps) : [],
      thinkSupported: caps ? caps.includes('thinking') : null,
      vision: caps ? caps.includes('vision') : null,
      tools: caps ? caps.includes('tools') : null
    };
  });
}

module.exports = { MODES, DEFAULT_MODE, modeById, chipsFor, describeModes };
