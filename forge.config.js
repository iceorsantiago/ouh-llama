// Packaging. Adapted from an earlier Electron app forge.config.js.
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const path = require('node:path');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    name: 'Ouh Llama',
    executableName: 'local-chat',
    icon: 'assets/icons/512.png',
    asar: true,
    // Only the app itself ships: no tests, docs, QA evidence or repo internals.
    ignore: [
      /^\/\.(git|claude|github)(\/|$)/,
      /^\/(out|test|docs|qa-evidence|scripts|packaging)(\/|$)/,
      /^\/[^/]+\.(sh|md)$/,
      /^\/\.gitignore$/,
      /^\/assets\/icon(-small)?\.svg$/,
      /(^|\/)__pycache__(\/|$)/
    ]
  },
  // Electron fuses, flipped in the packaged binary: it cannot run as plain Node, ignores NODE_OPTIONS
  // and --inspect, encrypts cookies and loads only its app.asar. The asar integrity check is enforced on macOS and
  // Windows only: on Linux Electron does not check it (verified 2026-11-19, docs/evidence/installed-2026-11-19).
  plugins: [
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true
    })
  ],
  makers: [
    { name: '@electron-forge/maker-zip', platforms: ['linux'] },
    {
      // Package name, binary, icon and Wayland app ID all stay "local-chat", so chats in
      // ~/.local/share/local-chat keep working and the window matches its menu entry.
      name: '@electron-forge/maker-deb',
      platforms: ['linux'],
      config: {
        options: {
          name: 'local-chat',
          bin: 'local-chat',
          productName: 'Ouh Llama',
          genericName: 'AI Chat',
          description: 'Chat with the Ollama models on this computer',
          productDescription: 'A private desktop chat for the Ollama models on this computer. It talks only to Ollama on 127.0.0.1:11434 and keeps chats as files in your home folder.',
          maintainer: 'iceorsantiago',
          homepage: 'https://github.com/iceorsantiago/ouh-llama',
          section: 'utils',
          categories: ['Utility'],
          icon: 'assets/icons/512.png',
          desktopTemplate: 'packaging/local-chat.desktop'
        }
      }
    },
    {
      // Community maker (Forge has no official AppImage maker). It plugs into this config, so
      // the fuses, asar and ignore list above apply unchanged. The runtime is pinned and
      // checksum-verified by scripts/fetch-appimage-runtime.sh, which `npm run make` runs first.
      name: '@reforged/maker-appimage',
      platforms: ['linux'],
      config: {
        options: {
          name: 'local-chat',
          bin: 'local-chat',
          productName: 'Ouh-Llama', // only names the output file; the menu name comes from desktopFile
          genericName: 'AI Chat',
          categories: ['Utility'],
          icon: 'assets/icons/512.png',
          desktopFile: 'packaging/local-chat.desktop',
          runtime: path.join(__dirname, 'out/appimage-runtime/runtime-x86_64')
        }
      }
    }
  ]
};
