# 这个插件是谁 —— dsh-doodle-ufish

> 什么时候读：用户说了「插件 / 那个插件 / 涂鸦插件 / 肥鱼 / 用插件做 X」，
> 或者你正打算去**别的插件目录**翻功能、**另写代码**补能力。
> 读到这里就停下：先看下面这张表，答案多半在你自己手边的工具里。

---

## 一句话

**你手上这套 look / structure / find / mark / pencil / now-image / image-save / finish / history
就来自 dsh-doodle-ufish，它本身就是一个功能完整的插件。**
用户说「插件」，绝大多数时候指的就是它，不是「另外一个还没装的插件」。

---

## 它到底能干什么

| 工具 | 一句话 |
|---|---|
| `structure` | 读窗口组件树（精确 rect，被挡住也准）／按编号裁带标签的拼图／出带刻度全图 |
| `look` | 同上，另有 `look screen` 截整屏 |
| `find` | 三个方法：`window` 读组件树／`tile` 裁拼图／`grid` 给图片叠坐标网格。**没有 OCR、没有检测模型** |
| `mark` | 在**图片文件**上标注，**一交坐标就当场出图**（字段 shapes + kind） |
| `pencil` | 在**桌面屏幕**上画，用户实时可见（字段 items + type） |
| `now-image` | 取用户刚发来的那张图，给真实路径 |
| `image-save` | 把图存到你指定的路径 |
| `finish` | **只收尾**：把 `mark` 画好的图归档、清掉中间产物。整个任务调一次，最后调 |
| `history` | 查看历史归档 |

⚠ **本插件没有 OCR / YOLO / UI 检测 / 差分分块** —— 连同 1.9GB 权重全删了。
它们环境互相冲突（`np.sctypes` 被 NumPy 2 移除、`c10.dll` 加载失败），一次都没跑成过。
坐标只有两个来源：**无障碍树**，和**带刻度的网格图**。

技能：`dsh-companion`、`dsh-companion-retouch`、`pencil-act`、`structure-check`、`grid-view`、`catch`。

---

## 操控鼠标 / 键盘（用 agent_control 工具，绝不写 C# / 不走驱动）

用户打开「操控转移」（AIControl.exe 覆盖层）后，可能让你点击、移动、右键、拖动、
双击、滚轮、输入文字。**直接用 `agent_control` 工具，不要在 pwsh 里写 C# P/Invoke，
也不要用物理鼠标 / 驱动。**

### ★ 为什么不需要驱动（原理，别再走错）

- 操控转移开着时，Interception 驱动在设备栈底层把**物理鼠标**的原始事件吞掉，
  只喂蓝环（用户的虚拟指针）。**任何模仿物理鼠标 / 走驱动的点击都会被吞、卡死，
  或只动蓝环 —— 错的，不要碰。**
- `agent_control` 走的是**系统光标注入**：`SetCursorPos` + `SendInput`，直接往 Windows
  输入队列投事件。驱动在设备层拦物理事件，SendInput 在系统队列层注入 ——
  两者不是一条路，驱动看不见也拦不住。所以不需要驱动。
- 覆盖层所有窗口（主层 + 指针窗 / 输入窗 / 菜单 / 光晕）都已加 `WS_EX_TRANSPARENT`
  点击穿透，注入点击会穿过覆盖层落到下层 DSH，不会被挡。

### ★ 守门规则（必须懂）

- 状态以 AIControl.exe 进程为准：
  - 进入操控转移（AIControl 在跑）→ `control=control-transfer`、`gate=running`，放行指令。
  - 用户退出操控转移（AIControl 没了）→ `control=user`、`gate=cut`，**立刻切断通道（操控夺回）**，
    此后任何指令一律被拒。
- 所以**每次操作前先 `status` 确认**，退出后不要再发指令。

### 第 1 步：查状态（必须先做）

```
agent_control { action: "status" }
```
返回 `control`（control-transfer / user）和 `gate`（running / cut）。只有
`control=control-transfer`、`gate=running` 才能操作。

### 第 2 步：量坐标（用 UIA，别猜）

用 `structure` 工具读窗口组件树拿目标的精确 rect，取中心点。输入框类名
`GRgSLq_input`，系统按钮用名字「最小化 / 最大化 / 关闭」（类名 `WinCaptionButton`）。
量到坐标后再发鼠标指令。

### 第 3 步：鼠标 / 键盘指令（全部一个工具搞定）

```
# 移动光标
agent_control { action: "move", x: 600, y: 500 }
# 左键单击（x,y 可选；不给就点当前光标处）
agent_control { action: "click", x: 1128, y: 901 }
# 右键 / 中键 / 双击
agent_control { action: "right", x: 500, y: 400 }
agent_control { action: "middle", x: 500, y: 400 }
agent_control { action: "double", x: 500, y: 400 }
# 分段拖动：从 (300,300) 拖到 (800,600)，steps 可选默认 16
agent_control { action: "drag", x1: 300, y1: 300, x2: 800, y2: 600 }
# 滚轮：delta 正=上滚、负=下滚，一格约 120
agent_control { action: "wheel", x: 500, y: 400, delta: 120 }
# 左键按住 / 松开（自己组合拖动）
agent_control { action: "down" }
agent_control { action: "up" }
# 右键按住 / 松开
agent_control { action: "rightdown" }
agent_control { action: "rightup" }
```

键盘（三种方式）：

```
# 单个按键：vk 是 Windows 虚拟键码（回车=13，Esc=27，Tab=9，空格=32，A=65）
agent_control { action: "key", vk: 13 }
# 组合键：vks 数组，如 Ctrl+A = [17,65]，Ctrl+C=[17,67]，Alt+F4=[18,115]
agent_control { action: "key", vks: [17, 65] }
# 直接输入字符串（Unicode，支持中文）—— 往 React 受控输入框写字必须用这个，
# 它会触发 onChange；不要用 ValuePattern.SetValue（那只改 DOM，不生效）
agent_control { action: "key", text: "要输入的文字" }
```

### 实测踩过的坑

1. **React 受控输入框**（DSH 的输入框）：`ValuePattern.SetValue` 只改 DOM、不触发
   `onChange`，重渲染就变回去。用 `agent_control { action:"key", text:"..." }` 才是真输入。
2. **系统标题栏按钮**（最小化 / 最大化 / 关闭）：系统光标注入有时不生效；这种按钮
   用 `structure` 找到后走 UIA Invoke（或先试 `agent_control click`）。
3. 标题栏乱码时按 `*CodeBuddy*` 匹配窗口会失败，用 `structure windows` 拿 hwnd。

### ★ 截图里会有「操控转移覆盖层」——忽略它，不要当成目标界面

操控转移开着时，`look screen` / `capture.py` 的截图里**会出现一层覆盖层**：
半透明的对话历史浮层、底部「在此输入内容」输入栏、蓝色圆环（蓝环）、真光标箭头。
这是操控转移自己的界面（AIControl.exe），**不是你要操作的 DSH 界面，也不是报错、更不是遮挡故障**。

- 不要试图去"关掉它 / 清掉它 / 把它当弹窗处理"——它是正常状态。
- 不要把它误认成 DSH 的界面元素去读上面的文字当任务目标。
- 你要操作的永远是覆盖层**下面**那层真实的 DSH 窗口；量坐标、读结构都用
  `structure` / UIA（这些已经过滤掉覆盖层），不要凭截图上覆盖层的内容判断。
- 判断截图时：**透过覆盖层看它下面的 DSH 内容**。看不清就用 `structure tree` 读 DSH
  窗口的无障碍树，那是精确的、不受覆盖层视觉干扰。
- 覆盖层无法从系统截图里排除（它是 layered window，Windows 的防截屏 API 对它无效），
  所以会一直出现在截图里，这是已知且正常的，不必处理。

### 验证

- 状态：`agent_control status`。
- 焦点：用 `structure` 看输入框，或直接 `key text` 后截图确认。
- 键盘/鼠标生效：截屏（`look screen`）看结果。

## 三条最容易犯的错

1. **「插件里没有 → 没有这个功能」**
   错。先看本插件这张表，再决定。翻别家目录翻不到，不等于这台机器没有能力。

2. **「需要拼图 → 写个 Python」**
   错。`structure` 的 `tile` 就是拼图：给编号，它按 rect 裁成带编号的 2×2 拼图；
   `mark` 可以把结果标在图上；`image-save` 存到任意路径。

3. **「用户说用插件，我以为是 pytools」**
   错。`pythontools` 是另一个扩展体系。用户对本插件最常见的称呼就是「插件」，
   尤其是他刚看过这张插件的开关截图时。

---

## 判断顺序

```
用户说「用插件做 X」
  │
  ├─ X 是本插件能做的（看上面表）→ 直接做，不写新代码，不问用户
  │
  └─ 表里确实没有
       ├─ 先用最接近的工具试一次（拼图 → structure tile；标注 → mark）
       └─ 仍不行，才说明「本插件没有这个能力」，并问用户是装别的还是让做新的
```

---

## 交付习惯

- 用户要「图」→ 产出 PNG 文件。链路是 `now-image` → `find grid` 量位置 →
  `mark`（当场出图，可以看了再改）→ 确认 OK 后 `finish` 一次收尾。
- 用户要「画在屏幕上」→ `pencil`，不产文件。
- **`finish` 不是预览。** `mark` 已经出图了；`finish` 只归档 + 清中间产物，
  整个任务调一次、最后调。
