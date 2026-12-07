// ============================================================
//  AgentBridge.cs —— 操控转移 ⇄ DSH 的客户端
//  ------------------------------------------------------------
//  这个文件是覆盖层唯一知道「外面有个 DSH」的地方。
//  DSH 那边怎么实现（HTTP 路由、投递方式、状态判断）全在
//  bef/bridge.js 里，这里只认 HTTP 的四个接口：
//
//    GET  /api/control-bridge/status   → 按钮该画成哪一种
//    POST /api/control-bridge/send     → 发文字
//    POST /api/control-bridge/stop     → 结束当前任务
//    POST /api/control-bridge/promote  → 排队改插话
//
//  ★ 为什么走 HTTP 而不是别的：
//    DSH 的 webServer 本来就在监听（端口由它自己决定），
//    这条路不需要两边共享文件、也不需要知道对方进程 ID。
//
//  ★ 端口从哪来：
//    bef 的 index.js 启动时会把这个地址写进状态目录的 bridge.json，
//    这里读它。读不到就认为「没在 DSH 里跑」，按钮保持空转形态、点击发不出去。
// ============================================================

using System;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;

namespace AIControl
{
    /// <summary>按钮形态。三种，由 DSH 侧的状态决定。</summary>
    public enum BridgeButton
    {
        /// <summary>蓝色圆 + 向上箭头：没有任务，点一下直接发。</summary>
        Send = 0,
        /// <summary>蓝色圆 + 方框：有任务在跑、没有排队，点一下结束当前任务。</summary>
        Stop = 1,
        /// <summary>红色圆 + 向上箭头：有任务且有排队，点一下把排队改成插话。</summary>
        Interrupt = 2,
    }

    /// <summary>一次点击的语义，调用方据此决定输入框怎么处理。</summary>
    public enum BridgeResult
    {
        /// <summary>什么都没做（没连上 / 内容为空 / 形态不允许）。</summary>
        None = 0,
        /// <summary>真的发出去了（agent 空闲，立刻执行）→ 可以清空输入框。</summary>
        Sent = 1,
        /// <summary>发出去了但只是排进队列（agent 在忙）→ 保留文字，等用户决定插话。</summary>
        Queued = 2,
        /// <summary>已确认插话。</summary>
        Promoted = 3,
        /// <summary>已结束当前任务。</summary>
        Stopped = 4,
        /// <summary>请求失败。</summary>
        Failed = 5,
    }

    public sealed class AgentBridge : IDisposable
    {
        // 状态轮询间隔。500ms 足够让按钮跟手，又不至于把 CPU 吃满。
        private const int POLL_MS = 500;
        private const int TIMEOUT_MS = 4000;

        private string _baseUrl;          // 例如 http://127.0.0.1:3080
        private Thread _pollThread;
        private volatile bool _running;
        private volatile bool _polling;   // 防止上一轮没回来就再发一轮

        // ---- 对外可见的状态（由渲染线程读）----
        private volatile int _button = (int)BridgeButton.Send;
        public BridgeButton Button { get { return (BridgeButton)_button; } }

        /// <summary>调用方是否已把当前内容标记为「待插话」（轮询时带给后端）。</summary>
        public volatile bool PendingSteer;

        /// <summary>
        /// agent 当前是否在跑任务（由状态轮询刷新）。
        /// 覆盖层四周的蓝色呼吸光晕靠它：有任务才亮，没任务就暗下去。
        /// </summary>
        public volatile bool AgentRunning;

        /// <summary>
        /// 输入框里现在有没有内容（轮询时带给后端）。
        /// ★ 后端不知道输入框里有没有字，但按钮要不要显示成方框全靠它：
        ///   agent 忙 + 有字 → 仍是 ↑（用户想发），agent 忙 + 空 → ■（只能停任务）。
        ///   所以这个值必须每轮都带上去。
        /// </summary>
        public volatile bool HasText;

        /// <summary>
        /// 标记的那条内容还在队列里吗。false 表示已经被 agent 消化掉
        /// （或后端明确说没有了），调用方该清掉本地标记。
        /// 只在 PendingSteer 为 true 时有意义。
        /// </summary>
        public volatile bool PendingAlive;

        /// <summary>
        /// 是否已经收到过至少一次带 pending=1 的状态回报。
        /// ⚠ 没有它的话：刚置 PendingSteer=true 时 PendingAlive 还是初始 false，
        ///   渲染循环会立刻把标记清掉 —— 用户点完发送，红按钮一闪就没了。
        /// </summary>
        public volatile bool PendingReported;

        /// <summary>最近一次操作的结果，用于给用户反馈（null = 还没操作过）。</summary>
        private volatile string _lastMessage;
        public string LastMessage { get { return _lastMessage; } }

        /// <summary>是否有可用的 DSH 后端。</summary>
        public bool Connected { get { return _baseUrl != null; } }

        /// <summary>
        /// 从状态目录读 bridge.json 拿到 DSH 的 origin。
        /// 读不到就返回 false —— 独立运行（不在 DSH 里）时就是这样，
        /// 此时按钮保持空转形态，点击没有任何反应。
        /// </summary>
        public bool Attach()
        {
            try
            {
                string stateDir = Path.Combine(
                    Environment.GetEnvironmentVariable("DSH_HOME") ?? Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh"),
                    "whale-pencil");

                string file = Path.Combine(stateDir, "bridge.json");
                if (!File.Exists(file)) return false;

                string json = File.ReadAllText(file, Encoding.UTF8);
                string origin = ExtractJsonString(json, "origin");
                if (string.IsNullOrEmpty(origin)) return false;

                _baseUrl = origin.TrimEnd('/');
                _running = true;
                _pollThread = new Thread(PollLoop);
                _pollThread.IsBackground = true;
                _pollThread.Start();

                // 告诉宿主「覆盖层开了」—— DSH 侧会据此把灵动岛藏起来。
                // 退出时（Dispose）再发一次 active=0 让它显示回来。
                NotifyOverlay(true);
                return true;
            }
            catch
            {
                return false;
            }
        }

        private void PollLoop()
        {
            while (_running)
            {
                try
                {
                    if (!_polling)
                    {
                        _polling = true;
                        // pending / text 都要带上去：
                        //   pending 决定该不该给红按钮
                        //   text    决定 agent 忙时是 ↑ 还是 ■
                        string q = "?pending=" + (PendingSteer ? "1" : "0")
                                 + "&text=" + (HasText ? "1" : "0");
                        string body = HttpGet("/api/control-bridge/status" + q);
                        _polling = false;

                        if (body != null)
                        {
                            string b = ExtractJsonString(body, "button");
                            if (b == "stop") _button = (int)BridgeButton.Stop;
                            else if (b == "interrupt") _button = (int)BridgeButton.Interrupt;
                            else _button = (int)BridgeButton.Send;

                            // agent 是不是在跑 —— 覆盖层四周的呼吸光晕靠它触发。
                            // 用 JSON 里的 running 而不是「按钮是不是 stop」：
                            // 待插话（红按钮）时 running 也是 true，光晕该亮着。
                            AgentRunning = ExtractJsonBool(body, "running");

                            // 后端说「你标记的那条已经不在队列里」→ 通知上层清标记
                            if (PendingSteer)
                            {
                                PendingAlive = ExtractJsonBool(body, "pendingAlive");
                                PendingReported = true;
                            }
                            else
                            {
                                PendingReported = false;
                            }
                        }
                    }
                }
                catch
                {
                    _polling = false;
                    // 后端暂时不可用：退化成空转形态，不要一直停在红按钮上
                    _button = (int)BridgeButton.Send;
                    // 光晕也要灭 —— 连不上就不知道 agent 在不在跑，
                    // 亮着等于骗人说「还在干活」。
                    AgentRunning = false;
                }

                Thread.Sleep(POLL_MS);
            }
        }

        /// <summary>
        /// 点按钮：按当前形态决定干什么。
        /// 返回这次操作的语义，调用方据此决定要不要保留输入框里的字。
        /// </summary>
        public BridgeResult Click(string text)
        {
            if (_baseUrl == null) return BridgeResult.None;

            switch (Button)
            {
                case BridgeButton.Stop:
                    _lastMessage = HttpPost("/api/control-bridge/stop", "{}");
                    return _lastMessage != null ? BridgeResult.Stopped : BridgeResult.Failed;

                case BridgeButton.Interrupt:
                    _lastMessage = HttpPost("/api/control-bridge/promote", "{}");
                    return _lastMessage != null ? BridgeResult.Promoted : BridgeResult.Failed;

                default:
                    if (string.IsNullOrEmpty(text) || text.Trim().Length == 0)
                        return BridgeResult.None;
                    string payload = "{\"text\":\"" + JsonEscape(text) + "\"}";
                    _lastMessage = HttpPost("/api/control-bridge/send", payload);
                    if (_lastMessage == null) return BridgeResult.Failed;
                    // 后端回 mode=queue 时，若当时 agent 在忙，这条就只是排上了队，
                    // 还没真正执行 —— 调用方该保留文字、等用户决定要不要插话。
                    return _lastMessage.IndexOf("\"queued\":true", StringComparison.Ordinal) >= 0
                        ? BridgeResult.Queued
                        : BridgeResult.Sent;
            }
        }

        /// <summary>
        /// 发一个 GET 给桥接层，返回原始 JSON 文本（失败返回 null）。
        /// 给历史面板用 —— 它自己解析，不需要这里懂业务结构。
        /// </summary>
        public string Get(string path)
        {
            if (_baseUrl == null) return null;
            return HttpGet(path);
        }

        /// <summary>
        /// 发一个 POST 给桥接层（不关心返回值）。
        /// 用于「切换选中会话」这类只需要通知一下的调用。
        /// </summary>
        public void Post(string path, string json)
        {
            if (_baseUrl == null) return;
            HttpPost(path, json);
        }

        /// <summary>撤销排队（点垃圾桶）。</summary>
        public bool CancelPending()
        {
            if (_baseUrl == null) return false;
            _lastMessage = HttpPost("/api/control-bridge/cancel", "{}");
            PendingSteer = false;
            PendingAlive = false;
            return true;
        }

        /// <summary>
        /// 告诉宿主覆盖层是开是关。
        /// 用短超时、失败就放弃 —— 这是个通知，不能因为 DSH 没响应
        /// 就拖住启动或退出流程。
        /// </summary>
        private void NotifyOverlay(bool active)
        {
            if (_baseUrl == null) return;
            try
            {
                string path = "/api/control-bridge/overlay?active=" + (active ? "1" : "0");
                HttpPost(path, "{}");
            }
            catch { }
        }

        // ============ HTTP ============

        private string HttpGet(string path)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(_baseUrl + path);
                req.Method = "GET";
                req.Timeout = TIMEOUT_MS;
                req.ReadWriteTimeout = TIMEOUT_MS;
                req.Proxy = null;   // 127.0.0.1 不要走系统代理
                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    return sr.ReadToEnd();
            }
            catch { return null; }
        }

        private string HttpPost(string path, string json)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(_baseUrl + path);
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.Timeout = TIMEOUT_MS;
                req.ReadWriteTimeout = TIMEOUT_MS;
                req.Proxy = null;

                byte[] data = Encoding.UTF8.GetBytes(json ?? "{}");
                req.ContentLength = data.Length;
                using (var s = req.GetRequestStream()) s.Write(data, 0, data.Length);

                using (var resp = (HttpWebResponse)req.GetResponse())
                using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    return sr.ReadToEnd();
            }
            catch (WebException we)
            {
                // 4xx/5xx 也是「有响应」，把 body 读出来当结果，比返回 null 有用
                try
                {
                    var r = we.Response as HttpWebResponse;
                    if (r != null)
                        using (var sr = new StreamReader(r.GetResponseStream(), Encoding.UTF8))
                            return sr.ReadToEnd();
                }
                catch { }
                return null;
            }
            catch { return null; }
        }

        // ============ 极简 JSON 取值 ============
        // 只取一层字符串字段，够用。不引入 JSON 库 —— 这个程序一直是零依赖，
        // 只用 .NET Framework 自带的东西编译。

        private static string ExtractJsonString(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return null;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return null;
            i += pat.Length;
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' ||
                                       json[i] == '\r' || json[i] == '\n')) i++;
            if (i >= json.Length || json[i] != ':') return null;
            i++;
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' ||
                                       json[i] == '\r' || json[i] == '\n')) i++;
            if (i >= json.Length || json[i] != '"') return null;
            i++;
            var sb = new StringBuilder();
            while (i < json.Length)
            {
                char c = json[i];
                if (c == '\\' && i + 1 < json.Length)
                {
                    char n = json[i + 1];
                    if (n == 'n') sb.Append('\n');
                    else if (n == 't') sb.Append('\t');
                    else if (n == 'r') sb.Append('\r');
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

        /// <summary>取一层布尔字段（true / false 字面量）。</summary>
        private static bool ExtractJsonBool(string json, string key)
        {
            if (string.IsNullOrEmpty(json)) return false;
            string pat = "\"" + key + "\"";
            int i = json.IndexOf(pat, StringComparison.Ordinal);
            if (i < 0) return false;
            i += pat.Length;
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' ||
                                       json[i] == '\r' || json[i] == '\n')) i++;
            if (i >= json.Length || json[i] != ':') return false;
            i++;
            while (i < json.Length && (json[i] == ' ' || json[i] == '\t' ||
                                       json[i] == '\r' || json[i] == '\n')) i++;
            return i + 3 < json.Length && string.CompareOrdinal(json, i, "true", 0, 4) == 0;
        }

        private static string JsonEscape(string s)
        {
            var sb = new StringBuilder(s.Length + 16);
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        public void Dispose()
        {
            // 先把「覆盖层关了」发出去，再停轮询 —— 顺序反了的话
            // _baseUrl 还在但线程已经在收，通知可能发不出去。
            NotifyOverlay(false);

            _running = false;
            if (_pollThread != null)
            {
                try { _pollThread.Join(600); } catch { }
                _pollThread = null;
            }
        }
    }
}