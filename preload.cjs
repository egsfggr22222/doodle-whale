// 预加载：只暴露最小接口，渲染进程不能碰 node。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('pet', {
  frame: (n) => ipcRenderer.send('frame', n),
  rlog: (msg) => ipcRenderer.send('rlog', msg),
  // 渲染进程就绪，请求屏幕尺寸
  ready: () => ipcRenderer.send('pet-ready'),
  // 每帧把宠物盒位置交给主进程，由它移窗口
  moveTo: (x, y) => ipcRenderer.send('move-to', x, y),
  // 切换鼠标穿透：true = 透明区穿透，false = 鲸鱼可点可拖
  setClickThrough: (through) => ipcRenderer.send('set-click-through', through),
  // 缩放：让主进程改窗口尺寸（窗口跟着鲸鱼一起变）
  setWindowSize: (w, h) => ipcRenderer.send('set-window-size', w, h),
  // 接收主进程回传的屏幕尺寸
  onScreen: (cb) => ipcRenderer.on('screen-size', (_e, w, h) => cb(w, h)),
  // 接收主进程轮询到的「光标在窗口内的坐标」
  onCursorLocal: (cb) => ipcRenderer.on('cursor-local', (_e, x, y) => cb(x, y)),
  // 演示模式：窗口整窗不出屏幕（命令行给了 --pet-stay 才为 true）
  stay: process.argv.includes('--pet-stay'),

  // ── 右键菜单 ──────────────────────────────────────────────────────────
  // 右键时把锚点（屏幕坐标）交给主进程，由它算菜单位置并开窗。
  // 菜单开在独立窗口里，所以位置由主进程按 _pane_rect 的规则算。
  openMenu: (screenX, screenY) => ipcRenderer.send('open-menu', screenX, screenY),
  // 把宠物状态（吸附开关、缩放比例）同步给主进程，菜单要用来渲染文案
  reportState: (state) => ipcRenderer.send('pet-state', state),
  // 菜单项被点了 → 主进程转发到这里
  onMenuCommand: (cb) => ipcRenderer.on('menu-command', (_e, id) => cb(id)),
  // 吸附开关变了
  onSnap: (cb) => ipcRenderer.on('pet-snap', (_e, on) => cb(on)),

  // ── 显示 / 隐藏（托盘、菜单共用） ──────────────────────────────────────
  // 动画演完之后才真正藏窗口，所以由渲染进程通知主进程 switch。
  setVisible: (visible) => ipcRenderer.send('pet-visible', visible),
  // 主进程要求演「隐藏 / 显示」动画（托盘点了一下）
  onToggleHidden: (cb) => ipcRenderer.on('pet-toggle-hidden', (_e, hide) => cb(hide)),
  // 主进程要求先演退出动画再关窗口（DSH 关闭 / 插件退出）
  onExitSpin: (cb) => ipcRenderer.on('pet-exit-spin', () => cb()),
  // 退出动画演完了，告诉主进程可以真退出了
  confirmExit: () => ipcRenderer.send('exit-spin-done'),
  // 主进程要求演「入场」动画（DSH 启动 / 插件启用时旋转放大出现）
  onEnterSpin: (cb) => ipcRenderer.on('pet-enter-spin', () => cb()),

  // ── 缩放持久化 ────────────────────────────────────────────────────────
  // 启动时读回来的大小（主进程从磁盘读，比 localStorage 可靠）
  getSavedZoom: () => ipcRenderer.invoke('get-saved-zoom'),
  // 关窗 / 改动时保存
  saveZoom: (zoom) => ipcRenderer.send('save-zoom', zoom),
})
