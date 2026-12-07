// ============================================================
//  HistoryPanel.cs —— 覆盖层上半屏的「会话列表 + 对话历史」
//  ------------------------------------------------------------
//  左侧窄条：DSH 里的会话，点一个就切过去
//  右侧大块：那个会话的对话内容（用户说的话在左边）
//
//  ★ 这个文件只管两件事：数据（从桥接层拉）和排版（算每个字的坐标）。
//    真正画到屏幕上的事在 Program.cs —— 因为要用它已有的字体、
//    选区和剪切板。这样历史面板不用重复实现一套文字绘制。
//
//  交互要求（用户定义）：
//    · 平时文字完全透明（alpha 0），只剩「（双击恢复）」提示字可见
//    · 双击 → 明显（alpha 230），再双击 → 恢复完全透明
//    · 滚轮上下看
//    · 可以选中文字、复制到内部剪切板
// ============================================================

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;

namespace AIControl
{
    /// <summary>一条对话消息。</summary>
    public sealed class HistoryMessage
    {
        public string Role;      // "user" | "assistant"
        public string Text;
        public int Seq;
        /// <summary>已经折好的视觉行（渲染前填好，避免每帧重折）。</summary>
        public List<string> Lines;
        /// <summary>这条消息在整体文本里的起始字符索引（选中时用）。</summary>
        public int StartIndex;
    }

    /// <summary>侧栏里的一个会话条目。</summary>
    public sealed class SessionEntry
    {
        public string Id;
        public string Title;
        // 会话模式中文名（标准模式/创造模式/PTC 模式/极简模式），空串=未知。
        public string Mode;
        // 会话权限档（read-only/workspace-write/danger-full-access），空串=未知。
        public string Permission;
        public long UpdatedAt;
        public bool Running;
        // 该会话有 agent 提问待答（bridge /sessions 的 questionPending）。
        // 覆盖层侧栏据此把标题画成黄色，提示用户这个会话在等他回答。
        public bool QuestionPending;
    }

    public sealed class HistoryPanel : IDisposable
    {
        // ---- 布局（相对整个屏幕，屏幕坐标）----
        public Rectangle SideRect;      // 左侧会话列表
        public Rectangle TextRect;      // 右侧对话区

        // ---- 显示强度 ----
        // 默认**亮着**（能看清），双击变淡（完全透明），再双击变回亮。
        // 用户要求：淡出后除「（双击恢复）」提示字外，历史区所有内容
        // （会话列表、正文、分割线、选中底色）一律完全透明，不留半透明残影。
        private const int ALPHA_DIM = 0;       // 淡：完全透明（不再是半透明 25）
        private const int ALPHA_BRIGHT = 230;  // 亮：正常可读

        // 默认 true = 亮。双击切到淡。
        private bool _bright = true;
        public bool Bright { get { return _bright; } }

        /// <summary>当前显示强度（0-255），供渲染用。</summary>
        public int Alpha { get { return _bright ? ALPHA_BRIGHT : ALPHA_DIM; } }

        // ---- 数据 ----
        private readonly List<SessionEntry> _sessions = new List<SessionEntry>();
        public IReadOnlyList<SessionEntry> Sessions { get { return _sessions; } }

        private readonly List<HistoryMessage> _messages = new List<HistoryMessage>();
        public IReadOnlyList<HistoryMessage> Messages { get { return _messages; } }

        /// <summary>当前选中的会话 id。</summary>
        public string SelectedId { get; private set; }

        /// <summary>选中会话的标题，画在右侧顶部。</summary>
        public string SelectedTitle { get; private set; }

        /// <summary>选中会话的模式中文名，画在双击面板右上角提示旁。</summary>
        public string SelectedMode { get; private set; }

        // ---- 滚动 ----
        private int _scrollLine;                 // 对话区滚到第几行
        public int ScrollLine { get { return _scrollLine; } }

        // 左侧会话列表滚到第几项（会话数超过可视行数时用）。
        private int _sideScroll;
        public int SideScroll { get { return _sideScroll; } }
        public void ScrollSideBy(int items)
        {
            int max = _sessions.Count - 1;
            if (max < 0) max = 0;
            _sideScroll += items;
            if (_sideScroll < 0) _sideScroll = 0;
            if (_sideScroll > max) _sideScroll = max;
        }

        // 用户是否停在「最底部（最新一条）」。
        // 只有这个状态才允许「刷新后自动跟到底」——往上翻过就不再自动拽回，
        // 否则用户每滚一下就被 3 秒一次的刷新拉回底部（体感：滚一下就到底）。
        private volatile bool _atBottom = true;
        public bool AtBottom { get { return _atBottom; } }
        public void SetAtBottom(bool value) { _atBottom = value; }

        // ---- 刷新节流（避免每帧都发 HTTP）----
        private int _lastSessionsRefresh;
        private int _lastHistoryRefresh;
        // 会话列表轮询间隔。原来 10 秒太慢：权限档/模式改了要等 10 秒才同步，
        // 用户明显感觉「菜单更新很慢」。现在 listSessions() 只读内存（标题走缓存、
        // 权限/模式读 projections），2 秒拉一次不会堵主进程。
        private const int SESSIONS_REFRESH_MS = 2000;
        // 历史会随对话增长，3 秒一次合理
        private const int HISTORY_REFRESH_MS = 3000;

        // 后台刷新线程，避免卡住渲染
        private Thread _worker;
        private volatile bool _running;
        private volatile bool _busy;
        private readonly object _lock = new object();
        // 待办：需要刷新什么
        private volatile bool _needSessions;
        private volatile bool _needHistory;
        // 更早历史的翻页：hasMore=还有更早的，earliestSeq=本页最早那条，
        // _needOlder=后台去加载下一页，_loadingOlder=防止重复触发。
        private volatile bool _hasMore;
        private volatile int _earliestSeq = -1;
        private volatile bool _needOlder;
        private volatile bool _loadingOlder;
        /// <summary>还有没有更早的历史没加载（绘制端显示"加载更早…"提示用）。</summary>
        public bool HasMore { get { return _hasMore; } }

        public bool Visible { get; set; }

        public HistoryPanel()
        {
            SelectedId = "";
            SelectedTitle = "";
            SelectedMode = "";
            Visible = true;   // 打开覆盖层就显示（极淡），双击才点亮
        }

        public void Start(AgentBridge bridge)
        {
            _bridge = bridge;
            _running = true;
            _needSessions = true;
            _worker = new Thread(WorkerLoop);
            _worker.IsBackground = true;
            _worker.Start();
        }

        private AgentBridge _bridge;

        /// <summary>双击切换「明显 / 极淡」。</summary>
        public void ToggleBright()
        {
            _bright = !_bright;
        }

        /// <summary>用户点了某个会话 —— 立即切换并加载历史。</summary>
        public void SelectSession(string id)
        {
            if (id == SelectedId) return;
            SelectedId = id;
            _scrollLine = 0;
            _atBottom = true;        // 换会话 = 回到最新，重新允许自动跟底
            _scrollToEnd = true;     // 新会话加载完也停在最新
            // 换会话 → 翻页游标作废，别拿上一个会话的 seq 去翻页。
            _hasMore = false;
            _earliestSeq = -1;
            _needOlder = false;
            _pendingAnchor = null;
            lock (_lock)
            {
                _messages.Clear();
                // ★ 切换瞬间就从已缓存的会话列表同步标题/模式，别清空等刷新。
                //   会话列表是 10 秒才拉一次（SESSIONS_REFRESH_MS），原来在这里
                //   清空 SelectedMode 后要等下一次刷新才填回来 —— 表现就是
                //   「刚进去看得见模式，切到别的会话就没了」。
                SelectedTitle = "";
                SelectedMode = "";
                for (int i = 0; i < _sessions.Count; i++)
                {
                    if (_sessions[i].Id == id)
                    {
                        SelectedTitle = _sessions[i].Title;
                        SelectedMode = _sessions[i].Mode;
                        break;
                    }
                }
            }
            // 换会话 → 折行缓存作废（否则会短暂显示上一个会话的排版）
            InvalidateLayout();
            _needHistory = true;
        }

        /// <summary>
        /// 内容指纹：会话数 + 消息数 + 选中会话 + 明暗 + 滚动位置。
        /// 绘制方拿它比对，变了才重绘 —— 避免每帧重画上万字符。
        ///
        /// ★ 必须包含滚动位置：用户滚轮时内容本身没变，
        ///   但显示的区域变了，不重绘就看不到滚动效果。
        /// </summary>
        public int ContentStamp()
        {
            lock (_lock)
            {
                int hash = _sessions.Count;
                // 标题颜色取决于每个会话的 running / questionPending；
                // 这两个状态变了也要触发重绘，否则蓝/黄不会及时出现或消失。
                foreach (var s in _sessions)
                {
                    hash = hash * 31 + (s.Running ? 1 : 0);
                    hash = hash * 31 + (s.QuestionPending ? 1 : 0);
                    hash = hash * 31 + (s.Permission != null ? s.Permission.GetHashCode() : 0);
                }
                hash = hash * 31 + _messages.Count;
                hash = hash * 31 + (_scrollLine & 0xFFFF);
                hash = hash * 31 + (_bright ? 1 : 0);
                hash = hash * 31 + (SelectedId != null ? SelectedId.GetHashCode() : 0);
                hash = hash * 31 + (SelectedTitle != null ? SelectedTitle.GetHashCode() : 0);
                hash = hash * 31 + (SelectedMode != null ? SelectedMode.GetHashCode() : 0);
                // 最后一条消息的长度也纳入：流式追加时条数可能不变但内容增长
                if (_messages.Count > 0)
                    hash = hash * 31 + _messages[_messages.Count - 1].Text.Length;
                return hash;
            }
        }

        /// <summary>请求刷新会话列表（节流）。</summary>
        public void RequestSessions()
        {
            int now = Environment.TickCount;
            if (now - _lastSessionsRefresh < SESSIONS_REFRESH_MS) return;
            _lastSessionsRefresh = now;
            _needSessions = true;
        }

        /// <summary>请求刷新当前会话的历史（节流）。</summary>
        public void RequestHistory()
        {
            if (SelectedId == "") return;
            int now = Environment.TickCount;
            if (now - _lastHistoryRefresh < HISTORY_REFRESH_MS) return;
            _lastHistoryRefresh = now;
            _needHistory = true;
        }

        /// <summary>
        /// 屏幕 Y 落在会话列表的第几项（0 起）。不在任何一行返回 -1。
        /// 列表区顶部留 34px 给标题。
        /// </summary>
        public int SessionIndexAt(int screenY, int rowH)
        {
            int top = SideRect.Y + 34;
            int rel = screenY - top;
            if (rel < 0) return -1;
            int idx = rel / rowH + _sideScroll;   // 加上侧栏滚动偏移
            lock (_lock)
            {
                if (idx < 0 || idx >= _sessions.Count) return -1;
            }
            return idx;
        }

        public void ScrollBy(int lines)
        {
            _scrollLine += lines;
            if (_scrollLine < 0) _scrollLine = 0;
            // 用户主动往上滚 → 立刻退出「自动跟底」，刷新就不再拽回底部。
            // 往回滚到最底时由绘制端的 ClampScroll/ScrollToBottom 重新置位。
            if (lines < 0) _atBottom = false;

            // 滑到最顶且还有更早历史 → 触发后台加载下一页。
            if (_scrollLine == 0 && lines < 0 && _hasMore && !_loadingOlder)
            {
                _needOlder = true;
            }
        }

        private void WorkerLoop()
        {
            while (_running)
            {
                try
                {
                    if (_bridge != null && _bridge.Connected)
                    {
                        if (_needSessions && !_busy)
                        {
                            _needSessions = false;
                            _busy = true;
                            DoRefreshSessions();
                            _busy = false;
                        }
                        if (_needHistory && !_busy)
                        {
                            _needHistory = false;
                            _busy = true;
                            DoRefreshHistory();
                            _busy = false;
                        }
                        if (_needOlder && !_busy)
                        {
                            _needOlder = false;
                            _busy = true;
                            _loadingOlder = true;
                            try { DoLoadOlder(); }
                            finally { _loadingOlder = false; _busy = false; }
                        }
                    }
                }
                catch { _busy = false; }
                Thread.Sleep(200);
            }
        }

        private void DoRefreshSessions()
        {
            string body = _bridge.Get("/api/control-bridge/sessions");
            if (body == null) return;
            var parsed = ParseSessions(body);
            if (parsed == null) return;
            lock (_lock)
            {
                _sessions.Clear();
                _sessions.AddRange(parsed);

                // 标题跟着列表更新 —— 它是画在右侧顶部的
                for (int i = 0; i < _sessions.Count; i++)
                {
                    if (_sessions[i].Id == SelectedId)
                    {
                        SelectedTitle = _sessions[i].Title;
                        SelectedMode = _sessions[i].Mode;
                        break;
                    }
                }
            }

            // 还没选过会话 → 自动选最近活动的那个。
            // 不这样做的话，第一次打开右侧是空的、发送也没有目标。
            // 放在锁外面：SelectSession 自己会加锁。
            if (SelectedId == "" && parsed.Count > 0)
            {
                SelectSession(parsed[0].Id);
                RequestHistory();
            }
        }

        private void DoRefreshHistory()
        {
            string id = SelectedId;
            if (id == "") return;
            string body = _bridge.Get("/api/control-bridge/history?id=" + Uri.EscapeDataString(id));
            if (body == null) return;
            var parsed = ParseHistory(body);
            if (parsed == null) return;
            // 期间用户可能又切了会话，丢弃过期结果
            if (SelectedId != id) return;
            lock (_lock)
            {
                _messages.Clear();
                _messages.AddRange(parsed);
            }
            // 记录翻页游标：hasMore 决定滑到顶要不要加载更早的。
            _hasMore = Json.GetBool(body, "hasMore");
            _earliestSeq = _messages.Count > 0 ? _messages[0].Seq : -1;
            // 内容换了 → 折行缓存必须作废，否则会拿旧排版画新内容
            InvalidateLayout();
            // ★ 只有「用户本来就停在最底部」时才自动跟到最新一条。
            //   往上翻过（_atBottom=false）就保持当前位置不动 ——
            //   否则每 3 秒一次的刷新都会把用户拽回底部，体感是「滚一下就到底」。
            //   总行数只有绘制时折行才知道，这里只挂个"到底"标记，
            //   由绘制那边把 _scrollLine 顶到最底（见 Program.cs DrawHistory）。
            if (_atBottom) _scrollToEnd = true;
        }

        /// <summary>
        /// 加载更早的一页历史（滑到顶时由 ScrollBy 触发）。
        /// 把更早消息插到列表前面，同时把滚动位置往下推「新增的行数」，
        /// 这样用户看到的内容不跳——还是原来那几行，只是上面多出了更早的。
        /// </summary>
        private void DoLoadOlder()
        {
            string id = SelectedId;
            int before = _earliestSeq;
            if (id == "" || before < 0 || !_hasMore) return;

            string body = _bridge.Get("/api/control-bridge/history?id="
                + Uri.EscapeDataString(id) + "&before=" + before);
            if (body == null) return;
            var parsed = ParseHistory(body);
            if (parsed == null || parsed.Count == 0) return;
            // 期间用户可能又切了会话，丢弃过期结果
            if (SelectedId != id) return;

            // 新增了多少条消息 → 绘制端据此把滚动位置下推，保持视觉不跳。
            int added = 0;
            lock (_lock)
            {
                // 去重：只插 seq 比当前最早的还小的（防止重复页）。
                int curMin = _messages.Count > 0 ? _messages[0].Seq : int.MaxValue;
                var older = new List<HistoryMessage>();
                for (int i = 0; i < parsed.Count; i++)
                    if (parsed[i].Seq < curMin) older.Add(parsed[i]);
                if (older.Count > 0)
                {
                    _messages.InsertRange(0, older);
                    added = older.Count;
                }
                _earliestSeq = _messages.Count > 0 ? _messages[0].Seq : -1;
                _hasMore = Json.GetBool(body, "hasMore");
            }
            if (added > 0)
            {
                // ★ 记录锚点：插了更早消息后，视觉行会整体下移。
                //   记住当前顶上那一行的文字，绘制端重算折行后按它重新定位，
                //   用户看到的还是原来那一屏，不会跳。
                if (_flatCache != null && _scrollLine >= 0
                    && _scrollLine < _flatCache.Count)
                    _pendingAnchor = _flatCache[_scrollLine].Key;
                else
                    _pendingAnchor = "";
                InvalidateLayout();
            }
        }

        // 加载更早历史后的滚动锚点（顶部那行的文字），绘制端消费后清空。
        // null = 没有待处理的锚点；"" = 有但当时顶部是空行。
        private volatile string _pendingAnchor;
        public string ConsumeAnchor()
        {
            string v = _pendingAnchor;
            _pendingAnchor = null;
            return v;
        }

        /// <summary>直接设置滚动行号（绘制端按锚点复位时用）。</summary>
        public void SetScrollLine(int line)
        {
            _scrollLine = line < 0 ? 0 : line;
        }

        /// <summary>
        /// 下一次绘制时把滚动位置顶到最底（显示最新消息）。
        /// 由绘制代码消费一次后自动清掉 —— 用户之后手动滚就不该再被拉回。
        /// </summary>
        private volatile bool _scrollToEnd;
        public bool ConsumeScrollToEnd()
        {
            if (!_scrollToEnd) return false;
            _scrollToEnd = false;
            return true;
        }

        /// <summary>用户在看的那个会话加载完历史后，直接滚到最后。</summary>
        public void SetScrollToEnd()
        {
            _scrollToEnd = true;
        }

        /// <summary>由绘制代码告知总行数，把滚动位置夹到合法范围。</summary>
        public void ClampScroll(int totalLines, int visibleLines)
        {
            int max = totalLines - visibleLines;
            if (max < 0) max = 0;
            if (_scrollLine > max) _scrollLine = max;
            if (_scrollLine < 0) _scrollLine = 0;
            // 停在最底就是「跟底」状态；离开底部则由 ScrollBy 清零。
            if (_scrollLine >= max) _atBottom = true;
        }

        /// <summary>直接跳到最底（绘制知道总行数后调用）。</summary>
        public void ScrollToBottom(int totalLines, int visibleLines)
        {
            int max = totalLines - visibleLines;
            _scrollLine = max > 0 ? max : 0;
            _atBottom = true;
        }

        // ================= 折行缓存 =================
        //
        // ★ 为什么必须有它：
        //   渲染循环每 8ms 跑一次，而 DrawHistory 每次都要把所有消息
        //   重新折行才能知道每行画什么。实测 77 条消息 / 1.7 万字符，
        //   等于每秒 125 次 × 1.7 万字的文本测量 —— 鼠标一动就卡死。
        //
        //   折行结果只跟「内容 + 宽度」有关，两者不变就该复用。
        //   缓存在这里，而不是 Program.cs：数据归数据，绘制只管取用。
        private List<KeyValuePair<string, bool>> _flatCache;
        private string _flatKey;
        private float _flatWrapW;

        /// <summary>
        /// 取「所有消息折成的视觉行平坦列表」（文本 + 是否用户）。
        /// 内容和折行宽度都没变时直接返回上次的结果。
        /// </summary>
        public List<KeyValuePair<string, bool>> GetFlatLines(
            float wrapWidth, Func<string, bool, List<string>> wrap)
        {
            // 键 = 消息条数 + 最后一条的长度 + 首条的长度 + 折行宽度。
            // 够用且便宜：历史只会往后追加，条数/末条长度变了就要重算。
            string key;
            lock (_lock)
            {
                int n = _messages.Count;
                int lastLen = n > 0 ? _messages[n - 1].Text.Length : 0;
                int firstLen = n > 0 ? _messages[0].Text.Length : 0;
                key = n + "|" + lastLen + "|" + firstLen;
            }

            if (_flatCache != null && key == _flatKey
                && Math.Abs(_flatWrapW - wrapWidth) < 0.5f)
                return _flatCache;

            var flat = new List<KeyValuePair<string, bool>>();
            lock (_lock)
            {
                for (int i = 0; i < _messages.Count; i++)
                {
                    var m = _messages[i];
                    var lines = wrap(m.Text, m.Role == "user");
                    for (int k = 0; k < lines.Count; k++)
                        flat.Add(new KeyValuePair<string, bool>(lines[k], m.Role == "user"));
                    flat.Add(new KeyValuePair<string, bool>("", false));   // 消息间空行
                }
            }

            _flatCache = flat;
            _flatKey = key;
            _flatWrapW = wrapWidth;
            return flat;
        }

        /// <summary>消息变了要让折行缓存失效（清空时清掉，避免拿旧 key 撞上）。</summary>
        public void InvalidateLayout()
        {
            _flatCache = null;
            _flatKey = null;
        }

        // ============ 极简 JSON 解析 ============
        // 和 AgentBridge 一样不引入 JSON 库，只用 .NET 自带的东西。
        // 这里要处理对象数组，比单字段取值复杂一点，但格式是已知的
        // （我们自己写出去的），所以按固定结构扫。

        private static List<SessionEntry> ParseSessions(string json)
        {
            var list = new List<SessionEntry>();
            int i = json.IndexOf("\"items\"", StringComparison.Ordinal);
            if (i < 0) return list;
            int arr = json.IndexOf('[', i);
            if (arr < 0) return list;

            foreach (var obj in SplitObjects(json, arr))
            {
                var e = new SessionEntry
                {
                    Id = Json.GetString(obj, "id") ?? "",
                    Title = Json.GetString(obj, "title") ?? "新会话",
                    Mode = Json.GetString(obj, "mode") ?? "",
                    Permission = Json.GetString(obj, "permission") ?? "",
                    UpdatedAt = (long)Json.GetNumber(obj, "updatedAt"),
                    Running = Json.GetBool(obj, "running"),
                    QuestionPending = Json.GetBool(obj, "questionPending"),
                };
                if (e.Id != "") list.Add(e);
            }
            return list;
        }

        private static List<HistoryMessage> ParseHistory(string json)
        {
            var list = new List<HistoryMessage>();
            int i = json.IndexOf("\"messages\"", StringComparison.Ordinal);
            if (i < 0) return list;
            int arr = json.IndexOf('[', i);
            if (arr < 0) return list;

            int idx = 0;
            foreach (var obj in SplitObjects(json, arr))
            {
                string role = Json.GetString(obj, "role") ?? "";
                string text = Json.GetString(obj, "text") ?? "";
                if (role == "" || text == "") continue;

                // 系统提醒不是用户说的话：DSH 把「时间采样」「system-reminder」
                // 这类自动注入的内容也记成 user 消息，照单显示会把真对话淹没。
                // 在显示这一侧滤掉（改这里不用重启宿主，重新打开覆盖层即生效）。
                if (role == "user" && IsSystemNoise(text)) continue;

                var m = new HistoryMessage
                {
                    Role = role,
                    Text = text,
                    Seq = (int)Json.GetNumber(obj, "seq"),
                    StartIndex = idx,
                };
                idx += text.Length + 1;   // +1 是消息之间的分隔
                list.Add(m);
            }
            return list;
        }

        /// <summary>
        /// 系统自动注入、不该当「用户说的话」显示的内容。
        /// 这些是 DSH 每轮给 agent 附的上下文提醒，不是真人在覆盖层里敲的字。
        /// </summary>
        private static bool IsSystemNoise(string text)
        {
            if (text == null) return false;
            string t = text.TrimStart();
            return t.StartsWith("Time sampled while preparing", StringComparison.Ordinal)
                || t.StartsWith("<system-reminder", StringComparison.Ordinal)
                || t.StartsWith("Browser time zone for this request", StringComparison.Ordinal);
        }

        /// <summary>从 '[' 开始，把里面每个 {...} 原样切出来。</summary>
        private static IEnumerable<string> SplitObjects(string json, int startBracket)
        {
            int depth = 0;
            int objStart = -1;
            bool inStr = false;
            bool esc = false;

            for (int i = startBracket; i < json.Length; i++)
            {
                char c = json[i];

                if (inStr)
                {
                    if (esc) { esc = false; continue; }
                    if (c == '\\') { esc = true; continue; }
                    if (c == '"') inStr = false;
                    continue;
                }

                if (c == '"') { inStr = true; continue; }

                if (c == '{')
                {
                    if (depth == 0) objStart = i;
                    depth++;
                }
                else if (c == '}')
                {
                    depth--;
                    if (depth == 0 && objStart >= 0)
                    {
                        yield return json.Substring(objStart, i - objStart + 1);
                        objStart = -1;
                    }
                }
                else if (c == ']' && depth == 0)
                {
                    yield break;   // 数组结束
                }
            }
        }

        public void Dispose()
        {
            _running = false;
            if (_worker != null)
            {
                try { _worker.Join(600); } catch { }
                _worker = null;
            }
        }
    }

    /// <summary>从 JSON 片段里取单层字段的极简工具。</summary>
    internal static class Json
    {
        public static string GetString(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return null;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return null;
            i += pat.Length;
            i = SkipToColon(json, i);
            if (i < 0) return null;
            i++;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            if (i >= json.Length || json[i] != '"') return null;
            i++;

            var sb = new System.Text.StringBuilder();
            while (i < json.Length)
            {
                char c = json[i];
                if (c == '\\' && i + 1 < json.Length)
                {
                    char n = json[i + 1];
                    if (n == 'n') sb.Append('\n');
                    else if (n == 't') sb.Append('\t');
                    else if (n == 'r') sb.Append('\r');
                    else if (n == '"') sb.Append('"');
                    else if (n == '\\') sb.Append('\\');
                    else if (n == '/') sb.Append('/');
                    else if (n == 'u' && i + 5 < json.Length)
                    {
                        int code;
                        if (int.TryParse(json.Substring(i + 2, 4),
                                System.Globalization.NumberStyles.HexNumber, null, out code))
                        {
                            sb.Append((char)code);
                            i += 6;
                            continue;
                        }
                        sb.Append(n);
                    }
                    else sb.Append(n);
                    i += 2;
                    continue;
                }
                if (c == '"') break;
                sb.Append(c);
                i++;
            }
            return sb.ToString();
        }

        public static double GetNumber(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return 0;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return 0;
            i += pat.Length;
            i = SkipToColon(json, i);
            if (i < 0) return 0;
            i++;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;

            int start = i;
            while (i < json.Length && (char.IsDigit(json[i]) || json[i] == '.' || json[i] == '-' || json[i] == '+'))
                i++;
            if (i == start) return 0;
            double v;
            if (double.TryParse(json.Substring(start, i - start),
                    System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out v))
                return v;
            return 0;
        }

        public static bool GetBool(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return false;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return false;
            i += pat.Length;
            i = SkipToColon(json, i);
            if (i < 0) return false;
            i++;
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            return i + 3 < json.Length && string.CompareOrdinal(json, i, "true", 0, 4) == 0;
        }

        /// <summary>从字段名之后跳到冒号，跳过空白；找不到返回 -1。</summary>
        private static int SkipToColon(string json, int i)
        {
            while (i < json.Length && char.IsWhiteSpace(json[i])) i++;
            if (i >= json.Length || json[i] != ':') return -1;
            return i;
        }
    }
}