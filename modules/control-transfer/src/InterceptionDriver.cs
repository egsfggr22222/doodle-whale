// ============================================================
//  InterceptionDriver.cs —— Interception 驱动接口
//  ------------------------------------------------------------
//  这是整个方案能成立的唯一原因。
//
//  驱动在设备栈里截获鼠标原始数据，提供两个能力：
//    1. Receive  —— 拿到 (x, y) 相对增量（硬件的真实位移）
//    2. 不调用 Send —— 事件到此为止，系统光标一步都不动
//
//  这正是用户态 API 做不到的事：
//    WH_MOUSE_LL 拦截后拿不到位移；Raw Input 拿到位移但挡不住光标。
//    只有驱动层能两件事同时成立。
//
//  依赖：interception.dll（与程序同目录）
//        + 已安装 Interception 驱动（driver\install-driver.bat）
// ============================================================

using System;
using System.Runtime.InteropServices;
using System.Threading;

namespace AIControl
{
    public sealed class InterceptionDriver : IDisposable
    {
        // ---- 常量（来自 interception.h）----
        private const int MAX_KEYBOARD = 10;
        private const int MAX_MOUSE = 10;
        private const int MOUSE_BASE = MAX_KEYBOARD + 1;
        private const ushort FILTER_MOUSE_ALL = 0xFFFF;

        // 按键状态位（来自 interception.h 的 InterceptionMouseState）
        private const ushort LeftDown = 0x0001;
        private const ushort LeftUp = 0x0002;
        private const ushort RightDown = 0x0004;
        private const ushort RightUp = 0x0008;
        private const ushort Wheel = 0x0400;

        [StructLayout(LayoutKind.Sequential)]
        private struct MouseStroke
        {
            public ushort state;
            public ushort flags;
            public short rolling;
            public int x;          // 相对位移 X
            public int y;          // 相对位移 Y
            public uint information;
        }

        private delegate int Predicate(int device);

        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_create_context")]
        private static extern IntPtr CreateContext();
        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_destroy_context")]
        private static extern void DestroyContext(IntPtr ctx);
        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_set_filter")]
        private static extern void SetFilter(IntPtr ctx, Predicate pred, ushort filter);
        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_wait_with_timeout")]
        private static extern int WaitWithTimeout(IntPtr ctx, uint ms);
        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_receive")]
        private static extern int Receive(IntPtr ctx, int device, ref MouseStroke stroke, uint nstroke);
        [DllImport("interception.dll", CallingConvention = CallingConvention.Cdecl, EntryPoint = "interception_is_mouse")]
        private static extern int IsMouse(int device);

        [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] private static extern int ShowCursor(bool show);

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int X, Y; }

        // ---- 状态 ----
        private IntPtr _ctx = IntPtr.Zero;
        private Predicate _pred;
        private Thread _loop;
        private volatile bool _running;

        private Action<int, int> _onOwnMove;    // 用户位移 -> 蓝环
        private Action<int, int> _onAiMove;     // 真光标变化
        private Action<bool> _onOwnButton;      // 用户左键 按下/抬起
        private Action<bool> _onOwnRightButton; // 用户右键 按下/抬起（会话目录权限菜单）
        private Action<int> _onOwnWheel;        // 用户滚轮：正=上滚，负=下滚

        public int StartX { get; private set; }
        public int StartY { get; private set; }

        private int _hidden;

        /// <summary>能否使用驱动（不创建上下文，只探测）。</summary>
        public static bool Available()
        {
            try
            {
                IntPtr c = CreateContext();
                if (c == IntPtr.Zero) return false;
                DestroyContext(c);
                return true;
            }
            catch { return false; }
        }

        /// <summary>启动驱动拦截。失败返回 false。</summary>
        public bool Attach(Action<int, int> onOwnMove, Action<int, int> onAiMove,
                          Action<bool> onOwnButton = null, Action<int> onOwnWheel = null,
                          Action<bool> onOwnRightButton = null)
        {
            _onOwnMove = onOwnMove;
            _onAiMove = onAiMove;
            _onOwnButton = onOwnButton;
            _onOwnWheel = onOwnWheel;
            _onOwnRightButton = onOwnRightButton;

            try
            {
                _ctx = CreateContext();
            }
            catch { return false; }

            if (_ctx == IntPtr.Zero) return false;

            _pred = d => IsMouse(d);
            SetFilter(_ctx, _pred, FILTER_MOUSE_ALL);

            POINT p;
            if (GetCursorPos(out p)) { StartX = p.X; StartY = p.Y; }
            else { StartX = 0; StartY = 0; }

            // 隐藏真实光标：屏幕上的指针全部由我们自己绘制
            _hidden = 0;
            while (ShowCursor(false) >= 0 && _hidden < 64) _hidden++;

            _running = true;
            _loop = new Thread(HookLoop);
            _loop.IsBackground = true;
            _loop.Start();

            return true;
        }

        // ============ 驱动循环 ============
        // 每收到一次鼠标事件：
        //   · 位移 -> 回调给蓝环
        //   · 然后【什么都不做】= 不 Send = 事件终止 = 系统光标不动
        private void HookLoop()
        {
            var stroke = new MouseStroke();
            while (_running)
            {
                int dev = WaitWithTimeout(_ctx, 20);
                if (dev <= 0) continue;
                if (dev < MOUSE_BASE || dev >= MOUSE_BASE + MAX_MOUSE) continue;

                int got;
                try { got = Receive(_ctx, dev, ref stroke, 1); }
                catch { break; }
                if (got <= 0) continue;

                if (stroke.x != 0 || stroke.y != 0)
                {
                    var cb = _onOwnMove;
                    if (cb != null) cb(stroke.x, stroke.y);
                }

                // 左键：交出"按下/抬起"，由上层判断是否点中覆盖层控件
                if ((stroke.state & LeftDown) != 0)
                {
                    var b = _onOwnButton;
                    if (b != null) b(true);
                }
                else if ((stroke.state & LeftUp) != 0)
                {
                    var b = _onOwnButton;
                    if (b != null) b(false);
                }

                // 右键：交给上层弹会话目录的权限菜单（不转发给系统，避免系统右键菜单）
                if ((stroke.state & RightDown) != 0)
                {
                    var r = _onOwnRightButton;
                    if (r != null) r(true);
                }
                else if ((stroke.state & RightUp) != 0)
                {
                    var r = _onOwnRightButton;
                    if (r != null) r(false);
                }

                // 滚轮：interception 用 rolling 表示，正数=向前滚(上)，负数=向后滚(下)
                if ((stroke.state & Wheel) != 0 && stroke.rolling != 0)
                {
                    var w = _onOwnWheel;
                    if (w != null) w(stroke.rolling);
                }

                // 不调用 interception_send → 事件到此为止
            }
        }

        /// <summary>读取真光标的当前位置（AI 用 SetCursorPos 移动后反映在这里）。</summary>
        public bool TryGetCursor(out int x, out int y)
        {
            POINT p;
            if (GetCursorPos(out p)) { x = p.X; y = p.Y; return true; }
            x = y = 0;
            return false;
        }

        /// <summary>由 AI 调用：把真光标移到指定位置。</summary>
        public void MoveCursor(int x, int y)
        {
            SetCursorPos(x, y);
            var cb = _onAiMove;
            if (cb != null) cb(x, y);
        }

        public void Dispose()
        {
            _running = false;

            if (_loop != null)
            {
                try { _loop.Join(500); } catch { }
                _loop = null;
            }

            if (_ctx != IntPtr.Zero)
            {
                try { DestroyContext(_ctx); } catch { }
                _ctx = IntPtr.Zero;
            }

            // 恢复真实光标
            int i = 0;
            while (ShowCursor(true) < 0 && i < 64) i++;
        }
    }
}