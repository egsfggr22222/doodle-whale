/**
 * dsh-doodle-ufish — browser half: the settings panel.
 *
 * 一个面板取代原来两个（钛合金鱼眼 / 神笔鲸良）。用户看到的是「DSH 涂鸦肥鱼」。
 *
 * 三个标签页，功能与原插件一一对应，不做删减：
 *   history  历史  —— 已归档的标注结果（截图的「最近画面」不再展示）
 *   eye      截图  —— 真实屏幕尺寸、三种截图、可见窗口列表
 *   board    画板  —— 窗口开关、统计、拿铅笔/放铅笔、一键清除、重启窗口
 *
 * WARNING: the module id below MUST match this package's package.json name.
 *
 * 这里曾经写的是 `dsh-doodle-fat-fish`，而包名是 `dsh-doodle-ufish`。
 * 桌面上另一个包（Desktop\涂鸦肥鱼）的包名恰好就是 `dsh-doodle-fat-fish`，
 * 于是两个包的 client 声明了同一个模块 id —— 结果只有一份能注册进槽位，
 * 谁赢谁说了算，而输的那一份的修复等于没写。用户看到的现象就是
 * 「改了代码但行为一点没变」。
 */
window.__ModuleLoader__.load({
  id: 'doodle-whale',
  factory(require) {
    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const NS = 'settings.dshDoodleFatFish'
    const ROUTE_EYE = '/api/titanium-fisheye'
    const ROUTE_BOARD = '/api/whale-pencil'
    const ROUTE_HISTORY = '/api/dsh-companion'
    const POLL_MS = 4000
    /** How often the open conversation re-claims itself to the Host. */
    const FOCUS_REPORT_MS = 3000

    const DICT = {
      zh: {
        'meta.title': '涂鸦肥鱼',
        'meta.description': '看图、标注、画板三合一。图片不进桌面，只看你要的结果。',
        nav: '涂鸦肥鱼',
        'page.title': '涂鸦肥鱼',
        'page.description': '涂鸦互动，接管键鼠，\'绘制\'图片',
        'tab.history': '历史',
        'tab.eye': '截图',
        'tab.board': '画板',
        'tab.deps': '预配置',

        'deps.title': '插件预配置',
        'deps.hint': '一次配齐所有运行前提：下载 Python 环境（画板、截图、标注用）、编译操控转移覆盖层、安装鼠标驱动。只需要做一次。',
        'deps.ready': '已就绪，可以直接使用。',
        'deps.missing': '还缺：',
        'deps.download': '插件预配置',
        'deps.resume': '继续预配置',
        'deps.pause': '暂停',
        'deps.reset': '重新开始',
        'deps.done': '预配置完成。',
        'deps.paused': '已暂停。继续时会从上次停下的那步接着做，已完成的不会重做。',
        'deps.failed': '预配置失败',
        'deps.step': '当前步骤',
        'deps.progress': '进度',
        'deps.idle': '尚未开始。',
        'deps.running': '正在预配置…',
        'deps.needRestart': '装好了鼠标驱动，需要重启电脑才能生效。',
        'deps.needDeps': '需要先完成预配置',
        'deps.needDepsHint': '画板、截图、标注依赖 Python 环境，操控转移依赖编译和鼠标驱动。请到「预配置」页点「插件预配置」，装完按提示重启。',
        'deps.rebootTitle': '需要重启',
        'deps.rebootBody': '预配置已完成（含鼠标驱动安装）。请重启电脑，驱动才会生效；重启后操控转移即可正常使用。',
        'deps.rebootOk': '知道了',
        'deps.driverWarn': '鼠标驱动未能确认安装（可能取消了管理员授权）。如需使用操控转移，请手动运行 driver\\install-driver.bat（管理员）。',

        'history.title': '已归档的标注结果',
        'history.empty': '还没有结果。让 agent 标完一张图，它会出现在这里。',
        'history.clear': '清空历史',
        'history.count': '条结果',
        'history.hint': '只保留标注完成的图。截图和中间产物不会出现在这里。',

        'eye.title': '截图引擎',
        'eye.screen': '真实屏幕',
        'eye.screenHint': '由 Windows API 读出，与截图尺寸一致，永远是物理像素。',
        'eye.targets': '三种截图',
        'eye.target.screen': '全屏',
        'eye.target.screenHint': '人眼所见：被窗口挡住的就看不见。',
        'eye.target.desktop': '桌面',
        'eye.target.desktopHint': '壁纸和图标，被窗口盖住也能拍到。',
        'eye.target.window': '单窗口',
        'eye.target.windowHint': '目标窗口自己绘制内容，被遮挡也能拿到完整画面。',
        'eye.refresh': '刷新',
        'eye.windows': '可见窗口',
        'eye.windowsEmpty': '没有读到窗口列表。',

        'board.section.board': '画板',
        'board.window.title': '桌面窗口',
        'board.window.hint': '铺满桌面的透明画布。托盘里有「拿铅笔」；左键画红、右键擦、滚轮调粗细、ESC 退出。',
        'board.status.running': '运行中',
        'board.status.starting': '启动中',
        'board.status.stopped': '未启动',
        'board.status.error': '出错',
        'board.section.stats': '统计',
        'board.stats.agent': 'agent 图层',
        'board.stats.agentHint': '当前画布上 agent 画了多少个图元。',
        'board.stats.user': '用户笔画',
        'board.stats.userHint': '当前画布上用户画了多少笔。',
        'board.section.actions': '操作',
        'board.action.pencil': '拿铅笔',
        'board.action.pencilHint': '等于点托盘里的「拿铅笔」：关闭穿透、鼠标变铅笔。ESC 或「放铅笔」退出。',
        'board.action.pencilOn': '拿起铅笔',
        'board.action.pencilOff': '放下铅笔',
        'board.action.clear': '一键清除',
        'board.action.clearHint': '清掉画布上的所有内容：agent 的和你的。托盘菜单里也有这一项。',
        'board.action.restart': '重启桌面窗口',
        'board.action.restartHint': '窗口卡住或托盘图标不见了时用这个。',
        'board.tray.note': '托盘菜单：拿铅笔 / 一键清除 / 退出作画 / 退出',

        'common.loading': '读取中…',
        'common.error': '出错了',
        'common.retry': '重试',
      },
      en: {
        'meta.title': 'Doodle Fat Fish',
        'meta.description': 'Look, mark, and draw in one place. Pictures never touch your Desktop.',
        nav: 'Doodle Fat Fish',
        'page.title': 'Doodle Fat Fish',
        'page.description': 'Doodle together, take over keyboard and mouse, and "draw" pictures.',
        'tab.history': 'History',
        'tab.eye': 'Capture',
        'tab.board': 'Board',
        'tab.deps': 'Setup',

        'deps.title': 'Plugin setup',
        'deps.hint': 'Set up everything at once: download the Python environment (board, capture, marking), compile the control-transfer overlay, and install the mouse driver. One time only.',
        'deps.ready': 'Ready to use.',
        'deps.missing': 'Missing: ',
        'deps.download': 'Set up plugin',
        'deps.resume': 'Resume setup',
        'deps.pause': 'Pause',
        'deps.reset': 'Start over',
        'deps.done': 'Setup complete.',
        'deps.paused': 'Paused. Resuming continues from the step it stopped on; finished steps are not repeated.',
        'deps.failed': 'Setup failed',
        'deps.step': 'Current step',
        'deps.progress': 'Progress',
        'deps.idle': 'Not started yet.',
        'deps.running': 'Setting up…',
        'deps.needRestart': 'The mouse driver is installed — restart your computer for it to take effect.',
        'deps.needDeps': 'Setup required',
        'deps.needDepsHint': 'The board, capture and marking need Python; control transfer needs compiling and a mouse driver. Open the Setup tab and press Set up plugin, then restart as prompted.',
        'deps.rebootTitle': 'Restart required',
        'deps.rebootBody': 'Setup is complete (including the mouse driver). Restart your computer for the driver to take effect; control transfer will then work normally.',
        'deps.rebootOk': 'Got it',
        'deps.driverWarn': 'The mouse driver could not be confirmed installed (possibly a cancelled admin prompt). To use control transfer, run driver\\install-driver.bat as administrator.',

        'history.title': 'Archived annotations',
        'history.empty': 'Nothing yet. Ask the agent to mark a picture and it lands here.',
        'history.clear': 'Clear history',
        'history.count': 'result(s)',
        'history.hint': 'Only finished annotations. Screenshots and working copies never appear here.',

        'eye.title': 'Capture engine',
        'eye.screen': 'Real screen',
        'eye.screenHint': 'Read from the Windows API, always physical pixels.',
        'eye.targets': 'Three targets',
        'eye.target.screen': 'Screen',
        'eye.target.screenHint': 'What a person sees: covered windows stay hidden.',
        'eye.target.desktop': 'Desktop',
        'eye.target.desktopHint': 'Wallpaper and icons, even under windows.',
        'eye.target.window': 'Window',
        'eye.target.windowHint': 'The window paints itself, so coverage does not matter.',
        'eye.refresh': 'Refresh',
        'eye.windows': 'Visible windows',
        'eye.windowsEmpty': 'No window list was returned.',

        'board.section.board': 'Board',
        'board.window.title': 'Desktop window',
        'board.window.hint': 'A transparent canvas over the Desktop. The tray holds Take the pencil: left draws red, right erases, wheel sets thickness, ESC leaves.',
        'board.status.running': 'Running',
        'board.status.starting': 'Starting',
        'board.status.stopped': 'Stopped',
        'board.status.error': 'Error',
        'board.section.stats': 'Statistics',
        'board.stats.agent': 'Agent layers',
        'board.stats.agentHint': 'How many primitives the agent has on the canvas.',
        'board.stats.user': 'User strokes',
        'board.stats.userHint': 'How many strokes the user has drawn.',
        'board.section.actions': 'Actions',
        'board.action.pencil': 'Take the pencil',
        'board.action.pencilHint': 'Same as the tray entry: turns off click-through and turns the pointer into a pencil.',
        'board.action.pencilOn': 'Take the pencil',
        'board.action.pencilOff': 'Drop the pencil',
        'board.action.clear': 'Clear everything',
        'board.action.clearHint': 'Removes every mark, yours and the agent\'s. Also in the tray menu.',
        'board.action.restart': 'Restart the window',
        'board.action.restartHint': 'Use this when the window is stuck or the tray icon vanished.',
        'board.tray.note': 'Tray menu: take the pencil / clear everything / stop drawing / quit',

        'common.loading': 'Loading…',
        'common.error': 'Something went wrong',
        'common.retry': 'Retry',
      },
    }

    let boundT = (key) => key

    const CSS = `
.dc_page{display:flex;flex-direction:column;gap:16px;font-size:14px}
.dc_head{display:flex;flex-direction:column;gap:4px}
.dc_title{font-size:16px;font-weight:600}
.dc_desc{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dc_tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.dc_tab{padding:8px 14px;font-size:13px;cursor:pointer;border:none;background:none;color:var(--dsw-alias-label-secondary);border-bottom:2px solid transparent}
.dc_tab[data-active="true"]{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.dc_section{padding:18px 0 6px;font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-tertiary)}
.dc_row{display:flex;align-items:center;gap:24px;padding:12px 0;border-top:1px solid var(--dsw-alias-border-l1)}
.dc_rowText{flex:1;min-width:0}
.dc_rowTitle{font-size:14px;font-weight:500;line-height:22px}
.dc_rowHint{margin-top:2px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.dc_controls{display:flex;align-items:center;gap:10px;flex:none}
.dc_btn{padding:5px 12px;font-size:12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-l2);color:var(--dsw-alias-label-primary);cursor:pointer}
.dc_btn:hover{background:var(--dsw-alias-bg-l3)}
.dc_btn[disabled]{opacity:.5;cursor:default}
.dc_btn_danger{color:var(--dsw-alias-state-error-primary)}
.dc_status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dc_status_error{color:var(--dsw-alias-state-error-primary)}
.dc_count{font-size:13px;line-height:18px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;min-width:32px;text-align:right}
/* Switch 直接用原神笔鲸良的实现：外层 button 透明，内层 i 画轨道。
   直接把 ::after 挂在 button 上会被按钮底色盖住，显示成一个纯白色圆。 */
.dc_switch{display:inline-flex;align-items:center;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent;background:0 0;border:0;padding:0;flex:none}
.dc_switch i{width:36px;height:20px;border-radius:999px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);box-shadow:inset 0 1px 3px rgb(0 0 0 / 8%);position:relative;transition:background .2s ease,border-color .2s ease;flex:none;display:block}
.dc_switch i::after{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--dsw-alias-label-secondary);box-shadow:0 1px 3px rgb(0 0 0 / 22%);transition:transform .26s cubic-bezier(.34,1.3,.64,1),background .2s ease}
.dc_switch[aria-checked="true"] i{background:var(--dsw-alias-state-business-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 85%,#000)}
.dc_switch[aria-checked="true"] i::after{transform:translateX(16px);background:#fff}
.dc_switch:disabled{opacity:.5;cursor:default}
.dc_list{display:flex;flex-direction:column;gap:8px}
.dc_item{display:flex;gap:12px;align-items:center;padding:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-l1);cursor:pointer;user-select:none}
.dc_item:hover{background:var(--dsw-alias-bg-l2);border-color:var(--dsw-alias-border-l2)}
.dc_item_open{border-color:var(--dsw-alias-brand-primary)}
.dc_expand{font-size:11px;color:var(--dsw-alias-brand-primary);flex:none}
.dc_preview{margin:8px 0;padding:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-l1);text-align:center}
.dc_previewImg{display:block;max-width:100%;height:auto;border-radius:4px;margin:0 auto;cursor:zoom-in}
.dc_previewImg_full{max-width:none;cursor:zoom-out}
.dc_overlay{position:fixed;inset:0;background:rgb(0 0 0 / 72%);display:flex;align-items:center;justify-content:center;z-index:9999;cursor:zoom-out;padding:24px}
.dc_overlayImg{max-width:96vw;max-height:92vh;border-radius:6px;box-shadow:0 12px 48px rgb(0 0 0 / 50%)}
.dc_menu{position:fixed;z-index:10000;min-width:132px;padding:4px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 8px 24px rgb(0 0 0 / 32%)}
.dc_menuItem{display:block;width:100%;padding:7px 10px;font-size:12px;text-align:left;border:0;border-radius:5px;background:none;color:var(--dsw-alias-label-primary);cursor:pointer}
.dc_menuItem:hover{background:var(--dsw-alias-bg-l3)}
.dc_menuItem_danger{color:var(--dsw-alias-state-error-primary)}
.dc_thumb{width:96px;height:54px;object-fit:cover;border-radius:4px;background:var(--dsw-alias-bg-l3);flex-shrink:0}
.dc_itemText{display:flex;flex-direction:column;gap:2px;min-width:0}
.dc_itemName{font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dc_itemMeta{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dc_empty{padding:24px;text-align:center;font-size:13px;color:var(--dsw-alias-label-tertiary);border:1px dashed var(--dsw-alias-border-l1);border-radius:8px}
.dc_err{color:var(--dsw-alias-state-error-primary);font-size:12px}
.dc_foot{display:flex;justify-content:space-between;align-items:center;padding-top:12px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.dc_tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;background:var(--dsw-alias-bg-l3)}
.dc_win{font-size:12px;padding:6px 0;border-top:1px solid var(--dsw-alias-border-l1);display:flex;justify-content:space-between;gap:12px}
.dc_winName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dc_winMeta{color:var(--dsw-alias-label-tertiary);flex:none;font-variant-numeric:tabular-nums}
`

    let styleEl = null

    /** 每轮从哪儿读到了 sessionId，只用于排查。 */
    let lastScopeSource = ''

    /**
     * 读「当前这个 session 槽位属于哪个会话」。
     *
     * ⚠ 这是全插件最关键的一段，写清楚为什么是它，免得又被改回 props / DOM：
     *
     *   1) 从 props 读 —— 不行。DSH 0.2.2-rc.3 的 ConversationSessionHeader
     *      渲染子槽位时是 `renderSlot('conversation.session.header.utilities', {})`，
     *      空对象。`inject` 返回的 sessionId 只到它自己手上，不会往下传。
     *      涂鸦肥鱼当年能读到，是因为更早的版本传了；现在断了。
     *      表现：一次 claim 都没发出去过，summon-trace 里 claim 恒为空。
     *
     *   2) 读 session scope 绑定 —— 这是官方自己的机制：
     *      dsh-client-ui-session 的 BUILTIN_SOURCE 声明了 `props: ['sessionId']`；
     *      渲染层（dsh-client-ui-renderer）给每个带 scope 的槽位包一层
     *          <ScopeBindingContext.Provider value={binding}>
     *      只要组件在 session scope 的槽位里渲染，就能拿到那个 binding，
     *      binding.sessionId 就是当前会话。
     *
     *      它不经过任何中间组件的 props 传递（不会被 renderSlot 的空对象弄丢），
     *      也不依赖 DOM 结构。只要 DSH 还支持带 scope 的槽位，这条就成立。
     *
     *   3) DOM 兜底 —— `[data-conversation-session]` 是官方写在会话根节点上的，
     *      上面两条都失效时才用。它是后备，不是主路。
     *
     * 读不到时返回 ''，调用方就不上报 —— 绝不拿「上一个对话」冒充。
     */

    /**
     * 从 React Context 里取 session scope 的绑定。
     *
     * 不 require 渲染层的内部模块，也不依赖任何私有导出：React 把每个
     * Context 的当前值挂在「正在渲染的组件的 fiber 祖先链」上，
     * 只要沿着 `_currentValue` 找任意一个带 sessionId 的值即可。
     *
     * 找不到就返回 ''。三条路都失败时，调用方什么都不发。
     */
    function sessionIdFromFiber(node) {
      try {
        // React 18/19：元素实例上有 _reactInternals 或 __reactFiber$ 之类的键。
        let fiber = null
        for (const key of Object.keys(node)) {
          if (key.startsWith('__reactFiber$') || key === '_reactInternals') {
            fiber = node[key]
            break
          }
        }
        let depth = 0
        while (fiber !== null && depth < 60) {
          const deps = fiber.dependencies?.firstContext
          let dep = deps
          while (dep !== null && dep !== undefined) {
            // Context 的当前值就在 dep.memoizedValue / context._currentValue 上
            const value = dep.memoizedValue ?? dep.context?._currentValue
            if (value !== null && typeof value === 'object'
              && typeof value.sessionId === 'string' && value.sessionId !== '') {
              lastScopeSource = 'fiber-context'
              return value.sessionId
            }
            dep = dep.next
          }
          fiber = fiber.return
          depth += 1
        }
      } catch { /* 读不到就往下走 */ }
      return ''
    }

    /** DOM 兜底：会话根节点上官方写的 data-conversation-session。 */
    function sessionIdFromDom(node) {
      try {
        const holder = node?.closest?.('[data-conversation-session]')
        const id = holder?.getAttribute('data-conversation-session') ?? ''
        if (id !== '') lastScopeSource = 'dom'
        return id
      } catch {
        return ''
      }
    }

    /**
     * Tells the Host which conversation the user is looking at.
     *
     * Registered into a session-scoped slot, so it is mounted exactly while that
     * conversation is on screen. The summon follows the user's attention, and
     * "the newest session file" is a guess that goes wrong the moment a second
     * chat exists.
     *
     * It renders nothing -- the slot only exists to hand over the id.
     */
    function SessionFocus(props) {
      const hostRef = useRef(null)
      const [sessionId, setSessionId] = useState('')

      // 挂载后解析一次，并在 DOM 变化时重解析（切对话 = 属性变）。
      useEffect(() => {
        let alive = true
        const resolve = () => {
          if (!alive) return
          // 1) props（老版本 DSH 会传；现在不该有，但留着不亏）
          const fromProps = typeof props?.sessionId === 'string' && props.sessionId !== ''
            ? props.sessionId
            : ''
          if (fromProps !== '') {
            lastScopeSource = 'props'
            setSessionId(fromProps)
            return
          }
          // 2) React Context（官方 scope 绑定）
          const node = hostRef.current
          const fromContext = node === null ? '' : sessionIdFromFiber(node)
          if (fromContext !== '') {
            setSessionId(fromContext)
            return
          }
          // 3) DOM 兜底
          const fromDom = node === null ? '' : sessionIdFromDom(node)
          setSessionId(fromDom)
        }
        resolve()
        const timer = setInterval(resolve, FOCUS_REPORT_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [props?.sessionId])

      // 上报（每 3 秒心跳，id 变了立刻报）。
      useEffect(() => {
        if (sessionId === '') return undefined
        let alive = true
        const report = () => {
          if (!alive) return
          void request(ROUTE_BOARD, '/active-session', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, source: lastScopeSource }),
            timeout: 5000,
          }).catch(() => {})
        }
        report()
        const timer = setInterval(report, FOCUS_REPORT_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [sessionId])

      // 渲染一个不可见锚点，用来拿到真实 DOM 节点（React Context 和 DOM
      // 两条后备路都需要它）。它不占位、不可见、不响应鼠标。
      return h('span', {
        ref: hostRef,
        'aria-hidden': 'true',
        style: {
          position: 'absolute',
          width: 0,
          height: 0,
          overflow: 'hidden',
          pointerEvents: 'none',
        },
      })
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    async function request(base, path, options) {
      const { timeout = 15000, ...rest } = options ?? {}
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeout)
      try {
        const response = await fetch(`${base}${path}`, {
          redirect: 'error',
          ...rest,
          signal: controller.signal,
        })
        const text = await response.text()
        // ⚠ 不能直接 JSON.parse。路由没注册时 webServer 回的是**纯文本**
        //   "not found"，直接解析会抛「Unexpected token 'o', "not found" is
        //   not valid JSON」—— 用户看到的是一句前端内部错误，完全看不出
        //   真正原因是「这条路没人管」。
        let payload
        try {
          payload = text === '' ? {} : JSON.parse(text)
        } catch {
          throw new Error(
            response.ok
              ? `响应不是 JSON：${text.slice(0, 80)}`
              : `${base}${path} 没有响应（HTTP ${response.status}）—— 这条路由可能没注册`,
          )
        }
        if (!response.ok) throw new Error(String(payload?.error ?? `HTTP ${response.status}`))
        return payload
      } finally {
        clearTimeout(timer)
      }
    }

    function Row(props) {
      return h('div', { className: 'dc_row' },
        h('div', { className: 'dc_rowText' },
          h('div', { className: 'dc_rowTitle' }, props.title),
          props.hint === undefined ? null : h('div', { className: 'dc_rowHint' }, props.hint)),
        props.control === undefined ? null : h('div', { className: 'dc_controls' }, props.control))
    }

    function Switch(props) {
      return h('button', {
        type: 'button',
        className: 'dc_switch',
        role: 'switch',
        'aria-checked': props.checked === true ? 'true' : 'false',
        'aria-label': props.label,
        disabled: props.disabled === true,
        onClick: props.disabled === true ? undefined : props.onChange,
      }, h('i'))
    }

    // ── history tab ──────────────────────────────────────────────────────────

    function HistoryTab(props) {
      const { t } = props
      const [state, setState] = useState({ loading: true, files: [], dir: '', error: '' })
      const [open, setOpen] = useState('')
      const [menu, setMenu] = useState(null)
      const [zoom, setZoom] = useState('')

      const load = useCallback(async () => {
        try {
          const payload = await request(ROUTE_HISTORY, '/history')
          setState({
            loading: false,
            files: Array.isArray(payload?.files) ? payload.files : [],
            dir: String(payload?.dir ?? ''),
            error: '',
          })
        } catch (error) {
          setState({ loading: false, files: [], dir: '', error: String(error?.message ?? error) })
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const clear = useCallback(async () => {
        try {
          await request(ROUTE_HISTORY, '/history', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'clear' }),
          })
          setOpen('')
          await load()
        } catch (error) {
          setState((s) => ({ ...s, error: String(error?.message ?? error) }))
        }
      }, [load])

      const removeOne = useCallback(async (name) => {
        try {
          await request(ROUTE_HISTORY, '/history/remove', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
          })
          if (open === name) setOpen('')
          await load()
        } catch (error) {
          setState((s) => ({ ...s, error: String(error?.message ?? error) }))
        }
      }, [load, open])

      // 右键菜单：点击任意处或按 Esc 关掉
      useEffect(() => {
        if (menu === null) return undefined
        const close = () => setMenu(null)
        const onKey = (e) => { if (e.key === 'Escape') setMenu(null) }
        window.addEventListener('click', close)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('click', close)
          window.removeEventListener('keydown', onKey)
        }
      }, [menu])

      if (state.loading) return h('div', { className: 'dc_empty' }, t('common.loading'))
      if (state.error !== '') {
        return h('div', { className: 'dc_list' },
          h('div', { className: 'dc_err' }, `${t('common.error')}: ${state.error}`),
          h('button', { className: 'dc_btn', onClick: load }, t('common.retry')))
      }
      if (state.files.length === 0) return h('div', { className: 'dc_empty' }, t('history.empty'))

      const src = (name) => `${ROUTE_HISTORY}/history/file?name=${encodeURIComponent(name)}`

      const items = state.files.map((file) => h('div', {
        key: file.name,
        className: 'dc_item' + (open === file.name ? ' dc_item_open' : ''),
        onClick: () => setOpen(open === file.name ? '' : file.name),
        onContextMenu: (event) => {
          event.preventDefault()
          setMenu({ x: event.clientX, y: event.clientY, name: file.name })
        },
        title: '点击看图 · 右键删除',
      },
      h('img', { className: 'dc_thumb', src: src(file.name), alt: '' }),
      h('div', { className: 'dc_itemText' },
        h('div', { className: 'dc_itemName' }, file.name),
        h('div', { className: 'dc_itemMeta' },
          `${file.width}x${file.height} · ${Math.round((file.bytes ?? 0) / 1024)} KB`)),
      h('span', { className: 'dc_expand' }, open === file.name ? '收起' : '查看')))

      const preview = open === ''
        ? null
        : h('div', { className: 'dc_preview' },
          h('img', {
            className: 'dc_previewImg',
            src: src(open),
            alt: '',
            title: '点击看原尺寸',
            onClick: (event) => {
              event.stopPropagation()
              setZoom(src(open))
            },
          }))

      const foot = h('div', { className: 'dc_foot' },
        h('span', null, `${state.files.length} ${t('history.count')}`),
        h('button', { className: 'dc_btn dc_btn_danger', onClick: clear }, t('history.clear')))

      const contextMenu = menu === null
        ? null
        : h('div', {
          className: 'dc_menu',
          style: { left: `${menu.x}px`, top: `${menu.y}px` },
          onClick: (event) => event.stopPropagation(),
        },
        h('button', {
          className: 'dc_menuItem dc_menuItem_danger',
          onClick: () => { void removeOne(menu.name) },
        }, '删除这张'))

      const overlay = zoom === ''
        ? null
        : h('div', { className: 'dc_overlay', onClick: () => setZoom('') },
          h('img', { className: 'dc_overlayImg', src: zoom, alt: '' }))

      return h('div', null,
        h('div', { className: 'dc_list' }, items),
        preview,
        foot,
        contextMenu,
        overlay)
    }

    // ── eye tab ──────────────────────────────────────────────────────────────

    function EyeTab(props) {
      const { t } = props
      const [state, setState] = useState({ loading: true, screen: null, windows: [], recent: [], error: '' })
      const [busy, setBusy] = useState('')

      const load = useCallback(async () => {
        try {
          const info = await request(ROUTE_EYE, '/state')
          let windows = []
          try {
            const list = await request(ROUTE_EYE, '/capture', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'list' }),
              timeout: 20000,
            })
            windows = Array.isArray(list?.windows) ? list.windows : []
          } catch { /* 窗口列表失败不算致命 */ }
          setState({
            loading: false,
            screen: info?.screen ?? null,
            windows,
            recent: Array.isArray(info?.recent) ? info.recent : [],
            error: '',
          })
        } catch (error) {
          setState({ loading: false, screen: null, windows: [], recent: [], error: String(error?.message ?? error) })
        }
      }, [])

      useEffect(() => {
        void load()
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return
          void load()
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      const shoot = useCallback(async (action) => {
        setBusy(action)
        try {
          await request(ROUTE_EYE, '/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action }),
            timeout: 30000,
          })
          await load()
        } catch (error) {
          setState((s) => ({ ...s, error: String(error?.message ?? error) }))
        } finally {
          setBusy('')
        }
      }, [load])

      if (state.loading) return h('div', { className: 'dc_empty' }, t('common.loading'))

      // ⚠ 「三种截图」那三行（全屏 / 桌面 / 单窗口）的 UI 已按要求移除。
      //   shoot() 和 targets 数组保留：接口还在，只是不再显示按钮。

      return h('div', null,
        state.error === '' ? null : h('div', { className: 'dc_err' }, state.error),

        h('div', { className: 'dc_section' }, t('eye.title')),
        h(Row, {
          title: t('eye.screen'),
          hint: t('eye.screenHint'),
          control: h('span', { className: 'dc_tag' },
            state.screen === null ? '—' : `${state.screen.w} × ${state.screen.h}`),
        }),

        h('div', { className: 'dc_section' }, t('eye.windows')),
        state.windows.length === 0
          ? h('div', { className: 'dc_empty' }, t('eye.windowsEmpty'))
          : state.windows.map((win, index) => h('div', {
            key: String(win.hwnd ?? index),
            className: 'dc_win',
          },
          h('span', { className: 'dc_winName' },
            (win.minimized === true ? '[最小化] ' : '') + String(win.title ?? '(untitled)')),
          h('span', { className: 'dc_winMeta' },
            `${win.w ?? 0}×${win.h ?? 0}`))),

        h('div', { className: 'dc_foot' },
          h('span', null, `${state.windows.length} window(s)`),
          h('button', { className: 'dc_btn', onClick: load }, t('eye.refresh'))))
    }

    // ── board tab（完整功能，与原神笔鲸良设置页一致） ─────────────────────────

    function BoardTab(props) {
      const { t } = props
      const [state, setState] = useState({
        loading: true,
        status: 'stopped',
        layers: 0,
        userStrokes: 0,
        error: '',
      })
      const [busy, setBusy] = useState(false)

      const load = useCallback(async () => {
        try {
          const info = await request(ROUTE_BOARD, '/state')
          const overlay = info?.overlay ?? {}
          setState({
            loading: false,
            status: String(overlay.status ?? info?.status ?? 'stopped'),
            layers: Array.isArray(info?.layers) ? info.layers.length : Number(info?.layerCount ?? 0),
            userStrokes: Number(info?.userStrokes ?? 0),
            error: overlay.error !== undefined && overlay.error !== '' ? String(overlay.error) : '',
          })
        } catch (error) {
          setState({ loading: false, status: 'error', layers: 0, userStrokes: 0, error: String(error?.message ?? error) })
        }
      }, [])

      useEffect(() => {
        void load()
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return
          void load()
        }, POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      const call = useCallback(async (path, body) => {
        setBusy(true)
        try {
          await request(ROUTE_BOARD, path, {
            method: 'POST',
            headers: body === undefined ? undefined : { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            timeout: 30000,
          })
        } catch { /* 失败后靠 refresh 反映真实状态 */ }
        setBusy(false)
        await load()
      }, [load])

      if (state.loading) return h('div', { className: 'dc_empty' }, t('common.loading'))

      // A missing runtime is not a fault: the plugin ships code only, and the
      // environment comes from the dependency tab. Say so, and name the place to
      // go, instead of the bare "出错" that sent the user looking for a bug.
      const depsMissing = state.error === 'deps-missing'
      const statusText = depsMissing
        ? t('deps.needDeps')
        : state.status === 'running'
          ? t('board.status.running')
          : state.status === 'starting'
            ? t('board.status.starting')
            : state.status === 'error'
              ? t('board.status.error')
              : t('board.status.stopped')

      return h('div', null,
        state.error === '' || depsMissing ? null : h('div', { className: 'dc_err' }, state.error),
        depsMissing ? h('div', { className: 'dc_err' }, t('deps.needDepsHint')) : null,

        h('div', { className: 'dc_section' }, t('board.section.board')),
        h(Row, {
          title: t('board.window.title'),
          hint: t('board.window.hint'),
          control: [
            h('span', {
              key: 'st',
              className: state.status === 'error' ? 'dc_status dc_status_error' : 'dc_status',
            }, statusText),
            h(Switch, {
              key: 'sw',
              checked: state.status === 'running' || busy,
              disabled: busy,
              label: t('board.window.title'),
              onChange: () => { void call(state.status === 'running' ? '/overlay/stop' : '/overlay/start') },
            }),
          ],
        }),

        // ⚠ 「统计」「操作」「托盘菜单提示」「刷新按钮」都已按要求移除。
        //   只删界面：call() / load() / 各接口全部保留，仍然在跑。
      )
    }

    /**
     * Dependency install: the panel's one job that must survive a closed tab.
     *
     * The installer runs as its own process and keeps its progress in a state
     * file, so this tab only reads and asks. That is what makes "pause and
     * resume" honest: closing the panel does not cancel anything, and reopening
     * it shows the true position rather than a spinner.
     */
    function DepsTab(props) {
      const { t } = props
      const [state, setState] = useState({
        loading: true,
        status: 'idle',
        step: '',
        stepIndex: 0,
        stepCount: 0,
        detail: '',
        percent: 0,
        failed: [],
        installed: { ready: false, missing: [] },
      })
      const [busy, setBusy] = useState(false)
      // 预配置完成后弹一次「需要重启」提醒；用 ref 保证同一次完成只弹一次。
      const [showReboot, setShowReboot] = useState(false)
      const rebootShown = useRef(false)

      const load = useCallback(async () => {
        try {
          const info = await request(ROUTE_BOARD, '/deps')
          setState({ loading: false, ...info })
          // 安装器写 done + needsReboot 后弹窗；每轮会话只弹一次。
          if (info.status === 'done' && info.needsReboot === true && !rebootShown.current) {
            rebootShown.current = true
            setShowReboot(true)
          }
        } catch (error) {
          setState((prev) => ({
            ...prev,
            loading: false,
            status: 'error',
            detail: String(error?.message ?? error),
          }))
        }
      }, [])

      useEffect(() => {
        void load()
        const timer = setInterval(() => {
          if (document.visibilityState === 'hidden') return
          void load()
        }, 1500)
        return () => clearInterval(timer)
      }, [load])

      const call = useCallback(async (path) => {
        setBusy(true)
        try {
          await request(ROUTE_BOARD, path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            timeout: 20000,
          })
        } catch { /* 失败后靠 load() 反映真实状态 */ }
        setBusy(false)
        await load()
      }, [load])

      if (state.loading) return h('div', { className: 'dc_empty' }, t('common.loading'))

      const running = state.status === 'running' || state.status === 'pausing'
      const ready = state.installed !== undefined && state.installed.ready === true
      const percent = Math.max(0, Math.min(100, Number(state.percent) || 0))

      return h('div', null,
        // 只保留两样：进度条 + 按钮。
        //
        // 之前这里有「运行依赖」标题、说明段落、就绪/缺失状态行、当前步骤行、
        // 进度百分比行 —— 五行文字，每行都在描述同一件事的边角，用户要的
        // 只有「在下载吗、下到哪了、能点吗」。进度条带上百分比就够了，
        // 失败时才额外插一行错误。
        h('div', {
          style: {
            height: '8px',
            borderRadius: '4px',
            background: 'rgba(255,255,255,0.08)',
            overflow: 'hidden',
            margin: '4px 0 14px',
          },
        }, h('div', {
          style: {
            // 未开始但已就绪时也画满：那条满了等于「能用了」，比空着好读。
            width: `${ready && !running ? 100 : percent}%`,
            height: '100%',
            background: ready ? '#3ecf8e' : '#4ea1ff',
            transition: 'width 300ms ease',
          },
        })),

        state.failed.length === 0 ? null : h('div', { className: 'dc_err' },
          state.failed.map((item, index) => h('div', { key: String(index) },
            `${item.id}: ${item.error}`))),

        h('div', { style: { display: 'flex', gap: '8px' } },
          h('button', {
            className: 'dc_btn',
            disabled: busy || running || ready,
            onClick: () => { void call('/deps/start') },
          }, ready
            ? t('deps.done')
            : (state.status === 'paused' || state.status === 'failed'
              ? t('deps.resume')
              : t('deps.download'))),
          h('button', {
            className: 'dc_btn',
            disabled: busy || !running,
            onClick: () => { void call('/deps/stop') },
          }, t('deps.pause')),
          h('button', {
            className: 'dc_btn',
            disabled: busy || running,
            onClick: () => { void call('/deps/reset') },
          }, t('deps.reset'))),

        // 驱动装完后的重启提醒弹窗（只弹一次）。
        showReboot ? h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 9999,
            background: 'rgba(0,0,0,0.6)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          },
        }, h('div', {
          style: {
            maxWidth: '420px', padding: '24px', borderRadius: '12px',
            background: '#20242e', color: '#eef2f8',
            boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
            border: '1px solid rgba(255,255,255,0.12)',
          },
        },
          h('div', { style: { fontSize: '18px', fontWeight: 600, marginBottom: '12px' } },
            t('deps.rebootTitle')),
          h('div', { style: { lineHeight: 1.6, marginBottom: '18px' } },
            t('deps.rebootBody')),
          state.driverWarning === true
            ? h('div', { className: 'dc_err', style: { marginBottom: '14px' } },
                t('deps.driverWarn'))
            : null,
          h('button', {
            className: 'dc_btn',
            onClick: () => setShowReboot(false),
          }, t('deps.rebootOk'))))
          : null,
      )
    }

    // ── page shell ───────────────────────────────────────────────────────────

    function CompanionPage(props) {
      const t = typeof props.t === 'function' ? props.t : boundT
      const [tab, setTab] = useState('history')

      const tabs = [
        { key: 'history', label: t('tab.history') },
        { key: 'eye', label: t('tab.eye') },
        { key: 'board', label: t('tab.board') },
        { key: 'deps', label: t('tab.deps') },
      ]

      let body = null
      if (tab === 'history') body = h(HistoryTab, { t })
      else if (tab === 'eye') body = h(EyeTab, { t })
      else if (tab === 'deps') body = h(DepsTab, { t })
      else body = h(BoardTab, { t })

      return h('div', { className: 'dc_page' },
        h('div', { className: 'dc_head' },
          h('div', { className: 'dc_title' }, t('page.title')),
          h('div', { className: 'dc_desc' }, t('page.description'))),
        h('div', { className: 'dc_tabs' },
          tabs.map((item) => h('button', {
            key: item.key,
            className: 'dc_tab',
            'data-active': String(tab === item.key),
            onClick: () => setTab(item.key),
          }, item.label))),
        body)
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      boundT = t
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'dsh-companion: dictionaries')
      ctx.effect(() => {
        if (styleEl !== null) styleEl.remove()
        styleEl = document.createElement('style')
        styleEl.setAttribute('data-plugin', 'dsh-companion')
        styleEl.textContent = CSS
        document.head.appendChild(styleEl)
        return () => {
          if (styleEl !== null) styleEl.remove()
          styleEl = null
        }
      }, 'dsh-companion: styles')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'doodle-whale',
        order: 45,
        label: () => t('nav'),
        locale: NS,
      }, (props) => h(CompanionPage, { ...props, t: typeof props?.t === 'function' ? props.t : t })))

      // The summon follows the conversation on screen. A session-scoped slot is
      // mounted exactly while its conversation is open, so reporting from here
      // is the honest answer to "which chat is the user looking at" -- and
      // unmounting when they switch away is what stops the old answer sticking.
      //
      // ⚠ 与涂鸦肥鱼一致：把 props.sessionId 主动传给 SessionFocus。
      //   以前这里渲染的是 h(SessionFocus, null)，id 压根送不进去，
      //   于是一次 claim 都没发出去过（summon-trace 里 claim 恒为空），
      //   呼唤只能一路往下掉到 blank / 新建。
      ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
        name: 'conversation.session.header.utilities',
        id: 'doodle-whale-focus',
        order: 900,
      }, (props) => h(SessionFocus, { sessionId: props?.sessionId })))

      // 把 agent 提问镜像给操控转移覆盖层（旁路，只负责显示）。
      // ★ 归属：用 ctx.sessions.scopeOf(this) 拿提问**真正所属**的会话 id ——
      //   这是官方 dsh-client-ui-user-questions 用的同一招（它 inject 了 sessions，
      //   在 ctx.remote.$on 回调里 `ctx.sessions.scopeOf(owner)`）。
      //   以前这里不传 id、让 bridge 用「覆盖层选中会话」猜 → 切会话必串台。
      //   ⚠ 仍然绝不读 request.agent.*（那是 scoped 代理，读会抛 without-inject）。

      /**
       * 覆盖层待作答登记表：`sessionId|callId` -> { resolve }。
       *
       * ★ 架构要点（这版的关键）：
       *   浏览器侧这个 `$on('user-questions/request')` 本身就在 waterfall 里，
       *   **它返回什么，DSH 就收到什么答案** —— 这是最可靠的交付方式，
       *   不依赖宿主侧 hook 能否收到事件（那是两个进程/两套 ctx，一直在猜）。
       *
       *   所以：调 next() 让官方 UI 照常弹窗，同时挂一个「等覆盖层」的 Promise，
       *   Promise.race 谁先答谁赢。覆盖层的答案通过轮询 bridge 取回来。
       */
      const overlayPending = new Map()

      /**
       * 从 uiSession 的会话状态里取出这张提问卡（就是官方的 PendingQuestion）。
       *
       * ★ 为什么这样拿：官方把每张卡登记在 uiSession.sessionStatus 的
       *   pendingInteraction 上，它带有 `answer(batch)` 方法 —— 内部会调
       *   waterfall channel 的 resolve。只有走它，官方卡片才会真正消失。
       */
      const findPendingCard = (sid) => {
        try {
          const snap = ctx.uiSession?.sessionStatus?.getSnapshot?.()
          if (snap === undefined || snap === null) return null
          const st = snap.get?.(sid)
          if (st === undefined) return null
          const pi = st?.pendingInteraction
          if (pi === undefined || pi === null) return null
          if (typeof pi.answer === 'function') return pi
        } catch (e) { /* 结构不符就当没有 */ }
        return null
      }

      /** 轮询 bridge，把覆盖层提交的答案交给官方卡片作答。 */
      const drainOverlayAnswers = async () => {
        for (const [key, entry] of [...overlayPending]) {
          let j = null
          try {
            // ★ 桥接层存的 key 是 C# 提交时带的 callId，而 C# 目前**不带**
            //   （payload 只有 selected/sessionId），所以实际 key 是 `sid|`。
            //   这里先按空 callId 查，再退化用真实 callId —— 两种都覆盖。
            const tries = entry.callId === '' ? [''] : ['', entry.callId]
            for (const cid of tries) {
              const q = new URLSearchParams({ sessionId: entry.sid })
              if (cid !== '') q.set('callId', cid)
              const r = await fetch('/api/control-bridge/overlay-answer?' + q.toString(), { cache: 'no-store' })
              if (!r.ok) continue
              const got = await r.json()
              if (got !== null && typeof got === 'object' && got.answer !== null && got.answer !== undefined) {
                j = got
                break
              }
            }
          } catch (e) { continue }
          if (j === null) continue

          // 覆盖层已经交了答案 → 让官方卡片作答（卡片随之消失、Host 收到答案）。
          const card = findPendingCard(entry.sid)
          if (card === null) {
            // 卡片还没挂上（时序），保留这次答案，下轮再试。
            continue
          }
          overlayPending.delete(key)
          try {
            const items = Array.isArray(j.answer?.answers) ? j.answer.answers : []
            // 官方要求的 batch：每个 question id 恰好一条。
            const batch = entry.questionIds
              .filter(id => typeof id === 'string' && id !== '')
              .map((id) => {
                const hit = items.find(a => a?.id === id)
                return {
                  id,
                  selected: Array.isArray(hit?.selected) ? hit.selected : [],
                  ...(typeof hit?.custom === 'string' && hit.custom !== '' ? { custom: hit.custom } : {}),
                }
              })
            if (batch.length === 0) continue
            await card.answer({ answers: batch })
          } catch (e) {
            // 作答失败（比如已被网页答掉）：这一条不再重试。
          }
        }
        if (overlayPending.size > 0) setTimeout(drainOverlayAnswers, 400)
      }

      const mirrorQuestion = (request, ownerSid) => {
        const qs = Array.isArray(request?.questions) ? request.questions : []
        if (qs.length === 0) return
        const q = qs[0]
        const shaped = {
          id: typeof q?.id === 'string' ? q.id : 'q0',
          header: typeof q?.header === 'string' ? q.header : '',
          question: typeof q?.question === 'string' ? q.question : '',
          detail: typeof q?.detail === 'string' ? q.detail : '',
          multiSelect: q?.multiSelect === true,
          options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
            label: typeof o?.label === 'string' ? o.label : '',
            description: typeof o?.description === 'string' ? o.description : '',
          })),
          // 真实归属（拿不到就不传，bridge 退回兜底）。
          ...ownerSid !== undefined && ownerSid !== '' ? { sessionId: ownerSid } : {},
          // ★ callId 必须带上：覆盖层作答后，网页侧要用官方
          //   ctx.remote.userQuestions.answer(sessionId, callId, answer) 真正
          //   把答案交回 DSH —— 那是这个 waterfall 唯一的合法出口。
          //   request.wait 是工具调用身份（timed 用），没有就退回提问 id。
          ...(typeof request?.wait?.callId === 'string' && request.wait.callId !== ''
            ? { callId: request.wait.callId }
            : {}),
        }
        try {
          fetch('/api/control-bridge/mirror', {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify(shaped),
          }).catch(() => {})
        } catch {}
      }
      ctx.effect(() => {
        if (typeof ctx.remote?.$on !== 'function') return
        return ctx.remote.$on('user-questions/request', function (request, next) {
          // ★ 只调 next() 放行，**自己绝不 race、绝不返回自己的答案**。
          //
          //   为什么：官方 answerer 会创建自己的 waterfall channel 并挂到它的
          //   卡片上。只要这个 handler 返回了别的答案，官方那个 channel 就
          //   永远不会被 resolve —— 官方卡片会**一直挂着**（用户实测到的
          //   现象）。race 那套是错的。
          //
          //   现在的做法：把「覆盖层要求作答」这件事交给官方卡片自己完成，
          //   即调用 card.answer(...)（它内部会 channel.resolve，卡片随之消失、
          //   Host 收到答案）。卡片实例从 uiSession.sessionStatus 的
          //   pendingInteraction 拿 —— 它就是这个 PendingQuestion。
          let webAnswer
          try { webAnswer = next() } catch (e) { throw e }

          const qs = Array.isArray(request?.questions) ? request.questions : []
          if (qs.length === 0) return webAnswer

          let ownerSid
          try { ownerSid = ctx.sessions?.scopeOf?.(this) } catch (e) { ownerSid = undefined }
          const callId = typeof request?.wait?.callId === 'string' ? request.wait.callId : ''

          // 镜像给覆盖层显示（异常一律吞掉，只是显示，绝不能影响提问本身）。
          try { mirrorQuestion(request, ownerSid) } catch (e) {}

          if (typeof ownerSid !== 'string' || ownerSid === '') return webAnswer

          // 登记：等覆盖层提交后，由下面的轮询调官方卡片的 answer()。
          const key = ownerSid + '|' + callId
          overlayPending.set(key, {
            sid: ownerSid,
            callId,
            // ★ 把提问 id 也记住：官方卡片的 answer 需要按 question id 给答案。
            questionIds: qs.map(q => (typeof q?.id === 'string' ? q.id : '')),
            resolve: null,   // 这一版不用自有 Promise，见下
          })
          setTimeout(drainOverlayAnswers, 400)

          // 什么都不改，原样返回官方答案 —— 卡片由官方自己管，不会挂住。
          return webAnswer.finally(() => { overlayPending.delete(key) })
        })
      }, 'doodle-whale: mirror-question')

      // ================= 提权审批双通道（独立于提问，绝不共用）=================
      // 和提问完全同构：放行官方卡片 → 镜像给覆盖层 → 覆盖层作答写信箱 →
      // 网页侧轮询信箱、调官方审批卡片的 answer(outcome)，卡片随之消失。
      // 任一边作答，另一边自动关闭。不碰 overlayPending / mirrorQuestion。
      const approvalPending = new Map()   // sid -> true（这一轮在等覆盖层）

      /** 取官方审批卡（kind==='approval'，有 answer(outcome)）。 */
      const findApprovalCard = (sid) => {
        try {
          const snap = ctx.uiSession?.sessionStatus?.getSnapshot?.()
          if (snap == null) return null
          const st = snap.get?.(sid)
          const pi = st?.pendingInteraction
          if (pi == null || typeof pi.answer !== 'function') return null
          // 只认审批卡，别误把提问卡当审批答掉
          if (pi.kind !== 'approval') return null
          return pi
        } catch (e) { return null }
      }

      const drainApprovalAnswers = async () => {
        for (const sid of [...approvalPending.keys()]) {
          let got = null
          try {
            const q = new URLSearchParams({ sessionId: sid })
            const r = await fetch('/api/control-bridge/overlay-approval-answer?' + q.toString(), { cache: 'no-store' })
            if (r.ok) {
              const j = await r.json()
              if (j && (j.outcome === 'allowed-once' || j.outcome === 'rejected')) got = j.outcome
            }
          } catch (e) { continue }
          if (got === null) continue

          const card = findApprovalCard(sid)
          approvalPending.delete(sid)
          if (card === null) continue
          try { await card.answer(got) } catch (e) { /* 已被网页答掉 */ }
        }
        if (approvalPending.size > 0) setTimeout(drainApprovalAnswers, 400)
      }

      ctx.effect(() => {
        if (typeof ctx.remote?.$on !== 'function') return
        return ctx.remote.$on('approval/request', function (request, next) {
          // 放行官方卡片（和提问一样，绝不自己抢 waterfall）
          let webAnswer
          try { webAnswer = next() } catch (e) { throw e }

          let sid
          try { sid = ctx.sessions?.scopeOf?.(this) } catch (e) { sid = undefined }
          if (typeof sid !== 'string' || sid === '') return webAnswer

          const callId = typeof request?.callId === 'string' ? request.callId : ''
          const shaped = {
            sessionId: sid,
            toolName: typeof request?.toolName === 'string' ? request.toolName : '',
            reason: typeof request?.reason === 'string' ? request.reason : '',
            ...callId !== '' ? { callId } : {},
          }
          // 镜像给覆盖层显示（异常全吞，绝不影响审批本身）
          try {
            fetch('/api/control-bridge/mirror-approval', {
              method: 'POST',
              headers: { 'content-type': 'application/json; charset=utf-8' },
              body: JSON.stringify(shaped),
            }).catch(() => {})
          } catch (e) {}

          approvalPending.set(sid, true)
          setTimeout(drainApprovalAnswers, 400)
          // 网页先答（或卡片结束）→ 清镜像，让覆盖层弹窗同步收起。
          return webAnswer.finally(() => {
            approvalPending.delete(sid)
            try {
              fetch('/api/control-bridge/clear-approval-mirror', {
                method: 'POST',
                headers: { 'content-type': 'application/json; charset=utf-8' },
                body: JSON.stringify({ id: sid }),
              }).catch(() => {})
            } catch (e) {}
          })
        })
      }, 'doodle-whale: mirror-approval')
    }

    // ★ sessions：用 scopeOf(owner) 拿提问真实归属。
    // ★ uiSession：从 sessionStatus.pendingInteraction 取官方提问卡，
    //   调它的 answer() 才能让卡片真正消失（这是唯一正确出口）。
    return { inject: ['slots', 'locale', 'remote', 'sessions', 'uiSession'], apply }
  },
})
