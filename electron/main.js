import { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Notification, session } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import Store from 'electron-store';
import { spawn } from 'child_process';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import os from 'os';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const store = new Store();

// Hidden-browser extraction needs videos to start on their own — without this
// Chromium refuses to autoplay and video.currentSrc stays empty.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// One copy at a time. A second copy shares userData with the first, and on an
// update both would download to the same .new file and both try to swap the
// EXE on exit. Double-clicking again now just brings the open window forward.
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  // exit(), not quit(): quit() fires before-quit, which runs the update swap.
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// The hidden browser and the share-link resolver must look like the same
// desktop Chrome.
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

let mainWindow;
const activeDownloads = new Map();

// ---------------- Auto-update (custom, GitHub Releases) ----------------
const UPDATE_REPO = 'productionkhu-tech/orbit-downloader';
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Log file lives next to the installed EXE when possible, otherwise userData.
function updateLogPath() {
  try {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE;
    if (exe) return path.join(path.dirname(exe), 'update.log');
  } catch (_) {}
  return path.join(app.getPath('userData'), 'update.log');
}

function appendUpdateLog(level, msg) {
  try {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
    fs.appendFileSync(updateLogPath(), line, 'utf8');
  } catch (_) {}
}

const ulog = {
  info: (m) => { console.log('[update]', m); appendUpdateLog('INFO', m); },
  warn: (m) => { console.warn('[update]', m); appendUpdateLog('WARN', m); },
  error: (m) => { console.error('[update]', m); appendUpdateLog('ERROR', m); },
};

let lastUpdateError = ''; // surfaced in About dialog

// Path of the actual on-disk EXE the user double-clicked. For an
// electron-builder "portable" target the running process lives in a temp
// extract — but PORTABLE_EXECUTABLE_FILE points to the original .exe, which
// is what we want to overwrite for the update to stick.
function installedExePath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || app.getPath('exe');
}

function compareSemver(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

let pendingUpdate = null; // { version, notes, newExePath }

async function fetchLatestRelease() {
  const url = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'orbit-downloader-updater', Accept: 'application/vnd.github+json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadToFile(url, dest, onProgress) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'orbit-downloader-updater', Accept: 'application/octet-stream' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = parseInt(res.headers.get('content-length') || '0', 10);
  let received = 0;
  const file = fs.createWriteStream(dest);
  const reader = Readable.fromWeb(res.body);
  reader.on('data', (chunk) => {
    received += chunk.length;
    if (onProgress) onProgress(received, total);
  });
  await pipeline(reader, file);
}

function sendUpdateStatus(status, extra = {}) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', { status, ...extra });
  }
}

async function checkForUpdate() {
  if (pendingUpdate) {
    sendUpdateStatus('ready', { version: pendingUpdate.version });
    return;
  }
  ulog.info(`check start  current=${app.getVersion()}  exe=${installedExePath()}`);
  sendUpdateStatus('checking');
  const release = await fetchLatestRelease();
  if (!release || !release.tag_name) {
    const m = 'GitHub Releases API에 도달하지 못했어요. (네트워크/방화벽 확인)';
    lastUpdateError = m; ulog.error(m);
    sendUpdateStatus('error', { message: m });
    return;
  }
  const latest = release.tag_name.replace(/^v/, '');
  const current = app.getVersion();
  ulog.info(`server tag=${latest}  current=${current}`);
  if (compareSemver(latest, current) <= 0) {
    sendUpdateStatus('current', { version: current });
    return;
  }

  const asset = (release.assets || []).find((a) => /^OrbitDownloader\.exe$/i.test(a.name));
  if (!asset) {
    const m = `릴리즈 v${latest}에 OrbitDownloader.exe 자산이 없습니다.`;
    lastUpdateError = m; ulog.error(m);
    sendUpdateStatus('error', { message: m });
    return;
  }

  const targetExe = installedExePath();
  if (!process.env.PORTABLE_EXECUTABLE_FILE) {
    ulog.warn(`PORTABLE_EXECUTABLE_FILE not set — falling back to ${targetExe}.  Update may not persist if this points to a temp directory.`);
  }
  const newPath = `${targetExe}.new`;
  ulog.info(`download start  asset=${asset.browser_download_url}  size=${asset.size}  → ${newPath}`);
  sendUpdateStatus('downloading', { version: latest, received: 0, total: asset.size || 0, percent: 0 });
  try {
    if (fs.existsSync(newPath)) fs.unlinkSync(newPath);
    let lastSent = 0;
    await downloadToFile(asset.browser_download_url, newPath, (received, total) => {
      const now = Date.now();
      if (now - lastSent > 300) {
        lastSent = now;
        const percent = total ? Math.floor((received / total) * 100) : 0;
        sendUpdateStatus('downloading', { version: latest, received, total, percent });
      }
    });
    const newSize = fs.statSync(newPath).size;
    ulog.info(`download done  bytes=${newSize}`);
    if (newSize < 50 * 1024 * 1024) {
      throw new Error(`다운로드된 파일이 비정상적으로 작아요 (${newSize} bytes). HTML 에러 페이지일 수 있어요.`);
    }
    pendingUpdate = { version: latest, notes: release.body || '', newExePath: newPath };
    sendUpdateStatus('ready', { version: latest });
    ulog.info(`ready  v${latest} staged at ${newPath}`);

    try {
      if (Notification.isSupported()) {
        const n = new Notification({
          title: 'Orbit Downloader',
          body: `v${latest} 새 버전이 다운로드됐어요. 앱을 끄면 자동으로 적용 후 다시 켜집니다.`,
          silent: false,
        });
        n.on('click', () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show(); mainWindow.focus();
          }
        });
        n.show();
      }
    } catch (e) { ulog.warn(`notification failed: ${e.message}`); }
  } catch (e) {
    lastUpdateError = e.message;
    ulog.error(`download failed: ${e.message}`);
    sendUpdateStatus('error', { message: `다운로드 실패: ${e.message}` });
  }
}

// ---------------- yt-dlp self-update ----------------
// The bundled yt-dlp ages badly: YouTube changes its anti-bot scheme every
// few weeks and a stale binary starts returning 403 mid-download, which our
// fallback then silently downgrades to 360p. Keeping yt-dlp fresh on its own
// schedule means users stop hitting that without waiting for an app release.
function currentYtdlpVersion() {
  return new Promise((resolve) => {
    let out = '';
    try {
      const p = spawn(ytdlpPath(), ['--version'], { windowsHide: true });
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.on('error', () => resolve(''));
      p.on('close', () => resolve(out.trim()));
    } catch (_) { resolve(''); }
  });
}

async function checkYtdlpUpdate() {
  // Never swap the binary while a download is using it.
  if (activeDownloads.size > 0) return;
  try {
    const res = await fetch('https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest', {
      headers: { 'User-Agent': 'orbit-downloader', Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return;
    const rel = await res.json();
    const latest = String(rel.tag_name || '').trim();
    const cur = await currentYtdlpVersion();
    if (!latest || latest === cur) { ulog.info(`yt-dlp 최신 (${cur || '?'})`); return; }
    const wanted = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    const asset = (rel.assets || []).find((a) => a.name === wanted);
    if (!asset) return;
    ulog.info(`yt-dlp 업데이트 ${cur || '?'} → ${latest}`);
    const dest = ytdlpUserPath();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.part';
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    await downloadToFile(asset.browser_download_url, tmp);
    if (fs.statSync(tmp).size < 1024 * 1024) throw new Error('파일이 너무 작음');
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    fs.renameSync(tmp, dest);
    ulog.info(`yt-dlp ${latest} 적용됨 → ${dest}`);
  } catch (e) {
    ulog.warn(`yt-dlp 업데이트 실패: ${e.message}`);
  }
}

function startUpdateScheduler() {
  // First check 2 seconds after launch — fast enough to feel responsive,
  // late enough that the renderer has registered its listeners.
  setTimeout(checkForUpdate, 2_000);
  setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
  // yt-dlp freshness matters more than app freshness — check it too.
  setTimeout(checkYtdlpUpdate, 8_000);
  setInterval(checkYtdlpUpdate, UPDATE_CHECK_INTERVAL_MS);
}

// Spawn a detached helper batch that, after this process exits, replaces the
// portable exe with the staged .new file.
//
// The portable launcher keeps the .exe file locked for some time after the
// inner app quits (it has to clean up its temp extraction first). So instead
// of a fixed wait, we POLL: try to rename every 2 seconds, up to 60 seconds.
// Once rename succeeds the launcher has definitely released the handle.
//
// All steps are logged to swap.log next to the exe so failures are diagnosable.
// The swap helper itself is also written next to the exe (not %TEMP%) so it
// isn't touched by aggressive temp-cleaners or quarantined by AV.
function applyPendingUpdateOnExit({ relaunch }) {
  if (!pendingUpdate) return;
  const target = installedExePath();
  const src = pendingUpdate.newExePath;
  if (!fs.existsSync(src)) {
    ulog.error(`swap aborted — staged file missing: ${src}`);
    return;
  }
  if (!process.env.PORTABLE_EXECUTABLE_FILE) {
    ulog.error(`swap aborted — PORTABLE_EXECUTABLE_FILE not set, target=${target} looks like a temp extraction and won't survive`);
    return;
  }

  try {
    store.set('pendingAppliedFrom', app.getVersion());
    store.set('pendingAppliedTo', pendingUpdate.version);
  } catch (_) {}

  const dir = path.dirname(target);
  const targetBase = path.basename(target);
  const oldBase = `${targetBase}.old`;
  const oldPath = path.join(dir, oldBase);
  const swapLog = path.join(dir, 'swap.log');
  const swapBat = path.join(dir, 'orbit-swap.bat');

  // Use GOTO-based flow control instead of nested ifs — cmd's nested-if
  // parsing inside parentheses is notoriously buggy.
  const lines = [
    '@echo off',
    'setlocal',
    `set "TARGET=${target}"`,
    `set "SRC=${src}"`,
    `set "OLD=${oldPath}"`,
    `set "OLD_BASE=${oldBase}"`,
    `set "TARGET_BASE=${targetBase}"`,
    `set "LOG=${swapLog}"`,
    '',
    'echo. >> "%LOG%"',
    'echo ============================================================ >> "%LOG%"',
    'echo [%date% %time%] swap.bat START >> "%LOG%"',
    'echo target = %TARGET% >> "%LOG%"',
    'echo src    = %SRC% >> "%LOG%"',
    '',
    'REM Clean up any leftover .old from a previous successful swap.',
    'if exist "%OLD%" (',
    '  del /F /Q "%OLD%" >nul 2>&1',
    '  echo [%date% %time%] removed leftover .old >> "%LOG%"',
    ')',
    '',
    'REM Poll for file unlock — try to rename every 2 seconds, up to ~60 seconds.',
    'set /A ATTEMPTS=0',
    ':try_rename',
    'set /A ATTEMPTS+=1',
    'ren "%TARGET%" "%OLD_BASE%" >nul 2>&1',
    'if not errorlevel 1 goto :renamed',
    'if %ATTEMPTS% GEQ 30 goto :rename_failed',
    'ping 127.0.0.1 -n 3 >nul',
    'goto :try_rename',
    '',
    ':rename_failed',
    'echo [%date% %time%] FATAL rename failed after %ATTEMPTS% attempts >> "%LOG%"',
    'goto :end',
    '',
    ':renamed',
    'echo [%date% %time%] rename ok on attempt %ATTEMPTS% >> "%LOG%"',
    'move /Y "%SRC%" "%TARGET%" >> "%LOG%" 2>&1',
    'if errorlevel 1 goto :move_failed',
    'echo [%date% %time%] swap complete >> "%LOG%"',
    'goto :relaunch',
    '',
    ':move_failed',
    'echo [%date% %time%] FATAL move failed, rolling back >> "%LOG%"',
    'ren "%OLD%" "%TARGET_BASE%" >nul 2>&1',
    'goto :end',
    '',
    ':relaunch',
  ];
  if (relaunch) {
    lines.push('ping 127.0.0.1 -n 2 >nul');
    lines.push('start "" "%TARGET%"');
    lines.push('echo [%date% %time%] relaunched >> "%LOG%"');
  }
  lines.push('');
  lines.push(':end');
  lines.push('endlocal');

  try {
    fs.writeFileSync(swapBat, lines.join('\r\n'), 'utf8');
    ulog.info(`spawning swap helper: ${swapBat}  relaunch=${relaunch}  swap.log=${swapLog}`);
    spawn('cmd', ['/c', swapBat], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } catch (e) {
    ulog.error(`swap spawn failed: ${e.message}`);
  }
}

// On startup, clean up `.old` from a previous successful swap.
function cleanupAfterSwap() {
  try {
    const exe = installedExePath();
    const oldPath = `${exe}.old`;
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
      ulog.info(`cleaned up leftover ${oldPath}`);
    }
  } catch (e) {
    ulog.warn(`leftover .old cleanup failed: ${e.message}`);
  }
}

// Was an update applied just before this launch? If so, show a toast.
function consumePendingAppliedToast() {
  try {
    const from = store.get('pendingAppliedFrom');
    const to = store.get('pendingAppliedTo');
    const current = app.getVersion();
    if (from && to && to === current) {
      store.delete('pendingAppliedFrom');
      store.delete('pendingAppliedTo');
      return { from, to };
    }
    // If the recorded "to" doesn't match the current running version, the
    // swap probably failed silently — clear stale state but don't toast.
    if (from || to) {
      store.delete('pendingAppliedFrom');
      store.delete('pendingAppliedTo');
    }
  } catch (_) {}
  return null;
}

// Restart-for-update IPC is intentionally removed in v1.5.5.
// User intent: "버튼 누르지 말고 알아서 끄고 켜라" — updates apply only on
// the natural before-quit, then auto-relaunch.

ipcMain.handle('check-update-now', async () => {
  await checkForUpdate();
  return true;
});

ipcMain.handle('get-debug-info', () => {
  let logTail = '';
  try {
    const p = updateLogPath();
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf8');
      const lines = content.trim().split('\n');
      logTail = lines.slice(-25).join('\n');
    }
  } catch (e) { logTail = `(로그 읽기 실패: ${e.message})`; }
  return {
    version: app.getVersion(),
    portable: !!process.env.PORTABLE_EXECUTABLE_FILE,
    portableExe: process.env.PORTABLE_EXECUTABLE_FILE || '(not set)',
    runningExe: app.getPath('exe'),
    installedExe: installedExePath(),
    logPath: updateLogPath(),
    lastError: lastUpdateError || '(none)',
    logTail,
    platform: `${process.platform} ${os.release()}`,
    electron: process.versions.electron,
    node: process.versions.node,
  };
});

ipcMain.handle('open-log-folder', () => {
  const p = updateLogPath();
  if (fs.existsSync(p)) shell.showItemInFolder(p);
  else shell.openPath(path.dirname(p));
  return true;
});

// ---------------- Bundled binaries ----------------
// In dev, bin/ lives next to electron/. In a packaged app, electron-builder
// puts it under resources/bin/.
// yt-dlp writes stdout/stderr in the Windows console codepage (CP949 on
// Korean systems), NOT UTF-8. Decoding those bytes as UTF-8 mangles every
// path containing Korean, which is what broke "open file location" — the
// mangled path failed fs.existsSync so the button silently did nothing.
// Try UTF-8 first, fall back to CP949 when we see replacement characters.
const _utf8Decoder = new TextDecoder('utf-8');
let _cp949Decoder = null;
try { _cp949Decoder = new TextDecoder('euc-kr'); } catch (_) { _cp949Decoder = null; }
function decodeOut(buf) {
  const s = _utf8Decoder.decode(buf);
  if (!s.includes('�') || !_cp949Decoder) return s;
  try { return _cp949Decoder.decode(buf); } catch (_) { return s; }
}

function binDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin')
    : path.join(__dirname, '..', 'bin');
}

// yt-dlp goes stale fast — YouTube breaks it every few weeks, which shows up
// as 403 errors and silent quality downgrades (1080p -> 360p). We keep a
// self-updated copy in userData and prefer it over the one baked into the EXE,
// so YouTube breakage heals itself without shipping a new release.
function ytdlpUserPath() {
  return path.join(app.getPath('userData'), 'bin', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
}

function ytdlpPath() {
  const user = ytdlpUserPath();
  if (fs.existsSync(user) && fs.statSync(user).size > 1024 * 1024) return user;
  const candidate = path.join(binDir(), process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  return fs.existsSync(candidate) ? candidate : 'yt-dlp';
}

function ffmpegPath() {
  const candidate = path.join(binDir(), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  return fs.existsSync(candidate) ? candidate : '';
}

function appIconPath() {
  // In dev, the icon lives in <repo>/public. In a packaged build,
  // electron-builder copies it next to the main exe via the win.icon config,
  // but a runtime icon helps for the taskbar / Alt-Tab thumbnail.
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'icon.ico'),
        path.join(process.resourcesPath, '..', 'icon.ico'),
        path.join(path.dirname(app.getPath('exe')), 'icon.ico'),
      ]
    : [path.join(__dirname, '..', 'public', 'icon.ico')];
  for (const c of candidates) { if (fs.existsSync(c)) return c; }
  return undefined;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#FAF9F5',
    show: false,
    autoHideMenuBar: true,
    icon: appIconPath(),
    title: 'Orbit Downloader',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.removeMenu();
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (app.isPackaged) {
      cleanupAfterSwap();
      startUpdateScheduler();
    }

    // If we just came back from an auto-applied update, tell the renderer.
    const applied = consumePendingAppliedToast();
    if (applied && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        mainWindow.webContents.send('update-applied', applied);
      }, 1500);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isDevLoad = process.env.NODE_ENV === 'development' && url.startsWith('http://localhost:');
    if (!isDevLoad && /^https?:\/\//i.test(url)) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  if (process.env.NODE_ENV === 'development') {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }
}

app.whenReady().then(() => {
  if (!gotSingleLock) return;
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  for (const child of activeDownloads.values()) {
    try { child.kill('SIGTERM'); } catch (_) {}
  }
  activeDownloads.clear();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // User closed the app while an update was pending → swap + auto-relaunch
  // (matches the "끄면 자동으로 새 버전이 실행됨" mental model).
  applyPendingUpdateOnExit({ relaunch: true });
});

// ---------------- Config ----------------
function defaultSaveDir() {
  return path.join(os.homedir(), 'Downloads');
}

ipcMain.handle('get-config', () => {
  return {
    saveDirectory: store.get('saveDirectory', defaultSaveDir()),
    quality: store.get('quality', 'best'),
    audioOnly: store.get('audioOnly', false),
    subtitle: store.get('subtitle', false),
    compat: store.get('compat', true),
    maxConcurrent: store.get('maxConcurrent', 3),
  };
});

ipcMain.handle('set-config', (_e, partial) => {
  for (const [k, v] of Object.entries(partial || {})) {
    store.set(k, v);
  }
  return true;
});

ipcMain.handle('select-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
  });
  if (!result.canceled && result.filePaths.length > 0) {
    const selectedDir = result.filePaths[0];
    store.set('saveDirectory', selectedDir);
    return selectedDir;
  }
  return null;
});

ipcMain.handle('read-clipboard', () => clipboard.readText() || '');

ipcMain.handle('open-folder', (_e, folderPath) => {
  if (folderPath && fs.existsSync(folderPath)) return shell.openPath(folderPath);
  return null;
});

// Open the file's location. Degrades gracefully: exact file → its folder →
// the configured save folder. Previously a mangled path made every step fail
// silently, so the folder button appeared dead.
ipcMain.handle('reveal-item', (_e, args) => {
  const filePath = args && args.filePath;
  const saveDirectory = args && args.saveDirectory;
  try {
    if (filePath && fs.existsSync(filePath)) { shell.showItemInFolder(filePath); return 'file'; }
    const dir = filePath ? path.dirname(filePath) : '';
    if (dir && fs.existsSync(dir)) { shell.openPath(dir); return 'dir'; }
    if (saveDirectory && fs.existsSync(saveDirectory)) { shell.openPath(saveDirectory); return 'savedir'; }
  } catch (e) {
    ulog.warn(`reveal-item 실패: ${e.message}`);
  }
  return 'none';
});

ipcMain.handle('show-file', (_e, filePath) => {
  if (filePath && fs.existsSync(filePath)) {
    shell.showItemInFolder(filePath);
    return true;
  }
  return false;
});

// ---------------- yt-dlp probe ----------------
ipcMain.handle('check-ytdlp', () => {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const bin = ytdlpPath();
    const bundled = bin !== 'yt-dlp';
    const p = spawn(bin, ['--version'], { windowsHide: true });
    p.stdout.on('data', (d) => { stdout += d.toString(); });
    p.stderr.on('data', (d) => { stderr += d.toString(); });
    p.on('close', (code) => {
      resolve({ installed: code === 0, bundled, version: stdout.trim(), error: stderr.trim() });
    });
    p.on('error', (err) => {
      resolve({ installed: false, bundled, version: '', error: err.message });
    });
  });
});

// ---------------- Download ----------------
function sanitizeFilename(name) {
  if (!name) return '';
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[​-‍﻿]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);
  return cleaned;
}

function isYouTubeUrl(u) {
  try {
    const h = new URL(u).hostname.toLowerCase().replace(/^www\./, '');
    return /(^|\.)youtube\.com$/.test(h) || h === 'youtu.be' || h === 'youtube-nocookie.com';
  } catch { return false; }
}

function buildArgs({ url, saveDirectory, title, quality, audioOnly, subtitle, referer, compat, ytFallback }) {
  const safeTitle = sanitizeFilename(title);
  // Title present → use as filename. Empty → let yt-dlp pick from video metadata.
  const outputTemplate = path.join(
    saveDirectory,
    safeTitle
      ? `${safeTitle}.%(ext)s`
      : '%(title).100s [%(id)s].%(ext)s'
  );

  const args = [
    '-o', outputTemplate,
    '--retries', '10',
    '--fragment-retries', '10',
    '--extractor-retries', '3',
    '--no-playlist',
    '--no-mtime',
    '--newline',
    '--progress',
    '--no-warnings',
    '--add-header',
    'User-Agent:Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  ];

  // YouTube throttles the format URLs served by some player clients, which
  // surfaces as "unable to download video data: HTTP Error 403: Forbidden".
  // Pass 1 (default,android): keeps high-res H.264 for normal videos.
  // Pass 2 fallback (android only): only progressive 360p survives YouTube's
  // PO-token throttling on copyrighted / radio-mix videos, but it always
  // downloads — better 360p than a hard failure. The arg is namespaced to
  // `youtube:` so it's ignored for every other site.
  args.push(
    '--extractor-args',
    ytFallback ? 'youtube:player_client=android' : 'youtube:player_client=default,android',
  );

  if (referer) {
    args.push('--add-header', `Referer:${referer}`);
  }

  const ff = ffmpegPath();
  if (ff) args.push('--ffmpeg-location', ff);

  if (audioOnly) {
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
  } else if (ytFallback) {
    // YouTube 403 fallback: progressive H.264 (format 18) is the only stream
    // that survives PO-token throttling. It's a single muxed file (no merge),
    // already H.264/AAC → PowerPoint-safe.
    args.push('-f', '18/b[ext=mp4]/b', '--merge-output-format', 'mp4');
  } else {
    // Height cap per quality preset ('' = no cap for "best").
    const cap = quality === '1080' ? '[height<=1080]'
      : quality === '720' ? '[height<=720]'
      : quality === '480' ? '[height<=480]'
      : '';

    let format;
    if (compat) {
      // PowerPoint compatibility: STRONGLY prefer H.264 (avc1) video + AAC
      // (mp4a) audio, which is the only codec combo PowerPoint reliably
      // decodes. VP9 / AV1 play fine in media players but PowerPoint rejects
      // them ("64비트 코덱" error). For ≤1080p every major site (YouTube, X,
      // TikTok, Instagram) offers native H.264, so no re-encode is needed.
      // The /bv*+ba fallback only triggers on AV1/VP9-only sources, which the
      // post-download ensureCompatible() step then transcodes.
      format =
        `bv*[vcodec^=avc1]${cap}+ba[acodec^=mp4a]/` +
        `bv*[vcodec^=avc1]${cap}+ba/` +
        `b[vcodec^=avc1]${cap}/` +
        `bv*${cap}+ba/b${cap}/best`;
    } else {
      format = cap
        ? `bv*${cap}+ba/b${cap}/best`
        : 'bv*+ba/b';
    }
    args.push('-f', format, '--merge-output-format', 'mp4');
  }

  if (subtitle) {
    args.push('--write-subs', '--write-auto-subs', '--sub-langs', 'ko,en', '--embed-subs');
  }

  args.push(url);
  return args;
}

// ----- Generic page-scrape fallback -----
async function fetchPage(url, refererUrl) {
  // Electron 42 ships with Node 22 → global fetch available, handles gzip automatically.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept-Language': 'ko,en;q=0.9',
        ...(refererUrl ? { Referer: refererUrl } : {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// Threads share links (threads.com/share/XXXX) answer a plain request with an
// empty 200 shell; only a request that looks like a browser navigation gets
// the 302 to the real post. Resolve it here, so the hidden browser opens the
// post directly instead of being redirected halfway through its load — and the
// filename gets the post's id, not the share link's.
const SHARE_LINK = /^https?:\/\/(?:www\.)?threads\.(?:com|net)\/share\//i;

async function resolveShareLink(url) {
  if (!SHARE_LINK.test(url)) return url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    let cur = url;
    for (let hop = 0; hop < 4; hop++) {
      const res = await fetch(cur, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ko,en;q=0.9',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Sec-Fetch-User': '?1',
          'Upgrade-Insecure-Requests': '1',
        },
      });
      try { await res.body?.cancel(); } catch (_) {}
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        cur = new URL(loc, cur).toString();
        if (!SHARE_LINK.test(cur)) break;
        continue;
      }
      break;
    }
    if (cur === url) return url;
    // Drop the tracking token; the post loads the same without it.
    const u = new URL(cur);
    u.searchParams.delete('xmt');
    return u.toString();
  } catch (e) {
    ulog.warn(`공유 링크 해석 실패 (${e.message}) — 원래 주소로 진행: ${url}`);
    return url;
  } finally {
    clearTimeout(timer);
  }
}

// Quality score from a JSON-style label (e.g. "HD", "FHD", "1080p", "SD").
function scoreLabel(label) {
  const l = label.toLowerCase();
  if (/2160|uhd|4k/.test(l)) return 2160;
  if (/1440|qhd/.test(l)) return 1440;
  if (/1080|fhd|full[_\-]?hd/.test(l)) return 1080;
  if (/720|^hd$/.test(l)) return 720;
  if (/480|^sd$/.test(l)) return 480;
  if (/360|^md$/.test(l)) return 360;
  if (/240|^ld$|mobile|low/.test(l)) return 240;
  return 0;
}

// Heuristic score from URL itself when no explicit label is around.
function scoreStreamUrl(url) {
  const m = url.match(/[_\-./](\d{3,4})p(?:[_\-./]|$)/i);
  if (m) return parseInt(m[1], 10);
  const lower = url.toLowerCase();
  if (/[_\-/](orig|original|source|master)/.test(lower)) return 9999;
  if (/[_\-/](uhd|4k|2160)/.test(lower)) return 2160;
  if (/[_\-/](fhd|1080)/.test(lower)) return 1080;
  if (/[_\-/](hd|720)/.test(lower)) return 720;
  if (/[_\-/](sd|480)/.test(lower)) return 480;
  if (/[_\-/](med|medium)/.test(lower)) return 480;
  if (/[_\-/](lo|low|240|360)/.test(lower)) return 300;
  if (/[_\-/]i\.(mp4|m3u8|mpd)/.test(lower)) return 240;
  return 1000; // unknown: prefer over labeled-low but below explicit hi-res
}

// Pages serve UI sound effects and sprites as .mp4 too. A blind scan of the
// HTML will happily grab one of those (Threads ships exactly one such file in
// its shell), so skip the well-known static-asset paths.
function isJunkMediaUrl(u) {
  return /rsrc\.php|\/static\/|\/\/static\.|\/sprites?\//i.test(u);
}

// A download that exits 0 can still be junk — the scraper may have latched
// onto that UI asset. If we asked for a video and the file has no video
// stream, it is not the thing the user wanted.
// A JS-only page's bare shell has nothing but the site's own name in its
// <title>. Naming a file "Threads.mp4" tells the user nothing and collides
// with every other post, so treat those as no title at all and let a later
// tier supply a real one.
function isUselessTitle(t) {
  const v = (t || '').trim().toLowerCase().replace(/[\s_|·\-]+/g, ' ');
  if (!v || v.length < 2) return true;
  return [
    'threads', 'instagram', 'facebook', 'x', 'twitter', 'tiktok', 'youtube',
    'vimeo', 'reddit', 'video', 'videos', 'watch', 'home', 'loading',
    'untitled', 'player', 'post', '동영상', '영상', '로딩', '게시물',
  ].includes(v);
}

async function isUsableMedia(filePath, audioOnly) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    if (audioOnly) return fs.statSync(filePath).size > 16 * 1024;
    const info = await probeMedia(filePath);
    if (!info) return true; // can't probe — don't discard a possibly good file
    return !!info.vcodec;
  } catch (_) {
    return true;
  }
}

function extractStreamInfo(html) {
  // Many sites embed a JSON blob inside a JS string literal, so both slashes
  // and quotes are doubly escaped (`\/`, `\"`). Unescape so our regexes can
  // see "title": "..." and "HD": "https://..." patterns naturally.
  const normalized = html
    .replace(/\\\//g, '/')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\"/g, '"');

  // ---- Title extraction ----
  // Many sites embed a JSON blob with a `title` (often brand/category) and a
  // `chapter`/`headline`/`subtitle` (the actual headline). Find ALL adjacent
  // pairs and pick the one positionally closest to a stream URL — that's most
  // likely the active video's metadata, not a nav item.
  let pageTitle = '';
  const pairRegex = /"title"\s*:\s*"([^"\\]{1,120})"\s*,\s*"(?:chapter|headline|subtitle|tagline)"\s*:\s*"([^"\\]{1,200})"/gi;
  const pairs = [];
  let pm;
  while ((pm = pairRegex.exec(normalized)) !== null) {
    pairs.push({ title: pm[1].trim(), chapter: pm[2].trim(), pos: pm.index });
  }
  if (pairs.length > 0) {
    // Find the first stream URL position to anchor against
    const streamProbe = normalized.match(/https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mpd|mp4)/i);
    const anchor = streamProbe ? streamProbe.index : normalized.length;
    pairs.sort((a, b) => Math.abs(a.pos - anchor) - Math.abs(b.pos - anchor));
    const best = pairs[0];
    pageTitle = `${best.title}_${best.chapter}`;
  }
  if (!pageTitle) {
    const og = normalized.match(/<meta\s+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    if (og) pageTitle = og[1].trim();
  }
  if (!pageTitle) {
    const tm = normalized.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (tm) {
      pageTitle = tm[1]
        .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(parseInt(c, 10)))
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
      pageTitle = pageTitle.replace(/\s*[-|·:]\s*[^-|·:]{1,40}$/, '').trim();
    }
  }

  // ---- Stream URL extraction ----
  // Stage 1: sites that explicitly label their qualities in JSON
  //   { "HD": "https://...", "SD": "https://...", "mobile": "..." }
  const labelRegex = /"(UHD|4K|2160p?|QHD|1440p?|FHD|1080p?|HD|720p?|SD|480p?|MD|360p?|LD|240p?|mobile|low)"\s*:\s*"(https?:\/\/[^"]+\.(?:m3u8|mpd|mp4)[^"]*)"/gi;
  const labeled = [];
  let mm;
  while ((mm = labelRegex.exec(normalized)) !== null) {
    if (!isJunkMediaUrl(mm[2])) {
      labeled.push({ label: mm[1], url: mm[2], score: scoreLabel(mm[1]) });
    }
  }

  let stream = null;
  if (labeled.length > 0) {
    labeled.sort((a, b) => b.score - a.score);
    stream = labeled[0].url;
  } else {
    // Stage 2: blind URL scan + URL-suffix heuristic
    const re = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mpd|mp4)(?:\?[^\s"'<>\\]*)?/gi;
    const candidates = [...new Set(normalized.match(re) || [])].filter((u) => !isJunkMediaUrl(u));
    const pickBest = (filter) => {
      const filtered = candidates.filter(filter);
      if (filtered.length === 0) return null;
      return filtered.sort((a, b) => scoreStreamUrl(b) - scoreStreamUrl(a))[0];
    };
    stream =
      pickBest((u) => /\.m3u8(\?|$)/i.test(u)) ||
      pickBest((u) => /\.mpd(\?|$)/i.test(u)) ||
      pickBest((u) => /\.mp4(\?|$)/i.test(u)) ||
      null;
  }

  if (isUselessTitle(pageTitle)) pageTitle = '';

  return { stream, pageTitle };
}

// Watch stdout lines for the final output path.
function trackFinalPath(line, state) {
  let m = line.match(/\[Merger\]\s+Merging formats into\s+"([^"]+)"/);
  if (m) { state.path = m[1].trim(); return; }
  m = line.match(/\[ExtractAudio\]\s+Destination:\s+(.+)$/);
  if (m) { state.path = m[1].trim(); return; }
  m = line.match(/\[(?:Fixup\w+|VideoRemuxer|VideoConvertor)\].*?(?:to|into)\s+"?([A-Za-z]:\\[^"]+|\/[^"]+)"?/);
  if (m) { state.path = m[1].trim(); return; }
  m = line.match(/^\[download\]\s+Destination:\s+(.+)$/);
  if (m) {
    const p = m[1].trim();
    // Ignore intermediate fragment files like "name.f399.mp4".
    if (!/\.f\d+\.\w+$/.test(p)) state.path = p;
    return;
  }
  m = line.match(/^\[download\]\s+(.+?)\s+has already been downloaded/);
  if (m) { state.path = m[1].trim(); return; }
}

// ---------------- Tier 3: hidden-browser extraction ----------------
// Some sites (Threads, and other JS-only players) ship a bare shell to any
// plain HTTP fetch — the page has no video data until its JavaScript runs.
// yt-dlp says "Unsupported URL" and the static HTML scrape finds nothing.
//
// We're an Electron app, so we already carry a full Chromium: render the page
// in a locked-down hidden window and read whatever is actually playing. The
// window is sandboxed, gets a throwaway in-memory session, can't open other
// windows, and only two strings (a URL and a title) ever come back out.
function mediaScore(u) {
  if (/\.m3u8(\?|$)/i.test(u)) return 3; // HLS manifest: all qualities
  if (/\.mpd(\?|$)/i.test(u)) return 2;  // DASH manifest
  return 1;                                // plain file
}

// Mirror yt-dlp's "[id]" convention so two posts can't collide.
function urlIdSuffix(pageUrl) {
  try {
    const segs = new URL(pageUrl).pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1] || '';
    return /^[A-Za-z0-9_-]{5,40}$/.test(last) ? ` [${last}]` : '';
  } catch (_) { return ''; }
}

// The hidden browser used to give up the moment loadURL rejected, without
// ever looking at the page. In a running copy of the app every tier-3 attempt
// then died with ERR_FAILED (-2) — Threads and other sites alike — while the
// same pages loaded fine in a fresh browser. So a failed or stuck load no
// longer ends extraction: watch the page anyway, and if it really is dead, try
// once more in a brand-new browser.
const LOAD_CAP_MS = 12_000;   // a load that hasn't settled by now won't
const WATCH_MS = 20_000;      // how long a loaded page gets to start a video
const DEAD_GRACE_MS = 6_000;  // after a failed load, in case it recovers anyway
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

// One hidden browser at a time. Each is a full Chromium page; a queue of five
// Threads links would otherwise open five at once.
let browserQueue = Promise.resolve();
function extractViaBrowser(pageUrl, opts = {}) {
  // Wait for the run ahead, but never forever: a stuck run must not hold
  // every later Threads link hostage. (A normal run ends well inside this.)
  const ahead = Promise.race([browserQueue, waitMs(90_000)]);
  const run = ahead.then(() => extractViaBrowserNow(pageUrl, opts));
  browserQueue = run.catch(() => {});
  return run;
}

async function extractViaBrowserNow(pageUrl, { onStatus } = {}) {
  if (!/^https?:\/\//i.test(pageUrl)) return { stream: null, title: '' };
  let r = await browserAttempt(pageUrl, 1);
  if (!r.stream && r.deadPage) {
    if (onStatus) onStatus('[Orbit] 페이지가 열리지 않았어요. 새 브라우저로 한 번 더 시도합니다…');
    r = await browserAttempt(pageUrl, 2);
  }
  return r;
}

async function browserAttempt(pageUrl, attempt) {
  const part = session.fromPartition(`orbit-extract-${Date.now()}-${attempt}`); // in-memory
  const media = [];
  try {
    part.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (d, cb) => {
      if (/\.(m3u8|mpd|mp4)(\?|$)/i.test(d.url) && !isJunkMediaUrl(d.url)) media.push(d.url);
      cb({});
    });
  } catch (e) { ulog.warn(`webRequest hook 실패: ${e.message}`); }

  let win = null;
  let info = null;
  let loadErr = '';
  try {
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        session: part,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        images: false, // we only need the media URL, skip the pictures
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.setUserAgent(BROWSER_UA);

    // Start the load but don't let it decide anything: cap the wait, then
    // judge by what the page actually shows.
    const load = win.loadURL(pageUrl).then(() => '', (e) => (e && e.message) || String(e));
    loadErr = await Promise.race([
      load,
      waitMs(LOAD_CAP_MS).then(() => `loadURL ${LOAD_CAP_MS / 1000}초 초과`),
    ]);
    if (loadErr) ulog.warn(`브라우저 로딩 경고 (시도 ${attempt}): ${loadErr} — 페이지는 계속 확인`);

    const until = Date.now() + (loadErr ? DEAD_GRACE_MS : WATCH_MS);
    while (Date.now() < until) {
      await waitMs(800);
      if (!win || win.isDestroyed()) break;
      try {
        // On a page that never loaded, executeJavaScript can stay pending
        // forever. Cap each look so the loop still reaches its deadline.
        const look = await Promise.race([
          win.webContents.executeJavaScript(
            '(() => { const vs=[...document.querySelectorAll("video")];' +
            ' return { srcs: vs.map(v=>v.currentSrc||v.src).filter(Boolean),' +
            ' url: location.href,' +
            ' title: document.title || "",' +
            ' og: (document.querySelector(\'meta[property="og:title"]\')||{}).content || "" }; })()'
          ),
          waitMs(3_000).then(() => null),
        ]);
        if (look) info = look;
      } catch (_) { /* still navigating — try again */ }
      if (info && info.srcs.some((x) => /^https?:/i.test(x))) break;
      if (media.length) break;
    }
  } catch (e) {
    loadErr = loadErr || e.message;
    ulog.warn(`브라우저 추출 오류 (시도 ${attempt}): ${e.message}`);
  } finally {
    try { if (win && !win.isDestroyed()) win.destroy(); } catch (_) {}
  }

  // A blob: currentSrc means MSE — the bytes never had a plain URL, so fall
  // back to whatever manifest/file the page actually requested.
  const httpSrc = info && info.srcs.find((x) => /^https?:/i.test(x));
  const best = media.slice().sort((a, b) => mediaScore(b) - mediaScore(a))[0];
  const stream = httpSrc || best || null;

  // Build a filename: "@author - post text [id]". The id comes from where the
  // page ended up, which is the post even if we were handed some other link.
  const landed = (info && info.url) || pageUrl;
  let title = '';
  if (info) {
    const post = String(info.title || '').replace(/\s+/g, ' ').trim();
    const handle = (String(info.og || '').match(/@([A-Za-z0-9._]+)/) || [])[1] || '';
    const body = post.slice(0, 80).trim();
    title = [handle, body].filter(Boolean).join(' - ') + urlIdSuffix(landed);
    title = title.trim();
  }

  const where = String(landed).replace(/\?.*/, '');
  if (stream) ulog.info(`브라우저 추출 성공 (시도 ${attempt}): ${where}`);
  else ulog.warn(`브라우저 추출 실패 (시도 ${attempt}): ${loadErr || '영상 없음'} — ${where}`);

  return { stream, title, viaNetwork: !httpSrc && !!best, deadPage: !stream && !!loadErr };
}

function spawnYtdlp(event, payload, urlOverride, refererOverride) {
  return new Promise((resolve) => {
    const { id } = payload;
    const args = buildArgs({
      ...payload,
      url: urlOverride || payload.url,
      referer: refererOverride,
    });
    const send = (text) => event.sender.send('download-progress', { id, text });
    const ytdlp = spawn(ytdlpPath(), args, { windowsHide: true });
    activeDownloads.set(id, ytdlp);

    let stderrBuf = '';
    const pathState = { path: '' };
    ytdlp.stdout.on('data', (data) => {
      decodeOut(data).split(/\r?\n/).forEach((line) => {
        if (!line.trim()) return;
        trackFinalPath(line, pathState);
        send(line);
      });
    });
    ytdlp.stderr.on('data', (data) => {
      const text = decodeOut(data);
      stderrBuf += text;
      text.split(/\r?\n/).forEach((line) => { if (line.trim()) send(line); });
    });
    ytdlp.on('error', (err) => {
      send(`[ERROR] yt-dlp 실행 실패: ${err.message}`);
      activeDownloads.delete(id);
      resolve({ code: -1, cancelled: false, stderr: stderrBuf, finalPath: pathState.path });
    });
    ytdlp.on('close', (code, signal) => {
      const cancelled = signal === 'SIGTERM' || signal === 'SIGKILL';
      activeDownloads.delete(id);
      resolve({ code, cancelled, stderr: stderrBuf, finalPath: pathState.path });
    });
  });
}

// ---------------- PowerPoint compatibility (codec) ----------------
function parseDurationSec(ffmpegStderr) {
  const m = ffmpegStderr.match(/Duration:\s+(\d+):(\d+):(\d+\.?\d*)/);
  if (!m) return 0;
  return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
}

// Probe a media file. Returns { vcodec, acodec, channels, durationSec }.
function probeMedia(filePath) {
  return new Promise((resolve) => {
    const ff = ffmpegPath();
    if (!ff) return resolve(null);
    let buf = '';
    const p = spawn(ff, ['-hide_banner', '-i', filePath], { windowsHide: true });
    p.stderr.on('data', (d) => { buf += d.toString(); });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const v = buf.match(/Stream #\d+:\d+.*?:\s*Video:\s*(\w+)/);
      const a = buf.match(/Stream #\d+:\d+.*?:\s*Audio:\s*(\w+)/);
      const ch = buf.match(/Audio:.*?,\s*[\d.]+ Hz,\s*([^,]+),/);
      resolve({
        vcodec: v ? v[1].toLowerCase() : '',
        acodec: a ? a[1].toLowerCase() : '',
        channels: ch ? ch[1].trim() : '',
        durationSec: parseDurationSec(buf),
      });
    });
  });
}

// Re-encode to a PowerPoint-safe profile (H.264 High/yuv420p + AAC stereo).
// Reports progress 0..100 via onProgress.
function runFfmpegReencode(inPath, outPath, mode, durationSec, onProgress) {
  return new Promise((resolve) => {
    const ff = ffmpegPath();
    if (!ff) return resolve(false);
    const args = ['-y', '-hide_banner', '-i', inPath];
    if (mode === 'video') {
      args.push(
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
        '-pix_fmt', 'yuv420p', '-profile:v', 'high',
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
      );
    } else {
      // audio-only fix: keep H.264 video as-is, just normalize audio.
      args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ac', '2');
    }
    args.push('-movflags', '+faststart', outPath);

    const p = spawn(ff, args, { windowsHide: true });
    p.stderr.on('data', (d) => {
      const m = d.toString().match(/time=(\d+):(\d+):(\d+\.?\d*)/);
      if (m && durationSec > 0 && onProgress) {
        const sec = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
        onProgress(Math.min(99, Math.floor((sec / durationSec) * 100)));
      }
    });
    p.on('error', () => resolve(false));
    p.on('close', (code) => resolve(code === 0));
  });
}

// After a successful download, guarantee the file is PowerPoint-embeddable.
async function ensureCompatible(event, id, filePath) {
  const send = (text) => event.sender.send('download-progress', { id, text });
  try {
    if (!filePath || !fs.existsSync(filePath)) return;
    if (!/\.(mp4|mov|m4v|mkv|webm)$/i.test(filePath)) return;
    const info = await probeMedia(filePath);
    if (!info) return;

    const videoOk = info.vcodec === 'h264';
    const audioOk = info.acodec === 'aac' || info.acodec === '';
    if (videoOk && audioOk) return; // already PowerPoint-safe

    const mode = videoOk ? 'audio' : 'video';
    send(
      mode === 'video'
        ? `[Orbit] PowerPoint 호환 변환 중 (${info.vcodec.toUpperCase()} → H.264)…`
        : '[Orbit] PowerPoint 호환 변환 중 (오디오 AAC)…'
    );

    const dir = path.dirname(filePath);
    const base = path.basename(filePath, path.extname(filePath));
    const tmpOut = path.join(dir, `${base}.ppt-tmp.mp4`);
    if (fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch (_) {} }

    let lastPct = -1;
    const ok = await runFfmpegReencode(filePath, tmpOut, mode, info.durationSec, (pct) => {
      if (pct !== lastPct) {
        lastPct = pct;
        // Reuse the [download] progress format so the UI bar tracks it.
        send(`[download] ${pct}.0% of ~100.00MiB (PowerPoint 변환)`);
      }
    });

    if (ok && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
      const finalMp4 = path.join(dir, `${base}.mp4`);
      try {
        if (filePath !== finalMp4 && fs.existsSync(filePath)) fs.unlinkSync(filePath);
        fs.renameSync(tmpOut, finalMp4);
        send('[Orbit] PowerPoint 호환 변환 완료 ✓');
      } catch (e) {
        send(`[Orbit] 변환 파일 교체 실패: ${e.message} (원본은 유지됨)`);
        try { fs.unlinkSync(tmpOut); } catch (_) {}
      }
    } else {
      send('[Orbit] 변환 실패 — 원본 파일을 유지합니다.');
      try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_) {}
    }
  } catch (e) {
    send(`[Orbit] 호환성 검사 오류: ${e.message}`);
  }
}

ipcMain.on('start-download', async (event, payload) => {
  const { id } = payload;
  let { url } = payload;
  const send = (text) => event.sender.send('download-progress', { id, text });

  // Threads share link → the real post, before any tier looks at it.
  if (SHARE_LINK.test(url)) {
    const real = await resolveShareLink(url);
    if (real !== url) {
      send(`[Orbit] 공유 링크 → 게시물 주소: ${real}`);
      url = real;
      payload = { ...payload, url: real };
    }
  }

  // First pass: yt-dlp on the URL as given.
  let result = await spawnYtdlp(event, payload);

  // Fallback: if yt-dlp couldn't extract anything from a "generic" page, try to
  // pull a stream URL out of the page HTML ourselves and retry.
  const looksUnsupported =
    !result.cancelled &&
    result.code !== 0 &&
    /Unsupported URL|Unable to extract|Unable to download webpage|no suitable extractor/i.test(result.stderr);

  if (looksUnsupported) {
    // Tier 2: pull a stream URL straight out of the page HTML. Fast, no browser.
    let scrapedHtml = '';
    send('[Orbit] 페이지에서 스트림 URL을 직접 찾는 중…');
    try {
      scrapedHtml = await fetchPage(url);
      const { stream, pageTitle } = extractStreamInfo(scrapedHtml);
      if (stream) {
        send(`[Orbit] 발견: ${stream}`);
        const userTitle = (payload.title || '').trim();
        const titleForFile = userTitle || pageTitle || '';
        if (!userTitle && pageTitle) {
          send(`[Orbit] 페이지 제목 사용: ${pageTitle}`);
        }
        result = await spawnYtdlp(event, { ...payload, title: titleForFile }, stream, url);

        // Exit code 0 is not proof we got the video. Scrapers can latch onto a
        // UI sound effect served as .mp4 (this is exactly what Threads did:
        // a 436KB audio-only file named "Threads.mp4"). If the file has no
        // video stream, bin it and let the browser tier try for real.
        if (result.code === 0 && !result.cancelled &&
            !(await isUsableMedia(result.finalPath, payload.audioOnly))) {
          send('[Orbit] 받은 파일에 영상이 없어요 (페이지 UI 파일로 보입니다). 브라우저로 다시 시도합니다…');
          try {
            if (result.finalPath && fs.existsSync(result.finalPath)) fs.unlinkSync(result.finalPath);
          } catch (_) {}
          result = { ...result, code: -1 };
        }
      } else {
        send('[Orbit] HTML에 영상 주소가 없어요. JS로 불러오는 페이지일 수 있습니다.');
      }
    } catch (e) {
      send(`[Orbit] 페이지 가져오기 실패: ${e.message}`);
    }

    // Tier 3: render the page in a hidden browser and take whatever is playing.
    // This is what makes JS-only sites (Threads etc.) work — their HTML is an
    // empty shell until the scripts run.
    if (result.code !== 0 && !result.cancelled) {
      send('[Orbit] 브라우저로 페이지를 열어 재생 중인 주소를 찾는 중…');
      let viaBrowser = { stream: null, title: '' };
      try {
        viaBrowser = await extractViaBrowser(url, { onStatus: send });
      } catch (e) {
        send(`[Orbit] 브라우저 추출 실패: ${e.message}`);
      }

      if (viaBrowser.stream) {
        send(`[Orbit] 발견${viaBrowser.viaNetwork ? ' (네트워크 감청)' : ''}: ${viaBrowser.stream.slice(0, 110)}`);
        const userTitle = (payload.title || '').trim();
        // A shell title here means the page never gave us real metadata. The
        // post ID still beats a CDN hash for a filename.
        if (isUselessTitle(viaBrowser.title)) {
          viaBrowser.title = urlIdSuffix(url).trim();
        }
        const titleForFile = userTitle || viaBrowser.title || '';
        if (!userTitle && viaBrowser.title) {
          send(`[Orbit] 제목 사용: ${viaBrowser.title}`);
        }
        result = await spawnYtdlp(event, { ...payload, title: titleForFile }, viaBrowser.stream, url);
      } else {
        // Every tier failed — now say why, as precisely as the page allows.
        const gatedSignals = [
          /"streams"\s*:\s*"\$undefined"/i,
          /restrictedContent|paywall|paid[_\-]?content|premium[_\-]?only/i,
          /로그인.{0,30}(필요|해야|이후|후에)|회원.{0,30}(가입|로그인|전용)|구독.{0,30}(필요|전용)|PRO.{0,30}(전용|회원)/i,
          /이\s*컨텐츠는\s*현재\s*이\s*코너에서만/i,
        ];
        const isGated = scrapedHtml && gatedSignals.some((rx) => rx.test(scrapedHtml));
        if (isGated) {
          send('[ERROR] 이 영상은 무료로 받을 수 없는 콘텐츠입니다 (로그인·구독·코너 제한). 사이트에서 직접 확인하세요.');
        } else {
          send('[ERROR] 이 페이지에서 영상을 찾지 못했습니다. 로그인이 필요하거나, 재생 방식이 지원되지 않는 영상일 수 있어요.');
        }
      }
    }
  }

  // YouTube 403 retry: high-res DASH URLs get throttled on copyrighted / radio
  // (RD…) videos. Retry once with the android progressive stream, which always
  // downloads (360p). Better a lower-res file than a hard failure.
  const got403 =
    !result.cancelled &&
    result.code !== 0 &&
    /HTTP Error 403|Forbidden/i.test(result.stderr) &&
    isYouTubeUrl(url);
  if (got403) {
    send('[Orbit] YouTube가 고화질을 차단했어요. 360p로 다시 시도합니다…');
    result = await spawnYtdlp(event, { ...payload, ytFallback: true });
  }

  // PowerPoint-compatibility safety net: if the download succeeded and the user
  // wants compat output (default), make sure the file is H.264/AAC. For ≤1080p
  // this is a no-op (already H.264); only AV1/VP9-only sources get transcoded.
  if (result.code === 0 && !result.cancelled && !payload.audioOnly && payload.compat) {
    await ensureCompatible(event, id, result.finalPath);
  }

  event.sender.send('download-complete', {
    id,
    code: result.code,
    cancelled: result.cancelled,
  });
});

ipcMain.handle('cancel-download', (_e, id) => {
  const child = activeDownloads.get(id);
  if (child) {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/f', '/t']);
      } else {
        child.kill('SIGTERM');
      }
    } catch (_) {
      try { child.kill('SIGTERM'); } catch (_) {}
    }
    activeDownloads.delete(id);
    return true;
  }
  return false;
});
