// LawSearch macOS 版 —— preload
//
// 在 contextIsolation 开启的情况下，安全地把「窗口控制」能力暴露给页面。
// 页面通过 window.__LAWSEARCH_DESKTOP__ 判断自己运行在桌面应用里
// （app.js 用这个标记给 body 加 .electron 类，去掉窗口嵌套的 inset）。
//
// 注意：这里只暴露最小必要能力，不给页面任何 Node 权限。

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__LAWSEARCH_DESKTOP__', {
  isDesktop: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
});

contextBridge.exposeInMainWorld('__LAWSEARCH_WIN__', {
  close: () => ipcRenderer.invoke('win:close'),
  minimize: () => ipcRenderer.invoke('win:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('win:maximize'),
});
