// ============================================================
//  ClipboardStore.cs —— 程序内部的剪切板
//  ------------------------------------------------------------
//  这是"里面"的剪切板，和 Windows 系统剪切板是分开的两套：
//
//    · 外面复制 → 系统剪切板 + 这里也备份一份（监听 WM_CLIPBOARDUPDATE）
//    · 里面复制 → 只写这里，【不写系统剪切板】（单向阀，不许漏到外面）
//    · 里面粘贴 → 只从这里读
//
//  容量：最多 50 条，新的放最前，超过就挤掉最旧的。
//  持久化：程序目录下的 clipboard.json，重启后内容还在。
//
//  JSON 格式：
//    { "items": ["最新的一条", "上一条", ...] }
// ============================================================

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace AIControl
{
    public sealed class ClipboardStore
    {
        public const int MAX_ITEMS = 50;

        private readonly List<string> _items = new List<string>();
        private readonly string _filePath;
        private readonly object _lock = new object();

        public ClipboardStore(string baseDir)
        {
            _filePath = Path.Combine(baseDir, "clipboard.json");
        }

        public string FilePath { get { return _filePath; } }

        /// <summary>当前条目数。</summary>
        public int Count { get { lock (_lock) return _items.Count; } }

        /// <summary>当前条目快照（索引 0 是最新的）。</summary>
        public List<string> Snapshot()
        {
            lock (_lock) return new List<string>(_items);
        }

        /// <summary>取最新一条；没有就返回 null。</summary>
        public string Latest()
        {
            lock (_lock) return _items.Count > 0 ? _items[0] : null;
        }

        /// <summary>按索引取一条。</summary>
        public string GetAt(int index)
        {
            lock (_lock)
            {
                if (index < 0 || index >= _items.Count) return null;
                return _items[index];
            }
        }

        /// <summary>
        /// 加一条（放到最前面）。
        /// 与最新一条完全相同则不重复添加。
        /// </summary>
        public bool Add(string text)
        {
            if (text == null) return false;
            text = text.TrimEnd('\r', '\n');
            if (text.Trim().Length == 0) return false;

            lock (_lock)
            {
                if (_items.Count > 0 && _items[0] == text) return false;   // 去重

                _items.Insert(0, text);
                while (_items.Count > MAX_ITEMS)
                    _items.RemoveAt(_items.Count - 1);

                return true;
            }
        }

        /// <summary>清空全部条目。</summary>
        public void Clear()
        {
            lock (_lock) _items.Clear();
        }

        // ================= 持久化 =================

        /// <summary>把当前内容写入 JSON 文件。</summary>
        public void Save()
        {
            try
            {
                string json;
                lock (_lock)
                {
                    var sb = new StringBuilder();
                    sb.Append("{\r\n  \"items\": [");
                    for (int i = 0; i < _items.Count; i++)
                    {
                        if (i > 0) sb.Append(",");
                        sb.Append("\r\n    ");
                        sb.Append(JsonEscape(_items[i]));
                    }
                    if (_items.Count > 0) sb.Append("\r\n  ");
                    sb.Append("]\r\n}\r\n");
                    json = sb.ToString();
                }

                File.WriteAllText(_filePath, json, new UTF8Encoding(false));
            }
            catch
            {
                // 写文件失败不影响程序运行
            }
        }

        /// <summary>从 JSON 文件读回内容（启动时调用）。</summary>
        public void Load()
        {
            try
            {
                if (!File.Exists(_filePath)) return;

                string json = File.ReadAllText(_filePath, Encoding.UTF8);
                var parsed = ParseItems(json);
                if (parsed == null) return;

                lock (_lock)
                {
                    _items.Clear();
                    for (int i = 0; i < parsed.Count && _items.Count < MAX_ITEMS; i++)
                        _items.Add(parsed[i]);
                }
            }
            catch
            {
                // 读失败就当空
            }
        }

        // ---- 极简 JSON 处理（只处理 {"items":[...]} 这种结构）----

        private static string JsonEscape(string s)
        {
            var sb = new StringBuilder(s.Length + 16);
            sb.Append('"');
            foreach (char c in s)
            {
                switch (c)
                {
                    case '"':  sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\n': sb.Append("\\n");  break;
                    case '\r': sb.Append("\\r");  break;
                    case '\t': sb.Append("\\t");  break;
                    default:
                        if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
                        else sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
            return sb.ToString();
        }

        private static List<string> ParseItems(string json)
        {
            if (string.IsNullOrEmpty(json)) return null;

            int keyPos = json.IndexOf("\"items\"", StringComparison.Ordinal);
            if (keyPos < 0) return null;

            int arrStart = json.IndexOf('[', keyPos);
            if (arrStart < 0) return null;

            var result = new List<string>();
            int i = arrStart + 1;

            while (i < json.Length)
            {
                // 跳过空白与逗号
                while (i < json.Length && (char.IsWhiteSpace(json[i]) || json[i] == ',')) i++;
                if (i >= json.Length || json[i] == ']') break;
                if (json[i] != '"') break;

                i++;   // 跳过开引号
                var sb = new StringBuilder();

                while (i < json.Length)
                {
                    char c = json[i];
                    if (c == '\\' && i + 1 < json.Length)
                    {
                        char e = json[i + 1];
                        i += 2;
                        switch (e)
                        {
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case 'u':
                                if (i + 4 <= json.Length)
                                {
                                    int code;
                                    if (int.TryParse(json.Substring(i, 4),
                                            System.Globalization.NumberStyles.HexNumber,
                                            null, out code))
                                        sb.Append((char)code);
                                    i += 4;
                                }
                                break;
                            default: sb.Append(e); break;
                        }
                        continue;
                    }

                    if (c == '"') { i++; break; }

                    sb.Append(c);
                    i++;
                }

                result.Add(sb.ToString());
                if (result.Count >= MAX_ITEMS) break;
            }

            return result;
        }
    }
}