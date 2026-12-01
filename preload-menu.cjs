// 菜单窗的预加载：只暴露菜单需要的几个接口。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('menu', {
  // 内容脚本就绪，请求当前状态（吸附开关 / 缩放比例）
  ready: () => ipcRenderer.send('menu-ready'),
  // 状态回传
  onState: (cb) => ipcRenderer.on('menu-state', (_e, state) => cb(state)),
  // 点了某一项 → 交给主进程执行
  action: (id) => ipcRenderer.send('menu-action', id),
  // 点空白处关掉
  dismiss: () => ipcRenderer.send('menu-dismiss'),
})
