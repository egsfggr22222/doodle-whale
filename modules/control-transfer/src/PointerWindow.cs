// ============================================================
//  PointerWindow.cs —— 独立的指针小窗口
//  ------------------------------------------------------------
//  为什么要把指针拆到单独窗口：
//    原来蓝环和光标画在 1920x1080 的主覆盖层上，鼠标一动就得
//    重绘并提交整屏 200 万像素 —— 圆环必然掉帧，怎么优化绘制内容
//    都没用（真正的开销在「提交整屏」这一步，不是画得多复杂）。
//
//    改成：主窗口只画静态内容（历史/输入框），指针各自一个小窗
//    （约 80x80），移动时只 SetWindowPos + 重绘 6400 像素。
//    像素量从 200 万降到 6 千，差 300 倍。
//
//  ★ 每个小窗自己 UpdateLayeredWindow 提交自己那一小块 ——
//    不贴整屏位图，所以不会像之前那样把鼠标弄糊。
// ============================================================

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace AIControl
{
    /// <summary>
    /// 一个贴在小区域里的分层窗口，内容是「透明的 + 一小块图形」。
    /// 由调用方提供绘制回调，每次 Move 时重画那一小块。
    /// </summary>
    public sealed class PointerWindow : Form
    {
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WS_EX_TOPMOST = 0x00000008;
        // 点击穿透：光晕这类纯视觉层必须带上，否则它盖在主覆盖层上面，
        // 边缘 90px 带内 alpha>0 的像素会把本该给主窗口的点击吃掉。
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;

        private const byte AC_SRC_OVER = 0;
        private const byte AC_SRC_ALPHA = 1;
        private const int ULW_ALPHA = 2;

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

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst,
            ref POINT32 pptDst, ref SIZE32 psize, IntPtr hdcSrc, ref POINT32 pptSrc,
            int crKey, ref BLENDFUNCTION pblend, int dwFlags);

        // 置顶用：同名窗口之间的 z 序由「最近一次 SetWindowPos」决定
        private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOACTIVATE = 0x0010;

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter,
            int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr hObject);

        private readonly int _w;
        private readonly int _h;
        private Bitmap _bmp;
        private Graphics _gfx;

        /// <summary>
        /// 保护 _gfx / _bmp / Commit 的互斥锁。
        ///
        /// ★ 必须要有它（实测崩溃的根因）：
        ///   GDI+ 的 Graphics **不是线程安全的**。之前有两路会同时进来：
        ///     · 渲染线程：RenderLoop → MoveTo
        ///     · UI 线程：  BeginInvoke → Repaint → MoveTo
        ///   两者并发调用同一个 Graphics.Clear()，直接抛
        ///     System.InvalidOperationException: Graphics.Clear
        ///   进程被未处理异常终止 —— 用户看到的就是"双击卡死/闪退"。
        ///   （事件日志里能确认：Graphics.Clear → PointerWindow.MoveTo → RenderLoop）
        /// </summary>
        private readonly object _gfxLock = new object();

        /// <summary>
        /// 拿到内部绘制锁，供外部在「重建/替换本窗口」时和绘制互斥。
        /// </summary>
        public object SyncRoot { get { return _gfxLock; } }

        /// <summary>绘制内容。参数是这一小块自己的 Graphics，坐标系以窗口左上角为原点。</summary>
        private readonly Action<Graphics> _draw;

        /// <summary>点击穿透（WS_EX_TRANSPARENT）。纯视觉层（光晕）要 true，可交互层保持 false。</summary>
        private readonly bool _clickThrough;

        public PointerWindow(int w, int h, Action<Graphics> draw, bool clickThrough = false)
        {
            _w = w;
            _h = h;
            _draw = draw;
            _clickThrough = clickThrough;

            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            BackColor = Color.Black;
            DoubleBuffered = true;
            AutoScaleMode = AutoScaleMode.None;
            Bounds = new Rectangle(0, 0, w, h);

            _bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            _gfx = Graphics.FromImage(_bmp);
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST;
                if (_clickThrough) cp.ExStyle |= WS_EX_TRANSPARENT;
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
            base.WndProc(ref m);
        }

        /// <summary>
        /// 移到屏幕坐标（这是窗口左上角），并重画这一小块。
        /// 每次都整块重画 + 提交 —— 只有 80x80，代价可以忽略。
        /// </summary>
        public void MoveTo(int screenX, int screenY)
        {
            if (!IsHandleCreated) return;

            // 整段（清屏 + 绘制 + 提交）必须原子完成：
            // 渲染线程和 UI 线程都会进来，而 Graphics 不是线程安全的。
            // 只锁绘制不锁提交也不行 —— Commit 用的是同一张 _bmp。
            lock (_gfxLock)
            {
                if (!IsHandleCreated) return;
                try
                {
                    _gfx.Clear(Color.Transparent);
                    _draw(_gfx);
                    Commit(screenX, screenY);
                }
                catch
                {
                    // 单帧失败不该拖垮整个进程 —— 下一帧还会重画。
                    // 不吞的话就是未处理异常 → 闪退（这次踩到的教训）。
                }
            }
        }

        /// <summary>
        /// 把这个窗口提到最前面。
        ///
        /// ★ 为什么需要它：
        ///   四个窗口都是 WS_EX_TOPMOST，同层级之间的前后顺序由
        ///   「最近一次显示 / SetWindowPos」决定，跟创建顺序有关。
        ///   输入小窗是最后一个创建的，于是压在指针窗口上面 ——
        ///   蓝环一移进输入框范围就被挡在下层，看起来像"掉到框下面"。
        ///
        ///   每次移动指针后调一下，保证指针永远在最上层。
        /// </summary>
        public void RaiseTopmost()
        {
            if (!IsHandleCreated) return;
            try
            {
                SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            }
            catch { }
        }

        /// <summary>
        /// 内容变化时重画并原地提交（位置不变）。
        /// 给「输入框」这类固定在屏幕上、但内容会变的窗口用。
        /// </summary>
        public void Repaint(int screenX, int screenY)
        {
            MoveTo(screenX, screenY);
        }

        /// <summary>把当前位图提交到屏幕上的指定位置。</summary>
        private void Commit(int x, int y)
        {
            IntPtr screenDc = GetDC(IntPtr.Zero);
            IntPtr memDc = CreateCompatibleDC(screenDc);
            IntPtr hBmp = IntPtr.Zero;
            IntPtr oldBmp = IntPtr.Zero;
            try
            {
                hBmp = _bmp.GetHbitmap(Color.FromArgb(0));
                oldBmp = SelectObject(memDc, hBmp);

                var dst = new POINT32 { X = x, Y = y };
                var size = new SIZE32 { cx = _w, cy = _h };
                var src = new POINT32 { X = 0, Y = 0 };
                var blend = new BLENDFUNCTION
                {
                    BlendOp = AC_SRC_OVER,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = AC_SRC_ALPHA,
                };
                UpdateLayeredWindow(Handle, screenDc, ref dst, ref size,
                    memDc, ref src, 0, ref blend, ULW_ALPHA);
            }
            catch { }
            finally
            {
                if (oldBmp != IntPtr.Zero) SelectObject(memDc, oldBmp);
                if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
                DeleteDC(memDc);
                ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        /// <summary>只重画，不移动（内容变了但位置没变时用）。</summary>
        public void Redraw(int x, int y)
        {
            MoveTo(x, y);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                // 和 MoveTo 抢同一把锁：否则可能正在绘制时就把 Graphics 释放掉，
                // 下一句 Clear 就抛"对象已释放"。
                lock (_gfxLock)
                {
                    if (_gfx != null) { _gfx.Dispose(); _gfx = null; }
                    if (_bmp != null) { _bmp.Dispose(); _bmp = null; }
                }
            }
            base.Dispose(disposing);
        }
    }
}