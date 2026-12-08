// LawSearch macOS 版 —— Electron 主进程
//
// 职责：
//   1. 起一个无边框、真圆角的独立窗口（没有浏览器地址栏/边框）
//   2. 自动拉起 web.mjs（8898 端口），等它就绪后再加载页面
//   3. 把窗口控制能力（关闭/最小化/最大化）通过 preload 暴露给页面
//
// 设计说明：
//   - 端口固定 8898：避开原版 8787 和 macOS 浏览器版 8899
//   - frame:false 自己去画交通灯（页面已有），transparent:true 让 CSS 圆角真正生效
//   - 应用退出时一并杀掉自己拉起的 web.mjs 子进程，避免端口泄漏

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const path = require('node:path');
const http = require('node:http');
const fs = require('node:fs');

const PORT = 8898;
const APP_DIR = __dirname;
// 便携化：数据目录就是应用自身目录（内含 laws/ 与 .rag-store/），
// 打包后整个 exe 文件夹自包含，不再依赖开发机上的绝对路径。
// 若需要外接本机 Ollama 模型库，可用环境变量 LAWB_EXTERNAL_DATA 覆盖。
const DATA_DIR = process.env.LAWB_EXTERNAL_DATA || APP_DIR;

// ---- Ollama：自动使用系统已安装的 Ollama（不随 exe 打包 exe/模型）----
// 查找顺序：环境变量 → PATH → 标准安装位置 → 常见工作区便携目录。
// ollama.exe 必须与 lib/ollama/ 同级才"完整"（否则加载模型时报 llama-server not found）。
function whichSync(cmd) {
  const pathext = (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';');
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of pathext) {
      const p = path.join(dir.replace(/^"|"$/g, ''), cmd + ext);
      try { if (fs.existsSync(p)) return p; } catch {}
    }
  }
  return null;
}

function isCompleteOllama(exe) {
  if (!exe || !fs.existsSync(exe)) return false;
  const lib = path.join(path.dirname(exe), 'lib', 'ollama');
  try {
    return fs.existsSync(path.join(lib, 'llama-server.exe')) ||
           fs.readdirSync(lib).some((f) => /^ggml-base.*\.dll$/i.test(f));
  } catch { return false; }
}

function findOllamaBin() {
  const home = process.env.USERPROFILE || '';
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const candidates = [
    process.env.LAWB_OLLAMA_BIN,
    whichSync('ollama'),
    path.join(local, 'Programs', 'Ollama', 'ollama.exe'),
    path.join(home, 'AppData', 'Local', 'Programs', 'Ollama', 'ollama.exe'),
    'C:\\Program Files\\Ollama\\ollama.exe',
    // 本机常见的完整便携安装（作为兜底；换新机器找不到也无妨）
  ].filter(Boolean);
  // 优先返回"完整"安装；若都不完整，返回第一个存在的（让用户看到明确报错）
  let firstFound = null;
  for (const c of candidates) {
    if (!fs.existsSync(c)) continue;
    if (!firstFound) firstFound = c;
    if (isCompleteOllama(c)) return c;
  }
  return firstFound;
}

// 模型库：只定位系统里已有的，不打包。null = 用 ollama 默认 ~/.ollama/models
function findModelsDir() {
  const home = process.env.USERPROFILE || '';
  const candidates = [
    process.env.LAWB_OLLAMA_MODELS,
    process.env.OLLAMA_MODELS,
    path.join(DATA_DIR, 'ollama-models'),
    path.join(home, '.ollama', 'models'),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.existsSync(path.join(c, 'blobs')) || fs.existsSync(path.join(c, 'manifests'))) return c;
    } catch {}
  }
  return null;
}
const OLLAMA_MODELS = findModelsDir();

let mainWindow = null;
let serverProc = null;
let ollamaProc = null;

/* ---------------- 自动拉起 Ollama ---------------- */

function isOllamaUp() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: 11434, path: '/api/tags', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureOllama() {
  if (await isOllamaUp()) { console.log('[ollama] 本机服务已在运行'); return; }
  const exe = findOllamaBin();
  if (!exe) {
    console.log('[ollama] 未找到系统 Ollama。请运行安装脚本「一键安装Ollama.bat」，或从 https://ollama.com 安装。');
    return;
  }
  if (!isCompleteOllama(exe)) {
    console.log('[ollama] 找到的 Ollama 不完整（缺少 lib/ollama 运行库）:', exe);
    console.log('[ollama] 请运行「一键安装Ollama.bat」修复，或改用官方完整安装。');
    return;
  }
  const env = { ...process.env };
  if (OLLAMA_MODELS) env.OLLAMA_MODELS = OLLAMA_MODELS;
  else delete env.OLLAMA_MODELS;
  console.log('[ollama] 使用系统 Ollama:', exe);
  console.log('[ollama] 模型库:', OLLAMA_MODELS || '(默认 ~/.ollama/models)');
  try {
    ollamaProc = spawn(exe, ['serve'], {
      cwd: path.dirname(exe), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    ollamaProc.stdout.on('data', (d) => process.stdout.write('[ollama] ' + d));
    ollamaProc.stderr.on('data', (d) => process.stderr.write('[ollama:err] ' + d));
  } catch (e) {
    console.error('[ollama] 启动失败:', e.message);
    return;
  }
  // 轮询等待就绪（最多 20s），失败也不阻塞主程序
  const started = Date.now();
  while (Date.now() - started < 20000) {
    if (await isOllamaUp()) { console.log('[ollama] 服务就绪'); return; }
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log('[ollama] 等待就绪超时，页面稍后可重新加载模型');
}

/* ---------------- 启动 web.mjs ---------------- */

function startServer() {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      // 关键：Electron 里 process.execPath 是 electron.exe，
      // 必须加这个变量才能把它当普通 node 用来跑 web.mjs
      ELECTRON_RUN_AS_NODE: '1',
      WEB_PORT: String(PORT),
      LAWB_ROOT: APP_DIR,
      LAWB_DATA: DATA_DIR,
      OLLAMA_MODELS,
    };

    serverProc = spawn(process.execPath, [path.join(APP_DIR, 'web.mjs')], {
      cwd: APP_DIR,
      env,
      // Electron 里 process.execPath 是 electron.exe，需要 ELECTRON_RUN_AS_NODE 让它当 node 用
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    serverProc.stdout.on('data', (d) => process.stdout.write('[web] ' + d));
    serverProc.stderr.on('data', (d) => process.stderr.write('[web:err] ' + d));

    serverProc.on('error', reject);

    // 轮询直到 /api/laws 返回 200
    const started = Date.now();
    const tick = () => {
      if (Date.now() - started > 60000) {
        reject(new Error('web.mjs 启动超时（60s）'));
        return;
      }
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/laws', timeout: 2000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) resolve();
        else setTimeout(tick, 300);
      });
      req.on('error', () => setTimeout(tick, 300));
      req.on('timeout', () => { req.destroy(); setTimeout(tick, 300); });
    };
    tick();
  });
}

/* ---------------- 创建窗口 ---------------- */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    frame: false,                 // 无边框：自己画标题栏和窗口按钮
    // 注意：Windows 上不要用 transparent:true
    //   1) 直角窗口是 Windows 常态（资源管理器/Edge/VS Code 都是）
    //   2) transparent 窗口在 Windows 有色边、性能损耗和兼容坑
    // 所以这里用不透明背景 + 内容直角，与原生窗口对齐。
    backgroundColor: '#ffffff',
    hasShadow: true,
    titleBarStyle: 'hidden',
    webPreferences: {
      preload: path.join(APP_DIR, 'preload.js'),
      nodeIntegration: false,     // 安全：页面不能直接调用 Node
      contextIsolation: true,
      sandbox: false,
    },
    show: false,                  // 先隐藏，等 did-finish-load 再显示，避免白屏闪
  });

  mainWindow.loadURL(`http://127.0.0.1:${PORT}`);

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // 外部链接用系统浏览器打开，不要在应用窗口里跳走
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => { mainWindow = null; });

  // 开发调试时按 F12 打开 DevTools
  mainWindow.webContents.on('before-input-event', (e, input) => {
    if (input.key === 'F12' && input.type === 'keyDown') {
      mainWindow.webContents.toggleDevTools();
    }
  });
}

/* ---------------- 窗口控制 IPC ---------------- */

ipcMain.handle('win:close', () => {
  console.log('[win] close');
  mainWindow?.close();
  return true;
});

ipcMain.handle('win:minimize', () => {
  console.log('[win] minimize');
  mainWindow?.minimize();
  return true;
});

ipcMain.handle('win:maximize', () => {
  if (!mainWindow) return false;
  const wasMax = mainWindow.isMaximized();
  if (wasMax) mainWindow.unmaximize();
  else mainWindow.maximize();
  console.log('[win] maximize ->', !wasMax);
  return !wasMax;
});

/* ---------------- 生命周期 ---------------- */

app.whenReady().then(async () => {
  // 先确保 Ollama 可用（非阻塞主窗口：内部已做超时与失败兜底）
  try { await ensureOllama(); } catch (e) { console.error('[ollama] init error:', e.message); }
  try {
    await startServer();
  } catch (err) {
    console.error('web.mjs 启动失败：', err.message);
    // 仍然开窗口，页面会显示连接错误，比直接不启动更容易排查
  }
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

function killChildren() {
  if (serverProc) {
    try { serverProc.kill(); } catch {}
    serverProc = null;
  }
  // 只关闭 ourselves 拉起的 Ollama；若用户原本已有服务则 ollamaProc 为空
  if (ollamaProc) {
    try { ollamaProc.kill(); } catch {}
    ollamaProc = null;
  }
}

app.on('window-all-closed', () => {
  killChildren();
  app.quit();
});

app.on('before-quit', () => {
  killChildren();
});
