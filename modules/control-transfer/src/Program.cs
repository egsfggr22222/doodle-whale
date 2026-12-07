// ============================================================
//  AI 控制转移 —— 驱动级双指针
//  ------------------------------------------------------------
//  唯一有效方案（已实测）：
//    · Interception 驱动截获物理鼠标的原始增量
//    · 增量全部累加到蓝环 —— 你动鼠标，只有蓝环动
//    · 事件不再送进系统 —— 真光标一步都不动
//    · 真光标完全归 AI（外部程序）支配，可真实点击、移动
//    · ESC 退出，一切恢复
//
//  文件：
//    Program.cs     程序入口、窗口、绘制
//    Interception.cs 驱动接口
// ============================================================

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace AIControl
{
    internal static class Program
    {
        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] private static extern IntPtr SetThreadDpiAwarenessContext(int ctx);

        private const string MUTEX_NAME = @"Global\AIControl.Single.7C21F4";

        [STAThread]
        private static void Main(string[] args)
        {
            // DPI 感知必须在任何窗口创建前设置
            try { SetProcessDPIAware(); } catch { }
            try { SetThreadDpiAwarenessContext(-4); } catch { }

            bool createdNew;
            using (var mutex = new Mutex(true, MUTEX_NAME, out createdNew))
            {
                if (!createdNew)
                {
                    return;   // 已有实例在运行
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new ControlOverlay());
            }
        }
    }

    /// <summary>
    /// 全屏半透明覆盖层 + 双指针显示。
    /// 蓝环 = 用户的指针；鼠标箭头 = 真光标（AI 的指针）。
    /// </summary>
    public sealed class ControlOverlay : Form
    {
        // ---- 窗口样式 ----
        private const int WS_EX_LAYERED    = 0x00080000;
        private const int WS_EX_TOOLWINDOW = 0x00000080;   // 不进任务栏 / ALT+TAB
        private const int WS_EX_NOACTIVATE = 0x08000000;   // 不抢焦点
        private const int WS_EX_TOPMOST    = 0x00000008;
        private const int WS_EX_TRANSPARENT = 0x00000020;  // 点击穿透：让系统光标点击落到下层窗口

        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        // ---- ESC 全局钩子 ----
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const int VK_ESCAPE = 0x1B;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string n);
        [DllImport("user32.dll")] private static extern int GetSystemMetrics(int i);

        // ---- 系统剪切板监听（只读，绝不写回）----
        private const int WM_CLIPBOARDUPDATE = 0x031D;
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool AddClipboardFormatListener(IntPtr hwnd);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool RemoveClipboardFormatListener(IntPtr hwnd);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool OpenClipboard(IntPtr hWndNewOwner);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr GetClipboardData(uint uFormat);
        [DllImport("user32.dll")]
        private static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr GlobalLock(IntPtr hMem);
        [DllImport("kernel32.dll")]
        private static extern bool GlobalUnlock(IntPtr hMem);

        // ---- 系统级防截屏：让覆盖层所有窗口从截图/DirectX 桌面复制里消失 ----
        // WDA_EXCLUDEFROMCAPTURE：窗口完全不出现在任何截图/录屏里（Win10 1803+）。
        // 打开后 agent 的 look screen / capture.py 也截不到覆盖层，干扰更小。
        [DllImport("user32.dll")]
        private static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);
        private const uint WDA_NONE = 0x00000000;
        private const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
        private static int _antiCaptureTick;              // 上次检查状态的节拍
        private static bool? _lastAntiCapture;            // 上次应用的状态（null=还没应用过）
        private static string _antiCaptureFile = "";      // 后面在构造里赋真实路径

        private const uint CF_UNICODETEXT = 13;

        private const int SM_CXSCREEN = 0;
        private const int SM_CYSCREEN = 1;

        private static IntPtr _kbHook = IntPtr.Zero;
        private static LowLevelKeyboardProc _kbProc;

        // 自己维护的修饰键状态（NOACTIVATE 窗口查不到系统状态）
        private static volatile bool _kCtrl;
        private static volatile bool _kShift;
        private static volatile bool _kWin;

        // ---- 分层窗口提交 ----
        [StructLayout(LayoutKind.Sequential)] private struct POINT32 { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] private struct SIZE32 { public int cx, cy; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        private struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }
        private const byte AC_SRC_OVER = 0;
        private const byte AC_SRC_ALPHA = 1;
        private const int ULW_ALPHA = 2;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst,
            ref POINT32 pptDst, ref SIZE32 psize, IntPtr hdcSrc, ref POINT32 pptSrc,
            int crKey, ref BLENDFUNCTION pblend, int dwFlags);
        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr hObject);

        // ---- 参数 ----
        private const int BACK_ALPHA = 150;        // 黑色半透明强度 0-255
        private const float RING_RADIUS = 26f;
        private const float RING_THICK = 4f;

        // ---- 指针状态（由驱动模块维护）----
        private float _ringX, _ringY;              // 蓝环（用户）
        private int _realX, _realY;                // 真光标（AI）
        private volatile bool _dirty = true;
        /// <summary>
        /// 只有输入区变化（打字、光标闪烁、滑出动画）。
        /// 这类变化不该重绘主窗口 —— 主窗口 132 万像素，重绘一次就是掉帧元凶。
        /// </summary>
        private volatile bool _inputDirty;
        private volatile bool _running = true;

        // ---- 驱动 ----
        private InterceptionDriver _driver;

        // ---- 位图 ----
        private Bitmap _layer;
        private Graphics _layerGfx;

        // ---- 指针小窗（蓝环 / 真光标）----
        // 各自 80x80，鼠标移动时只移动并重绘这两个小窗，
        // 主窗口不用碰 —— 这是圆环能跟手的关键。
        private PointerWindow _ringWin;
        private PointerWindow _cursorWin;
        private const int POINTER_WIN_SIZE = 80;
        // 蓝环在这个 80x80 窗口里的中心（半径 26，留边距）
        private const float RING_WIN_CX = POINTER_WIN_SIZE / 2f;
        private const float RING_WIN_CY = POINTER_WIN_SIZE / 2f;
        // 上次提交的位置，没变就不重复提交
        private int _lastRingWinX = int.MinValue, _lastRingWinY = int.MinValue;
        private int _lastCursorWinX = int.MinValue, _lastCursorWinY = int.MinValue;
        private int _lastRingHint = -1;
        private int _lastRingBreathFrame = -1;

        // ---- 权限菜单小窗（会话目录右键弹出）----
        // 独立置顶小窗，盖在历史窗之上。三档权限 + 当前档蓝色高亮。
        private PointerWindow _menuWin;
        private const int MENU_W = 200;
        private const int MENU_ITEM_H = 40;
        private const int MENU_ITEM_COUNT = 3;
        private const int MENU_H = MENU_ITEM_H * MENU_ITEM_COUNT + 8;
        private Rectangle _menuRect;            // 屏幕坐标
        private bool _menuOpen;
        private string _menuSessionId = "";     // 菜单属于哪个会话
        private string _menuCurrentPerm = "";   // 当前权限档（蓝色高亮用）
        private int _lastMenuBeat;              // 心跳节流

        // ---- 提权审批弹窗（独立通道，不走提问）----
        private bool _approvalOpen;
        private Rectangle _approvalAllowRect, _approvalRejectRect;

        // ---- 输入区小窗 ----
        // ★ 为什么拆出来（打字卡顿的根因）：
        //   打字会置 _dirty，而 _dirty 触发的是主窗口整屏重绘
        //   （1536x864 = 132 万像素）。每敲一个字就重绘整屏，
        //   输入当然跟不上手。
        //   输入框 + 候选栏实际只占约 700x280，拆成独立窗后
        //   每次按键只重绘 20 万像素，快 6 倍以上。
        private PointerWindow _inputWin;
        private Rectangle _inputWinRect;      // 这个窗口在屏幕上的范围
        private volatile bool _drawingInput;  // 正在画输入区（防递归重建）

        // ---- 历史区小窗（会话列表 + 对话内容）----
        // ★ 和输入区同样的理由：
        //   历史内容一加载就触发主窗口整屏重绘（132 万像素），会卡一下。
        //   拆成独立窗后，加载完成只重绘它自己那块（约 96 万像素里只有实际
        //   文字区域，且不影响主窗口）。
        //   顺带解决「刚进入时不加载、要双击才出现」：小窗自己每帧判断
        //   有没有新内容需要重绘，不依赖主窗口的渲染节拍。
        private PointerWindow _histWin;
        private Rectangle _histWinRect;
        private volatile bool _drawingHistory;
        private int _histContentStamp = -1;   // 内容指纹，变了才重绘

        // ---- 光晕独立透明层 ----
        // ★ 呼吸光晕从主覆盖层位图搬到独立分层窗：
        //   光晕呼吸每 50ms 重画一次。以前它长在主窗口位图里，每次呼吸
        //   都要重绘并提交整屏 132 万像素 —— 就为四条边那几万像素的明暗。
        //   拆成独立窗后，呼吸只提交光晕层自己的位图，主窗口只在
        //   AgentRunning 翻转（光晕出现/消失）时重绘一次。
        //   光晕层带 WS_EX_TRANSPARENT 点击穿透 + 置顶最上层，
        //   盖在主覆盖层上面也不挡任何点击。
        private PointerWindow _glowWin;
        private int _lastGlowFrame = -1;      // 光晕层上次提交的呼吸帧号

        // ========================================================
        //  输入框（覆盖层自己的虚拟输入，与系统输入法完全无关）
        // ========================================================
        //  状态机：
        //    Hidden   —— 蓝环不在下方触发区，什么都不显示
        //    Preview  —— 蓝环进入下方触发区，输入框弹出（还不能打字）
        //    Focused  —— 蓝环点中了输入框，出现闪烁光标，可打字
        //
        //  ★ 命中判定只用蓝环坐标(_ringX/_ringY)，AI 的坐标(_realX/_realY)完全不参与，
        //    所以 AI 的光标永远碰不到输入框。
        private enum InputState { Hidden, Preview, Focused }
        private InputState _inputState = InputState.Hidden;

        // 输入框是不是「因当前会话有提问」而自动滑出的。
        // 切到没有提问的会话时，只把这种自动打开的输入框收回去 ——
        // 用户自己双击唤醒的输入框不能动，否则会误清他正在打的内容。
        private bool _questionAutoOpened;

        // 自带输入法（完全不经过系统输入法）
        private VirtualIme _ime;
        private PinyinDictionary _dict;

        // 候选栏点击区域（每项一个矩形）
        private readonly List<Rectangle> _candRects = new List<Rectangle>();

        // 滑出动画：0 = 完全收起，1 = 完全展开
        private float _slide;                 // 输入框当前进度
        private const float SLIDE_MS = 220f;  // 动画时长

        // 提问面板滑出动画：从下往上滑入。0 = 屏幕下方隐藏，1 = 就位。
        private float _questionSlide;
        private int _questionTextLines = 1;   // 问题正文换行行数（布局时算好）

        private bool _ringInBox;            // 蓝环是否在输入框矩形内
        private int _caretBlink;
        private int _focusTick;             // 进入聚焦的时刻（闪烁从这一刻算起）

        // 输入框尺寸（屏幕坐标，底部居中）
        private const int BOX_W = 680;
        private const int LINE_H = 24;             // 单行高度
        private const int TEXT_PAD_V = 10;         // 上下内边距
        private const int BOX_MIN_H = LINE_H + TEXT_PAD_V * 2;      // 1 行
        private const int BOX_MAX_LINES = 3;                          // 最多显示 3 行
        private const int BOX_MAX_H = LINE_H * BOX_MAX_LINES + TEXT_PAD_V * 2;
        private const int BTN_D = 40;              // 圆形发送按钮直径
        // 垃圾桶按钮（撤销排队）：比发送按钮小一圈，靠视觉重量弱化它 ——
        // 它是「反悔」的次要操作，不该和发送抢注意力。
        private const int TRASH_D = 30;
        // 跳过按钮（提问态）：发送按钮右边的圆角矩形。
        private const int SKIP_W = 52;
        private const int SKIP_H = 30;
        private const int BOX_BOTTOM_MARGIN = 64;
        private const int TRIGGER_ZONE_H = 150;
        private const int CAND_H = 38;

        private Rectangle BoxRect, BtnRect, ZoneRect, CandRect, TrashRect, SkipRect;

        // ---- 多行与滚动 ----
        private int _boxH = BOX_MIN_H;      // 当前框高（随内容变化）
        private int _scrollLine;            // 滚动到第几行（行号偏移）
        private int _totalLines = 1;        // 内容总行数
        private int _wheelAccum;            // 滚轮刻度累计
        private const int WheelDelta = 120; // Windows 滚轮一格
        private volatile bool _caretFollowPending = true;  // 光标移动后需要自动跟随
        private string _lastHeightKey = null;   // 框高计算缓存（内容没变就不重算）

        // ---- 剪切板（内部独立的一套）----
        private ClipboardStore _clipStore;
        private bool _clipboardOpen;         // Win+V 打开的面板
        private int _clipScroll;             // 剪切板卡片滚动位置
        private readonly List<Rectangle> _clipCardRects = new List<Rectangle>();
        private Rectangle _clipClearRect;    // 清空按钮
        private int _candTop;                // 候选栏实际顶边（多排时向上长）
        private int _lastBreathFrame;        // 呼吸灯刷新帧号

        // ---- 与 DSH 的消息通道 ----
        // 发送按钮的三种形态、以及「发出去」这件事都由它负责。
        // 它只认 HTTP，DSH 内部怎么实现与这里无关。
        private AgentBridge _bridge;

        // ---- 上半屏的会话列表 + 对话历史 ----
        // 平时完全透明（alpha 0，只剩双击提示），双击变明显（230）。
        private HistoryPanel _history;
        private int _historyDblTick;        // 上次双击时刻（判定双击用）
        private const int HISTORY_DBL_MS = 200;

        /// <summary>
        /// 把「创建/重建窗口」这类必须留在 UI 线程做的事转过去。
        ///
        /// ★ 背景：Interception 驱动的回调（移动/按键/滚轮）全在后台线程，
        ///   而 OnOwnButton → HandleHistoryClick → 布局重算 → 重建窗口
        ///   这条链会跨线程碰窗口句柄，直接抛异常闪退（实测踩到）。
        /// </summary>
        private void RunOnUi(Action action)
        {
            if (action == null) return;
            if (!InvokeRequired)
            {
                action();
                return;
            }
            try { BeginInvoke((MethodInvoker)delegate { try { action(); } catch { } }); }
            catch { }
        }

        // ---- agent 的提问（必须由覆盖层自己问） ----
        // ★ 为什么必须在这做：覆盖层是置顶全屏窗，盖住了 DSH 网页，
        //   用户点不到网页里的选项。所以把问题拉过来画在左半屏下半屏。
        private QuestionPanel _question;

        // 输入框里这段内容是不是「已经进队列、等着插话」。
        //
        // ★ 这是本地交互状态，不是 DSH 的状态：
        //   用户点 ↑ 的那一刻置 true，文字留在框里但转成红色，
        //   发送按钮同时变红。再点红按钮才算真插话（promote），
        //   点垃圾桶就撤销（cancel）并恢复蓝色。
        //
        // ⚠ 不能用「DSH 队列里有东西」来代替它 —— agent 忙的时候
        //   用户还没点任何东西，队列里也可能有别的东西，那样按钮会
        //   无故变红，用户根本不知道发生了什么。
        private bool _pendingSteer;

        // ================= 统一的 UI 外观参数 =================
        // 输入框 / 候选栏 / 剪切板 三块面板共用同一套风格，视觉才统一。
        private const int UI_FILL_ALPHA = 225;         // 面板底色不透明度
        private static readonly Color UI_FILL = Color.FromArgb(22, 24, 30);   // 底色（深灰偏蓝）
        private const int UI_BORDER_ALPHA = 60;        // 描边不透明度（浅、细）
        private static readonly Color UI_BORDER = Color.FromArgb(235, 235, 240);  // 描边色（浅灰白）
        private const float UI_BORDER_WIDTH = 1f;      // 描边线宽
        private const int UI_RADIUS = 12;              // 圆角

        // ---- 文字选中 ----
        private readonly TextSelection _sel = new TextSelection();
        private int _dragStartChar = -1;     // 拖选起点

        // ---- 历史正文区的文字选中（独立于输入框选区）----
        // 蓝环进入历史正文区时画成 I 形光标，可拖选文字；
        // 选区用「视觉行号 + 行内字符偏移」表示，复制时按当前折行结果拼回文本。
        private bool _histSelActive;                 // 是否有有效选区
        private bool _histDragging;                  // 正在历史区拖选
        private int _hsALine, _hsAChar;              // 选区锚点（flat 行索引 / 行内字符偏移）
        private int _hsBLine, _hsBChar;              // 选区活动端
        // ★ 驱动回调线程只更新这两个字段 + 置脏；命中判定/重绘挪到渲染线程，
        //   避免阻塞鼠标事件链造成拖选"惯性"（输入框拖选之所以跟手就是这么做的）。
        private int _histDragX, _histDragY;
        private volatile bool _histSelDirty;

        // 上次绘制历史正文时的快照：命中判定和高亮都用它，保证和屏幕严格一致。
        private List<KeyValuePair<string, bool>> _histFlat;
        private int _histFirstLine;                  // 顶部可见行在 flat 中的索引
        private int _histVisibleLines;               // 可见行数
        private int _histPadTop;                     // 正文区顶部内边距
        private float[] _histLineDrawX;              // 每个可见 vi 的绘制起点 X（屏幕坐标）

        private const int CLIP_CARD_H = 26;  // 每张卡片高度
        private const int CLIP_MAX_VISIBLE = 3;  // 面板里同时显示几张

        public ControlOverlay()
        {
            // 防截屏开关文件：和 AgentBridge/守门人同一个状态目录。
            // 后端设置面板写这个文件，渲染循环轮询它，实时切换防截屏。
            string stateDir = Path.Combine(
                Environment.GetEnvironmentVariable("DSH_HOME") ?? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh"),
                "whale-pencil");
            _antiCaptureFile = Path.Combine(stateDir, "anti-capture.json");

            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.Black;
            DoubleBuffered = true;
            AutoScaleMode = AutoScaleMode.None;

            Bounds = new Rectangle(0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TRANSPARENT;
                return cp;
            }
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE)
            {
                m.Result = (IntPtr)MA_NOACTIVATE;
                return;
            }

            // 外面复制了东西 → 内部备份一份（只读，不写回系统）
            if (m.Msg == WM_CLIPBOARDUPDATE)
            {
                OnSystemClipboardChanged();
            }

            base.WndProc(ref m);
        }

        // 系统剪切板变化：把文本读一份存进内部剪切板
        private void OnSystemClipboardChanged()
        {
            try
            {
                if (_clipStore == null) return;
                if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return;

                string text = ReadSystemClipboardText();
                if (string.IsNullOrEmpty(text)) return;
                if (text.Trim().Length == 0) return;

                if (_clipStore.Add(text))
                {
                    _clipStore.Save();
                    _dirty = true;
                }
            }
            catch { }
        }

        // 读系统剪切板的文本（只读）
        private static string ReadSystemClipboardText()
        {
            try
            {
                if (!OpenClipboard(IntPtr.Zero)) return null;

                try
                {
                    IntPtr h = GetClipboardData(CF_UNICODETEXT);
                    if (h == IntPtr.Zero) return null;

                    IntPtr p = GlobalLock(h);
                    if (p == IntPtr.Zero) return null;

                    try
                    {
                        return System.Runtime.InteropServices.Marshal.PtrToStringUni(p);
                    }
                    finally
                    {
                        GlobalUnlock(h);
                    }
                }
                finally
                {
                    CloseClipboard();
                }
            }
            catch { return null; }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);

            AutoScaleMode = AutoScaleMode.None;
            Bounds = new Rectangle(0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            TopMost = true;

            RecalcInputLayout();

            // 内部剪切板：读回上次的内容，并开始监听外面复制
            _clipStore = new ClipboardStore(AppDomain.CurrentDomain.BaseDirectory);
            _clipStore.Load();

            // 加载自带词库（失败也能用，只是没有候选）
            _dict = new PinyinDictionary();
            _dict.Load(AppDomain.CurrentDomain.BaseDirectory);
            _ime = new VirtualIme(_dict);

            InstallEscHook();

            // 连 DSH 的消息通道。读不到 bridge.json 就是独立运行，
            // 按钮保持空转形态，点发送没有反应（不报错，因为这不是错误状态）。
            _bridge = new AgentBridge();
            _bridge.Attach();

            // 上半屏的会话列表 + 对话历史。
            // 它和桥接层共用同一个连接（走它发 HTTP），不单独开一条。
            _history = new HistoryPanel();
            _history.Start(_bridge);
            RecalcHistoryLayout(GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));

            // agent 的提问面板。它自己轮询桥接层，有问题就出现在左半屏下半屏。
            _question = new QuestionPanel();
            // 提问按「当前选中的会话」过滤：只画这个会话的提问，
            // 切到别的会话就看不到别人会话的问题。
            _question.GetSessionId = () => _history == null ? "" : _history.SelectedId;
            _question.Changed = () =>
            {
                RecalcQuestionLayout(GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
                if (_question.HasQuestion)
                {
                    // 提问出现时自动把输入框滑出并聚焦 —— 输入框此刻是「自定义回答区」，
                    // 用户可以直接打字，不必先双击唤醒。
                    if (_inputState == InputState.Hidden)
                    {
                        _inputState = InputState.Focused;
                        _focusTick = Environment.TickCount;
                        _caretBlink = 0;
                        _questionAutoOpened = true;
                    }
                }
                else if (_questionAutoOpened)
                {
                    // 当前会话没有提问了（切到别的会话 / 问题已答）：
                    // 收回那个「因提问自动滑出」的输入框，输入栏就不在别的会话残留。
                    // 只收回空的输入框；用户在里面打了字就留着，绝不误清。
                    if (_ime == null || _ime.IsEmpty)
                    {
                        _inputState = InputState.Hidden;
                        _clipboardOpen = false;
                        _questionAutoOpened = false;
                    }
                }
                _dirty = true;
            };
            _question.Start(_bridge);
            RecalcQuestionLayout(GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));

            // 开始监听系统剪切板（外面一复制就通知我们）
            try { AddClipboardFormatListener(Handle); } catch { }

            // 驱动必须能创建上下文，否则直接退出并提示
            // 鼠标真正的形状由我们画
            _driver = new InterceptionDriver();
            if (!_driver.Attach(OnOwnMove, OnAiMove, OnOwnButton, OnOwnWheel, OnOwnRightButton))
            {
                MessageBox.Show(
                    "无法使用 Interception 驱动。\n\n" +
                    "请先预配置，然后重启计算机。",
                    "AI 控制转移", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Close();
                return;
            }

            // 启动时两个指针都从当前鼠标位置起步
            _ringX = _driver.StartX; _ringY = _driver.StartY;
            _realX = _driver.StartX; _realY = _driver.StartY;

            // ---- 两个指针小窗 ----
            // 蓝环和真光标各自独立一个 80x80 分层窗。
            // 鼠标移动时只 SetWindowPos/提交这两个小窗（共 1.2 万像素），
            // 主窗口保持不动 —— 这是「跟手不掉帧」的唯一办法。
            // 窗口顺序：真光标在上（比蓝环更该看得清）。
            _ringWin = new PointerWindow(POINTER_WIN_SIZE, POINTER_WIN_SIZE, DrawRingContent);
            _ringWin.Show();

            _cursorWin = new PointerWindow(POINTER_WIN_SIZE, POINTER_WIN_SIZE, DrawCursorContent);
            _cursorWin.Show();

            // ---- 输入区独立小窗 ----
            // 打字时只重绘这一块（约 700x360 = 25 万像素），
            // 而不是主窗口的 132 万像素。
            _inputWin = new PointerWindow(
                Math.Max(1, _inputWinRect.Width),
                Math.Max(1, _inputWinRect.Height),
                DrawInputContent);
            _inputWin.Show();

            // 权限菜单窗：初始隐藏在屏幕外，右键会话目录时才移进来。
            _menuWin = new PointerWindow(MENU_W, MENU_H, DrawPermissionMenu);
            _menuWin.Show();
            _menuWin.MoveTo(-1000, -1000);

            UpdatePointerWindows(force: true);
            RepaintInputWindow();

            // 历史区小窗（尺寸由 RecalcHistoryLayout 算好）
            ResizeHistoryWindowIfNeeded();

            // ---- 光晕独立透明层 ----
            // 全屏大小，点击穿透（clickThrough: true）。
            //
            // ★ z 序契约（自下而上）：
            //     主覆盖层（最底）→ 历史窗/输入窗 → 光晕层 → 蓝环 → 真光标（最顶）
            //
            //   实现方式：创建顺序即初始 z 序 —— 主覆盖层最先创建（构造时
            //   就存在），历史窗/输入窗次之，光晕层在这里创建，指针窗最后
            //   由 RaisePointersTopmost 压顶。光晕层创建后**必须再调一次**
            //   RaisePointersTopmost，否则本轮新增的光晕层会压在指针上面。
            _glowWin = new PointerWindow(
                GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
                DrawGlowContent, clickThrough: true);
            _glowWin.Show();

            // 指针必须压在光晕层之上 → 最后统一提一次（z 序契约的最上两层）。
            RaisePointersTopmost();

            // 防截屏：所有窗口建好后立刻按开关应用一次（之后由渲染循环轮询变化）。
            try
            {
                bool ac = false;
                if (File.Exists(_antiCaptureFile))
                {
                    string txt = File.ReadAllText(_antiCaptureFile);
                    ac = txt.IndexOf("\"enabled\"", StringComparison.Ordinal) >= 0
                         && txt.IndexOf("true", StringComparison.Ordinal) >= 0;
                }
                ApplyAntiCapture(ac);
                _antiCaptureTick = Environment.TickCount;
            }
            catch { }

            var t = new Thread(RenderLoop);
            t.IsBackground = true;
            t.Start();
        }

        /// <summary>
        /// 把两个指针窗提到最上层。
        ///
        /// ★ 蓝环/真光标各自是独立分层窗，但它们的 z 序由「最近一次
        ///   SetWindowPos / Show」决定。历史窗、光晕层一旦重建或显示，
        ///   就会压到指针上面 —— 用户看到的是「蓝环掉到历史面板下面」。
        ///   所以凡是别的窗动了层级，都调一下这个，保证指针永远置顶。
        /// </summary>
        private void RaisePointersTopmost()
        {
            try
            {
                if (_ringWin != null) _ringWin.RaiseTopmost();
                if (_cursorWin != null) _cursorWin.RaiseTopmost();
            }
            catch { }
        }

        // ================= 光晕独立透明层 =================

        /// <summary>
        /// 光晕层的内容：agent 在跑时，四周蓝色呼吸光晕。
        /// 只画光晕，不画黑底 —— 这层是透明的，黑底仍在主覆盖层位图里。
        /// AgentRunning 为 false 时整层清空，等于隐形。
        /// </summary>
        private void DrawGlowContent(Graphics g)
        {
            g.Clear(Color.Transparent);
            DrawEdgeGlow(g, _glowWin.Width, _glowWin.Height);
        }

        /// <summary>
        /// 按呼吸节拍重绘光晕层。只在光晕真的在呼吸（AgentRunning）且
        /// 帧号推进时提交；翻转（出现/消失）由调用方用 force 兜底。
        /// </summary>
        private void UpdateGlowWindow(bool force)
        {
            if (_glowWin == null) return;

            bool running = _bridge != null && _bridge.AgentRunning;
            if (!running)
            {
                // 光晕该消失：只在「上一帧还画着」时清一次，之后不再碰它。
                if (_lastGlowFrame != -1)
                {
                    _lastGlowFrame = -1;
                    try { _glowWin.Repaint(0, 0); } catch { }
                }
                return;
            }

            int frame = Environment.TickCount / 50;
            if (!force && frame == _lastGlowFrame) return;
            _lastGlowFrame = frame;
            try { _glowWin.Repaint(0, 0); } catch { }
        }

        // ================= 指针小窗的内容 =================
        //
        // 坐标原点在 80x80 窗口的左上角，所以要把世界坐标
        // 减掉窗口左上角，换算到窗口内。窗口左上角 = 指针坐标 - 40。

        /// <summary>蓝环的内容：随悬停变形（I 形 / 箭头 / 圆环）。</summary>
        private void DrawRingContent(Graphics g)
        {
            // ★ 指针窗的 Graphics 默认 SmoothingMode=None —— 不开抗锯齿的话，
            //   圆环/箭头边缘在亮背景上就是"毛毛刺刺"的坑洼。输入窗/历史窗的
            //   回调都自己开了，唯独这里漏了。补上，三种形态一起变平滑。
            g.SmoothingMode = SmoothingMode.AntiAlias;

            int hint = GetRingHover(_ringX, _ringY);
            // 现有三个绘制函数都接受 (g, x, y)，坐标系就是传进去的那个 g 的，
            // 所以只要给窗口内坐标即可，不用改它们。
            float ox = RING_WIN_CX, oy = RING_WIN_CY;

            if (hint == 1)
                DrawTextCursor(g, ox, oy);
            else if (hint == 2)
                DrawPointerArrow(g, ox, oy);
            else
                DrawRing(g, ox, oy);
        }

        /// <summary>真光标的内容：白色箭头（热点在指尖）。</summary>
        private void DrawCursorContent(Graphics g)
        {
            DrawWhiteArrow(g, RING_WIN_CX - 2f, RING_WIN_CY - 2f);
        }

        // ================= 输入区小窗 =================

        /// <summary>
        /// 画输入区的全部内容（候选栏 + 输入框 + 按钮）。
        ///
        /// ★ 关键坑：不能用 Graphics.TranslateTransform。
        ///   输入框里的文字用的是 TextRenderer.DrawText，那是 **GDI** ——
        ///   它**不遵循** GDI+ 的 TranslateTransform。结果就是框被平移了、
        ///   文字却还画在原来的屏幕坐标上，于是整块文字跑到小窗外面
        ///   （实测现象：输入框是空的，一个字都不显示）。
        ///   候选栏用的是 DrawString（GDI+），它会跟随变换，所以看起来"只有
        ///   正文消失"——这个差异正是线索。
        ///
        ///   做法：绘制期间把所有坐标字段临时减掉窗口偏移，
        ///   这样 TextRenderer 和 DrawString 都在同一个"小窗局部坐标"下工作。
        ///   画完立刻还原，不影响别的代码。
        /// </summary>
        private void DrawInputContent(Graphics g)
        {
            if (_inputWinRect.Width <= 0 || _inputWinRect.Height <= 0) return;

            int dx = -_inputWinRect.X;
            int dy = -_inputWinRect.Y;

            // ---- 临时把所有绘制用的矩形平移到窗口局部坐标 ----
            Rectangle saveBox = BoxRect, saveBtn = BtnRect, saveCand = CandRect;
            Rectangle saveTrash = TrashRect, saveZone = ZoneRect, saveSkip = SkipRect;

            _drawingInput = true;
            try
            {
                BoxRect = Offset(BoxRect, dx, dy);
                BtnRect = Offset(BtnRect, dx, dy);
                CandRect = Offset(CandRect, dx, dy);
                TrashRect = Offset(TrashRect, dx, dy);
                SkipRect = Offset(SkipRect, dx, dy);
                ZoneRect = Offset(ZoneRect, dx, dy);

                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

                // 候选栏会往 _candRects 里塞命中矩形，先清掉（画完再还原）
                _candRects.Clear();

                DrawInputBox(g);

                // ⚠ DrawInputBox 内部可能因行数变化调 RecalcInputLayout，
                //   那会把 BoxRect/CandRect 重置回**屏幕坐标** ——
                //   之后画候选栏就会画到小窗外。这里补一次平移兜住。
                BoxRect = Offset(saveBox, dx, dy);
                BtnRect = Offset(saveBtn, dx, dy);
                CandRect = Offset(saveCand, dx, dy);
                TrashRect = Offset(saveTrash, dx, dy);
                SkipRect = Offset(saveSkip, dx, dy);
                ZoneRect = Offset(saveZone, dx, dy);

                if (_clipboardOpen && _slide > 0.001f)
                {
                    float ez = 1f - (float)Math.Pow(1f - _slide, 3);
                    int dyc = (int)((1f - ez) * (CAND_H + _boxH + 80));
                    var boxForClip = new Rectangle(BoxRect.X, BoxRect.Y + dyc,
                                                   BoxRect.Width, _boxH);

                    // ★ 剪切板面板定位用的是 PanelLeft（屏幕坐标字段，绘制时
                    //   不在上面那批平移名单里）。这里临时把它平移到局部坐标，
                    //   画完还原 —— 否则面板横向歪掉 _inputWinRect.X。
                    int savePanelLeft = PanelLeft;
                    PanelLeft = savePanelLeft + dx;
                    try
                    {
                        DrawClipboardPanel(g, boxForClip, ez);
                    }
                    finally { PanelLeft = savePanelLeft; }

                    // 面板写出的命中矩形（卡片/清空按钮）目前是局部坐标，
                    // 点击判定用的是屏幕坐标 —— 画完换算回去，点和画才对得上。
                    if (_clipClearRect.Width > 0)
                        _clipClearRect = Offset(_clipClearRect, -dx, -dy);
                    for (int i = 0; i < _clipCardRects.Count; i++)
                        _clipCardRects[i] = Offset(_clipCardRects[i], -dx, -dy);
                }

                // ★ 候选栏命中矩形同理：DrawInputBox 在局部坐标里画，
                //   填出的 cell 也是局部坐标 —— 悬停变形（GetRingHover）和
                //   点击选择（HitCandidate）都用屏幕坐标判定，不换算的话
                //   「蓝环悬停不变箭头、点候选没反应」。
                for (int i = 0; i < _candRects.Count; i++)
                    _candRects[i] = Offset(_candRects[i], -dx, -dy);
            }
            finally
            {
                // 还原成**屏幕坐标**。
                // 不能简单写回 saveBox 的旧值：DrawInputBox 可能因为行数变化
                // 改了 _boxH，旧高度已经不对了。直接让布局重算一次最稳。
                //
                // ⚠ 必须先清 _drawingInput：RecalcInputLayout 会调
                //   ResizeInputWindowIfNeeded，被这个标志挡住就永远不会重建。
                _drawingInput = false;
                try { RecalcInputLayout(); }
                catch
                {
                    BoxRect = saveBox; BtnRect = saveBtn; CandRect = saveCand;
                    TrashRect = saveTrash; SkipRect = saveSkip; ZoneRect = saveZone;
                }
                // ⚠ 不再恢复 _candRects 的旧快照：
                //   旧逻辑把「本帧刚画好、已换算回屏幕坐标」的候选矩形
                //   覆盖成上一帧的，悬停/点击判定就用错了帧的数据。
                //   本帧矩形是最新的，保留即可。
            }
        }

        private static Rectangle Offset(Rectangle r, int dx, int dy)
        {
            if (r.Width <= 0 || r.Height <= 0) return r;
            return new Rectangle(r.X + dx, r.Y + dy, r.Width, r.Height);
        }

        // ================= 历史区小窗 =================

        /// <summary>
        /// 画历史区（会话列表 + 对话内容）。
        ///
        /// ★ 和输入区同一个坑：TextRenderer(GDI) 不遵循 GDI+ 变换，
        ///   所以不能用 TranslateTransform，要把坐标字段临时平移到局部坐标。
        ///   历史区的文字我已经全部改成 DrawString（为了支持 alpha），
        ///   但选中高亮的 FillRectangle 和标题都在用 SideRect/TextRect，
        ///   统一平移最稳。
        /// </summary>
        private void DrawHistoryContent(Graphics g)
        {
            if (_histWinRect.Width <= 0 || _histWinRect.Height <= 0) return;

            int dx = -_histWinRect.X;
            int dy = -_histWinRect.Y;

            Rectangle saveSide = _history.SideRect, saveText = _history.TextRect;

            _drawingHistory = true;
            try
            {
                _history.SideRect = Offset(saveSide, dx, dy);
                _history.TextRect = Offset(saveText, dx, dy);

                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

                DrawHistory(g);
            }
            finally
            {
                _history.SideRect = saveSide;
                _history.TextRect = saveText;
                _drawingHistory = false;
            }
        }

        private bool _resizingHistWin;

        /// <summary>
        /// 历史区尺寸变了就重建窗口（位图在构造时定死）。
        ///
        /// ★ 重建涉及 Dispose 旧窗口 + new 新窗口，必须和绘制互斥，
        ///   否则渲染线程可能正好在旧窗口上 Clear —— 就是之前那个
        ///   Graphics.Clear 崩 的来源。这里用旧窗口的 SyncRoot 加锁。
        /// </summary>
        private void ResizeHistoryWindowIfNeeded()
        {
            if (_history == null) return;
            if (_resizingHistWin || _drawingHistory) return;
            if (_histWinRect.Width <= 0 || _histWinRect.Height <= 0) return;

            if (_histWin != null
                && _histWin.Width == _histWinRect.Width
                && _histWin.Height == _histWinRect.Height) return;

            _resizingHistWin = true;
            try
            {
                object gate = _histWin != null ? _histWin.SyncRoot : null;
                if (gate != null) Monitor.Enter(gate);
                try
                {
                    try { if (_histWin != null) _histWin.Dispose(); } catch { }
                    _histWin = null;
                    _histWin = new PointerWindow(_histWinRect.Width, _histWinRect.Height,
                                                 DrawHistoryContent);
                    _histWin.Show();
                    _histWin.Repaint(_histWinRect.X, _histWinRect.Y);
                }
                finally
                {
                    if (gate != null) Monitor.Exit(gate);
                }

                // 新窗口会抢到最上层 → 恢复 z 序契约：
                // 光晕层压回历史窗之上，指针压回一切之上。
                if (_glowWin != null) _glowWin.RaiseTopmost();
                RaisePointersTopmost();
            }
            finally { _resizingHistWin = false; }
        }

        /// <summary>
        /// 立即重绘历史小窗（用户的直接操作，不等指纹比对）。
        ///
        /// ★ 故意**不**用 BeginInvoke 切线程。
        ///   MoveTo 内部已经有锁，本身是线程安全的；
        ///   而 BeginInvoke 会让驱动线程排队等 UI 线程 —— UI 线程正忙在
        ///   渲染循环里时就会卡住整个鼠标事件链（用户体感是"卡死"）。
        ///   改成直接调、靠锁串行化，就没有这个等待。
        /// </summary>
        private void RepaintHistoryNow()
        {
            if (_histWin == null || _histWinRect.Width <= 0) return;
            try
            {
                _histWin.Repaint(_histWinRect.X, _histWinRect.Y);
                if (_history != null) _histContentStamp = _history.ContentStamp();
            }
            catch { }
        }

        /// <summary>
        /// 历史内容变了就重绘小窗。
        ///
        /// ★ 为什么用「指纹」而不是直接每帧重绘：
        ///   历史文字有上万字符，每帧重画会卡。这里只比较
        ///   「会话数 + 消息数 + 选中项 + 明暗状态」，变了才重画。
        ///   这样加载完成的那一刻会自动显示出来，不需要用户双击。
        /// </summary>
        private void RepaintHistoryIfChanged()
        {
            if (_histWin == null || _history == null) return;
            if (_histWinRect.Width <= 0 || _histWinRect.Height <= 0) return;

            int stamp = _history.ContentStamp();
            if (stamp == _histContentStamp) return;
            _histContentStamp = stamp;
            _histWin.Repaint(_histWinRect.X, _histWinRect.Y);
        }

        /// <summary>重绘输入区小窗（位置固定，只重画内容）。</summary>
        private void RepaintInputWindow()
        {
            if (_inputWin == null) return;
            if (_inputWinRect.Width <= 0 || _inputWinRect.Height <= 0) return;

            // 不切线程：MoveTo 内部有锁，直接调即可。
            // 用 BeginInvoke 反而会让驱动线程排队等 UI 线程，卡住鼠标事件链。
            try { _inputWin.Repaint(_inputWinRect.X, _inputWinRect.Y); }
            catch { }
        }

        /// <summary>
        /// 输入框高度会随内容行数变化（1-3 行自适应），
        /// 小窗尺寸必须跟着重建 —— PointerWindow 的位图在构造时就定死了。
        /// </summary>
        private bool _resizingInputWin;

        private void ResizeInputWindowIfNeeded()
        {
            if (_inputWin == null) return;
            // ⚠ 防递归：重建窗口会触发 Repaint → 绘制 → RecalcInputLayout
            //    → 又回到这里。绘制期间一律不重建。
            if (_resizingInputWin || _drawingInput) return;
            if (_inputWinRect.Width <= 0 || _inputWinRect.Height <= 0) return;

            // 重建窗口（不再切线程：BeginInvoke 会让驱动线程排队等 UI，
            // 卡住鼠标；改成直接建，本方法只在 UI 线程和驱动的点击回调里出现，
            // 且带 _resizing 标志防重入）
            if (_inputWin.Width == _inputWinRect.Width
                && _inputWin.Height == _inputWinRect.Height) return;

            _resizingInputWin = true;
            try
            {
                // 和绘制互斥：否则渲染线程可能正在旧窗口上 Clear
                object gate = _inputWin.SyncRoot;
                Monitor.Enter(gate);
                try
                {
                    try { _inputWin.Dispose(); } catch { }
                    _inputWin = new PointerWindow(_inputWinRect.Width, _inputWinRect.Height,
                                                  DrawInputContent);
                    _inputWin.Show();
                    _inputWin.Repaint(_inputWinRect.X, _inputWinRect.Y);
                }
                finally { Monitor.Exit(gate); }

                // 新窗口会抢到最上层 → 恢复 z 序契约：
                // 光晕层压回输入窗之上，指针压回一切之上。
                if (_glowWin != null) _glowWin.RaiseTopmost();
                RaisePointersTopmost();
            }
            finally { _resizingInputWin = false; }
        }

        /// <summary>白色鼠标箭头（原来内联在 RenderLayered 里，原样搬出来）。</summary>
        private static void DrawWhiteArrow(Graphics g, float x, float y)
        {
            using (var path = ArrowPath(x, y))
            {
                using (var fill = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                    g.FillPath(fill, path);
                using (var pen = new Pen(Color.FromArgb(230, 20, 20, 20), 1.6f))
                {
                    pen.LineJoin = LineJoin.Round;
                    g.DrawPath(pen, path);
                }
            }
        }

        /// <summary>
        /// 把两个小窗移到指针当前位置。
        /// 位置没变且形状没变时直接跳过 —— 避免无谓的 GDI 提交。
        /// </summary>
        private void UpdatePointerWindows(bool force = false)
        {
            if (_ringWin == null || _cursorWin == null) return;

            // 蓝环：左上角 = 指针 - 40
            int rx = (int)_ringX - POINTER_WIN_SIZE / 2;
            int ry = (int)_ringY - POINTER_WIN_SIZE / 2;
            int hint = GetRingHover(_ringX, _ringY);

            // 呼吸：蓝边每 ~50ms 明暗变化一次。位置没变也要重绘，
            // 否则停在原地时蓝环就"死"了。
            int breathFrame = Environment.TickCount / 50;
            bool breathTick = breathFrame != _lastRingBreathFrame;
            if (breathTick) _lastRingBreathFrame = breathFrame;

            if (force || rx != _lastRingWinX || ry != _lastRingWinY
                || hint != _lastRingHint || breathTick)
            {
                _lastRingWinX = rx;
                _lastRingWinY = ry;
                _lastRingHint = hint;
                _ringWin.MoveTo(rx, ry);
                // 蓝环每次动都提一次顶：保证它永远压在历史窗、光晕层之上
                _ringWin.RaiseTopmost();
            }

            // 真光标：同样居中
            int cx = _realX - POINTER_WIN_SIZE / 2;
            int cy = _realY - POINTER_WIN_SIZE / 2;
            if (force || cx != _lastCursorWinX || cy != _lastCursorWinY)
            {
                _lastCursorWinX = cx;
                _lastCursorWinY = cy;
                _cursorWin.MoveTo(cx, cy);
                // 真光标最后提 → 压在蓝环之上（它比蓝环更该看得清）
                _cursorWin.RaiseTopmost();
            }
        }

        // 计算输入框与触发区的位置（屏幕坐标）
        // 框高随内容行数变化：1 行 = 1 行高，最多 3 行，超过就固定 3 行只滚动。
        private void RecalcInputLayout()
        {
            int w = GetSystemMetrics(SM_CXSCREEN);
            int h = GetSystemMetrics(SM_CYSCREEN);

            // 三者（输入框 / 候选栏 / 剪切板）宽度完全一致，都是 BOX_W。
            // 发送按钮不算在内，它悬挂在输入框右侧【外面】。
            int areaW = BOX_W;
            int left = (w - areaW) / 2;

            int top = h - BOX_BOTTOM_MARGIN - _boxH;

            BoxRect = new Rectangle(left, top, BOX_W, _boxH);
            // 圆形发送按钮：紧贴输入框右侧外部，垂直居中
            BtnRect = new Rectangle(left + BOX_W + 12, top + (_boxH - BTN_D) / 2, BTN_D, BTN_D);

            // 垃圾桶按钮：发送按钮右边，只有「内容待插话」时才出现（见 _pendingSteer）。
            // 位置固定算好，不显示时也不参与命中判定。
            TrashRect = new Rectangle(
                BtnRect.Right + 8,
                top + (_boxH - TRASH_D) / 2,
                TRASH_D, TRASH_D);

            // 跳过按钮：提问态才显示，位于发送按钮【右边】（圆角矩形）。
            // 和垃圾桶同位置、互斥显示（垃圾桶只在待插话时出现，提问态不会同时成立）。
            SkipRect = new Rectangle(
                BtnRect.Right + 8,
                top + (_boxH - SKIP_H) / 2,
                SKIP_W, SKIP_H);

            // 触发区：覆盖输入框和按钮及上方空间
            int zoneTop = Math.Min(top - CAND_H - 20, h - TRIGGER_ZONE_H);
            ZoneRect = new Rectangle(left - 100, zoneTop, BOX_W + BTN_D + 60 + 160, h - zoneTop);

            // 候选栏：和输入框同宽、左对齐
            CandRect = new Rectangle(left, top - CAND_H - 10, BOX_W, CAND_H);

            // 输入框、候选栏、剪切板三者共用这一个横向范围
            PanelLeft = left;
            PanelWidth = BOX_W;

            // ---- 输入区小窗的范围 ----
            // ★ 小窗范围给大一点没关系，**但不能在里面画黑底**：
            //   黑底两层叠加 = 双重变暗（实测踩到，屏幕上出现一块明显更黑的矩形）。
            //   现在小窗只画输入框本身，空白处保持透明，
            //   透明区域会正确透出主窗口的黑底，看不出边界。
            //
            // ★ 必须算上「滑出动画的位移」：DrawInputBox 里
            //   dy = (1-ease)*(CAND_H+_boxH+80)，动画中途整个框会往下移。
            //   不算进去的话动画过程中框会被裁掉一半（实测输入框只剩窄窄一条）。
            int slideMax = CAND_H + _boxH + 80;

            // ★ 窗顶必须把剪切板面板也留出来：候选栏(3排) 之上还有
            //   「剪切板标题 + 3 张卡片 + 8px 底边距 + 8px 面板间隙」。
            //   以前只留候选栏，剪切板面板画到窗顶之外 → 被 "top<8 压回 y=8"
            //   的旧兜底压进候选栏位置（实测重叠）。
            int clipPanelMaxH = 26 /*标题*/ + CLIP_MAX_VISIBLE * CLIP_CARD_H + 8;
            int winTop = top - CAND_H * 3 - clipPanelMaxH - 24;
            if (winTop < 0) winTop = 0;

            int winBottom = top + _boxH + slideMax + 20;
            if (winBottom > h) winBottom = h;

            int winLeft = left - 60;                     // 给状态圈留位置
            if (winLeft < 0) winLeft = 0;
            // 右边界要同时包住垃圾桶和更宽的跳过按钮（取两者最右）。
            int winRight = Math.Max(TrashRect.Right, SkipRect.Right) + 16;
            if (winRight > w) winRight = w;

            _inputWinRect = new Rectangle(winLeft, winTop,
                                          winRight - winLeft, winBottom - winTop);

            // 小窗尺寸跟着变了 → 需要重建（PointerWindow 尺寸固定）
            ResizeInputWindowIfNeeded();

            // ---- 上半屏：会话列表 + 对话历史 ----
            // 用户要求放上半屏、左侧一小块选会话。
            // 高度取屏幕上半部分的一半多一点，给下方输入框留足空间。
            RecalcHistoryLayout(w, h);
        }

        // 历史面板的矩形：左侧窄条（会话列表）+ 右侧大块（对话内容）
        private void RecalcHistoryLayout(int w, int h)
        {
            if (_history == null) return;

            // 整体区域：左右各留 40px、顶部留 40px，高度取屏幕的 40%。
            // 不能太大 —— 下半屏要放输入框、候选栏和剪切板面板，
            // 两块重叠会互相盖（实测：46% 时剪切板面板顶进历史区）。
            // 40% + 顶部40 + 底部留白，正好给下半屏的输入簇留足空间。
            int marginX = 40;
            int marginTop = 40;
            int panelW = w - marginX * 2;
            int panelH = (int)(h * 0.40);

            int sideW = 190;      // 左侧会话列表宽度
            int gap = 16;

            _history.SideRect = new Rectangle(marginX, marginTop, sideW, panelH);
            _history.TextRect = new Rectangle(
                marginX + sideW + gap, marginTop,
                panelW - sideW - gap, panelH);

            // ---- 历史区小窗的范围 ----
            // 正好包住 SideRect + TextRect（中间 16px 间隙也包进去，
            // 反正那部分是透明的，不会产生视觉边界）。
            int winLeft = _history.SideRect.Left;
            int winTop = _history.SideRect.Top;
            int winRight = _history.TextRect.Right;
            int winBottom = _history.SideRect.Bottom;

            var next = new Rectangle(winLeft, winTop,
                                     winRight - winLeft, winBottom - winTop);
            if (next != _histWinRect)
            {
                _histWinRect = next;
                ResizeHistoryWindowIfNeeded();
                // 历史窗重建会抢到最上层 → 恢复 z 序契约：
                // 历史窗必须在光晕层之下、蓝环/真光标在一切之上。
                if (_glowWin != null) _glowWin.RaiseTopmost();   // 光晕层压回历史窗之上
                RaisePointersTopmost();                          // 指针压回一切之上
            }
        }

        // 输入框、候选栏、剪切板三者共用的横向范围（保证宽度和左右边界一致）
        private int PanelLeft;
        private int PanelWidth;

        // 驱动收到物理位移 -> 蓝环
        private void OnOwnMove(int dx, int dy)
        {
            _ringX = Clamp(_ringX + dx, 0, GetSystemMetrics(SM_CXSCREEN) - 1);
            _ringY = Clamp(_ringY + dy, 0, GetSystemMetrics(SM_CYSCREEN) - 1);
            UpdateInputState();

            // 拖选中：更新选区
            if (_dragStartChar >= 0) OnOwnDrag();

            // 历史正文拖选：更新活动端
            if (_histDragging) OnHistDrag();

            // ★ 只让指针小窗跟着动，**不**把主窗口标脏。
            //   主窗口有 1920x1080，标脏就等于每帧重绘整屏 ——
            //   那正是圆环掉帧的原因。指针现在是独立小窗，自己更新。
        }

        // ================= 历史面板的点击处理 =================
        // 返回 true 表示这次点击被历史面板消化掉了，不再往下传。
        //
        // 规则（用户要求）：
        //   · 在面板区域内双击 → 切换「极淡 / 明显」
        //   · 点左侧列表里的某一项 → 切到那个会话（发送目标也跟着换）
        //   · 其它地方单击 → 吞掉，避免误触发输入框
        private bool HandleHistoryClick(int mx, int my)
        {
            var side = _history.SideRect;
            var text = _history.TextRect;

            bool inSide = side.Contains(mx, my);
            bool inText = text.Contains(mx, my);
            if (!inSide && !inText) return false;

            int now = Environment.TickCount;
            bool isDouble = now - _historyDblTick <= HISTORY_DBL_MS;
            _historyDblTick = now;

            if (isDouble)
            {
                _history.ToggleBright();
                // 淡出/亮起后选区都失效，避免切换后高亮错位
                _histSelActive = false;
                _histDragging = false;
                // 历史区有自己的小窗，直接重绘它（不等 render 循环的指纹）
                RepaintHistoryNow();
                _dirty = true;
                return true;
            }

            // 正文区（亮态）：开始拖选文字（蓝环此时画成 I 形光标）。
            // 单击清掉旧选区并落下锚点；拖动在 OnHistDrag 里更新活动端。
            if (inText && _history.Bright)
            {
                int l, c;
                if (HistHitTest(mx, my, out l, out c))
                {
                    _hsALine = _hsBLine = l;
                    _hsAChar = _hsBChar = c;
                    _histSelActive = false;
                    _histDragging = true;
                    RepaintHistoryNow();
                }
                return true;   // 面板内点击一律吞掉
            }

            // 左侧列表：算出点的是第几个会话。
            // ★ 淡出态（Bright=false）下整块历史区只是"背景"，不可点：
            //   单击不切会话（双击仍由上面的 isDouble 分支处理，用来恢复）。
            if (inSide && _history.Bright)
            {
                int idx = _history.SessionIndexAt(my, SIDE_ROW_H);
                if (idx >= 0)
                {
                    var list = _history.Sessions;
                    if (idx < list.Count)
                    {
                        string id = list[idx].Id;
                        _history.SelectSession(id);
                        // 换会话后旧选区的行索引失效，清掉
                        _histSelActive = false;
                        _histDragging = false;
                        // 发送目标跟着换 —— 这是用户明确要求的
                        if (_bridge != null)
                            _bridge.Post("/api/control-bridge/select?id=" + Uri.EscapeDataString(id), "{}");
                        // 立即重绘：让选中高亮马上跟过去
                        RepaintHistoryNow();
                        _dirty = true;
                    }
                }
            }

            return true;   // 面板内的点击一律吞掉
        }

        // 会话列表每行高度
        private const int SIDE_ROW_H = 34;

        // ================= 提问面板的布局 =================
        // 位置：**左下角**（用户指定）。
        // 只在 agent 提问时出现，用户选完就收起 —— 不是常驻面板。
        private void RecalcQuestionLayout(int w, int h)
        {
            if (_question == null) return;
            if (!_question.HasQuestion)
            {
                _question.Rect = Rectangle.Empty;
                return;
            }

            int marginX = 40;
            int marginBottom = 40;
            // 缩短面板宽度：不再占满左半屏，问题正文靠换行排下去。
            int panelW = 400;
            if (panelW > w - marginX * 2) panelW = w - marginX * 2;
            if (panelW < 300) panelW = 300;

            int textW = panelW - 28;
            int optCount = _question.Options.Count;

            // 问题正文按实际宽度换行后的行数（上界 6 行，再多就截断）。
            int qLines = 1;
            if (!string.IsNullOrEmpty(_question.Question))
            {
                var sz = TextRenderer.MeasureText(_question.Question, QuestionFont,
                    new Size(textW, int.MaxValue),
                    TextFormatFlags.NoPadding | TextFormatFlags.WordBreak);
                qLines = (int)Math.Ceiling((double)sz.Height / QuestionFont.Height);
                if (qLines < 1) qLines = 1;
                if (qLines > 6) qLines = 6;
            }
            _questionTextLines = qLines;

            // 标题 20 + 问题 22/行 + 每项 38 + 底部 14
            int headerH = string.IsNullOrEmpty(_question.Header) ? 0 : 20;
            int panelH = 10 + headerH + qLines * 22 + optCount * 38 + 14;
            int maxH = h - 200;                        // 别顶到屏幕上半屏去
            if (panelH > maxH) panelH = maxH;
            if (panelH < 110) panelH = 110;

            // 左下角：贴着屏幕左边和下边
            int y = h - marginBottom - panelH;

            _question.Rect = new Rectangle(marginX, y, panelW, panelH);
        }

        // 保证「选中会话」会同步给后端（启动后第一次也要对一次）
        private void SyncSelectedSession()
        {
            if (_history == null || _bridge == null) return;
            if (_history.SelectedId == "") return;
            _bridge.Post("/api/control-bridge/select?id=" + Uri.EscapeDataString(_history.SelectedId), "{}");
        }

        // 用户的真实左键：只有当蓝环正处在覆盖层控件上时才有意义
        // AI 的光标坐标完全不参与这里，所以它永远点不到输入框。
        private void OnOwnButton(bool down)
        {
            int mx = (int)_ringX, my = (int)_ringY;

            // ---- 提权审批弹窗 / 权限菜单：最优先，吞掉所有点击 ----
            if (down)
            {
                if (_approvalOpen)
                {
                    if (_approvalAllowRect.Contains(mx, my)) AnswerApproval("allowed-once");
                    else if (_approvalRejectRect.Contains(mx, my)) AnswerApproval("rejected");
                    return;
                }
                if (_menuOpen)
                {
                    int item = PermissionMenuIndexAt(mx, my);
                    if (item >= 0) ApplyPermission(item);
                    ClosePermissionMenu();   // 点菜单项或菜单外都关闭
                    return;
                }
            }

            if (!down)
            {
                // ---- 松开：结束拖选 ----
                if (_sel.IsDragging)
                {
                    // ★ 和拖动时一样把 Y 夹回文本框内（可能拖到了框外）
                    int textTop = BoxRect.Y + TEXT_PAD_V;
                    int textBottom = textTop + BOX_MAX_LINES * LINE_H;
                    int cy = my < textTop ? textTop : (my > textBottom - 1 ? textBottom - 1 : my);

                    _sel.End(CharAtPoint(mx, cy));
                    _dirty = true;
                }
                _dragStartChar = -1;

                // ---- 松开：结束历史正文拖选 ----
                if (_histDragging)
                {
                    int l, c;
                    if (HistHitTest((int)_ringX, (int)_ringY, out l, out c))
                    {
                        _hsBLine = l;
                        _hsBChar = c;
                    }
                    _histDragging = false;
                    _histSelActive = (_hsALine != _hsBLine || _hsAChar != _hsBChar);
                    RepaintHistoryNow();
                }
                return;
            }

            // ---- 提问面板：优先级最高 ----
            // ⚠ agent 在等这个答案，用户点不到就没法继续。
            //   所以放在所有其它判定之前，包括历史面板和输入框。
            if (_question != null && _question.HasQuestion
                && !_question.Rect.IsEmpty && _question.Rect.Contains(mx, my))
            {
                int opt = _question.HitOption(mx, my);
                if (opt >= 0)
                {
                    _question.ClickOption(opt);
                    _dirty = true;
                }
                return;
            }

            // ---- 历史面板 ----
            // ⚠ 必须放在「输入框未出现就直接 return」之前 ——
            //   否则输入框还没弹出时，历史面板永远点不到。
            if (_history != null && _history.Visible && HandleHistoryClick(mx, my))
                return;

            // ---- 输入框还没出现时：双击下方区域才唤醒 ----
            if (_inputState == InputState.Hidden)
            {
                TryWakeByDoubleClick(mx, my);
                return;
            }

            // ---- 剪切板面板：卡片 / 清空 ----
            if (_clipboardOpen)
            {
                int hitCard = HitClipCard(mx, my);
                if (hitCard >= 0)
                {
                    PasteFromCard(hitCard);   // 直接粘进输入框并关闭面板
                    return;
                }

                if (_clipClearRect.Contains(mx, my))
                {
                    ClearClipboard();          // 清空，面板保持打开
                    return;
                }

                // 点输入框：不关闭
                if (BoxRect.Contains(mx, my))
                {
                    _inputState = InputState.Focused;
                    _focusTick = Environment.TickCount;
                    // 继续走下面的"点中输入框"处理（定位光标/开始拖选）
                }
                else
                {
                    // 点其他地方：关闭面板
                    _clipboardOpen = false;
                    _dirty = true;
                    return;
                }
            }

            // ---- 候选栏：点某个候选就选中它 ----
            if (_inputState == InputState.Focused && _ime != null && _ime.HasCandidates)
            {
                int hit = HitCandidate(mx, my);
                if (hit >= 0)
                {
                    _ime.TryChooseCandidate(hit + 1);
                    _dirty = true;
                    return;
                }
            }

            // ---- 提问态：发送按钮=提交自定义回答，跳过按钮=跳过本题 ----
            bool askingNow = _question != null && _question.HasQuestion;
            if (askingNow && _inputState != InputState.Hidden)
            {
                if (SkipRect.Contains(mx, my))      // 发送按钮右边的「跳过」
                {
                    OnSkipQuestion();
                    return;
                }
                if (BtnRect.Contains(mx, my))       // 绿色发送：提交输入框内容作为回答
                {
                    OnAnswerQuestion();
                    return;
                }
            }
            else
            {
                // ---- 发送按钮：按当前形态发送 / 停止 / 插话 ----
                if (_inputState != InputState.Hidden && BtnRect.Contains(mx, my))
                {
                    OnSendButton();
                    return;
                }

                // ---- 垃圾桶：只有「待插话」时才存在、才可点 ----
                if (_inputState != InputState.Hidden && _pendingSteer && TrashRect.Contains(mx, my))
                {
                    OnTrashButton();
                    return;
                }
            }

            // ---- 点中输入框 -> 聚焦 + 开始拖选 ----
            if (_inputState != InputState.Hidden && BoxRect.Contains(mx, my))
            {
                _inputState = InputState.Focused;
                _caretBlink = 0;
                _focusTick = Environment.TickCount;

                int ch = CharAtPoint(mx, my);
                _ime.SetCaret(ch);
                _sel.Clear();
                _sel.Begin(ch);
                _dragStartChar = ch;

                _dirty = true;
                _caretFollowPending = true;
                return;
            }

            // ---- 点在框外 ----
            if (_inputState != InputState.Hidden)
            {
                // 有内容时不能关闭（必须先清空）
                if (_ime != null && !_ime.IsEmpty) return;

                _inputState = InputState.Hidden;
                _clipboardOpen = false;
                _dirty = true;
            }
        }

        // ================= 权限菜单（会话目录右键）=================
        //
        // 用户在左侧会话目录右键 → 弹出该项的三档权限菜单：
        //   仅可查看(read-only) / 工作区内(workspace-write) / 完全权限(danger-full-access)
        // 当前档用蓝色背景高亮。点菜单项切换；点菜单外关闭。
        // 每会话独立：菜单记录所属会话 id，权限从 /sessions 的 permission 字段读。

        private static readonly string[] PERM_IDS = { "read-only", "workspace-write", "danger-full-access" };
        private static readonly string[] PERM_LABELS = { "仅可查看", "工作区内", "完全权限" };

        /// <summary>用户右键（按下/抬起）。按下时处理，抬起忽略。</summary>
        private void OnOwnRightButton(bool down)
        {
            if (!down) return;
            int mx = (int)_ringX, my = (int)_ringY;

            // 审批弹窗开着时右键不弹菜单（避免打架）
            if (_approvalOpen) return;

            // 已开着菜单：点外面关闭（点里面交给左键处理）
            if (_menuOpen)
            {
                if (!_menuRect.Contains(mx, my)) ClosePermissionMenu();
                return;
            }

            // 只在会话目录的行上右键；淡出态整块历史区不可交互
            if (_history == null || !_history.Visible || !_history.Bright) return;
            if (!_history.SideRect.Contains(mx, my)) return;
            int idx = _history.SessionIndexAt(my, SIDE_ROW_H);
            if (idx < 0 || idx >= _history.Sessions.Count) return;

            var entry = _history.Sessions[idx];
            // ★ 权限不靠 /sessions 的 2 秒轮询缓存 —— 右键这一刻即时查一次
            //   （事件触发，低频用户动作），拿到真实档位再画蓝色高亮。
            //   查询失败才回退到列表里那份可能过期的缓存值。
            string perm = QueryPermissionNow(entry.Id);
            if (string.IsNullOrEmpty(perm)) perm = entry.Permission;
            OpenPermissionMenu(entry.Id, perm, mx, my);
        }

        /// <summary>即时查一个会话的权限档（右键事件触发，非轮询）。失败返回空串。</summary>
        private string QueryPermissionNow(string sid)
        {
            if (_bridge == null || string.IsNullOrEmpty(sid)) return "";
            string body = _bridge.Get("/api/control-bridge/permission?id=" + Uri.EscapeDataString(sid));
            if (body == null) return "";
            try { return Json.GetString(body, "permission") ?? ""; }
            catch { return ""; }
        }

        private void OpenPermissionMenu(string sid, string perm, int mx, int my)
        {
            _menuSessionId = sid ?? "";
            _menuCurrentPerm = perm ?? "";
            // 菜单出现在右键点右侧；超出屏幕右边就翻到左侧
            int x = mx + 8;
            if (x + MENU_W > GetSystemMetrics(SM_CXSCREEN) - 8) x = mx - MENU_W - 8;
            int y = my - 4;
            if (y + MENU_H > GetSystemMetrics(SM_CYSCREEN) - 8) y = GetSystemMetrics(SM_CYSCREEN) - MENU_H - 8;
            if (y < 8) y = 8;
            _menuRect = new Rectangle(x, y, MENU_W, MENU_H);
            _menuOpen = true;
            if (_menuWin != null)
            {
                _menuWin.MoveTo(x, y);
                _menuWin.RaiseTopmost();
            }
        }

        private void ClosePermissionMenu()
        {
            _menuOpen = false;
            _menuSessionId = "";
            if (_menuWin != null)
            {
                _menuWin.RaiseTopmost();
                _menuWin.MoveTo(-1000, -1000);   // 移出屏幕隐藏
            }
        }

        /// <summary>菜单内第几项被点中（窗口局部坐标换算回屏幕）。</summary>
        private int PermissionMenuIndexAt(int screenX, int screenY)
        {
            if (!_menuRect.Contains(screenX, screenY)) return -1;
            int rel = screenY - _menuRect.Y - 4;
            int idx = rel / MENU_ITEM_H;
            return (idx >= 0 && idx < MENU_ITEM_COUNT) ? idx : -1;
        }

        /// <summary>把选中档写回该会话（走 bridge，不改 DSH 配置）。</summary>
        private void ApplyPermission(int item)
        {
            if (item < 0 || item >= PERM_IDS.Length) return;
            if (string.IsNullOrEmpty(_menuSessionId)) return;
            string body = "{\"id\":" + JsonQuote(_menuSessionId)
                + ",\"permission\":" + JsonQuote(PERM_IDS[item]) + "}";
            if (_bridge != null) _bridge.Post("/api/control-bridge/permission", body);
            // 立刻更新本地显示，下次 /sessions 刷新也会带真值
            _menuCurrentPerm = PERM_IDS[item];
            _dirty = true;
        }

        /// <summary>菜单窗的绘制回调（坐标系是窗口左上角）。</summary>
        private void DrawPermissionMenu(Graphics g)
        {
            g.Clear(Color.Transparent);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            // 深色圆角底 + 浅描边
            using (var fill = new SolidBrush(Color.FromArgb(238, 28, 34, 46)))
                g.FillRectangle(fill, 0, 0, MENU_W, MENU_H);
            using (var pen = new Pen(Color.FromArgb(200, 120, 150, 200), 1f))
                g.DrawRectangle(pen, 0.5f, 0.5f, MENU_W - 1, MENU_H - 1);

            var font = HistoryFontSmall;   // 复用静态字体，不每帧 new
            for (int i = 0; i < MENU_ITEM_COUNT; i++)
            {
                var row = new Rectangle(4, 4 + i * MENU_ITEM_H, MENU_W - 8, MENU_ITEM_H - 4);
                bool current = PERM_IDS[i] == _menuCurrentPerm;
                if (current)
                {
                    // 当前档：蓝色背景高亮
                    using (var b = new SolidBrush(Color.FromArgb(220, 70, 130, 210)))
                        g.FillRectangle(b, row);
                }
                using (var b = new SolidBrush(current ? Color.White : Color.FromArgb(225, 232, 240)))
                using (var sf = new StringFormat
                {
                    Alignment = StringAlignment.Center,
                    LineAlignment = StringAlignment.Center,
                })
                    g.DrawString(PERM_LABELS[i], font, b, row, sf);
            }
        }

        // ================= 提权审批弹窗（独立通道，不走提问）=================
        //
        // DSH 的审批走 'approval/request' waterfall，bridge 已用独立 hook 接管
        // （installApprovalHook）。覆盖层这轮轮询 /approval 拿待批请求，弹出
        // 一句理由 + 「允许 / 拒绝」两个按钮，作答 POST /approval-answer。
        // 全程不碰提问面板、不碰 storedQuestions。

        /// <summary>轮询提权请求（render 循环每帧调，内部自带节流）。</summary>
        private void PollApproval()
        {
            if (_bridge == null) return;
            int now = Environment.TickCount;
            if (now - _approvalPollTick < 400) return;
            _approvalPollTick = now;

            string sid = _history != null ? _history.SelectedId : "";
            if (string.IsNullOrEmpty(sid))
            {
                if (_approvalOpen) CloseApproval();
                return;
            }
            string body = _bridge.Get("/api/control-bridge/approval?id=" + Uri.EscapeDataString(sid));
            if (body == null)
            {
                if (_approvalOpen) CloseApproval();
                return;
            }
            // 取 "approval":{...} 内层对象；没有就是 {"approval":null}
            string reason = Json.GetString(body, "reason") ?? "";
            string tool = Json.GetString(body, "toolName") ?? "";
            bool has = body.Contains("\"approval\":{");

            if (!has)
            {
                if (_approvalOpen) CloseApproval();
                return;
            }
            if (!_approvalOpen)
            {
                _approvalOpen = true;
                _dirty = true;
            }
            _approvalReason = reason;
            _approvalTool = tool;
        }

        private int _approvalPollTick;
        private string _approvalReason = "";
        private string _approvalTool = "";

        private void CloseApproval()
        {
            _approvalOpen = false;
            _dirty = true;
        }

        private void AnswerApproval(string outcome)
        {
            string sid = _history != null ? _history.SelectedId : "";
            string body = "{\"id\":" + JsonQuote(sid)
                + ",\"outcome\":" + JsonQuote(outcome) + "}";
            if (_bridge != null && !string.IsNullOrEmpty(sid))
                _bridge.Post("/api/control-bridge/approval-answer", body);
            CloseApproval();
        }

        /// <summary>提权弹窗画在主覆盖层上（下半屏，避开历史窗/输入窗）。返回两个按钮的屏幕矩形。</summary>
        private Rectangle DrawApprovalPanel(Graphics g, int w, int h)
        {
            // 左下角，和提问面板同一位置（marginX=40, marginBottom=40）
            int panelW = 400, panelH = 150;
            int x = 40;
            int y = h - 40 - panelH;
            if (y < 120) y = 120;
            var rect = new Rectangle(x, y, panelW, panelH);

            using (var fill = new SolidBrush(Color.FromArgb(242, 26, 32, 44)))
                FillRound(g, fill, rect, 12);
            using (var pen = new Pen(Color.FromArgb(220, 90, 160, 240), 1.6f))
                DrawRound(g, pen, rect, 12);

            // 字体复用静态对象（每帧 new Font 是掉帧根因，见 QuestionFont 注释）
            var font = QuestionFont;
            var small = QuestionFontSmall;
            {
                // 标题行：模仿提问卡片的 header（橙黄提示），对齐用户截图
                string title = "等待审批";
                using (var dot = new SolidBrush(Color.FromArgb(255, 240, 170, 60)))
                    g.FillEllipse(dot, x + 18, y + 18, 8, 8);
                g.DrawString(title, small, new SolidBrush(Color.FromArgb(255, 240, 170, 60)),
                    new PointF(x + 32, y + 12));
                // 分隔线
                using (var sep = new Pen(Color.FromArgb(60, 200, 210, 225), 1f))
                    g.DrawLine(sep, x + 14, y + 38, x + panelW - 14, y + 38);

                string reason = string.IsNullOrEmpty(_approvalReason)
                    ? ("允许本次操作使用 danger-full-access 权限：工具 " + _approvalTool + " 需要更高权限")
                    : _approvalReason;
                reason = reason.Length > 48 ? reason.Substring(0, 48) + "…" : reason;
                g.DrawString(reason, font, new SolidBrush(Color.FromArgb(255, 232, 238, 248)),
                    new RectangleF(x + 18, y + 48, panelW - 36, 48));

                // 两个按钮：和提问卡按钮同款圆角
                _approvalAllowRect = new Rectangle(x + 18, y + panelH - 50, 190, 38);
                _approvalRejectRect = new Rectangle(x + panelW - 208, y + panelH - 50, 190, 38);
                using (var ab = new SolidBrush(Color.FromArgb(235, 46, 52, 60)))
                    FillRound(g, ab, _approvalRejectRect, 8);
                using (var rb = new SolidBrush(Color.FromArgb(240, 235, 238, 244)))
                    FillRound(g, rb, _approvalAllowRect, 8);
                using (var sf = new StringFormat
                {
                    Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center,
                })
                {
                    g.DrawString("拒绝", small, new SolidBrush(Color.FromArgb(230, 220, 226, 236)), _approvalRejectRect, sf);
                    g.DrawString("允许一次", small, new SolidBrush(Color.FromArgb(255, 30, 34, 40)), _approvalAllowRect, sf);
                }
            }
            return rect;
        }

        /// <summary>覆盖层心跳：告诉 bridge 覆盖层还活着（审批 hook 用它判断）。</summary>
        private void BeatOverlay()
        {
            if (_bridge == null) return;
            int now = Environment.TickCount;
            if (now - _lastMenuBeat < 2000) return;
            _lastMenuBeat = now;
            _bridge.Post("/api/control-bridge/overlay-beat", "{}");
        }

        // 点发送按钮：按当前形态决定干什么。
        //
        // ★ 插话是两步，这是整个交互的核心：
        //   第 1 次点（蓝 ↑）：内容以 queue 送进 DSH 排队，文字**留在框里**
        //                      并变红，按钮变红 —— 表示「已排队，等你确认插话」
        //   第 2 次点（红 ↑）：promote 成 steer，真的插进当前这一轮
        //   ↳ 中途反悔：点垃圾桶 cancel，文字恢复蓝色可继续编辑
        //
        //   蓝 ■ → 结束当前任务（不动输入框）
        private void OnSendButton()
        {
            if (_bridge == null) return;

            // 提问态：回车/双击回车也等同点绿色发送 —— 提交自定义回答。
            if (_question != null && _question.HasQuestion)
            {
                OnAnswerQuestion();
                return;
            }

            string text = "";
            if (_ime != null)
            {
                // 正在拼的拼音也要一起发出去 —— 用户按下发送就是想要这句话，
                // 不能因为还没选词就把半截丢了。
                text = _ime.Committed.ToString() + _ime.Composing;
            }

            BridgeButton mode = _bridge.Button;

            if (mode == BridgeButton.Stop)
            {
                _bridge.Click("");          // 停止：不需要文字
                _dirty = true;
                return;
            }

            if (mode == BridgeButton.Interrupt)
            {
                // 第二步：确认插话，真的插进当前这一轮。
                _bridge.Click("");
                _pendingSteer = false;
                _bridge.PendingSteer = false;
                // 插话成功后这条就发走了，输入框可以清了
                if (_ime != null) { _ime.ClearAll(); _sel.Clear(); }
                _dirty = true;
                return;
            }

            // 空转：发一条
            BridgeResult r = _bridge.Click(text);
            _dirty = true;

            if (r == BridgeResult.Queued)
            {
                // agent 正忙，这条只是排上了队 —— 文字留在框里变红，
                // 等用户决定「插话」还是「撤销」。
                _pendingSteer = true;
                _pendingText = text;          // 记下原文，供「用户改过没有」比对
                _bridge.PendingSteer = true;
                return;
            }

            if (r == BridgeResult.Sent && _ime != null)
            {
                _ime.ClearAll();
                _sel.Clear();
                _pendingSteer = false;
                _bridge.PendingSteer = false;
            }
        }

        // 点垃圾桶：撤销这次排队，文字留在框里恢复普通颜色。
        private void OnTrashButton()
        {
            if (_bridge == null) return;
            _bridge.CancelPending();
            _pendingSteer = false;
            _dirty = true;
        }

        // 提问态：把输入框里的文字作为自定义回答提交。
        private void OnAnswerQuestion()
        {
            if (_question == null || !_question.HasQuestion) return;
            string text = "";
            if (_ime != null)
                text = _ime.Committed.ToString() + _ime.Composing;
            // 多选且有勾选项时，SubmitAnswer 会提交勾选项并忽略这段空文字；
            // 否则必须有文字才提交，避免空内容误触。
            if (text.Trim().Length == 0 && !(_question.MultiSelect && _question.PickedCount() > 0)) return;
            _question.SubmitAnswer(text);
            if (_ime != null) { _ime.ClearAll(); _sel.Clear(); }
            _inputState = InputState.Hidden;
            _questionAutoOpened = false;
            _dirty = true;
        }

        // 提问态：跳过本题（空答案）。
        private void OnSkipQuestion()
        {
            if (_question == null || !_question.HasQuestion) return;
            _question.SubmitSkip();
            if (_ime != null) { _ime.ClearAll(); _sel.Clear(); }
            _inputState = InputState.Hidden;
            _questionAutoOpened = false;
            _dirty = true;
        }

        // 历史正文拖选（驱动回调线程）：只记坐标 + 置脏，不测宽、不重绘。
        // 真正的命中判定和重绘在渲染线程里做 —— 这样鼠标事件链不会被 GDI 阻塞，
        // 蓝环（画成 I 形光标）跟手，没有惯性。
        private void OnHistDrag()
        {
            if (!_histDragging) return;
            _histDragX = (int)_ringX;
            _histDragY = (int)_ringY;
            _histSelDirty = true;
        }

        // 渲染线程：消费拖选脏标记，更新选区活动端并重绘历史窗。
        private void FlushHistSelection()
        {
            if (!_histSelDirty) return;
            _histSelDirty = false;
            if (!_histDragging) return;
            int l, c;
            if (HistHitTest(_histDragX, _histDragY, out l, out c))
            {
                _hsBLine = l;
                _hsBChar = c;
                _histSelActive = (_hsALine != _hsBLine || _hsAChar != _hsBChar);
                // 直接重绘：现在在渲染线程，且紧接着 UpdatePointerWindows 之后，
                // 不会和指针窗抢锁造成卡顿。
                RepaintHistoryNow();
            }
        }

        // 拖动中：更新选区
        // ★ 拖到框的上下边缘之外时自动滚动内容，否则超过 3 行的部分根本选不到
        private void OnOwnDrag()
        {
            if (_dragStartChar < 0) return;
            if (_inputState != InputState.Focused) return;

            int my = (int)_ringY;
            int textTop = BoxRect.Y + TEXT_PAD_V;
            int textBottom = textTop + BOX_MAX_LINES * LINE_H;

            if (my < textTop) _scrollLine--;          // 拖出上边 → 往上滚
            else if (my > textBottom) _scrollLine++;  // 拖出下边 → 往下滚

            int maxS = Math.Max(0, CalcTotalLines() - BOX_MAX_LINES);
            if (_scrollLine < 0) _scrollLine = 0;
            if (_scrollLine > maxS) _scrollLine = maxS;

            // 换算时把越界的那部分坐标夹回框内，选区才不会跳到框外的地方
            int cy = my < textTop ? textTop : (my > textBottom - 1 ? textBottom - 1 : my);

            _sel.Update(CharAtPoint((int)_ringX, cy));
            _dirty = true;
        }

        // 把屏幕坐标换算成输入框里的字符索引
        // ★ 用缓存的字符宽度累加，避免逐字符 Substring + 测量（那是 O(n²) 卡顿源）
        //
        // ★ 超过 3 行会滚动，所以这里必须做两次换算，否则光标会跳错行：
        //     可见行号 = (鼠标Y - 文本顶) / 行高      ← 框子里"看得见的第几行"
        //     绝对行号 = 可见行号 + _scrollLine        ← 内容里的"第几行"
        //     X 要先减掉框的左边距，才是文本区内的横向位置
        private int CharAtPoint(int sx, int sy)
        {
            if (_ime == null) return 0;

            string committed = _ime.Committed.ToString();
            string whole = committed + _ime.Composing;
            if (whole.Length == 0) return 0;

            var lines = GetCachedLines().Lines;

            // ---- 1) Y：屏幕坐标 → 绝对行号 ----
            int relY = sy - (BoxRect.Y + TEXT_PAD_V);
            int visible = relY / LINE_H;                 // 看得见的第几行（0 起）
            if (relY < 0) visible = 0;

            int lineNo = visible + _scrollLine;          // 换算成内容里的绝对行号
            if (lineNo < 0) lineNo = 0;
            if (lineNo >= lines.Count) lineNo = lines.Count - 1;

            var L = lines[lineNo];

            // ---- 2) X：屏幕坐标 → 行内字符索引 ----
            float relX = sx - (BoxRect.X + 26);          // 26 = 文本区左边距
            if (relX <= 0) return L.Start;

            // 逐字符累加宽度：找到第一个中点超过 relX 的位置
            float acc = 0f;
            for (int i = 0; i < L.Text.Length; i++)
            {
                float cw = CachedCharWidth(L.Text[i]);
                if (relX < acc + cw * 0.5f) return L.Start + i;
                acc += cw;
            }
            return L.Start + L.Text.Length;
        }

        // 一段文字的宽度（用字符宽度缓存累加，不再逐次 Substring + 测量）
        private float LineWidth(string lineText, int count)
        {
            if (string.IsNullOrEmpty(lineText) || count <= 0) return 0f;
            int upto = Math.Min(count, lineText.Length);
            float w = 0f;
            for (int i = 0; i < upto; i++) w += CachedCharWidth(lineText[i]);
            return w;
        }

        // ================= 历史正文区的选中辅助 =================

        /// <summary>
        /// 屏幕坐标 → 历史正文的 (flat 行索引, 行内字符偏移)。
        /// 依据 DrawHistory 保存的快照，保证和屏幕严格一致。
        /// </summary>
        private bool HistHitTest(int sx, int sy, out int line, out int chr)
        {
            line = 0; chr = 0;
            if (_histFlat == null || _histFirstLine < 0 || _histVisibleLines <= 0) return false;

            int textTop = _history.TextRect.Y + _histPadTop;
            int relY = sy - textTop;
            int vi = relY / LINE_H;
            if (vi < 0) vi = 0;
            if (vi >= _histVisibleLines) vi = _histVisibleLines - 1;

            // 找到该可见 vi 对应的有效 flat 行（跳过空行/占位行）
            int idx = -1;
            string rowText = "";
            bool isUser = false;
            for (int k = vi; k >= 0 && k < _histVisibleLines; k++)
            {
                int cand = _histFirstLine + k;
                if (cand < 0 || cand >= _histFlat.Count) continue;
                var kv = _histFlat[cand];
                if (kv.Key.Length == 0 || kv.Key == MarkdownRenderer.TableExtraSentinel) continue;
                idx = cand; rowText = kv.Key; isUser = kv.Value;
                break;
            }
            if (idx < 0) return false;

            float drawX = (vi >= 0 && vi < _histLineDrawX.Length)
                ? _histLineDrawX[vi] : (_history.TextRect.X + 14);
            Font f = isUser ? MarkdownRenderer.GetBoldFont(HistoryFont) : HistoryFont;
            Graphics mg = MeasureGraphics();

            float relX = sx - drawX;
            if (relX <= 0) { line = idx; chr = 0; return true; }

            float acc = 0f;
            for (int i = 0; i < rowText.Length; i++)
            {
                float cw = TextWidth(mg, rowText[i].ToString(), f);
                if (relX < acc + cw * 0.5f) { line = idx; chr = i; return true; }
                acc += cw;
            }
            line = idx; chr = rowText.Length;
            return true;
        }

        /// <summary>把历史选区两端归一化成按顺序的 (起始行,起始字符,结束行,结束字符)。</summary>
        private void HistSelOrder(out int aLine, out int aChar, out int bLine, out int bChar)
        {
            if (_hsALine < _hsBLine || (_hsALine == _hsBLine && _hsAChar <= _hsBChar))
            {
                aLine = _hsALine; aChar = _hsAChar; bLine = _hsBLine; bChar = _hsBChar;
            }
            else
            {
                aLine = _hsBLine; aChar = _hsBChar; bLine = _hsALine; bChar = _hsAChar;
            }
        }

        /// <summary>Ctrl+C：把历史正文选区里的文字写进内部剪切板（不写系统剪切板）。</summary>
        public void CopyHistorySelectionToInternal()
        {
            if (!_histSelActive || _histFlat == null || _clipStore == null) return;

            int aLine, aChar, bLine, bChar;
            HistSelOrder(out aLine, out aChar, out bLine, out bChar);

            var sb = new System.Text.StringBuilder();
            for (int i = aLine; i <= bLine && i < _histFlat.Count; i++)
            {
                var kv = _histFlat[i];
                string txt = kv.Key;
                if (txt.Length == 0 || txt == MarkdownRenderer.TableExtraSentinel)
                {
                    if (sb.Length > 0 && sb[sb.Length - 1] != '\n') sb.Append('\n');
                    continue;
                }
                int s = (i == aLine) ? Math.Min(aChar, txt.Length) : 0;
                int e = (i == bLine) ? Math.Min(bChar, txt.Length) : txt.Length;
                if (e > s) sb.Append(txt, s, e - s);
                if (i < bLine) sb.Append('\n');
            }

            string result = sb.ToString().TrimEnd('\n', '\r');
            if (result.Length == 0) return;
            _clipStore.Add(result);
            _clipStore.Save();
        }

        // 字符宽度缓存（和 TextLayout 用同一套字体度量）
        private static readonly Dictionary<char, float> _charW = new Dictionary<char, float>();
        private static string _charWKey = null;

        private float CachedCharWidth(char c)
        {
            // 字体/环境没变就一直用缓存
            string key = "12f";
            if (_charWKey != key) { _charW.Clear(); _charWKey = key; }

            float w;
            if (_charW.TryGetValue(c, out w)) return w;

            lock (_measureLock)
            {
                w = TextWidth(MeasureGraphics(), new string(c, 2), MeasureFont()) / 2f;
            }
            _charW[c] = w;
            return w;
        }

        // 折行结果缓存：内容没变就不重算
        private List<VisualLine> _cachedLineList;
        private string _cachedLineKey;

        private sealed class CachedLines
        {
            public List<VisualLine> Lines;
        }

        private CachedLines GetCachedLines()
        {
            string committed = _ime.Committed.ToString();
            string composing = _ime.Composing;
            string key = committed + "\u0001" + composing;

            if (key == _cachedLineKey && _cachedLineList != null)
                return new CachedLines { Lines = _cachedLineList };

            Graphics g = MeasureGraphics();
            Font font = MeasureFont();
            float textW = BOX_W - 26 - 20;
            Func<string, float> measure = s => TextWidth(g, s, font);

            var lines = TextLayout.Build(committed + composing, textW, measure, font);
            _cachedLineKey = key;
            _cachedLineList = lines;

            return new CachedLines { Lines = lines };
        }

        // 蓝环是否落在第几张剪切板卡片上
        private int HitClipCard(int x, int y)
        {
            for (int i = 0; i < _clipCardRects.Count; i++)
                if (_clipCardRects[i].Contains(x, y)) return i;
            return -1;
        }

        // 蓝环落在第几个候选上，返回索引；没命中返回 -1
        private int HitCandidate(int x, int y)
        {
            for (int i = 0; i < _candRects.Count; i++)
                if (_candRects[i].Contains(x, y)) return i;
            return -1;
        }

        // 根据蓝环位置更新输入框状态
        private void UpdateInputState()
        {
            _ringInBox = false;

            if (_inputState == InputState.Hidden)
            {
                // ★ 进入下方区域【不再】自动弹出，必须双击才唤醒（见 TryWakeByDoubleClick）
                return;
            }

            // 已经弹出/聚焦：位置变化只影响是否"在框内"，不改变状态
            _ringInBox = BoxRect.Contains((int)_ringX, (int)_ringY);

            // ★ 双击唤出后**不再因为蓝环移开而收回**。
            //
            //   用户要求：只要双击了、蓝环没有移出判定区域，框就不该收回。
            //   之前的逻辑是「Preview 态一旦离开 ZoneRect 就 Hidden」——
            //   蓝环手一抖就出界，框立刻消失，用起来像"动一下就收回"。
            //
            //   现在的规则：
            //     · 双击唤出 → 一直显示，除非用户主动点框外
            //     · 收回只由「点击框外」触发（见 OnOwnButton 里
            //       "点在框外" 那段），和蓝环移动无关
            //
            //   这样输入框的存在只由用户的明确动作（双击/点击）决定，
            //   不会被无意的鼠标移动打断。
        }

        // ================= 双击回车发送 =================
        // 用户要求：回车只换行，双击回车才发送，两次间隔 ≤ EnterDoubleMs 算双击。
        // （最初定 90ms，实测太短、几乎按不出来，改成 150ms。）
        //
        // ⚠ 难点在第一下：它既可能是「单独一次换行」，也可能是双击的前半下。
        //   若立刻换行，双击就变成「换行 + 发送」，凭空多一个空行。
        //   所以第一下**先不换行**，挂起来等：
        //     · 等待期内来了第二下 → 发送，那个换行不补
        //     · 到点还没来         → 补上换行（看到的就是正常换行，只是晚一点）
        //   这个延迟基本察觉不到，比「多发一个空行」可接受得多。
        private const int EnterDoubleMs = 150;

        private int _lastEnterTick;
        private bool _hasLastEnter;
        // 挂起待补的换行：它记的是「那次回车按下的时刻」，0 表示没有挂起。
        private volatile int _enterPendingAt;

        // 回车（没候选、没拼音时）走这里
        private void OnEnterKey()
        {
            int now = Environment.TickCount;
            bool isDouble = _hasLastEnter && (now - _lastEnterTick) <= EnterDoubleMs;

            if (isDouble)
            {
                // 第二下 → 双击成立，发送。第一下挂起的换行作废。
                _hasLastEnter = false;
                _enterPendingAt = 0;
                OnSendButton();
                _dirty = true;
                return;
            }

            // 第一下：先挂起，不立刻换行
            _hasLastEnter = true;
            _lastEnterTick = now;
            _enterPendingAt = now;
            _dirty = true;   // 让界面马上知道"有个回车在处理中"
        }

        // 由渲染循环调用：把到期的挂起换行补上。
        //
        // ★ 为什么放在渲染循环而不是开 Timer：
        //   渲染循环本来就每 50ms 跑一次，判断一个时间戳是否过期开销为零；
        //   开一次性 Timer 反而要处理跨线程、Dispose 时机、UI 线程切换，
        //   之前那版就是 Dispose 立刻释放导致定时器根本不触发。
        private void FlushPendingEnter()
        {
            int at = _enterPendingAt;
            if (at == 0) return;

            if (Environment.TickCount - at <= EnterDoubleMs) return;

            // 到点了还没等到第二下 → 这就是单独一次换行
            _enterPendingAt = 0;
            _hasLastEnter = false;
            if (_ime == null) return;
            _ime.Enter();
            _dirty = true;
        }
        // 规则：
        //   · 蓝环在下方触发区内双击 → 弹出输入框
        //   · 单击 / 不双击 → 不唤醒
        private const int DoubleClickMs = 500;     // 两次点击的最大间隔
        private const int DoubleClickSlop = 12;    // 两次点击允许的位置偏差

        private int _lastClickTick;                 // 上一次点击的时间
        private int _lastClickX, _lastClickY;
        private bool _hasLastClick;

        // 在鼠标"按下"时调用，判断是否构成双击
        private bool TryWakeByDoubleClick(int x, int y)
        {
            if (!ZoneRect.Contains(x, y)) return false;

            int now = Environment.TickCount;
            bool isDouble = _hasLastClick
                            && (now - _lastClickTick) <= DoubleClickMs
                            && Math.Abs(x - _lastClickX) <= DoubleClickSlop
                            && Math.Abs(y - _lastClickY) <= DoubleClickSlop;

            if (isDouble)
            {
                // 双击确认 → 唤醒输入框
                _hasLastClick = false;
                _inputState = InputState.Preview;
                _dirty = true;
                return true;
            }

            // 记下这一次点击，等待可能的第二下
            _lastClickTick = now;
            _lastClickX = x;
            _lastClickY = y;
            _hasLastClick = true;
            return false;
        }

        // 虚拟键盘输入：由全局键盘钩子在"聚焦"状态下转发过来
        // 全部交给自带输入法处理，不接触系统输入法
        private void OnVirtualKey(int vk, char ch)
        {
            // ★ 提问态下数字键不做「选第几项」——用户明确要求：
            //   数字就是普通文字，进输入框；选项只能用鼠标点。
            //   所以这里不再拦截数字键/回车，全部交给下面的输入法正常处理。
            //   （旧的 PressNumber / SubmitMulti 逻辑已移除）

            if (_inputState != InputState.Focused || _ime == null) return;

            // ★ Ctrl 键面自己不算输入：不删选区、不进 switch。
            //   之前 Ctrl 的 KEYDOWN 会落到下面「有选区先删」那段 ——
            //   按 Ctrl+C 复制时 Ctrl 先按下去，选区就被删了（实测 bug）。
            //   ⚠ Shift / CapsLock **不能**挡在这里：键盘钩子把它们的
            //   KEYDOWN 转发进来，靠下面的 switch 分支切中英/大小写
            //   （挡了就"Shift 和大写锁定用不了"，实测踩过）。
            if (vk == 0x11 || vk == 0xA2 || vk == 0xA3)     // Ctrl / 左Ctrl / 右Ctrl
            {
                return;
            }

            // ★ Ctrl 组合键（Ctrl+C/V/A/X/Z/Y/F/S/方向键等）由键盘钩子
            //   直接分发给专门的处理方法（CopySelectionToInternal 等），
            //   根本不该进这里。万一进来了（修饰键状态没对上），也**不能**
            //   按普通字符处理 —— 否则 ctrl 状态漂移时一按 C 就删选区。
            if (_kCtrl) return;

            // ★ 打字/输入前如果存在选区，先把选区整段删掉再输入（与普通编辑器一致）
            //    退格/删除键自己会处理选区，这里排除它们。
            if (_sel.HasSelection && vk != 0x08 && vk != 0x2E)
            {
                _ime.DeleteRange(_sel.StartIndex, _sel.EndIndex);
                _sel.Clear();
            }

            switch (vk)
            {
                case 0x08:                       // Backspace
                    if (_sel.HasSelection)
                    {
                        // ★ 有选区：一次删掉整个选区（不是只删一个字）
                        _ime.DeleteRange(_sel.StartIndex, _sel.EndIndex);
                        _sel.Clear();
                    }
                    else
                    {
                        _ime.Backspace();
                    }
                    break;

                case 0x0D:                       // 回车
                    // 有候选时回车只负责选词/固定输入 —— 这个优先，
                    // 否则候选面板没法用回车确认。
                    if (_ime.HasCandidates || _ime.Composing.Length > 0)
                    {
                        _ime.Enter();
                    }
                    else
                    {
                        // 没候选、没拼音：双击回车 = 发送；单击只换行。
                        // 两次按下间隔 ≤ EnterDoubleMs 才算双击。
                        OnEnterKey();
                    }
                    break;

                case 0x14:                       // CapsLock
                    _ime.ToggleCaps();
                    break;

                case 0x10:                       // Shift：切中/英
                    _ime.ToggleMode();
                    break;

                case 0x20:                       // 空格：选第一个候选 / 输入空格
                    _ime.Space();
                    break;

                case 0xBD:                       // '-' 减号：上一页
                    if (_ime.HasCandidates) _ime.PrevPage();
                    else _ime.InputChar('-');
                    break;

                case 0xBB:                       // '=' 等号：下一页
                    if (_ime.HasCandidates) _ime.NextPage();
                    else _ime.InputChar('=');
                    break;

                case 0x25:                       // 左方向键：光标左移
                    _ime.MoveCaretLeft();
                    break;

                case 0x27:                       // 右方向键：光标右移
                    _ime.MoveCaretRight();
                    break;

                case 0x26:                       // 上方向键：跳到上一视觉行
                    OnArrowUp();
                    break;

                case 0x28:                       // 下方向键：跳到下一视觉行
                    OnArrowDown();
                    break;

                case 0x24:                       // Home
                    _ime.MoveCaretHome();
                    break;

                case 0x23:                       // End
                    _ime.MoveCaretEnd();
                    break;

                case 0x2E:                       // Delete：有选区删整段，否则删光标后一个字符
                    if (_sel.HasSelection)
                    {
                        _ime.DeleteRange(_sel.StartIndex, _sel.EndIndex);
                        _sel.Clear();
                    }
                    else
                    {
                        _ime.DeleteForward();
                    }
                    break;

                default:
                    // 数字 1-9：有候选时选词，没候选时正常输入数字
                    if (vk >= 0x31 && vk <= 0x39 && _ime.HasCandidates)
                    {
                        _ime.TryChooseCandidate(vk - 0x30);
                        break;
                    }
                    // 0 也能输入
                    if (vk == 0x30)
                    {
                        _ime.InputChar('0');
                        break;
                    }

                    if (ch >= 'a' && ch <= 'z') _ime.InputLetter(ch);
                    else if (ch >= 'A' && ch <= 'Z') _ime.InputLetter(ch);
                    else if (ch >= '0' && ch <= '9') _ime.InputChar(ch);
                    else if (ch >= 0x20) _ime.InputChar(ch);
                    break;
            }

            _dirty = false;              // 打字不涉及主窗口上的东西
            _inputDirty = true;          // 只重绘输入区小窗
            _caretFollowPending = true;   // 按键后光标要自动回到可见区

            // 还有一次回车挂着没补换行，这时又输入了别的字 ——
            // 那个换行必须落在这次输入【之前】，所以立刻补上，
            // 否则它会在 90ms 后插到新字后面，位置就错了。
            //
            // ⚠ 只对「真正产生文字的键」生效：
            //   vk=0x0D 是回车自己（ch='\r'，必须排除，否则每下回车都变成换行）；
            //   方向键/翻页 ch='\0'，不该触发。
            if (_enterPendingAt != 0 && vk != 0x0D
                && ch != '\0' && ch != '\r' && ch != '\n')
            {
                _enterPendingAt = 0;
                _hasLastEnter = false;
                _ime.Enter();
            }

            // 已经排进队列的文字被改过了 → 队列里那条还是原文，标记失效。
            // ⚠ 用内容比对而不是「按了任意键」：只是移光标、翻页不该撤销，
            //   否则用户点一下红按钮准备插话，手一碰方向键就白点一次。
            if (_pendingSteer && _ime != null)
            {
                string now = _ime.Committed.ToString() + _ime.Composing;
                if (!string.Equals(now, _pendingText, StringComparison.Ordinal))
                {
                    _pendingSteer = false;
                    if (_bridge != null) _bridge.PendingSteer = false;
                    // 队列里那条原文已经和框里对不上了，撤掉它 ——
                    // 留着的话用户一改字，agent 那边还会收到旧版本。
                    if (_bridge != null) _bridge.CancelPending();
                }
            }
        }

        // 置「待插话」标记时，同时记下当时的文字，用来检测用户是否改过。
        private string _pendingText;

        // 用户的滚轮：在输入框内时滚动内容（超过 3 行才有用）
        // 滚轮一次通常发 WHEEL_DELTA(=120)，按这个单位累计刻度，
        // 一次大滚动（例如触控板/快速拨轮）就能滚多行。
        private void OnOwnWheel(int delta)
        {
            // 蓝环在历史面板上时，滚的是那个面板的内容 —— 优先于其它目标。
            // 判定用蓝环坐标（和点击一致），不用真光标。
            // ★ 淡出态整块历史区只是背景：滚轮也不滚它（和不可点一致）。
            if (_history != null && _history.Visible && _history.Bright)
            {
                int rx = (int)_ringX, ry = (int)_ringY;
                bool inText = _history.TextRect.Contains(rx, ry);
                bool inSide = _history.SideRect.Contains(rx, ry);
                if (inText)
                {
                    _wheelAccum += delta;
                    int step = _wheelAccum / WheelDelta;
                    if (step != 0)
                    {
                        _wheelAccum -= step * WheelDelta;
                        // 轮向上（delta>0）= 往更早的内容看 = 行号减小
                        _history.ScrollBy(-step * 3);
                        // 滚动位置在指纹里，但直接重绘更跟手
                        RepaintHistoryNow();
                        _dirty = true;
                    }
                    return;
                }
                if (inSide)
                {
                    // 会话列表滚动：按「第几项」滚，位置保持不变（切会话不重置）。
                    _wheelAccum += delta;
                    int step = _wheelAccum / WheelDelta;
                    if (step != 0)
                    {
                        _wheelAccum -= step * WheelDelta;
                        _history.ScrollSideBy(-step * 2);   // 往上滚 = 看更早的会话
                        RepaintHistoryNow();
                        _dirty = true;
                    }
                    return;
                }
            }

            // 剪切板面板打开时：滚卡片
            if (_clipboardOpen && _clipStore != null)
            {
                int n = _clipStore.Count;
                if (n <= CLIP_MAX_VISIBLE) return;

                _wheelAccum += delta;
                int s2 = _wheelAccum / WheelDelta;
                if (s2 == 0) return;
                _wheelAccum -= s2 * WheelDelta;

                _clipScroll -= s2;
                int maxS2 = n - CLIP_MAX_VISIBLE;
                if (_clipScroll < 0) _clipScroll = 0;
                if (_clipScroll > maxS2) _clipScroll = maxS2;
                _dirty = true;
                return;
            }

            if (_inputState == InputState.Hidden) return;

            int total = CalcTotalLines();
            if (total <= BOX_MAX_LINES) return;

            // 累计刻度，够一格才动
            _wheelAccum += delta;
            int steps = _wheelAccum / WheelDelta;
            if (steps == 0) return;
            _wheelAccum -= steps * WheelDelta;

            // 轮向上 = delta>0 = 内容往上翻（看更前面的行）
            _scrollLine -= steps;

            int maxScroll = total - BOX_MAX_LINES;
            if (_scrollLine < 0) _scrollLine = 0;
            if (_scrollLine > maxScroll) _scrollLine = maxScroll;

            _dirty = true;
        }

        // ================= 剪切板面板 =================
        public void ToggleClipboardPanel()
        {
            if (_clipStore == null) return;

            // 打开面板时，输入框已经弹出来才有意义
            if (!_clipboardOpen && _inputState == InputState.Hidden)
            {
                _inputState = InputState.Preview;   // 先让输入框出现
            }

            _clipboardOpen = !_clipboardOpen;
            if (_clipboardOpen) _clipScroll = 0;
            _dirty = true;
        }

        public void CloseClipboardPanel()
        {
            if (!_clipboardOpen) return;
            _clipboardOpen = false;
            _dirty = true;
        }

        // Ctrl+C：把选中的文字存进内部剪切板（【不】写系统剪切板）
        // ★ 只复制真正选中的文字；没有选区就什么都不存（用户要求）。
        public void CopySelectionToInternal()
        {
            if (_ime == null || _clipStore == null) return;

            if (!_sel.HasSelection) return;   // 没选中任何文字：不复制

            string text = _sel.Extract(_ime.Committed.ToString());
            if (string.IsNullOrEmpty(text)) return;

            _clipStore.Add(text);
            _clipStore.Save();
            _dirty = true;
        }

        // Ctrl+V：从内部剪切板粘贴最新一条
        public void PasteLatest()
        {
            if (_ime == null || _clipStore == null) return;
            string t = _clipStore.Latest();
            if (t == null) return;

            _ime.Commit();          // 先把正在输入的固定
            _ime.InsertAtCaret(t);  // 再插入剪切板内容
            _sel.Clear();
            _dirty = true;
            _caretFollowPending = true;
        }

        // 点某个卡片：直接把它粘进输入框，并关闭面板
        public void PasteFromCard(int index)
        {
            if (_ime == null || _clipStore == null) return;
            string t = _clipStore.GetAt(index);
            if (t == null) return;

            _ime.Commit();
            _ime.InsertAtCaret(t);
            _sel.Clear();
            _clipboardOpen = false;
            _dirty = true;
            _caretFollowPending = true;
        }

        // 清空内部剪切板
        public void ClearClipboard()
        {
            if (_clipStore == null) return;
            _clipStore.Clear();
            _clipStore.Save();
            _clipScroll = 0;
            _dirty = true;
        }

        // Ctrl+A：全选输入框里的文字
        public void SelectAll()
        {
            if (_ime == null) return;
            string text = _ime.Committed.ToString();
            if (text.Length == 0) return;

            _sel.Begin(0);
            _sel.End(text.Length);
            _dirty = true;
        }

        // 实时计算内容总共占几个视觉行
        private int CalcTotalLines()
        {
            if (_ime == null) return 1;

            string committed = _ime.Committed.ToString();
            string composing = _ime.Composing;
            if (committed.Length == 0 && composing.Length == 0) return 1;

            Graphics g = MeasureGraphics();
            Font font = MeasureFont();
            {
                float textW = BOX_W - 26 - 20;
                Func<string, float> measure = s => TextWidth(g, s, font);
                var lines = TextLayout.Build(committed + composing, textW, measure, MeasureFont());
                return Math.Max(1, lines.Count);
            }
        }

        // 上/下方向键：在视觉行之间移动光标
        private void OnArrowUp()
        {
            if (_ime == null) return;

            string committed = _ime.Committed.ToString();
            if (committed.Length == 0) return;

            Graphics g = MeasureGraphics();
            Font font = MeasureFont();
            {
                float textW = BOX_W - 26 - 20;
                Func<string, float> measure = s => TextWidth(g, s, font);

                var lines = TextLayout.Build(committed + _ime.Composing, textW, measure, MeasureFont());
                int curLine = TextLayout.LineIndexOf(lines, _ime.Caret);
                if (curLine <= 0) { _ime.MoveCaretHome(); return; }

                int col = _ime.Caret - lines[curLine].Start;
                var prev = lines[curLine - 1];
                int newCol = Math.Min(col, prev.Text.Length);
                _ime.SetCaret(prev.Start + newCol);
            }
        }

        private void OnArrowDown()
        {
            if (_ime == null) return;

            string committed = _ime.Committed.ToString();
            if (committed.Length == 0) return;

            Graphics g = MeasureGraphics();
            Font font = MeasureFont();
            {
                float textW = BOX_W - 26 - 20;
                Func<string, float> measure = s => TextWidth(g, s, font);

                var lines = TextLayout.Build(committed + _ime.Composing, textW, measure, MeasureFont());
                int curLine = TextLayout.LineIndexOf(lines, _ime.Caret);
                if (curLine >= lines.Count - 1) { _ime.MoveCaretEnd(); return; }

                int col = _ime.Caret - lines[curLine].Start;
                var next = lines[curLine + 1];
                int newCol = Math.Min(col, next.Text.Length);
                _ime.SetCaret(next.Start + newCol);
            }
        }

        // 真光标被外部程序移动 -> 跟随显示
        private void OnAiMove(int x, int y)
        {
            _realX = x;
            _realY = y;
            // 真光标也是独立小窗，不需要把主窗口标脏
        }

        // ---- 防截屏开关轮询 ----
        // 设置面板写 anti-capture.json 的 {"enabled":true/false}，这里每 ~400ms
        // 读一次，变了就把所有覆盖层窗口设成 WDA_EXCLUDEFROMCAPTURE / WDA_NONE。
        // 打开后 look screen / capture.py 等截图都拍不到覆盖层，对 agent 干扰更小。
        private void PollAntiCapture()
        {
            int now = Environment.TickCount;
            if (now - _antiCaptureTick < 400) return;
            _antiCaptureTick = now;

            bool enabled = false;
            try
            {
                if (File.Exists(_antiCaptureFile))
                {
                    string txt = File.ReadAllText(_antiCaptureFile);
                    enabled = txt.IndexOf("\"enabled\"", StringComparison.Ordinal) >= 0
                              && txt.IndexOf("true", StringComparison.Ordinal) >= 0;
                }
            }
            catch { }

            if (_lastAntiCapture == enabled) return;   // 没变化，不重复设置
            ApplyAntiCapture(enabled);
        }

        // 把所有覆盖层窗口设成指定防截屏状态。窗口创建完成后也会主动调一次。
        private void ApplyAntiCapture(bool enabled)
        {
            _lastAntiCapture = enabled;
            uint affinity = enabled ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE;
            // 遍历本进程所有可见 Form：主层 + 指针窗 + 输入窗 + 历史 + 菜单 + 光晕。
            foreach (Form f in Application.OpenForms)
            {
                try
                {
                    if (f != null && !f.IsDisposed && f.Handle != IntPtr.Zero)
                        SetWindowDisplayAffinity(f.Handle, affinity);
                }
                catch { }
            }
        }

        private static float Clamp(float v, float lo, float hi)
        {
            return v < lo ? lo : (v > hi ? hi : v);
        }

        // 标准鼠标箭头形状（相对热点的像素偏移）
        private static GraphicsPath ArrowPath(float x, float y)
        {
            var p = new GraphicsPath();
            p.AddPolygon(new[]
            {
                new PointF(x,        y),          // 尖端
                new PointF(x,        y + 17f),    // 右下
                new PointF(x + 4.5f, y + 12.5f),
                new PointF(x + 7.5f, y + 19.5f),  // 尾巴起点
                new PointF(x + 10.5f,y + 18f),
                new PointF(x + 7.5f, y + 11f),
                new PointF(x + 12f,  y + 11f),    // 右上
            });
            p.CloseFigure();
            return p;
        }

        // ---- 渲染线程 ----
        private void RenderLoop()
        {
            while (_running && !IsDisposed)
            {
                // 真光标可能被 AI 用 SetCursorPos 移动
                if (_driver != null)
                {
                    int x, y;
                    if (_driver.TryGetCursor(out x, out y) && (x != _realX || y != _realY))
                    {
                        _realX = x;
                        _realY = y;
                        // 真光标是独立小窗，这里不需要把主窗口标脏
                    }
                }

                bool needRender = false;

                // 把「输入框里有没有字」同步给桥接层 —— 它每 500ms 轮询时带上，
                // 后端据此决定 agent 忙时给 ↑ 还是 ■。
                // 放在渲染循环里而不是每次按键里：粘贴、删除、清空、候选上屏
                // 都会走到这里，任何一个入口漏了都不会出错。
                if (_bridge != null && _ime != null)
                {
                    bool has = _ime.Committed.Length > 0 || _ime.Composing.Length > 0;
                    if (_bridge.HasText != has) _bridge.HasText = has;
                }

                // 待插话的那条如果已经被 agent 消化掉（跑完了），
                // 后端会在轮询里说 pendingAlive=false —— 这时必须清标记，
                // 否则按钮永远红着、垃圾桶一直挂着，骗用户「还在排队」。
                if (_pendingSteer && _bridge != null && _bridge.PendingReported && !_bridge.PendingAlive)
                {
                    _pendingSteer = false;
                    _bridge.PendingSteer = false;
                    _dirty = true;
                }

                // 回车双击判定：90ms 内没等到第二下就补上换行。
                // 放这里是因为渲染循环本来就按节拍跑，白捡一个定时器。
                FlushPendingEnter();

                // 历史面板：定期拉会话列表和当前会话的历史。
                // 两个请求都自带节流，这里每帧调也不会打爆后端。
                //
                // ★ 无条件请求（不再依赖 _history.Visible）：
                //   刚进覆盖层就该开始加载，而不是等用户双击。
                if (_history != null)
                {
                    _history.RequestSessions();
                    _history.RequestHistory();
                }

                // 提权审批轮询 + 覆盖层心跳（独立通道，不碰提问）
                PollApproval();
                BeatOverlay();
                // 防截屏开关：面板写 anti-capture.json，这里轮询并实时应用。
                PollAntiCapture();

                // 历史内容变了就重绘它自己的小窗（加载完成这一刻会自动显示）
                RepaintHistoryIfChanged();

                // ★ 呼吸节拍：蓝环的蓝边、agent 在跑时的边缘光晕，靠它驱动。
                //
                // ⚠ 关键区分：
                //   蓝环的呼吸在**指针小窗**里，由 UpdatePointerWindows 每帧负责，
                //   不需要主窗口重绘。
                //   光晕现在也在**独立透明层**里：呼吸只提交光晕层自己的位图，
                //   主窗口不再为呼吸重绘。
                int breathFrame = Environment.TickCount / 50;
                if (breathFrame != _lastBreathFrame)
                {
                    _lastBreathFrame = breathFrame;
                    // 光晕层自己跟呼吸节拍走；出现/消失（AgentRunning 翻转）
                    // 由这里 force:true 兜底，同时把主窗口标脏一次。
                    bool wasIdle = _lastGlowFrame == -1;
                    UpdateGlowWindow(force: true);
                    bool isIdle = _lastGlowFrame == -1;
                    if (wasIdle != isIdle) _dirty = true;   // 光晕出现或消失，主窗口重绘一次
                }

                if (_dirty)
                {
                    _dirty = false;
                    // 主窗口上的东西变了（历史面板、提问面板、面板开关等）
                    RepaintInputWindow();
                    needRender = true;
                }

                if (_inputDirty)
                {
                    _inputDirty = false;
                    // 只有输入区变了（打字/光标闪烁/滑出）→ 只重绘小窗。
                    // 这是打字不掉帧的关键：主窗口 132 万像素完全不动。
                    RepaintInputWindow();
                }

                // ---- 指针小窗：每帧都同步位置 ----
                // 这是唯一每帧要做的事，代价是两次 SetWindowPos + 重绘 80x80。
                // 主窗口是否重绘由 needRender 决定（内容变化才画）。
                try { UpdatePointerWindows(); } catch { }

                // 历史正文拖选：命中判定 + 重绘挪到这里（渲染线程），
                // 不在驱动回调线程测宽，避免鼠标事件链被阻塞产生惯性。
                try { FlushHistSelection(); } catch { }

                // 滑出/收回动画推进 —— 只影响输入区小窗
                float target = _inputState == InputState.Hidden ? 0f : 1f;
                if (Math.Abs(_slide - target) > 0.001f)
                {
                    float step = 8f / SLIDE_MS;   // 每帧 8ms
                    _slide += (_slide < target) ? step : -step;
                    if (_slide > 1f) _slide = 1f;
                    if (_slide < 0f) _slide = 0f;
                    _inputDirty = true;
                }

                // 提问面板滑出动画推进（画在主窗口，标脏触发整屏重绘）。
                {
                    float qTarget = (_question != null && _question.HasQuestion) ? 1f : 0f;
                    if (Math.Abs(_questionSlide - qTarget) > 0.001f)
                    {
                        float qStep = 8f / 260f;   // 约 260ms
                        _questionSlide += (_questionSlide < qTarget) ? qStep : -qStep;
                        if (_questionSlide > 1f) _questionSlide = 1f;
                        if (_questionSlide < 0f) _questionSlide = 0f;
                        _dirty = true;
                    }
                }

                // 聚焦时让光标闪烁 —— 同样只在输入区
                if (_inputState == InputState.Focused)
                {
                    int cur = ((Environment.TickCount - _focusTick) / 530) % 2;
                    if (cur != _caretBlink)
                    {
                        _caretBlink = cur;
                        _inputDirty = true;
                    }
                }

                if (needRender) { try { RenderLayered(); } catch { } }

                Thread.Sleep(8);
            }
        }

        // ---- 绘制 ----
        private void RenderLayered()
        {
            if (!IsHandleCreated) return;

            int w = Width, h = Height;
            if (w <= 0 || h <= 0) return;

            if (_layer == null || _layer.Width != w || _layer.Height != h)
            {
                if (_layerGfx != null) { _layerGfx.Dispose(); _layerGfx = null; }
                if (_layer != null) { _layer.Dispose(); _layer = null; }
                _layer = new Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
                _layerGfx = Graphics.FromImage(_layer);
            }

            var g = _layerGfx;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

            // 每帧从头重画（不缓存整屏——贴位图会让 layered window
            // 的 alpha 合成出问题，鼠标会发糊）
            g.Clear(Color.Transparent);

            // 半透明黑底：淡出（文字变暗）态保持原亮度；
            // 高亮（文字变亮）态把蒙板调暗（不透明度更高），深色背景更衬文字。
            int backAlpha = _history.Bright ? 190 : BACK_ALPHA;
            using (var brush = new SolidBrush(Color.FromArgb(backAlpha, Color.Black)))
                g.FillRectangle(brush, 0, 0, w, h);

            // ---- 光晕（已移到独立透明层）----
            // 呼吸光晕画在 _glowWin（点击穿透的分层窗）里，主窗口不再画它。
            // 好处：呼吸每 50ms 只提交光晕层那几万像素，不再整屏重绘主窗口。
            // AgentRunning 翻转时由 UpdateGlowWindow(force:true) + _dirty 兜底。

            // ---- 上半屏：会话列表 + 对话历史（已移到独立小窗）----
            // 见 DrawHistoryContent / RepaintHistoryIfChanged。
            // 拆出去的原因：历史一加载就重绘整屏会卡一下，
            // 而且主窗口的渲染节拍决定了它什么时候才可见 ——
            // 导致「刚进入时不显示、要双击才出现」。

            // ---- agent 的提问：左半屏下半屏 ----
            // 画在历史面板之后、输入框之前 —— 它是当下最要紧的交互，
            // 但不能盖住输入框（用户可能边看问题边打字）。
            if (_question != null && _question.HasQuestion)
                DrawQuestion(g);

            // ---- 提权审批弹窗（独立通道，盖在提问之上）----
            if (_approvalOpen)
                DrawApprovalPanel(g, w, h);

            // ---- 输入框 / 剪切板（已移到独立小窗）----
            // 打字和滑出动画只重绘输入小窗，不再整屏重绘。
            // 见 DrawInputContent / RepaintInputWindow。

            // ---- 蓝环：用户的指针 ----
            // 形态随位置变化（都是蓝色）：
            //   在输入框上        → I 形文本光标
            //   在候选栏/剪切板/
            //   发送按钮/垃圾桶上 → 箭头
            //   其他地方          → 圆环
            // ---- 指针不再画在这里 ----
            // 蓝环和真光标各自有一个 80x80 的小窗口（见 PointerWindow.cs），
            // 由 UpdatePointerWindows() 单独移动/重绘。
            //
            // ★ 为什么搬出去（圆环掉帧的根因）：
            //   原来每帧重绘并提交 1920x1080 的整屏。鼠标一动就 _dirty，
            //   等于每移动 1px 提交 200 万像素 —— 蓝环必然跟不住手。
            //   优化绘制内容（缓存字体/折行）只能缓解，真正的开销在
            //   「提交整屏」这一步。拆成小窗后每次只提交 6400 像素。

            // 左上角提示：半透明浅色
            // 字体复用（每帧 new Font 每秒 125 次 GDI 对象，是掉帧来源之一）
            using (var b = new SolidBrush(Color.FromArgb(110, 235, 235, 235)))
            {
                g.DrawString("按 ESC 键退出", HudFont, b, new PointF(24f, 20f));
            }

            // 提交给系统合成（真正的半透明）
            IntPtr screenDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(screenDc);
            IntPtr hBmp = IntPtr.Zero;
            IntPtr old = IntPtr.Zero;
            try
            {
                hBmp = _layer.GetHbitmap(Color.FromArgb(0, 0, 0, 0));
                old = SelectObject(memDc, hBmp);

                var src = new POINT32 { X = 0, Y = 0 };
                var dst = new POINT32 { X = Left, Y = Top };
                var size = new SIZE32 { cx = w, cy = h };
                var blend = new BLENDFUNCTION
                {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = AC_SRC_ALPHA
                };

                UpdateLayeredWindow(Handle, screenDc, ref dst, ref size,
                    memDc, ref src, 0, ref blend, ULW_ALPHA);
            }
            finally
            {
                if (old != IntPtr.Zero) SelectObject(memDc, old);
                if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
                if (memDc != IntPtr.Zero) DeleteDC(memDc);
                if (screenDc != IntPtr.Zero) ReleaseDC(IntPtr.Zero, screenDc);
            }
        }
        // 蓝环当前是否变形（I 形 / 箭头）——变形时中心不该挖洞
        private bool RingIsTransformed()
        {
            return GetRingHover(_ringX, _ringY) != 0;
        }

        // 蓝环当前悬停在哪种控件上
        //   0 = 普通（圆环）
        //   1 = 输入框（I 形文本光标）
        //   2 = 一切可点控件（蓝箭头）：候选栏 / 剪切板 / 发送 / 跳过 / 垃圾桶
        //       / 会话目录项 / agent 提问选项
        // 这里只决定蓝环长什么样，不参与任何点击处理。
        private int GetRingHover(float x, float y)
        {
            int px = (int)x, py = (int)y;

            // 提权弹窗的「允许/拒绝」按钮
            if (_approvalOpen
                && (_approvalAllowRect.Contains(px, py) || _approvalRejectRect.Contains(px, py)))
                return 2;

            // 权限菜单（右键弹出的那一块）
            if (_menuOpen && _menuRect.Contains(px, py))
                return 2;

            // agent 提问选项
            if (_question != null && _question.HasQuestion
                && !_question.Rect.IsEmpty && _question.Rect.Contains(px, py)
                && _question.HitOption(px, py) >= 0)
                return 2;

            // 会话目录项（左侧列表），按列表行算；正文区不算。
            // ★ 淡出态（Bright=false）整块历史区不可交互 → 不变箭头。
            if (_history != null && _history.Visible && _history.Bright
                && _history.SideRect.Contains(px, py)
                && _history.SessionIndexAt(py, SIDE_ROW_H) >= 0)
                return 2;

            // 历史正文区（亮态）：蓝环隐藏（改画 I 形蓝色文本光标），
            // 光标跟随圆环位置。淡出态不触发任何变化。
            if (_history != null && _history.Visible && _history.Bright
                && _history.TextRect.Contains(px, py))
                return 1;

            // 输入框本身
            if (_inputState != InputState.Hidden && BoxRect.Contains(px, py))
                return 1;

            // 剪切板面板（打开时）
            if (_clipboardOpen)
            {
                if (_clipClearRect.Contains(px, py)) return 2;
                foreach (var r in _clipCardRects)
                    if (r.Contains(px, py)) return 2;
            }

            // 候选栏
            if (_inputState != InputState.Hidden && _ime != null && _ime.HasCandidates)
            {
                foreach (var r in _candRects)
                    if (r.Contains(px, py)) return 2;
            }

            // 发送按钮
            if (_inputState != InputState.Hidden && BtnRect.Contains(px, py))
                return 2;

            // 跳过按钮 —— 只有提问态才存在。
            if (_inputState != InputState.Hidden && _question != null && _question.HasQuestion
                && SkipRect.Contains(px, py))
                return 2;

            // 垃圾桶按钮 —— 只有「待插话」时它才存在，才该变形。
            // ⚠ 必须和点击判定的条件一致（_pendingSteer && TrashRect），
            //   否则会出现「蓝环变箭头了但点不动」或反过来。
            if (_inputState != InputState.Hidden && _pendingSteer && TrashRect.Contains(px, py))
                return 2;

            return 0;
        }

        // 蓝色 I 形文本光标（尺寸和正文一行接近，不要过大）
        private static void DrawTextCursor(Graphics g, float x, float y)
        {
            Color blue = Color.FromArgb(255, 90, 170, 255);
            float h = 8f;    // 竖线上下各 8px（总高 16px）
            float w = 3.5f;  // 横杠半宽

            using (var halo = new SolidBrush(Color.FromArgb(60, Color.Black)))
                g.FillRectangle(halo, x - 6f, y - h - 2f, 12f, h * 2f + 4f);

            using (var pen = new Pen(blue, 1.8f))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;

                g.DrawLine(pen, x, y - h, x, y + h);
                g.DrawLine(pen, x - w, y - h, x + w, y - h);
                g.DrawLine(pen, x - w, y + h, x + w, y + h);
            }
        }

        // 蓝色箭头
        private static void DrawPointerArrow(Graphics g, float x, float y)
        {
            using (var path = ArrowPath(x, y))
            {
                using (var fill = new SolidBrush(Color.FromArgb(255, 90, 170, 255)))
                    g.FillPath(fill, path);
                using (var pen = new Pen(Color.FromArgb(230, 20, 60, 130), 1.4f))
                {
                    pen.LineJoin = LineJoin.Round;
                    g.DrawPath(pen, path);
                }
            }
        }

        // ================= agent 在跑时的屏幕四周呼吸光晕 =================
        //
        //  目的：让用户一眼知道「AI 还在干活」。覆盖层平时是一片均匀的黑，
        //        任务进行中在屏幕四边泛出蓝光，结束时自己暗下去。
        //
        //  ★ 为什么画四道渐变带而不是一圈描边：
        //    描边在这么大的屏幕上只有 1~2px，几乎看不见；
        //    渐变带从边缘往里淡出，既有存在感又不挡内容。
        //
        //  ★ 呼吸节奏和蓝环一致（2.4 秒），但幅度更明显：
        //    这是环境光，太弱就失去提示意义。
        private const int GLOW_BAND = 90;          // 光晕从边缘往里延伸多少像素
        private const int GLOW_MAX_ALPHA = 90;     // 最亮时边缘的不透明度

        private void DrawEdgeGlow(Graphics g, int w, int h)
        {
            if (_bridge == null || !_bridge.AgentRunning) return;

            // 呼吸：和蓝环同周期（2.4s），正弦取 0..1
            double t = Environment.TickCount / 2400.0;
            float breathe = (float)((Math.Sin(t * 2 * Math.PI) + 1.0) * 0.5);
            // 最暗也有 35% —— 不能完全消失，否则看起来像断了
            int alpha = (int)(GLOW_MAX_ALPHA * (0.35f + 0.65f * breathe));
            if (alpha <= 0) return;

            Color blue = Color.FromArgb(90, 175, 255);

            // 四条边各画一道向内的线性渐变。
            // ⚠ 用 LinearGradientBrush 一次画整条带，不要循环画几十条细线 ——
            //   那样每帧几百次 GDI 调用，全屏 20fps 会明显掉帧。
            //
            // 角度语义（GDI+ 约定）：0° = 从左到右，90° = 从上到下。
            // 渐变起点（不透明端）在 angle 的反方向那一侧，所以：
            //   顶边要「上实下虚」→ 90°
            //   底边要「下实上虚」→ 270°
            //   左边要「左实右虚」→ 0°
            //   右边要「右实左虚」→ 180°
            DrawGlowBand(g, new Rectangle(0, 0, w, GLOW_BAND), blue, alpha, 90f);
            DrawGlowBand(g, new Rectangle(0, h - GLOW_BAND, w, GLOW_BAND), blue, alpha, 270f);
            DrawGlowBand(g, new Rectangle(0, 0, GLOW_BAND, h), blue, alpha, 0f);
            DrawGlowBand(g, new Rectangle(w - GLOW_BAND, 0, GLOW_BAND, h), blue, alpha, 180f);
        }

        // 一道从边缘向内淡出的渐变带
        private static void DrawGlowBand(Graphics g, Rectangle area,
                                         Color color, int alpha, float angle)
        {
            if (area.Width <= 0 || area.Height <= 0) return;
            try
            {
                using (var br = new System.Drawing.Drawing2D.LinearGradientBrush(
                    area,
                    Color.FromArgb(alpha, color),
                    Color.FromArgb(0, color),
                    angle))
                {
                    g.FillRectangle(br, area);
                }
            }
            catch
            {
                // 极端尺寸（比如窗口比带子还窄）会让渐变画笔抛异常，
                // 这一帧不画就是，不影响其它内容。
            }
        }

        // ================= 历史面板绘制 =================
        //
        //  左窄条：会话标题（一行一个，选中的高亮）
        //  右边：  对话内容，用户消息靠左，agent 消息靠左但换色
        //
        //  ★ 用户要求「用户发送的消息在左边，但不需要气泡」——
        //    所以这里只是把 role 的差别体现在颜色和左侧留白上，
        //    不画任何圆角框。
        //
        //  ★ 平时 alpha 0（完全透明，只剩双击提示），双击后 230。所有颜色都乘这个强度。
        // 历史面板用的字体：全局复用。
        //
        // ★ 绝对不能每帧 new Font()。
        //   Font 构造 = 加载字体 + 创建 GDI 句柄，渲染循环 8ms 一次，
        //   每帧两个就是每秒 250 次创建/销毁 —— 这是「一有历史就掉帧」的根因。
        //   实测量级：没历史时不掉帧，加载历史后立刻掉，因为只有 DrawHistory
        //   每帧新建字体。
        private static readonly Font HistoryFont = new Font("Microsoft YaHei UI", 10.5f);
        private static readonly Font HistoryFontSmall = new Font("Microsoft YaHei UI", 9f);
        private static readonly Font HudFont = new Font("Microsoft YaHei UI", 12f);
        private static readonly Font QuestionFont = new Font("Microsoft YaHei UI", 11f);
        private static readonly Font QuestionFontSmall = new Font("Microsoft YaHei UI", 9f);

        // ================= 字体缓存池 =================
        //
        // ★ 为什么必须有它（鼠标掉帧的直接原因）：
        //   渲染循环 8ms 一次，而绘制路径上有十几处 new Font(...)，
        //   每处每帧创建一个 GDI 字体对象再销毁 —— 光是这点就足以掉帧。
        //   实测现象完全吻合：不加载历史时不掉帧（那些代码路径没被执行到），
        //   一打开历史面板就掉，因为历史/提问/候选栏的绘制全在每帧跑。
        //
        //   字体对象本身不可变，同一个「名字+字号+样式」复用一个就行。
        private static readonly Dictionary<string, Font> _fontCache
            = new Dictionary<string, Font>();
        private static readonly object _fontLock = new object();

        /// <summary>取一个缓存字体。同一组参数永远返回同一个实例。</summary>
        private static Font F(string family, float size, FontStyle style = FontStyle.Regular)
        {
            string key = family + "|" + size.ToString("0.##") + "|" + (int)style;
            lock (_fontLock)
            {
                Font f;
                if (_fontCache.TryGetValue(key, out f)) return f;
                f = new Font(family, size, style);
                _fontCache[key] = f;
                return f;
            }
        }

        private void DrawHistory(Graphics g)
        {
            int alpha = _history.Alpha;
            var side = _history.SideRect;
            var text = _history.TextRect;

            // ★ 字体必须复用，不能每帧 new。
            //   Font 构造要加载字体并创建 GDI 句柄 —— 渲染循环 8ms 一次，
            //   每帧两个 Font 就是每秒 250 次 GDI 对象创建/销毁。
            //   实测现象完全对得上：没加载历史时不掉帧，一有历史就掉。
            //   ⚠ 共享字体不能 using 释放（那是全局对象），程序结束时统一处理。
            var font = HistoryFont;
            var fontSmall = HistoryFontSmall;
            {
                // ---- 左侧：会话列表 ----
                // 选中的那一项用稍亮的底色标出来，让用户知道当前发到哪
                var sessions = _history.Sessions;
                int y = side.Y + 34;
                // 从滚动位置开始画（侧栏可滚动，用户滚到哪就固定在哪）
                int sideStart = _history.SideScroll;
                if (sideStart >= sessions.Count) sideStart = sessions.Count - 1;
                if (sideStart < 0) sideStart = 0;
                for (int i = sideStart; sideStart >= 0 && i < sessions.Count; i++)
                {
                    if (y + SIDE_ROW_H > side.Bottom) break;
                    var s = sessions[i];

                    var row = new Rectangle(side.X, y, side.Width, SIDE_ROW_H - 4);
                    bool selected = s.Id == _history.SelectedId;
                    if (selected)
                    {
                        // ★ 用户要求淡出时整块完全透明，选中底色也跟着消失，
                        //   不再保留 alpha=55 的可见下限（那会留下半透明残影）。
                        using (var b = new SolidBrush(Color.FromArgb(
                            Math.Min(255, alpha / 2), 70, 130, 210)))
                            g.FillRectangle(b, row);
                    }

                    // 标题文字：跟随整体明暗，淡出时随 alpha=0 一起完全透明，
                    //   不再保留 +20 的可见下限（那会让会话目录留下半透明残影）。
                    int tAlpha = alpha;
                    // 标题颜色（用户要求）：
                    //   · 选中的会话 → 白色（定位信号，始终最清晰）
                    //   · 没选中但有 agent 提问待答 → 黄色（最需要用户注意，优先级高于运行）
                    //   · 没选中且 agent 正在跑 → 蓝色
                    //   · 其余 → 近白
                    Color titleColor;
                    if (selected)
                        titleColor = Color.FromArgb(tAlpha, 238, 243, 252);      // 选中：白
                    else if (s.QuestionPending)
                        titleColor = Color.FromArgb(tAlpha, 255, 214, 74);       // 提问：黄
                    else if (s.Running)
                        titleColor = Color.FromArgb(tAlpha, 96, 176, 255);       // 运行：蓝
                    else
                        titleColor = Color.FromArgb(tAlpha, 225, 232, 245);      // 默认：近白
                    // 标题文字：
                    // ★ 必须用 g.DrawString（GDI+），不能用 TextRenderer.DrawText。
                    //   TextRenderer 走 GDI，**忽略颜色里的 alpha 通道** ——
                    //   传 alpha=25 它也按不透明画，所以"变淡"完全看不出来。
                    //   DrawString 是 GDI+，alpha 会正确参与合成。
                    using (var sb2 = new SolidBrush(titleColor))
                    {
                        var rf = new RectangleF(row.X + 8, row.Y, row.Width - 16, row.Height);
                        using (var sfmt = new StringFormat
                        {
                            Alignment = StringAlignment.Near,
                            LineAlignment = StringAlignment.Center,
                            Trimming = StringTrimming.EllipsisCharacter,
                            FormatFlags = StringFormatFlags.NoWrap,
                        })
                            g.DrawString(s.Title, fontSmall, sb2, rf, sfmt);
                    }

                    y += SIDE_ROW_H;
                }

                // ---- 右侧：对话内容 ----
                // 先用每行的字符宽度累加折行，再按滚动位置画。
                // 折行用 TextLayout（它已经有字符宽度缓存，不会卡）。
                // ⚠ 右侧留足冗余：折行用 TextRenderer(GDI) 量、正文却用 GDI+ DrawString 画，
                //   GDI+ 实测比 GDI 宽一点；长行按 GDI 折好、用 GDI+ 画出来就会超出右边界，
                //   被窗口裁掉且选不到。把右边距从 14 加到 44，让折行更早、每行更短，
                //   留 ~30px 冗余吸收这个度量差，文字不再溢出。
                int padLeft = 14, padRight = 44, padTop = 34;
                float wrapW = text.Width - padLeft - padRight;
                Func<string, float> measure = s2 => TextWidth(g, s2, font);

                // ALL 消息折成「视觉行」的平坦列表（文本 + 是否用户）。
                // ★ 走 HistoryPanel 的缓存：内容/宽度不变时直接复用上次结果。
                //   之前每帧都重新折行 77 条消息（1.7 万字），而渲染循环
                //   每 8ms 一次 —— 鼠标一动就卡死，根因就在这。
                var flat = _history.GetFlatLines(wrapW, (text2, isUserMsg) =>
                {
                    // 用户消息用加粗字体测量/折行 —— 加粗更宽，按普通字折行会溢出被裁。
                    Font wrapFont = isUserMsg ? MarkdownRenderer.GetBoldFont(font) : font;
                    Func<string, float> wrapMeasure = isUserMsg
                        ? (s2 => TextWidth(g, s2, wrapFont)) : measure;
                    // 用户消息右对齐，右边多留一点余量，别贴边被裁。
                    float effWrapW = isUserMsg ? wrapW - 8f : wrapW;
                    var ls = TextLayout.Build(text2, effWrapW, wrapMeasure, wrapFont);
                    var outLines = new List<string>(ls.Count);
                    for (int q = 0; q < ls.Count; q++)
                    {
                        outLines.Add(ls[q].Text);
                        // 表格行本体按两行高画，紧随其后的占位行让出高度，
                        // 这样滚动/命中仍按固定 LINE_H 算，不必改布局。
                        if (MarkdownRenderer.NeedsExtraHeight(ls[q].Text))
                            outLines.Add(MarkdownRenderer.TableExtraSentinel);
                    }
                    return outLines;
                });

                // 可视行数（绘制和滚动夹取都要用，先算出来）
                int visible = (text.Height - padTop) / LINE_H;
                if (visible < 1) visible = 1;

                // ★ 刚加载完 → 滚到最底（显示最新一条）。
                //   用户要求「历史加载好后位置应该在最新位置，也就是最下方」。
                //   Consume 只生效一次，之后用户自己滚就不会被拉回。
                if (_history.ConsumeScrollToEnd())
                    _history.ScrollToBottom(flat.Count, visible);

                // ★ 加载更早历史后：按锚点把滚动位置复位到原来那一行，
                //   否则插入更早消息后视觉会往下跳。锚点是加载前顶部那行的文字，
                //   在折好的新列表里找到它、把顶行设为它。
                string anchor = _history.ConsumeAnchor();
                if (anchor != null)
                {
                    int found = -1;
                    for (int a = 0; a < flat.Count; a++)
                    {
                        if (flat[a].Key == anchor) { found = a; break; }
                    }
                    if (found >= 0) _history.SetScrollLine(found);
                }

                // 夹到合法范围：内容变少（换会话）或窗口变矮时不会停在空处
                _history.ClampScroll(flat.Count, visible);

                int first = _history.ScrollLine;

                // 保存本次绘制的正文布局快照，供命中判定/选区高亮使用。
                _histFlat = flat;
                _histFirstLine = first;
                _histVisibleLines = visible;
                _histPadTop = padTop;
                if (_histLineDrawX == null || _histLineDrawX.Length < visible)
                    _histLineDrawX = new float[Math.Max(visible, 1)];

                // Markdown 渲染：只作用于显示。行还是 TextLayout 折好的那些行，
                // 数据流/发送/懒加载/折行缓存一概不动，仅在画出来时把 MD 语法
                // 翻成样式（标题、粗斜体、引用、列表、代码、链接、删除线）。
                // 代码块状态在消息各行间传递：消息间空行会重置它，避免跨消息串味。
                bool inCodeBlock = false;
                for (int vi = 0; vi < visible; vi++)
                {
                    int idx = first + vi;
                    if (idx < 0 || idx >= flat.Count) break;
                    var line = flat[idx];
                    // 表格行的占位行：本体在上一格已按两行高画完，这里跳过。
                    if (line.Key == MarkdownRenderer.TableExtraSentinel) continue;
                    if (line.Key.Length == 0)
                    {
                        inCodeBlock = false;   // 消息间空行 = 一条消息结束
                        continue;
                    }

                    int ly = text.Y + padTop + vi * LINE_H;
                    bool isUser = line.Value;   // true = 用户发的消息

                    // 用户消息：右对齐 + 蓝色 + 加粗；agent 消息：靠左近白。
                    Color c = isUser
                        ? Color.FromArgb(alpha, 96, 165, 245)    // 用户：蓝色
                        : Color.FromArgb(alpha, 232, 238, 248);  // agent：近白
                    Font lineFont = isUser
                        ? MarkdownRenderer.GetBoldFont(font)     // 用户：加粗
                        : font;

                    // 用户消息右对齐：算出这一行画多宽，把起点推到右边。
                    float drawX = text.X + padLeft;
                    if (isUser)
                    {
                        float w = g.MeasureString(line.Key, lineFont).Width;
                        float right = text.X + text.Width - padRight;
                        drawX = right - w;
                        if (drawX < text.X + padLeft) drawX = text.X + padLeft;
                    }

                    // 记录本行绘制起点（命中判定与选区高亮共用，保证和屏幕严格一致）
                    // drawX 是历史小窗局部坐标（DrawHistoryContent 临时平移了 TextRect），
                    // 命中判定用屏幕坐标，这里加回窗口左偏移统一到屏幕系。
                    if (vi < _histLineDrawX.Length) _histLineDrawX[vi] = drawX + _histWinRect.X;

                    // 用户消息第一条行上方画一条【贯穿整行】的分割线：不穿过文字，留出间距。
                    // 每条消息末尾有个空行，所以「上一条是空行」就是新消息的开头。
                    if (isUser && (idx == 0 || flat[idx - 1].Key.Length == 0))
                    {
                        float lineLeft = text.X + padLeft;
                        float lineRight = text.X + text.Width - padRight;
                        float sepY = ly - 7f;   // 文字顶上方 7px，不压字
                        // 淡出时分割线随 alpha 一起完全消失（alpha=0 时不画）
                        if (alpha > 0)
                            using (var sepPen = new Pen(Color.FromArgb((int)(alpha * 0.5), 96, 165, 245), 1f))
                                g.DrawLine(sepPen, lineLeft, sepY, lineRight, sepY);
                    }

                    // ★ 同样必须用 DrawString：TextRenderer(GDI) 忽略 alpha，
                    //   淡出时正文一点都不会变透明（实测就是这个现象）。
                    //   这里改走 MarkdownRenderer，它内部仍是 g.DrawString（GDI+，吃 alpha）。
                    MarkdownRenderer.DrawLine(g, line.Key, lineFont, c,
                        drawX, ly + 2f, ref inCodeBlock, wrapW);

                    // ---- 历史正文选区高亮（独立选区，画在文字下面用半透明底）----
                    if (_histSelActive && _histFlat != null)
                    {
                        int aLine = Math.Min(_hsALine, _hsBLine);
                        int bLine = Math.Max(_hsALine, _hsBLine);
                        int aChar = _hsALine <= _hsBLine ? _hsAChar : _hsBChar;
                        int bChar = _hsALine <= _hsBLine ? _hsBChar : _hsAChar;
                        if (idx > aLine && idx < bLine)
                        {
                            // 整行在选区内：高亮整行文字宽度
                            float w = TextWidth(g, line.Key, lineFont);
                            using (var sb = new SolidBrush(Color.FromArgb(90, 90, 160, 255)))
                                g.FillRectangle(sb, drawX, ly + 2f, w, LINE_H - 4);
                        }
                        else if (idx == aLine && idx == bLine && bChar > aChar)
                        {
                            float x1 = TextLayout.OffsetInLine(line.Key,
                                Math.Min(aChar, line.Key.Length), s => TextWidth(g, s, lineFont), lineFont);
                            float x2 = TextLayout.OffsetInLine(line.Key,
                                Math.Min(bChar, line.Key.Length), s => TextWidth(g, s, lineFont), lineFont);
                            using (var sb = new SolidBrush(Color.FromArgb(90, 90, 160, 255)))
                                g.FillRectangle(sb, drawX + x1, ly + 2f, Math.Max(1f, x2 - x1), LINE_H - 4);
                        }
                        else if (idx == aLine && bLine > aLine)
                        {
                            // 起始行：从 aChar 到行尾
                            float x1 = TextLayout.OffsetInLine(line.Key,
                                Math.Min(aChar, line.Key.Length), s => TextWidth(g, s, lineFont), lineFont);
                            float w = TextWidth(g, line.Key, lineFont);
                            using (var sb = new SolidBrush(Color.FromArgb(90, 90, 160, 255)))
                                g.FillRectangle(sb, drawX + x1, ly + 2f, Math.Max(1f, w - x1), LINE_H - 4);
                        }
                        else if (idx == bLine && bLine > aLine)
                        {
                            // 结束行：从行首到 bChar
                            float x2 = TextLayout.OffsetInLine(line.Key,
                                Math.Min(bChar, line.Key.Length), s => TextWidth(g, s, lineFont), lineFont);
                            using (var sb = new SolidBrush(Color.FromArgb(90, 90, 160, 255)))
                                g.FillRectangle(sb, drawX, ly + 2f, Math.Max(1f, x2), LINE_H - 4);
                        }
                    }
                }

                // 右上角状态：只提示双击动作。当前会话在会话列表里本身有高亮，
                // 不必在这里重复标题（且 SelectedTitle 切换后不更新，会卡成「未选择会话」）。
                string head = _history.Bright ? "（双击淡出）" : "（双击恢复）";

                // ★ 这行提示**不跟随淡出**，始终给一个最低可见度 ——
                //   这是用户明确要求唯一保留可见的元素：淡出后整块历史区
                //   （会话列表/正文/分割线/底色）全部完全透明，只剩这个
                //   「（双击恢复）」提示，否则用户没法把它调回来。
                int headAlpha = Math.Max(110, Math.Min(255, alpha + 40));
                TextRenderer.DrawText(g, head, fontSmall,
                    new Rectangle(text.X + 8, text.Y + 6, text.Width - 16, 24),
                    Color.FromArgb(headAlpha, 200, 215, 240),
                    TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                    TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);

                // 右上角同一行右侧：当前会话的模式（标准/创造/PTC/极简）。
                // ★ 它**跟随整体明暗**：双击亮起时可见，淡出时随 alpha=0 一起消失，
                //   不破坏用户要的「淡出后只剩一行提示」的光感。
                //   用 g.DrawString（GDI+）而非 TextRenderer，后者忽略颜色里的 alpha。
                string modeText = string.IsNullOrEmpty(_history.SelectedMode)
                    ? "" : ("当前模式：" + _history.SelectedMode);
                if (modeText != "")
                {
                    using (var sb = new SolidBrush(Color.FromArgb(alpha, 200, 215, 240)))
                    using (var sfmt = new StringFormat
                    {
                        Alignment = StringAlignment.Far,
                        LineAlignment = StringAlignment.Center,
                        FormatFlags = StringFormatFlags.NoWrap,
                    })
                        g.DrawString(modeText, fontSmall, sb,
                            new RectangleF(text.X + 8, text.Y + 6, text.Width - 16, 24), sfmt);
                }
            }
        }

        // ================= 提问面板绘制 =================
        //
        //  样式：和输入框同一套（深底 + 浅描边 + 圆角），
        //  但**更亮**——这是需要用户立刻回应的东西，不能像历史面板那样淡。
        //
        //  每项画成一行：序号 + 文案。鼠标能点、数字键也能选。
        private void DrawQuestion(Graphics g)
        {
            var q = _question;
            var r = q.Rect;
            if (r.IsEmpty || r.Width <= 0) return;

            // 从下往上滑出：easeOutCubic，slide=0 时整块沉到屏幕下方，
            // slide=1 时归位。绘制整体下移，视觉上就是从底部滑上来。
            float ease = 1f - (float)Math.Pow(1f - _questionSlide, 3);
            int slideDy = (int)((1f - ease) * (r.Height + 40));
            if (slideDy != 0) r = new Rectangle(r.X, r.Y + slideDy, r.Width, r.Height);

            // 底色：比输入框稍亮一点，让它在深色桌面上"跳"出来
            using (var fill = new SolidBrush(Color.FromArgb(232, 26, 30, 38)))
            using (var path = RoundRect(r, UI_RADIUS))
                g.FillPath(fill, path);
            using (var pen = new Pen(Color.FromArgb(150, 120, 180, 255), 1.2f))
            using (var path = RoundRect(r, UI_RADIUS))
                g.DrawPath(pen, path);

            // 字体复用（不 using 释放全局对象）
            var font = QuestionFont;
            var fontSmall = QuestionFontSmall;
            {
                var tf = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                         TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                         TextFormatFlags.WordBreak;

                // 标题行（有 header 才画）
                int y = r.Y + 10;
                if (q.Header != "")
                {
                    TextRenderer.DrawText(g, q.Header, fontSmall,
                        new Rectangle(r.X + 14, y, r.Width - 28, 18),
                        Color.FromArgb(255, 140, 175, 235),
                        TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                        TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);
                    y += 20;
                }

                // 问题正文：按换行行数给高度（文字自动换行，不再挤成一行）
                int qH = _questionTextLines * 22;
                TextRenderer.DrawText(g, q.Question, font,
                    new Rectangle(r.X + 14, y, r.Width - 28, qH),
                    Color.FromArgb(255, 238, 243, 252), tf);
                y += qH + 2;

                // 选项
                var rects = new List<Rectangle>();
                var opts = q.Options;
                int rowH = 34;
                for (int i = 0; i < opts.Count; i++)
                {
                    if (y + rowH > r.Bottom - 8) break;
                    var row = new Rectangle(r.X + 14, y, r.Width - 28, rowH - 4);
                    rects.Add(row);

                    bool picked = q.IsPicked(i);
                    // ★ 只有【已选中】才画蓝底。
                    //   之前未选中也给了一层 70 alpha 的蓝灰 ——
                    //   每项 660×30，几项叠起来就是一大坨蓝方块，
                    //   而且比文字还显眼，用户只看到蓝框看不到选项名。
                    if (picked)
                    {
                        using (var b = new SolidBrush(Color.FromArgb(200, 62, 132, 220)))
                            g.FillRectangle(b, row);
                    }

                    // 序号 1..9
                    string num = (i + 1) <= 9 ? (i + 1).ToString() : "·";
                    TextRenderer.DrawText(g, num, fontSmall,
                        new Rectangle(row.X + 6, row.Y, 18, row.Height),
                        Color.FromArgb(210, 160, 200, 255),
                        TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                        TextFormatFlags.SingleLine);

                    // 文案
                    TextRenderer.DrawText(g, opts[i].Label, fontSmall,
                        new Rectangle(row.X + 26, row.Y, row.Width - 32, row.Height),
                        Color.FromArgb(240, 232, 238, 248),
                        TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                        TextFormatFlags.SingleLine | TextFormatFlags.EndEllipsis);

                    y += rowH;
                }
                // 把选项矩形交给面板，点击时按这个判命中
                q.SetOptionRects(rects);

                // 底部提示：多选要按回车提交
                if (q.MultiSelect && q.PickedCount() > 0)
                {
                    TextRenderer.DrawText(g, "回车确认", fontSmall,
                        new Rectangle(r.X + 14, r.Bottom - 22, r.Width - 28, 18),
                        Color.FromArgb(230, 150, 190, 245),
                        TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter |
                        TextFormatFlags.SingleLine);
                }
            }
        }

        // 蓝环 = 细蓝边 + 内外两圈很淡的光晕（蓝边做呼吸灯）
        //
        //  ★ 平滑要点：指针窗回调 DrawRingContent 已开 AntiAlias；这里只用
        //    GDI+ 描边，不再用 SourceCopy（那种模式不做抗锯齿，边缘会坑洼）。
        //  ★ 光晕：用几圈由宽到窄、alpha 由淡到更淡的半透明描边叠出来，
        //    内外各一层，视觉上是一圈柔和的蓝光，不是硬边。
        //  ★ 呼吸：只有蓝边和光晕的 alpha 随时间变，圆内保持全透明。
        private void DrawRing(Graphics g, float bx, float by)
        {
            const float R = RING_RADIUS;

            // ---- 呼吸相位：周期 2.4 秒 ----
            double t = Environment.TickCount / 2400.0;
            float breathe = (float)((Math.Sin(t * 2 * Math.PI) + 1.0) * 0.5);   // 0..1

            // 蓝边呼吸亮度：125 → 225
            int borderAlpha = (int)(125 + breathe * 100);

            // ---- 1) 外光晕：3 圈递减的淡蓝，越往外越淡 ----
            for (int i = 3; i >= 1; i--)
            {
                float grow = i * 2.5f;             // 向外扩张 2.5 / 5 / 7.5 px
                int a = (int)(18 * (4 - i) * 0.5f); // 内侧稍亮、外侧极淡
                using (var pen = new Pen(Color.FromArgb(a, 90, 175, 255), 2.2f))
                    g.DrawEllipse(pen, bx - R - grow, by - R - grow,
                                  (R + grow) * 2f, (R + grow) * 2f);
            }

            // ---- 2) 内光晕：2 圈向内收的淡蓝 ----
            for (int i = 1; i <= 2; i++)
            {
                float shrink = i * 2.5f;
                int a = (int)(20 * (3 - i));
                using (var pen = new Pen(Color.FromArgb(a, 90, 175, 255), 2f))
                    g.DrawEllipse(pen, bx - R + shrink, by - R + shrink,
                                  (R - shrink) * 2f, (R - shrink) * 2f);
            }

            // ---- 3) 蓝边：加粗双层描边，减少毛刺 ----
            // 外层柔光（较宽、较淡），内层实线（较窄、较亮）
            using (var soft = new Pen(Color.FromArgb(borderAlpha / 2, 90, 175, 255), 3.2f))
                g.DrawEllipse(soft, bx - R, by - R, R * 2f, R * 2f);
            using (var core = new Pen(Color.FromArgb(borderAlpha, 96, 180, 255), 1.8f))
                g.DrawEllipse(core, bx - R, by - R, R * 2f, R * 2f);
        }

// ================= 输入框绘制 =================
        private void DrawInputBox(Graphics g)
        {
            // 只用 _slide 判断：收起动画进行中(_inputState 已是 Hidden)也要继续画，
            // 这样才会看到"降下去"，而不是瞬间消失。
            if (_slide <= 0.001f) return;

            // 先按内容行数调整框高（1-3 行自适应，3 行以上固定）
            var calcFont = F("Microsoft YaHei UI", 12f);
                UpdateBoxHeight(g, calcFont);

            // ---- 滑出位移：从屏幕底部冒出来（缓出曲线）----
            float ease = 1f - (float)Math.Pow(1f - _slide, 3);   // easeOutCubic
            int dy = (int)((1f - ease) * (CAND_H + _boxH + 80));

            Rectangle box = new Rectangle(BoxRect.X, BoxRect.Y + dy, BoxRect.Width, BoxRect.Height);
            Rectangle btn = new Rectangle(BtnRect.X, BtnRect.Y + dy, BtnRect.Width, BtnRect.Height);
            Rectangle cand = new Rectangle(CandRect.X, CandRect.Y + dy, CandRect.Width, CandRect.Height);

            _candRects.Clear();
            _candTop = 0;   // 每帧重置，只有在画了候选栏时才会被赋值

            // ================= 候选栏（输入框上方，多排自适应）=================
            // 按最长的候选词决定每个格子的宽度，格子放不下就换排；
            // 内容少就少几排，整体高度跟着变。
            if (_ime != null && _ime.HasCandidates)
            {
                int n = _ime.Candidates.Count;

                var numFont = F("Microsoft YaHei UI", 8.5f);
                var wordFont = F("Microsoft YaHei UI", 12f);
                {
                    // 每格宽度 = 序号位 + 最长候选词的宽度 + 内边距
                    float maxWordW = 0;
                    for (int i = 0; i < n; i++)
                    {
                        float w = g.MeasureString(_ime.Candidates[i], wordFont).Width;
                        if (w > maxWordW) maxWordW = w;
                    }
                    int slotW = (int)Math.Ceiling(20 + maxWordW + 18);
                    if (slotW < 84) slotW = 84;

                    // 每排能放几个（至少 1 个）
                    int perRow = Math.Max(1, cand.Width / slotW);
                    int rows = (int)Math.Ceiling(n / (double)perRow);

                    int rowH = CAND_H;
                    int totalH = rows * rowH;
                    var candBox = new Rectangle(cand.X, cand.Y + cand.Height - totalH, cand.Width, totalH);

                    // 记下候选栏的实际顶边（多排时会向上长），供剪切板面板定位
                    _candTop = candBox.Y;

                    using (var path = RoundRect(candBox, UI_RADIUS))
                    {
                        using (var fill = new SolidBrush(WithAlpha(UI_FILL, UI_FILL_ALPHA, ease)))
                            g.FillPath(fill, path);
                        using (var pen = new Pen(WithAlpha(UI_BORDER, UI_BORDER_ALPHA, ease), UI_BORDER_WIDTH))
                            g.DrawPath(pen, path);
                    }

                    // 右下角页码提示：例如 "1/5  = 下一页"
                    if (_ime.PageCount > 1)
                    {
                        var pf = F("Microsoft YaHei UI", 8f);
                        using (var pb = new SolidBrush(Color.FromArgb((int)(120 * ease), 200, 205, 215)))
                        {
                            var hint = new StringFormat { Alignment = StringAlignment.Far, LineAlignment = StringAlignment.Far };
                            string txt = (_ime.Page + 1) + "/" + _ime.PageCount;
                            if (_ime.HasNextPage) txt += "  =";
                            g.DrawString(txt, pf, pb,
                                new RectangleF(candBox.X, candBox.Bottom - 16, candBox.Width - 8, 14), hint);
                        }
                    }

                    var left = new StringFormat { Alignment = StringAlignment.Near, LineAlignment = StringAlignment.Center };
                    var center = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };

                    for (int i = 0; i < n; i++)
                    {
                        int r = i / perRow;
                        int c = i % perRow;
                        var cell = new Rectangle(candBox.X + c * slotW, candBox.Y + r * rowH, slotW, rowH);
                        _candRects.Add(cell);

                        using (var pen = new Pen(Color.FromArgb((int)(40 * ease), 255, 255, 255), 1f))
                        {
                            if (c > 0) g.DrawLine(pen, cell.X, cell.Y + 7, cell.X, cell.Bottom - 7);
                            if (r > 0) g.DrawLine(pen, cell.X + 6, cell.Y, cell.Right - 6, cell.Y);
                        }

                        using (var b = new SolidBrush(Color.FromArgb((int)(140 * ease), 255, 255, 255)))
                            g.DrawString((i + 1).ToString(), numFont, b,
                                new RectangleF(cell.X + 6, cell.Y, 18, cell.Height), center);

                        using (var b = new SolidBrush(Color.FromArgb((int)(240 * ease), 245, 248, 255)))
                            g.DrawString(_ime.Candidates[i], wordFont, b,
                                new RectangleF(cell.X + 24, cell.Y, cell.Width - 28, cell.Height), left);
                    }
                }
            }

            // ================= 输入框本体 =================
            using (var path = RoundRect(box, UI_RADIUS))
            {
                using (var fill = new SolidBrush(WithAlpha(UI_FILL, UI_FILL_ALPHA, ease)))
                    g.FillPath(fill, path);
                // 描边：和内部灰接近，低亮度、细
                using (var pen = new Pen(WithAlpha(UI_BORDER, UI_BORDER_ALPHA, ease), UI_BORDER_WIDTH))
                    g.DrawPath(pen, path);
            }

// ---- 文字：多行折行 + 滚动 ----
            bool focused = _inputState == InputState.Focused;

            var font = F("Microsoft YaHei UI", 12f);
            {
                const int padLeft = 26;
                const int padRight = 20;
                float textW = box.Width - padLeft - padRight;

                string committed = _ime != null ? _ime.Committed.ToString() : "";
                string composing = _ime != null ? _ime.Composing : "";

                // 测宽函数（用 TextRenderer，保留行尾空格）
                Func<string, float> measure = s => TextWidth(g, s, font);

if (committed.Length == 0 && composing.Length == 0)
                {
                    // 占位文字：要有和正文一样的左内边距，不能贴最左边
                    var tf0 = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                              TextFormatFlags.Left | TextFormatFlags.VerticalCenter;
                    var phRect = new Rectangle(box.X + padLeft, box.Y + TEXT_PAD_V,
                                               (int)textW, LINE_H);
                    TextRenderer.DrawText(g, "在此输入内容…", font, phRect,
                        Color.FromArgb((int)(110 * ease), 140, 146, 158), tf0);

                    // ★ 空框且已聚焦时也要画光标（否则点中框后看不到光标）
                    bool vis0 = focused && ((Environment.TickCount - _focusTick) / 530) % 2 == 0;
                    if (vis0)
                    {
                        float cx0 = box.X + padLeft;
                        int cy0 = box.Y + TEXT_PAD_V;
                        using (var pen0 = new Pen(Color.FromArgb((int)(255 * ease), 120, 200, 255), 1.8f))
                            g.DrawLine(pen0, cx0, cy0 + 3, cx0, cy0 + LINE_H - 3);
                    }
                }
                else
                {
                    // ★ 关键：把 committed 和 composing 拼成一段整体，再统一折行。
                    //   这样才能保证 "abc" + 正在输入的 "nihao" 落在同一视觉行上。
                    //   composingStart = committed 的长度，之后的字符用蓝色画。
                    int composingStart = committed.Length;
                    string whole = committed + composing;

                    var lines = GetCachedLines().Lines;   // 用缓存，不重复折行
                    int lineCount = lines.Count;

                    int caret = _ime != null ? _ime.Caret : committed.Length;
                    if (caret < 0) caret = 0;
                    if (caret > committed.Length) caret = committed.Length;

                    int caretLineIdx = TextLayout.LineIndexOf(lines, caret);
                    // ★ 只在光标"刚移动过/刚打字"时自动跟随，
                    //   用户手动滚动时不强行拉回，否则滚一格就会被拽回原地。
                    if (_caretFollowPending)
                    {
                        EnsureCaretVisible(caretLineIdx);
                        _caretFollowPending = false;
                    }
                    else
                    {
                        // 仅做边界裁剪，不改动用户设定的滚动位置
                        int maxS = Math.Max(0, lineCount - BOX_MAX_LINES);
                        if (_scrollLine < 0) _scrollLine = 0;
                        if (_scrollLine > maxS) _scrollLine = maxS;
                    }

                    int firstVisible = _scrollLine;
                    int lastVisible = Math.Min(lineCount - 1, _scrollLine + BOX_MAX_LINES - 1);

                    const TextFormatFlags tf =
                        TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                        TextFormatFlags.SingleLine | TextFormatFlags.NoClipping |
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter;

                    // 正文颜色。
                    // ★ 待插话时整段变红 —— 这是「这段内容已经排进队列、
                    //   等你确认插话」的唯一视觉提示，用户必须一眼看出来，
                    //   否则会以为还没发出去、又打一遍。
                    Color grayC, blueC;
                    if (_pendingSteer)
                    {
                        grayC = Color.FromArgb((int)(235 * ease), 236, 120, 126);  // 红
                        blueC = Color.FromArgb((int)(255 * ease), 255, 140, 146);  // 亮红
                    }
                    else
                    {
                        grayC = Color.FromArgb((int)(230 * ease), 170, 175, 185);
                        blueC = Color.FromArgb((int)(255 * ease), 100, 175, 255);
                    }
                    int grayColor = grayC.ToArgb();
                    int blueColor = blueC.ToArgb();

                    for (int vi = firstVisible; vi <= lastVisible; vi++)
                    {
                        var L = lines[vi];
                        if (L.Text.Length == 0) continue;

                        // 选区高亮：先画底色
                        if (_sel.HasSelection && _sel.Overlaps(L.Start, L.Start + L.Length))
                        {
                            int a, b;
                            _sel.Intersect(L.Start, L.Start + L.Length, out a, out b);
                            if (b > a)
                            {
                                float x1 = LineWidth(L.Text, a - L.Start);
                                float x2 = LineWidth(L.Text, b - L.Start);
                                int hy = box.Y + TEXT_PAD_V + (vi - firstVisible) * LINE_H + 2;
                                using (var sb = new SolidBrush(Color.FromArgb((int)(90 * ease), 90, 160, 255)))
                                    g.FillRectangle(sb, box.X + padLeft + x1, hy, x2 - x1, LINE_H - 4);
                            }
                        }

                        int y = box.Y + TEXT_PAD_V + (vi - firstVisible) * LINE_H;

                        // 本行文字在整体中的起止索引
                        int lineStart = L.Start;
                        int lineEnd = L.Start + L.Length;

                        // 灰字范围：[lineStart, min(lineEnd, composingStart))
                        int grayEnd = Math.Min(lineEnd, composingStart);
                        if (grayEnd > lineStart)
                        {
                            string grayPart = whole.Substring(lineStart, grayEnd - lineStart);
                            var r = new Rectangle(box.X + padLeft, y, (int)textW, LINE_H);
                            TextRenderer.DrawText(g, grayPart, font, r, Color.FromArgb(grayColor), tf);
                        }

                        // 蓝字范围：[max(lineStart, composingStart), lineEnd)
                        int blueStart = Math.Max(lineStart, composingStart);
                        if (lineEnd > blueStart)
                        {
                            string bluePart = whole.Substring(blueStart, lineEnd - blueStart);

                            // 蓝字要接在灰字后面
                            float grayW = grayEnd > lineStart
                                ? LineWidth(L.Text, grayEnd - lineStart)
                                : 0f;

                            var r2 = new Rectangle(box.X + padLeft + (int)grayW, y, (int)textW, LINE_H);
                            TextRenderer.DrawText(g, bluePart, font, r2, Color.FromArgb(blueColor), tf);
                        }
                    }

                    // 光标定位
                    // ★ 有正在输入的拼音时，光标应该跟在蓝字【后面】（整段末尾），
                    //   而不是停在 committed 的末尾（那样就跑到两个字中间了）。
                    int caretPos = composing.Length > 0 ? whole.Length : caret;
                    int caretLine = composing.Length > 0
                        ? TextLayout.LineIndexOf(lines, whole.Length)
                        : caretLineIdx;

                    if (focused && caretLine >= firstVisible && caretLine <= lastVisible)
                    {
                        var L = lines[caretLine];
                        int idxInLine = caretPos - L.Start;
                        if (idxInLine < 0) idxInLine = 0;
                        // 拼音在行尾时，idxInLine 可能正好等于行长
                        if (idxInLine > L.Text.Length) idxInLine = L.Text.Length;

                        float cx = box.X + padLeft + TextLayout.OffsetInLine(L.Text, idxInLine, measure, font);

                        // 空行时（比如刚回车），光标放在行首
                        int cy = box.Y + TEXT_PAD_V + (caretLine - firstVisible) * LINE_H;

                        // 闪烁从聚焦那一刻算起：前 530ms 一定显示，点中立刻能看到
                        bool visible = focused && ((Environment.TickCount - _focusTick) / 530) % 2 == 0;
                        if (visible)
                        {
                            using (var pen = new Pen(Color.FromArgb((int)(255 * ease), 120, 200, 255), 1.8f))
                                g.DrawLine(pen, cx, cy + 3, cx, cy + LINE_H - 3);
                        }
                    }
                }
            }

            // ---- 状态圈（输入框左下角）：中 / e / E ----
            DrawStatusBadge(g, box, ease);

            // ---- 发送按钮：三种形态由 DSH 的状态决定 ----
            //   蓝圆 + ↑  没有任务，点一下直接发
            //   蓝圆 + ■  有任务在跑、没排队，点一下结束当前任务
            //   红圆 + ↑  有任务且有排队，点一下把排队改成插话
            DrawSendButton(g, btn, ease);

            // ---- 跳过按钮：只在提问态出现，位于发送按钮左边 ----
            // 点它表示这道题不答，跳过。
            bool askingNow = _question != null && _question.HasQuestion;
            if (askingNow)
                DrawSkipButton(g, ease);

            // ---- 垃圾桶：只在「内容待插话」时出现 ----
            // 它是「撤销这次排队」的次要操作，画得比发送按钮轻
            // （小一圈、半透明底、不抢注意力）。
            if (_pendingSteer)
                DrawTrashButton(g, ease);
        }

        // 跳过按钮（提问态）：发送按钮右边的圆角矩形 + 「跳过」字样。
        private void DrawSkipButton(Graphics g, float ease)
        {
            var r = SkipRect;
            using (var fill = new SolidBrush(Color.FromArgb((int)(160 * ease), 60, 64, 74)))
            using (var path = RoundRect(r, 8))
                g.FillPath(fill, path);
            using (var pen = new Pen(Color.FromArgb((int)(200 * ease), 180, 190, 205), 1.2f))
            using (var path = RoundRect(r, 8))
                g.DrawPath(pen, path);

            var font = QuestionFontSmall;
            var tf = TextFormatFlags.NoPadding | TextFormatFlags.NoPrefix |
                     TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter |
                     TextFormatFlags.SingleLine;
            TextRenderer.DrawText(g, "跳过", font, r,
                Color.FromArgb((int)(230 * ease), 220, 228, 240), tf);
        }

        // 垃圾桶按钮：撤销这次插话排队
        private void DrawTrashButton(Graphics g, float ease)
        {
            var r = TrashRect;

            // 半透明深色圆底 —— 深色输入框上用浅色描边才看得清
            using (var fill = new SolidBrush(Color.FromArgb((int)(120 * ease), 60, 64, 74)))
                g.FillEllipse(fill, r);

            float cx = r.X + r.Width / 2f;
            float cy = r.Y + r.Height / 2f;
            float w = 5.5f;      // 桶身半宽
            float h = 6f;        // 桶身半高

            using (var pen = new Pen(Color.FromArgb((int)(220 * ease), 232, 236, 244), 1.6f))
            {
                pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;

                // 桶盖
                g.DrawLine(pen, cx - w - 2f, cy - h, cx + w + 2f, cy - h);
                // 桶盖把手
                g.DrawLine(pen, cx - 2.5f, cy - h, cx - 2.5f, cy - h - 3f);
                g.DrawLine(pen, cx + 2.5f, cy - h, cx + 2.5f, cy - h - 3f);
                g.DrawLine(pen, cx - 2.5f, cy - h - 3f, cx + 2.5f, cy - h - 3f);

                // 桶身（上宽下窄的梯形）
                g.DrawLine(pen, cx - w, cy - h + 1.5f, cx - w + 1.5f, cy + h);
                g.DrawLine(pen, cx + w, cy - h + 1.5f, cx + w - 1.5f, cy + h);
                g.DrawLine(pen, cx - w + 1.5f, cy + h, cx + w - 1.5f, cy + h);

                // 两道竖纹
                g.DrawLine(pen, cx - 1.8f, cy - h + 3.5f, cx - 1.8f, cy + h - 2.5f);
                g.DrawLine(pen, cx + 1.8f, cy - h + 3.5f, cx + 1.8f, cy + h - 2.5f);
            }
        }

        // 发送按钮：圆形 + 三种图标/配色
        private void DrawSendButton(Graphics g, Rectangle btn, float ease)
        {
            BridgeButton mode = _bridge != null ? _bridge.Button : BridgeButton.Send;

            bool asking = _question != null && _question.HasQuestion;

            // 底色：提问态=绿（作为自定义回答提交）；否则 红 / 蓝。
            // 红色只在「有任务且有排队」时出现，其余蓝。
            Color baseColor = asking
                ? Color.FromArgb(46, 170, 110)     // 绿：提问态，把输入框内容作为回答发出
                : (mode == BridgeButton.Interrupt
                    ? Color.FromArgb(214, 72, 78)  // 红
                    : Color.FromArgb(62, 132, 220)); // 蓝

            using (var fill = new SolidBrush(WithAlpha(baseColor, 240, ease)))
                g.FillEllipse(fill, btn);

            float cx = btn.X + btn.Width / 2f;
            float cy = btn.Y + btn.Height / 2f;

            using (var pen = new Pen(Color.FromArgb((int)(230 * ease), 238, 242, 250), 2f))
            {
                pen.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                pen.LineJoin = System.Drawing.Drawing2D.LineJoin.Round;

                if (mode == BridgeButton.Stop)
                {
                    // 方框（实心）：结束当前任务
                    // ⚠ 要用 FillRectangle 而不是 DrawRectangle ——
                    //   Draw 只描边，出来是个空心框，和箭头那种实心白不是一套视觉。
                    float half = 5f;
                    // 圆角 1px，纯直角在这个尺寸下边缘会显得生硬
                    using (var boxPath = RoundRect(
                        new Rectangle((int)(cx - half), (int)(cy - half),
                                      (int)(half * 2f), (int)(half * 2f)), 1))
                    using (var boxFill = new SolidBrush(Color.FromArgb((int)(230 * ease), 238, 242, 250)))
                        g.FillPath(boxFill, boxPath);
                }
                else
                {
                    // 向上箭头：发送 / 插话
                    float h = 7f;
                    float w = 5f;
                    g.DrawLine(pen, cx, cy + h, cx, cy - h);                 // 竖干
                    g.DrawLine(pen, cx, cy - h, cx - w, cy - h + w);         // 左撇
                    g.DrawLine(pen, cx, cy - h, cx + w, cy - h + w);         // 右撇
                }
            }
        }

        // 状态圈：中(灰) / e(灰) / E(蓝，大写锁定)
        // 位置：输入框外侧左边，不遮挡输入的文字
        private void DrawStatusBadge(Graphics g, Rectangle box, float ease)
        {
            if (_ime == null) return;

            int d = 26;
            var badge = new Rectangle(box.X - d - 12, box.Y + (box.Height - d) / 2, d, d);

            // 小圆：整体绿色（填充绿底 + 白色字符），大写锁定时稍微亮一点
            bool hot0 = _ime.StatusHighlight;
            Color fillGreen = hot0
                ? Color.FromArgb(72, 205, 128)   // 大写锁定：亮绿
                : Color.FromArgb(46, 150, 92);   // 普通：深绿

            using (var fill = new SolidBrush(WithAlpha(fillGreen, 235, ease)))
                g.FillEllipse(fill, badge);

            char glyph = _ime.StatusGlyph;
            bool hot = _ime.StatusHighlight;

            // 字体走缓存：这里每帧执行，new Font 会拖垮帧率
            var font = F(glyph == '中' ? "Microsoft YaHei UI" : "Consolas",
                         glyph == '中' ? 9.5f : 10.5f,
                         hot ? FontStyle.Bold : FontStyle.Regular);
            using (var brush = new SolidBrush(Color.FromArgb((int)(250 * ease), 255, 255, 255)))  // 绿底上白字
            {
                var sf = new StringFormat
                {
                    Alignment = StringAlignment.Center,
                    LineAlignment = StringAlignment.Center
                };
                g.DrawString(glyph.ToString(), font, brush, badge, sf);
            }
        }

        // 保证光标所在行在可见窗口内
        private void EnsureCaretVisible(int caretLine)
        {
            if (caretLine < _scrollLine)
                _scrollLine = caretLine;
            else if (caretLine > _scrollLine + BOX_MAX_LINES - 1)
                _scrollLine = caretLine - BOX_MAX_LINES + 1;

            if (_scrollLine < 0) _scrollLine = 0;
        }

        // 根据内容行数调整框高：1-3 行自适应，超过 3 行固定 3 行
        // ★ 加了缓存：文字内容没变就不重算（每帧都折行测量会非常卡）
        private void UpdateBoxHeight(Graphics g, Font font)
        {
            float textW = BOX_W - 26 - 20;

            string committed = _ime != null ? _ime.Committed.ToString() : "";
            string composing = _ime != null ? _ime.Composing : "";
            string key = committed + "\u0001" + composing;

            // 内容没变 → 直接用上次的结果
            if (key == _lastHeightKey)
            {
                return;
            }
            _lastHeightKey = key;

            int lines;
            if (committed.Length == 0 && composing.Length == 0)
            {
                lines = 1;
            }
            else
            {
                Func<string, float> measure = s => TextWidth(g, s, font);
                int c = TextLayout.Build(committed, textW, measure, MeasureFont()).Count;
                int p = composing.Length > 0 ? TextLayout.Build(composing, textW, measure, MeasureFont()).Count : 0;
                lines = c + p;
                if (lines < 1) lines = 1;
            }

            _totalLines = lines;
            int shown = Math.Min(lines, BOX_MAX_LINES);
            int newH = shown * LINE_H + TEXT_PAD_V * 2;

            if (newH != _boxH)
            {
                _boxH = newH;
                RecalcInputLayout();
            }
        }

        // ================= 剪切板面板绘制 =================
        // 面板画在输入框上方；如果有候选栏，就再叠在候选栏之上。
        private void DrawClipboardPanel(Graphics g, Rectangle box, float ease)
        {
            _clipCardRects.Clear();
            _clipClearRect = Rectangle.Empty;
            if (!_clipboardOpen || _clipStore == null) return;

            var items = _clipStore.Snapshot();
            int headerH = 26;

            // 与输入框+按钮、候选栏完全同宽、左对齐
            int panelW = PanelWidth > 0 ? PanelWidth : CandRect.Width;
            int left = PanelLeft > 0 || PanelLeft == 0 ? PanelLeft : BoxRect.X;

            // 面板底边基准：有候选栏就放在候选栏【实际顶边】的上方（多排候选会向上长），
            // 否则放在输入框上方。这样绝不会盖住候选栏。
            bool hasCand = _ime != null && _ime.HasCandidates;
            int baseTop = hasCand
                ? (_candTop > 0 ? _candTop : CandRect.Y)
                : box.Y;

            // ★ 相对定位契约（自下而上，互不重叠）：
            //     输入框 → （上方 10px）候选栏 → （上方 8px）剪切板面板
            //   剪切板底边永远锚在候选栏实际顶边（含滑出动画位移）之上，
            //   候选栏没显示时锚在输入框顶边之上。锚点本身已保证不重叠。
            //
            //   上限：面板不能顶进上方的对话历史区（历史窗底边换算到局部坐标）。
            //   超了就少画几张，靠 _clipScroll 滚动翻看；一张都放不下就不画。
            int historyBottomLocal = 40 + (int)(GetSystemMetrics(SM_CYSCREEN) * 0.40) - _inputWinRect.Y;
            int availCards = (baseTop - (historyBottomLocal + 8) - 8 - headerH - 8) / CLIP_CARD_H;
            if (availCards < 1) return;   // 空间不足：不画，绝不盖历史区/候选栏

            int visible = Math.Min(items.Count, Math.Min(CLIP_MAX_VISIBLE, availCards));
            int panelH = headerH + visible * CLIP_CARD_H + 8;
            int top = baseTop - panelH - 8;

            var panel = new Rectangle(left, top, panelW, panelH);

            using (var path = RoundRect(panel, UI_RADIUS))
            {
                using (var fill = new SolidBrush(WithAlpha(UI_FILL, UI_FILL_ALPHA, ease)))
                    g.FillPath(fill, path);
                using (var pen = new Pen(WithAlpha(UI_BORDER, UI_BORDER_ALPHA, ease), UI_BORDER_WIDTH))
                    g.DrawPath(pen, path);
            }

            // 标题 + 清空按钮
            var f = F("Microsoft YaHei UI", 10f, FontStyle.Bold);
            using (var b = new SolidBrush(Color.FromArgb((int)(220 * ease), 230, 235, 245)))
                g.DrawString("剪切板", f, b, panel.X + 12, panel.Y + 6);

            int btnW = 56, btnH = 19;
            var clearBtn = new Rectangle(panel.Right - btnW - 10, panel.Y + 5, btnW, btnH);
            _clipClearRect = clearBtn;

            // 红色圆角按钮，只写"清空"两个字，无图标无描边
            using (var path = RoundRect(clearBtn, 6))
            using (var fill = new SolidBrush(WithAlpha(Color.FromArgb(200, 60, 56), 225, ease)))
                g.FillPath(fill, path);

            var f2 = F("Microsoft YaHei UI", 8.5f);
            using (var b2 = new SolidBrush(Color.FromArgb((int)(250 * ease), 255, 255, 255)))
            {
                var sf2 = new StringFormat
                {
                    Alignment = StringAlignment.Center,
                    LineAlignment = StringAlignment.Center
                };
                g.DrawString("清空", f2, b2, clearBtn, sf2);
            }

            // 卡片
            if (items.Count == 0)
            {
                var f3 = F("Microsoft YaHei UI", 9f);
                using (var b3 = new SolidBrush(Color.FromArgb((int)(120 * ease), 150, 156, 168)))
                    g.DrawString("（空）在外面复制一点东西，这里会自动记下",
                        f3, b3, panel.X + 14, panel.Y + headerH + 8);
                return;
            }

            int maxScroll = Math.Max(0, items.Count - visible);
            if (_clipScroll > maxScroll) _clipScroll = maxScroll;
            if (_clipScroll < 0) _clipScroll = 0;

            var numFont = F("Microsoft YaHei UI", 8f);
            var txtFont = F("Microsoft YaHei UI", 10f);
            using (var numBrush = new SolidBrush(Color.FromArgb((int)(140 * ease), 255, 255, 255)))
            using (var txtBrush = new SolidBrush(Color.FromArgb((int)(230 * ease), 235, 240, 250)))
            {
                var oneLine = new StringFormat
                {
                    LineAlignment = StringAlignment.Center,
                    Trimming = StringTrimming.EllipsisCharacter,
                    FormatFlags = StringFormatFlags.NoWrap
                };

                for (int vi = 0; vi < visible; vi++)
                {
                    int idx = _clipScroll + vi;
                    if (idx >= items.Count) break;

                    var card = new Rectangle(panel.X + 8, panel.Y + headerH + vi * CLIP_CARD_H,
                                             panel.Width - 16, CLIP_CARD_H - 2);
                    _clipCardRects.Add(card);

                    using (var path = RoundRect(card, 6))
                    using (var fill = new SolidBrush(Color.FromArgb((int)(55 * ease), 255, 255, 255)))
                        g.FillPath(fill, path);

                    g.DrawString((idx + 1).ToString(), numFont, numBrush,
                        new RectangleF(card.X + 6, card.Y, 20, card.Height), oneLine);

                    // 只显示一行，超长截断
                    string raw = items[idx].Replace("\r", " ").Replace("\n", " ");
                    g.DrawString(raw, txtFont, txtBrush,
                        new RectangleF(card.X + 26, card.Y, card.Width - 32, card.Height), oneLine);
                }
            }

            // 滚动指示
            if (items.Count > visible)
            {
                var f4 = F("Microsoft YaHei UI", 7.5f);
                using (var b4 = new SolidBrush(Color.FromArgb((int)(130 * ease), 200, 205, 215)))
                {
                    string hint = (_clipScroll + 1) + "-" + Math.Min(_clipScroll + visible, items.Count)
                                  + "/" + items.Count;
                    var far = new StringFormat { Alignment = StringAlignment.Far };
                    g.DrawString(hint, f4, b4,
                        new RectangleF(panel.X, panel.Bottom - 14, panel.Width - 10, 12), far);
                }
            }
        }

        // 测宽：用 TextRenderer，保留行尾空格
        private static float TextWidth(Graphics g, string s, Font font)
        {
            if (string.IsNullOrEmpty(s)) return 0f;

            const TextFormatFlags flags =
                TextFormatFlags.NoPadding |
                TextFormatFlags.NoPrefix |
                TextFormatFlags.SingleLine |
                TextFormatFlags.NoClipping;

            try
            {
                return TextRenderer.MeasureText(g, s, font, new Size(int.MaxValue, int.MaxValue), flags).Width;
            }
            catch
            {
                return g.MeasureString(s, font).Width;
            }
        }

        // ================= 共用的测量环境（性能优化） =================
        // 以前每次测量文字都 new Bitmap + Graphics，鼠标一动就建几十次，非常卡。
        // 这里复用一个 static 的 Graphics 和 Font。
        private static Bitmap _measureBmp;
        private static Graphics _measureG;
        private static Font _measureFont;
        private static readonly object _measureLock = new object();

        private static Graphics MeasureGraphics()
        {
            if (_measureG == null)
            {
                _measureBmp = new Bitmap(1, 1);
                _measureG = Graphics.FromImage(_measureBmp);
            }
            return _measureG;
        }

        private static Font MeasureFont()
        {
            if (_measureFont == null)
                _measureFont = new Font("Microsoft YaHei UI", 12f);
            return _measureFont;
        }

        // 用共享环境测宽
        private static float MeasureTextWidth(string s)
        {
            if (string.IsNullOrEmpty(s)) return 0f;
            lock (_measureLock)
            {
                return TextWidth(MeasureGraphics(), s, MeasureFont());
            }
        }

        // 按"统一不透明度 × 动画进度"给颜色算 alpha
        private static Color WithAlpha(Color baseColor, int alpha, float ease)
        {
            int a = (int)(alpha * ease);
            if (a < 0) a = 0;
            if (a > 255) a = 255;
            return Color.FromArgb(a, baseColor.R, baseColor.G, baseColor.B);
        }

        /// <summary>把字符串包成 JSON 字符串字面量（id/档位都是安全字符，简单转义即可）。</summary>
        private static string JsonQuote(string s)
        {
            if (s == null) s = "";
            var sb = new System.Text.StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else sb.Append(c);
            }
            return sb.Append('"').ToString();
        }

        private static void FillRound(Graphics g, Brush b, Rectangle r, int radius)
        {
            using (var path = RoundRect(r, radius)) g.FillPath(b, path);
        }

        private static void DrawRound(Graphics g, Pen p, Rectangle r, int radius)
        {
            using (var path = RoundRect(r, radius)) g.DrawPath(p, path);
        }

        private static GraphicsPath RoundRect(Rectangle r, int radius)
        {
            int d = radius * 2;
            var p = new GraphicsPath();
            p.AddArc(r.Left, r.Top, d, d, 180, 90);
            p.AddArc(r.Right - d, r.Top, d, d, 270, 90);
            p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
            p.AddArc(r.Left, r.Bottom - d, d, d, 90, 90);
            p.CloseFigure();
            return p;
        }

        // ---- ESC 退出 + 虚拟键盘 ----
        private void InstallEscHook()
        {
            _kbProc = KbCallback;
            using (var cur = Process.GetCurrentProcess())
            using (var mod = cur.MainModule)
                _kbHook = SetWindowsHookEx(WH_KEYBOARD_LL, _kbProc, GetModuleHandle(mod.ModuleName), 0);
        }

        private static IntPtr KbCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            // ★★ 物理层接收并截断，虚拟层拒绝接管 ★★
            // 操控转移只接管物理键盘（喂自己的虚拟输入 / ESC 退出）。
            // SendInput 注入的事件（AI 发来的，带 LLKHF_INJECTED=0x10）属于虚拟层：
            // 必须直接放行给系统，落到下层 DSH，绝不能当物理键处理 ——
            // 否则 AI 发的 ESC 会关掉覆盖层、AI 打的字会被吞进虚拟输入框。
            if (nCode >= 0 && lParam != IntPtr.Zero)
            {
                int kbFlags = Marshal.ReadInt32(lParam, 8);
                if ((kbFlags & 0x10) != 0)   // LLKHF_INJECTED
                    return CallNextHookEx(_kbHook, nCode, wParam, lParam);
            }

            // ★ 本窗口是 NOACTIVATE 的，GetAsyncKeyState 查不到修饰键状态，
            //   所以这里自己维护 Ctrl / Shift / Win 的按下状态。
            int wmsg0 = (int)wParam;
            if (nCode >= 0 && (wmsg0 == WM_KEYDOWN || wmsg0 == WM_SYSKEYDOWN ||
                               wmsg0 == WM_KEYUP || wmsg0 == WM_SYSKEYUP))
            {
                int vk0 = Marshal.ReadInt32(lParam);
                bool down0 = (wmsg0 == WM_KEYDOWN || wmsg0 == WM_SYSKEYDOWN);

                switch (vk0)
                {
                    case 0x11: case 0xA2: case 0xA3: _kCtrl = down0; break;   // Ctrl / 左Ctrl / 右Ctrl
                    case 0x10: case 0xA0: case 0xA1: _kShift = down0; break;  // Shift
                    case 0x5B: case 0x5C: _kWin = down0; break;               // Win
                }
            }

            // 其余逻辑用 Windows 的真实按键状态（键盘钩子不吞键，系统状态准确）
            int wmsg = wmsg0;
            bool isDown = (wmsg == WM_KEYDOWN || wmsg == WM_SYSKEYDOWN);
            bool isUp = (wmsg == WM_KEYUP || wmsg == WM_SYSKEYUP);

            if (nCode >= 0 && (isDown || isUp))
            {
                int vk = Marshal.ReadInt32(lParam);

                var open = Application.OpenForms;
                ControlOverlay form = open.Count > 0 ? open[0] as ControlOverlay : null;
                bool focused = form != null && !form.IsDisposed && form._inputState == InputState.Focused;

                if (vk == VK_ESCAPE && isDown)
                {
                    if (form != null && !form.IsDisposed)
                        form.BeginInvoke((MethodInvoker)delegate { form.Close(); });
                    return (IntPtr)1;
                }

                bool ctrl = _kCtrl;
                bool win = _kWin;

                // 诊断：记录修饰键状态
                if (isDown && (vk == 0x43 || vk == 0x56))
                {
                    try
                    {
                        System.IO.File.AppendAllText(
                            System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "_keys.log"),
                            string.Format("vk=0x{0:X2} ctrl={1} win={2} focus={3} rawCtrl={4}\r\n",
                                vk, ctrl, win, focused, GetAsyncKeyState(0x11)));
                    }
                    catch { }
                }

                // ---- Win+V：开关程序自己的剪切板面板（吞掉，系统不弹）----
                if (isDown && win && vk == 0x56 && form != null && !form.IsDisposed)
                {
                    form.BeginInvoke((MethodInvoker)delegate { form.ToggleClipboardPanel(); });
                    return (IntPtr)1;
                }

                // Ctrl+C：历史正文有选区时也要接管（此时输入框往往没聚焦），
                // 把选中的对话文字写进内部剪切板，不落系统剪贴板。
                if (isDown && ctrl && vk == 0x43 && form != null && !form.IsDisposed
                    && form._histSelActive)
                {
                    form.BeginInvoke((MethodInvoker)delegate { form.CopyHistorySelectionToInternal(); });
                    return (IntPtr)1;
                }

                if (focused && isDown && ctrl)
                {
                    // Ctrl+C：把选中文字存进内部剪切板（不写系统）
                    if (vk == 0x43)
                    {
                        form.BeginInvoke((MethodInvoker)delegate { form.CopySelectionToInternal(); });
                        return (IntPtr)1;
                    }
                    // Ctrl+V：从内部剪切板粘贴最新一条
                    if (vk == 0x56)
                    {
                        form.BeginInvoke((MethodInvoker)delegate { form.PasteLatest(); });
                        return (IntPtr)1;
                    }
                    // Ctrl+A：全选
                    if (vk == 0x41)
                    {
                        form.BeginInvoke((MethodInvoker)delegate { form.SelectAll(); });
                        return (IntPtr)1;
                    }
                }

                if (focused && isDown)
                {
                    // ★ Ctrl 键面本身：不转给虚拟输入（会误删选区，见 OnVirtualKey），
                    //   只吞掉不让系统收到。Ctrl+C/V/A 已在前面处理。
                    if (vk == 0x11 || vk == 0xA2 || vk == 0xA3)
                        return (IntPtr)1;

                    // 输入框聚焦：吞掉按键，转给覆盖层自己的虚拟输入
                    // CapsLock 与 Shift 都是"按下即切换"
                    if (vk == 0x14 || vk == 0x10)   // CapsLock / Shift
                    {
                        int code = vk;
                        form.BeginInvoke((MethodInvoker)delegate { form.OnVirtualKey(code, '\0'); });
                        return (IntPtr)1;
                    }

                    if (vk == 0xA0 || vk == 0xA1)   // 左右 Shift 的扩展码
                    {
                        form.BeginInvoke((MethodInvoker)delegate { form.OnVirtualKey(0x10, '\0'); });
                        return (IntPtr)1;
                    }

                    char ch = VkToChar(vk);
                    form.BeginInvoke((MethodInvoker)delegate { form.OnVirtualKey(vk, ch); });
                    return (IntPtr)1;   // 不让它进入系统（与输入法、其他窗口完全隔离）
                }
            }
            return CallNextHookEx(_kbHook, nCode, wParam, lParam);
        }

        // 简易按键 -> 字符（覆盖层自带，不经过系统输入法）
        private static char VkToChar(int vk)
        {
            if (vk >= 0x41 && vk <= 0x5A)
            {
                bool shift = _kShift;
                return (char)(shift ? vk : (vk + 32));
            }
            if (vk >= 0x30 && vk <= 0x39)
            {
                const string shifted = ")!@#$%^&*(";
                bool shift = _kShift;
                return shift ? shifted[vk - 0x30] : (char)vk;
            }
            if (vk >= 0x60 && vk <= 0x69) return (char)('0' + (vk - 0x60));
            switch (vk)
            {
                case 0x20: return ' ';
                case 0x0D: return '\r';
                case 0x08: return '\b';
                case 0xBE: return '.';
                case 0xBC: return ',';
                case 0xBD: return '-';
                case 0xBB: return '=';
                case 0xBA: return ';';
                case 0xDE: return '\'';
                case 0xBF: return '/';
                case 0xDC: return '\\';
                case 0xDB: return '[';
                case 0xDD: return ']';
                case 0xC0: return '`';
                default: return '\0';
            }
        }

        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);

        // 按键是否处于按下状态。
        // ★ GetAsyncKeyState 返回 short，最高位(0x8000)表示"当前按下"。
        //   直接 (short值 & 0x8000) 在 C# 里会被提升为 int，导致判断失效。
        //   正确做法：判断 short 是否为负数（最高位为1）。
        private static bool IsKeyDown(int vKey)
        {
            return GetAsyncKeyState(vKey) < 0;
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _running = false;

            if (_kbHook != IntPtr.Zero)
            {
                UnhookWindowsHookEx(_kbHook);
                _kbHook = IntPtr.Zero;
            }

            if (_driver != null)
            {
                _driver.Dispose();   // 恢复鼠标
                _driver = null;
            }

            if (_bridge != null)
            {
                _bridge.Dispose();   // 停掉状态轮询线程
                _bridge = null;
            }

            if (_layerGfx != null) { _layerGfx.Dispose(); _layerGfx = null; }
            if (_layer != null) { _layer.Dispose(); _layer = null; }

            // 光晕独立层也一并收掉
            try { if (_glowWin != null) _glowWin.Dispose(); } catch { }
            _glowWin = null;

            base.OnFormClosed(e);
        }
    }
}
