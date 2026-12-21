// Renders assets/icon.svg (and icon-small.svg for ≤ 32 px) to PNGs with Electron's own renderer, so no image tool is
// needed: the page draws the SVG onto a canvas at each size (vector-sharp at every size) and hands back PNG bytes.
// Run: npx electron scripts/make-icons.cjs   → assets/icons/<size>.png
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const root = path.join(__dirname, '..');

app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
    await win.loadURL('about:blank');
    fs.mkdirSync(path.join(root, 'assets/icons'), { recursive: true });
    for (const size of SIZES) {
      const svg = fs.readFileSync(path.join(root, size <= 32 ? 'assets/icon-small.svg' : 'assets/icon.svg'), 'utf8');
      const dataUrl = await win.webContents.executeJavaScript(`(async () => {
        const img = new Image();
        img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
        await img.decode();
        const c = document.createElement('canvas'); c.width = c.height = ${size};
        c.getContext('2d').drawImage(img, 0, 0, ${size}, ${size});
        return c.toDataURL('image/png');
      })()`);
      fs.writeFileSync(path.join(root, `assets/icons/${size}.png`), Buffer.from(dataUrl.split(',')[1], 'base64'));
    }
    win.destroy();
    console.log(`icons: ${SIZES.join(', ')}`);
  } catch (e) { console.error(e); process.exitCode = 1; }
  app.quit();
});
