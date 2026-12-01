/**
 * 右键菜单内容 —— 照搬插件 ball/deskpet.py 的 MENU_EXTRA_JS。
 *
 * 原版是往 React 打包页面里注入按钮；这里没有 React，菜单本来就是
 * 自己画的，所以直接按同一份清单渲染，行为和标签保持一致。
 *
 * 清单（顺序即显示顺序）：
 *   开始绘制 / 唤起 agent / 一键清除   ← 桌面球特有的三项
 *   拍拍 / 绕一圈                      ← 手动触发的两个动画
 *   操控转移                            ← 拉起独立的 C# 覆盖层（modules/）
 *   ─────
 *   开启·关闭角落吸附 / 回到角落 / 隐藏
 *
 * ⚠ 加项必须同步改主进程的 MENU_H（main.cjs），否则新项画在窗口外点不中。
 *   每项 31.6px；当前 10 项 + 1 分隔线 → 339。
 *
 * ⚠ 没有「调整大小…」这一项：滚轮已经能无级调大小了，再给一个面板是重复。
 *   原版留它是因为 pywebview 那边改窗口尺寸要走「销毁重建」，滚轮不好做；
 *   Electron 这边窗口尺寸固定、只改相机，滚轮直接就是最顺手的入口。
 *
 * 插件里被隐藏的那三项（聊天 / 记得什么 / 命名）这里也没有：
 * 它们要 DSH 的会话与凭证，桌面球拿不到。
 */

const ITEMS = [
  { id: 'ink', label: '开始绘制' },
  { id: 'call', label: '唤起 agent' },
  { id: 'clear', label: '一键清除' },
  { id: 'dizzy', label: '拍拍' },
  { id: 'loop', label: '绕一圈' },
  { id: 'transfer', label: '操控转移' },
  { sep: true },
  { id: 'snap', label: '开启角落吸附' },
  { id: 'corner', label: '回到角落' },
  { id: 'hide', label: '隐藏（点托盘图标恢复）' },
]

const menu = document.querySelector('.menu')

function render(state) {
  menu.innerHTML = ''

  for (const item of ITEMS) {
    if (item.sep) {
      const sep = document.createElement('div')
      sep.className = 'sep'
      menu.appendChild(sep)
      continue
    }

    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'menuItem'
    b.dataset.action = item.id

    // 角落吸附是开关项，标签跟着当前状态变（原版也是这么做的）
    if (item.id === 'snap') {
      b.textContent = state?.snapToCorner ? '关闭角落吸附' : '开启角落吸附'
    } else {
      b.textContent = item.label
    }

    menu.appendChild(b)
  }
}

// ⚠ 用事件委托挂在容器上，不要逐个按钮绑 addEventListener。
//
//   原因：每次收到 menu-state 都会 render() 一次，innerHTML 一清，
//   旧按钮全没了。如果点击发生时刚好赶上一轮 render（窗口刚显示时会
//   连发两次 menu-state），按下和抬起就落在**两个不同**的按钮上，
//   按钮自己的 click 永远不会触发 —— 实测就是「点了没反应、菜单不关」，
//   探针看到 down 落在新按钮、up 落在另一个身份上。
//
//   挂在容器上就没有这个问题：容器本身不随 render 重建。
menu.addEventListener('click', (e) => {
  const b = e.target.closest('[data-action]')
  if (!b) return
  e.stopPropagation()
  // 先让主进程关窗，再执行动作 —— 顺序在主进程那边保证
  window.menu?.action(b.dataset.action)
})

// 点菜单卡片内部的空白（不是任何按钮）不关 —— 那是菜单自己的留白。
// 点外面由主进程的全局光标轮询负责（窗口收不到 blur，见主进程注释）。
//
// ⚠ 不要用坐标算「在不在卡片内」：卡片 border-radius 10px、还有 1px 边框，
//   getBoundingClientRect 给的是外接矩形，点圆角外侧那种位置会判成「内部」，
//   而主进程按窗口矩形判也是内部 —— 两边都放行，但渲染这边又收到一次
//   dismiss，结果菜单被误关（实测）。
//
//   改成**根本不在这里判**：菜单窗铺满整个卡片，点到卡片里必然能命中
//   .menu 或它的子元素；点到窗口外的部分根本不会进这个页面（主进程拦掉了）。
//   所以这里只处理「明确的空白」：target 是 body/html 才算点了外面。
menu.addEventListener('mousedown', (e) => {
  const t = e.target
  if (t === document.body || t === document.documentElement) {
    window.menu?.dismiss()
  }
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.menu?.dismiss()
})

// 主进程告诉我当前状态（吸附开关、缩放比例）再渲染。
//
// ⚠ 只在状态**真的变了**才重建 DOM。窗口刚显示时主进程会连发两次
//   menu-state（openMenu 一次、页面 ready 一次），每次都重建的话，
//   用户按下和抬起可能落在两代按钮上，button 自己的 click 就永远不触发
//   —— 表现为「点了没反应、菜单也不关」。
let lastKey = null

window.menu?.onState((state) => {
  const key = JSON.stringify(state ?? {})
  if (key === lastKey) return
  lastKey = key
  render(state)
})

window.menu?.ready()
