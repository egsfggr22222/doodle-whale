// ============================================================
//  QuestionPanel.cs —— agent 提问时在覆盖层里让用户选
//  ------------------------------------------------------------
//  为什么需要它：
//    覆盖层是一个置顶全屏窗口，物理上盖住了 DSH 网页。
//    agent 提问时，问题画在网页里，用户**根本点不到** ——
//    所以必须由覆盖层自己把这个问答做完。
//
//  位置：左半屏的下半屏（用户指定）。
//  交互：数字键或点击选项回答；esc 不处理（留给退出覆盖层）
//
//  数据来源：桥接层 /question 轮询，/answer 回去。
//  真正的「拦住提问」在 bridge.js 的 installQuestionHook —— 那边接管了
//  DSH 的 user-questions/request，覆盖层没开时会交还给 DSH 界面。
// ============================================================

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Threading;

namespace AIControl
{
    /// <summary>一个可选项。</summary>
    public sealed class QuestionOption
    {
        public int Index;
        public string Label;
        public string Description;
    }

    public sealed class QuestionPanel : IDisposable
    {
        // ---- 布局（屏幕坐标）----
        public Rectangle Rect;

        // ---- 当前问题 ----
        public string QuestionId { get; private set; }
        public string Header { get; private set; }
        public string Question { get; private set; }
        public string Detail { get; private set; }
        public bool MultiSelect { get; private set; }

        private readonly List<QuestionOption> _options = new List<QuestionOption>();
        public IReadOnlyList<QuestionOption> Options { get { return _options; } }

        /// <summary>
        /// 有没有待回答的问题。
        ///
        /// ⚠ 必须用 IsNullOrEmpty，不能写 QuestionId != ""：
        ///   这个字段在没被赋值前是 null，而 null != "" 是 true ——
        ///   结果面板从启动第一帧就以为"有问题"，画出一块空面板一直挂着
        ///   （实测用户看到屏幕上永远有一大坨空方块就是它）。
        /// </summary>
        public bool HasQuestion { get { return !string.IsNullOrEmpty(QuestionId); } }

        /// <summary>已用数字键/点击选中的选项下标集合（多选时会有多个）。</summary>
        private readonly HashSet<int> _picked = new HashSet<int>();
        public IEnumerable<int> Picked { get { return _picked; } }

        // ---- 选项命中区域（每次绘制时填，点击时用）----
        private readonly List<Rectangle> _optionRects = new List<Rectangle>();

        // ---- 轮询 ----
        private AgentBridge _bridge;
        private Thread _worker;
        private volatile bool _running;
        private int _lastPoll;
        private const int POLL_MS = 800;
        // 记住上一次看到的 questionId，用来判断「是不是新问题」
        private string _lastSeenId = "";
        // 上一次提问所属的会话。切会话时即使问题 id 相同也要重新解析/清空，
        // 否则从 A 会话切到 B 会话，A 的问题面板会残留。
        private string _lastSeenSid = "";

        /// <summary>
        /// 当前这道题**真正所属**的会话 id（解析提问时从 _lastSeenSid 抄下来）。
        ///
        /// ★ 为什么不能直接用 GetSessionId()：那是「覆盖层此刻选中的会话」，
        ///   用户完全可能看着 A 会话的题、切到 B 再切回来，中间提交就投错会话。
        ///   提交时一律用它 —— 它是这道题出现时的归属，不会跟着切换漂移。
        /// </summary>
        private string _questionSid = "";

        public void Start(AgentBridge bridge)
        {
            // 初始化成明确空值，别依赖字段默认的 null
            QuestionId = "";
            Header = "";
            Question = "";
            Detail = "";
            _options.Clear();
            _picked.Clear();
            _lastSeenId = "";
            _lastSeenSid = "";
            _questionSid = "";
            Rect = Rectangle.Empty;

            _bridge = bridge;
            _running = true;
            _worker = new Thread(Loop);
            _worker.IsBackground = true;
            _worker.Start();
        }

        /// <summary>问题出现或消失时触发（让主窗口重绘）。</summary>
        public Action Changed;

        /// <summary>
        /// 取当前选中的会话 id。由 Program 注入（读 _history.SelectedId）。
        /// 轮询 /question 时带上它，保证只画「当前会话」的提问 ——
        /// 切到别的会话就看不到别人会话的问题，避免串台。
        /// </summary>
        public Func<string> GetSessionId;

        private void Loop()
        {
            while (_running)
            {
                try
                {
                    int now = Environment.TickCount;
                    if (now - _lastPoll >= POLL_MS && _bridge != null && _bridge.Connected)
                    {
                        _lastPoll = now;
                        Poll();
                    }
                }
                catch { }
                Thread.Sleep(120);
            }
        }

        private void Poll()
        {
            // 带上当前会话 id：/question?id=xxx 只返回那个会话的提问。
            string sid = GetSessionId != null ? GetSessionId() : "";
            string path = "/api/control-bridge/question";
            if (!string.IsNullOrEmpty(sid))
                path += "?id=" + Uri.EscapeDataString(sid);
            string body = _bridge.Get(path);
            if (body == null) return;

            // 会话是否变了：切会话时即使问题 id 相同也要重解析/清空。
            bool sidChanged = sid != _lastSeenSid;

            // /question 返回 {"ok":true,"question":{...}} —— 问题正文在内层对象里。
            // ⚠ 必须先切出内层对象再解析：否则 Json.GetString(body, "question")
            //   命中的是外层那个对象键（后面是 '{' 不是字符串），取到空 ——
            //   表现就是「只看到选项，看不到问题正文」。
            int outer = body.IndexOf("\"question\":{", StringComparison.Ordinal);
            if (outer < 0)
            {
                // 这个会话没有问题：切过来 / 问题消失都要收起面板。
                _lastSeenSid = sid;
                if (HasQuestion || sidChanged)
                {
                    Clear();
                    Notify();
                }
                return;
            }
            int objStart = body.IndexOf('{', outer + "\"question\":".Length);
            if (objStart < 0) return;
            int objEnd = FindObjectEnd(body, objStart);
            if (objEnd < 0) return;
            string inner = body.Substring(objStart, objEnd - objStart + 1);

            string id = Json.GetString(inner, "id");
            if (id == null || id == "") return;

            // 同一个问题、同一个会话，不重复解析（每 800ms 一次，重复解析会闪）。
            // 会话变了就必须重解析：A 会话的问题不能被当成 B 会话的复用。
            if (id == _lastSeenId && HasQuestion && !sidChanged) return;

            _lastSeenSid = sid;
            _lastSeenId = id;
            // ★ 把这道题所属的会话记下来，提交答案时用它（不跟覆盖层选中漂移）。
            _questionSid = sid;
            QuestionId = id;
            Header = Json.GetString(inner, "header") ?? "";
            Question = Json.GetString(inner, "question") ?? "";
            Detail = Json.GetString(inner, "detail") ?? "";
            MultiSelect = Json.GetBool(inner, "multiSelect");

            _options.Clear();
            _picked.Clear();
            ParseOptions(inner);
            Notify();
        }

        /// <summary>从 options 数组里切出每一段，取 label / description。</summary>
        private void ParseOptions(string body)
        {
            int i = body.IndexOf("\"options\"", StringComparison.Ordinal);
            if (i < 0) return;
            int arr = body.IndexOf('[', i);
            if (arr < 0) return;
            int end = body.IndexOf(']', arr);
            if (end < 0) return;

            string sub = body.Substring(arr, end - arr + 1);
            int idx = 0;
            int p = 0;
            while (p < sub.Length)
            {
                int objStart = sub.IndexOf('{', p);
                if (objStart < 0) break;
                int objEnd = FindObjectEnd(sub, objStart);
                if (objEnd < 0) break;

                string obj = sub.Substring(objStart, objEnd - objStart + 1);
                var o = new QuestionOption
                {
                    Index = idx,
                    Label = Json.GetString(obj, "label") ?? "",
                    Description = Json.GetString(obj, "description") ?? "",
                };
                if (o.Label != "") _options.Add(o);
                idx++;
                p = objEnd + 1;
            }
        }

        private static int FindObjectEnd(string s, int start)
        {
            int depth = 0;
            bool inStr = false, esc = false;
            for (int i = start; i < s.Length; i++)
            {
                char c = s[i];
                if (inStr)
                {
                    if (esc) { esc = false; continue; }
                    if (c == '\\') { esc = true; continue; }
                    if (c == '"') inStr = false;
                    continue;
                }
                if (c == '"') { inStr = true; continue; }
                if (c == '{') depth++;
                else if (c == '}')
                {
                    depth--;
                    if (depth == 0) return i;
                }
            }
            return -1;
        }

        /// <summary>
        /// 构造提交给 /mirror-answer 的 payload，**始终带上这道题所属的会话**。
        ///
        /// ★ 为什么要带 sessionId：桥接层靠它把答案交回**提问真正所属的那个
        ///   waterfall**。不带的话只能退化成「覆盖层当前选中会话」，一旦两者
        ///   不一致，答了也不生效 —— 表现就是「覆盖层答完、DSH 那张卡片还挂着」。
        /// </summary>
        private string AnswerPayload(string selectedJson, string custom)
        {
            var sb = new System.Text.StringBuilder();
            sb.Append("{\"selected\":").Append(selectedJson);
            if (custom != null) sb.Append(",\"custom\":").Append(JsonQuote(custom));
            if (!string.IsNullOrEmpty(_questionSid))
                sb.Append(",\"sessionId\":").Append(JsonQuote(_questionSid));
            sb.Append('}');
            return sb.ToString();
        }

        private void Clear()
        {
            QuestionId = "";
            Header = "";
            Question = "";
            Detail = "";
            _options.Clear();
            _picked.Clear();
            // 题目清掉了，归属也一起清 —— 否则下一次提交还会带着上一题的会话。
            _questionSid = "";
        }

        private void Notify()
        {
            var cb = Changed;
            if (cb != null) cb();
        }

        /// <summary>点某个选项：多选则切换，单选则立即提交。</summary>
        public void ClickOption(int index)
        {
            if (!HasQuestion) return;
            if (index < 0 || index >= _options.Count) return;

            if (MultiSelect)
            {
                if (_picked.Contains(index)) _picked.Remove(index);
                else _picked.Add(index);
                Notify();
                return;
            }

            // 单选：直接答
            Submit(new[] { index });
        }

        /// <summary>数字键 1..9 选第几项（和鼠标点击同一个入口）。</summary>
        public void PressNumber(int n)
        {
            if (!HasQuestion) return;
            if (n < 1 || n > _options.Count) return;
            ClickOption(n - 1);
        }

        /// <summary>多选时按回车提交。</summary>
        public void SubmitMulti()
        {
            if (!HasQuestion || !MultiSelect) return;
            if (_picked.Count == 0) return;
            var arr = new List<int>(_picked);
            Submit(arr.ToArray());
        }

        private void Submit(int[] picked)
        {
            // selected 传的是选项的 label（DSH 的答案格式要 label）
            var labels = new List<string>();
            for (int i = 0; i < picked.Length; i++)
            {
                int at = picked[i];
                if (at >= 0 && at < _options.Count) labels.Add(_options[at].Label);
            }
            if (labels.Count == 0) return;

            string payload = AnswerPayload(
                "[" + string.Join(",", labels.ConvertAll(JsonQuote).ToArray()) + "]", null);
            // 走 /mirror-answer：把答案交回提问所属的会话（内部会真正 resolve
            // DSH 的提问，而不是旁路发一条文字）。
            if (_bridge != null) _bridge.Post("/api/control-bridge/mirror-answer", payload);

            Clear();
            Notify();
        }

        /// <summary>把用户手输的文字作为自定义回答提交（提问态下输入框内容）。</summary>
        public void SubmitCustom(string text)
        {
            if (!HasQuestion || string.IsNullOrEmpty(text)) return;
            string payload = AnswerPayload("[]", text);
            if (_bridge != null) _bridge.Post("/api/control-bridge/mirror-answer", payload);
            Clear();
            Notify();
        }

        /// <summary>
        /// 绿色发送按钮的提交：多选且已勾选时提交勾选项，否则提交输入框文字。
        /// 这样既能用鼠标多选提交，也能手输自定义回答。
        /// </summary>
        public void SubmitAnswer(string customText)
        {
            if (!HasQuestion) return;
            if (MultiSelect && _picked.Count > 0)
            {
                var labels = new List<string>();
                foreach (int idx in _picked)
                    if (idx >= 0 && idx < _options.Count) labels.Add(_options[idx].Label);
                string arr = "[" + string.Join(",", labels.ConvertAll(JsonQuote).ToArray()) + "]";
                string payload = AnswerPayload(arr, "");
                if (_bridge != null) _bridge.Post("/api/control-bridge/mirror-answer", payload);
                Clear();
                Notify();
                return;
            }
            SubmitCustom(customText);
        }

        /// <summary>跳过本题：提交空 selected + 空 custom，桥接据此清理面板。</summary>
        public void SubmitSkip()
        {
            if (!HasQuestion) return;
            string payload = AnswerPayload("[]", "");
            if (_bridge != null) _bridge.Post("/api/control-bridge/mirror-answer", payload);
            Clear();
            Notify();
        }

        private static string JsonQuote(string s)
        {
            var sb = new System.Text.StringBuilder("\"");
            foreach (char c in s)
            {
                if (c == '"') sb.Append("\\\"");
                else if (c == '\\') sb.Append("\\\\");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
            sb.Append('"');
            return sb.ToString();
        }

        /// <summary>选项的命中区域由绘制时填进来（和文字排版一致）。</summary>
        public int HitOption(int x, int y)
        {
            for (int i = 0; i < _optionRects.Count; i++)
                if (_optionRects[i].Contains(x, y)) return i;
            return -1;
        }

        public void SetOptionRects(List<Rectangle> rects)
        {
            _optionRects.Clear();
            _optionRects.AddRange(rects);
        }

        public bool IsPicked(int index) { return _picked.Contains(index); }

        public int PickedCount() { return _picked.Count; }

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
}