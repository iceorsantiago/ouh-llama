// Packaging. Adapted from an earlier Electron app forge.config.js.
const { FusesPlugin } = require('@electron-forge/plugin-fuses');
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
      /^\/(out|test|docs|qa-evidence|scripts)(\/|$)/,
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
    { name: '@electron-forge/maker-zip', platforms: ['linux'] }
  ]
};
