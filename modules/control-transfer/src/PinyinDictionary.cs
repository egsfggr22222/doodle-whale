// ============================================================
//  PinyinDictionary.cs —— 拼音词库与英文词库
//  ------------------------------------------------------------
//  数据来源（均为开源）：
//    · 中文：RIME pinyin_simp.dict.yaml
//            https://github.com/rime/rime-pinyin-simp  (MIT)
//    · 英文：dwyl/english-words  (Unlicense)
//            first20hours/google-10000-english  (Apache-2.0)
//
//  运行期读取 dict\ 目录下的两个数据文件：
//    pinyin.dat   UTF-8 文本，每行： 汉字拼音<TAB>汉字/词<TAB>词频
//    english.dat  UTF-8 文本，每行： 单词<TAB>词频（越大越常用）
//
//  结构：按"编码"建立字典 + 候选按词频降序排列。
// ============================================================

using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace AIControl
{
    public sealed class DictEntry
    {
        public string Word;
        public int Weight;
    }

    public sealed class PinyinDictionary
    {
        // 编码 -> 候选列表（已按词频降序）
        private readonly Dictionary<string, List<DictEntry>> _pinyin =
            new Dictionary<string, List<DictEntry>>(StringComparer.Ordinal);

        // 英文：单词本身作为编码，候选用于"前缀补全"
        private readonly List<DictEntry> _english = new List<DictEntry>();
        // 前缀索引：前 2 个字母 -> 该前缀下的单词（按词频降序）
        private readonly Dictionary<string, List<DictEntry>> _englishPrefix =
            new Dictionary<string, List<DictEntry>>(StringComparer.Ordinal);

        public bool Loaded { get; private set; }
        public int PinyinCount { get { return _pinyin.Count; } }
        public int EnglishCount { get { return _english.Count; } }

        /// <summary>
        /// 加载词库。目录为程序所在目录下的 dict\。
        /// 失败不抛异常 —— 输入法会退化为"纯字母输入"。
        /// </summary>
        public void Load(string baseDir)
        {
            try
            {
                string py = Path.Combine(baseDir, "dict", "pinyin.dat");
                string en = Path.Combine(baseDir, "dict", "english.dat");

                if (File.Exists(py)) LoadPinyin(py);
                if (File.Exists(en)) LoadEnglish(en);

                // 每个编码内部按词频降序，候选1 = 最常用
                foreach (var kv in _pinyin)
                    kv.Value.Sort((a, b) => b.Weight.CompareTo(a.Weight));

                _english.Sort((a, b) => b.Weight.CompareTo(a.Weight));
                BuildEnglishPrefix();

                Loaded = true;
            }
            catch
            {
                Loaded = false;
            }
        }

        private void LoadPinyin(string path)
        {
            foreach (string raw in File.ReadLines(path, Encoding.UTF8))
            {
                if (raw.Length == 0 || raw[0] == '#') continue;
                string[] parts = raw.Split('\t');
                if (parts.Length < 3) continue;

                string code = Normalize(parts[0]);
                string word = parts[1];
                int weight;
                if (!int.TryParse(parts[2], out weight)) weight = 0;
                if (code.Length == 0 || word.Length == 0) continue;

                List<DictEntry> list;
                if (!_pinyin.TryGetValue(code, out list))
                {
                    list = new List<DictEntry>();
                    _pinyin[code] = list;
                }
                list.Add(new DictEntry { Word = word, Weight = weight });
            }
        }

        private void LoadEnglish(string path)
        {
            int freq = 100000;   // 文件按频率排列，越靠前权重越高
            foreach (string raw in File.ReadLines(path, Encoding.UTF8))
            {
                string w = raw.Trim().ToLowerInvariant();
                if (w.Length == 0) continue;

                // 支持 "单词<TAB>词频" 格式
                int weight = freq--;
                int tab = w.IndexOf('\t');
                if (tab > 0)
                {
                    string num = w.Substring(tab + 1).Trim();
                    w = w.Substring(0, tab).Trim();
                    int w2;
                    if (int.TryParse(num, out w2)) weight = -w2;   // 文件里是排名，越靠前越好
                }

                if (w.Length == 0) continue;
                foreach (char c in w)
                    if (c < 'a' || c > 'z') { w = null; break; }
                if (w == null) continue;

                _english.Add(new DictEntry { Word = w, Weight = weight });
            }
        }

        private void BuildEnglishPrefix()
        {
            foreach (var e in _english)
            {
                int n = Math.Min(2, e.Word.Length);
                string pfx = e.Word.Substring(0, n);
                List<DictEntry> list;
                if (!_englishPrefix.TryGetValue(pfx, out list))
                {
                    list = new List<DictEntry>();
                    _englishPrefix[pfx] = list;
                }
                list.Add(e);
            }
            foreach (var kv in _englishPrefix)
                kv.Value.Sort((a, b) => b.Weight.CompareTo(a.Weight));
        }

        // ---------- 查询 ----------

        /// <summary>中文：完整拼音 -> 候选（按词频降序）。</summary>
        public List<DictEntry> LookupPinyin(string code)
        {
            code = Normalize(code);
            List<DictEntry> list;
            if (_pinyin.TryGetValue(code, out list)) return list;
            return null;
        }

        /// <summary>中文：前缀匹配（用于边打边显示候补）。</summary>
        public List<DictEntry> LookupPinyinPrefix(string prefix, int max)
        {
            prefix = Normalize(prefix);
            var result = new List<DictEntry>();
            if (prefix.Length == 0) return result;

            foreach (var kv in _pinyin)
            {
                if (!kv.Key.StartsWith(prefix, StringComparison.Ordinal)) continue;
                foreach (var e in kv.Value) result.Add(e);
                if (result.Count > max * 6) break;
            }
            result.Sort((a, b) => b.Weight.CompareTo(a.Weight));
            if (result.Count > max) result.RemoveRange(max, result.Count - max);
            return result;
        }

        /// <summary>单个汉字/词的词频（用于给候选排序）。找不到返回 0。</summary>
        public int WeightOfWord(string word)
        {
            if (string.IsNullOrEmpty(word)) return 0;

            lock (_weightLock)
            {
                EnsureWordWeight();
                int w;
                if (_wordWeight.TryGetValue(word, out w)) return w;
                return 0;
            }
        }

        private readonly object _weightLock = new object();
        private Dictionary<string, int> _wordWeight;
        private bool _wordWeightBuilt;

        private void EnsureWordWeight()
        {
            if (_wordWeightBuilt) return;
            _wordWeightBuilt = true;
            _wordWeight = new Dictionary<string, int>(StringComparer.Ordinal);

            foreach (var kv in _pinyin)
            {
                foreach (var e in kv.Value)
                {
                    int cur;
                    if (_wordWeight.TryGetValue(e.Word, out cur))
                    {
                        if (e.Weight > cur) _wordWeight[e.Word] = e.Weight;
                    }
                    else
                    {
                        _wordWeight[e.Word] = e.Weight;
                    }
                }
            }
        }

        /// <summary>
        /// 按音节数取所有词条（用于简拼/混拼匹配）。
        /// 例如 k=6 → 所有六音节词（今天我很开心 这类）。
        /// </summary>
        public List<DictEntry> EntriesBySyllableCount(int count)
        {
            lock (_byCountLock)
            {
                EnsureByCount();
                List<DictEntry> list;
                if (_byCount.TryGetValue(count, out list)) return list;
                return new List<DictEntry>();
            }
        }

        /// <summary>取某词条对应的拼音音节数组（按字数均分）。</summary>
        public string[] CodeOf(DictEntry e)
        {
            if (e == null) return new string[0];

            lock (_byCountLock)
            {
                EnsureByCount();
                string code;
                if (!_entryCode.TryGetValue(e, out code)) return new string[0];

                int n = e.Word.Length;
                if (n <= 0 || n > 8) return new string[0];

                // code 已去掉空格（如 "nihao"），要还原成 ["ni","hao"]。
                // 用音节表做贪心最长匹配切分。
                EnsureSyllables();
                var parts = new List<string>();
                int pos = 0;
                while (pos < code.Length && parts.Count < n)
                {
                    int len = Math.Min(6, code.Length - pos);
                    string found = null;
                    for (int l = len; l >= 1; l--)
                    {
                        string cand = code.Substring(pos, l);
                        if (_syllableSet.Contains(cand)) { found = cand; break; }
                    }
                    if (found == null) { found = code.Substring(pos, 1); }
                    parts.Add(found);
                    pos += found.Length;
                }
                return parts.ToArray();
            }
        }

        private readonly object _byCountLock = new object();
        private Dictionary<int, List<DictEntry>> _byCount;
        private Dictionary<DictEntry, string> _entryCode;
        private bool _byCountBuilt;

        private void EnsureByCount()
        {
            if (_byCountBuilt) return;
            _byCountBuilt = true;
            _byCount = new Dictionary<int, List<DictEntry>>();
            _entryCode = new Dictionary<DictEntry, string>();

            foreach (var kv in _pinyin)
            {
                string code = kv.Key;   // 已去掉分隔符
                List<DictEntry> list = null;
                int k = 0;
                string[] syl = null;

                foreach (var e in kv.Value)
                {
                    // ★ 字数 = 音节数，所以音节数可以直接用词的字数
                    //   （不能靠切 code，因为 code 已去掉空格）
                    int wordLen = e.Word.Length;
                    if (wordLen < 1 || wordLen > 8) continue;

                    if (syl == null || k != wordLen)
                    {
                        if (!_byCount.TryGetValue(wordLen, out list))
                        {
                            list = new List<DictEntry>();
                            _byCount[wordLen] = list;
                        }
                        k = wordLen;
                        syl = new string[wordLen];
                    }

                    list.Add(e);
                    _entryCode[e] = code;
                }
            }

            // 每档按词频降序，最常用的在前
            foreach (var kv in _byCount)
                kv.Value.Sort((a, b) => b.Weight.CompareTo(a.Weight));
        }

        /// <summary>找以某字母串为【音节开头】的所有音节（用于简拼/混拼切分）。</summary>
        public List<string> SyllablesStartingWith(string letters)
        {
            var result = new List<string>();
            if (string.IsNullOrEmpty(letters)) return result;

            lock (_syllableLock)
            {
                EnsureSyllables();
                foreach (var s in _syllables)
                {
                    if (s.StartsWith(letters, StringComparison.Ordinal))
                        result.Add(s);
                }
            }

            result.Sort((a, b) =>
            {
                int c = a.Length.CompareTo(b.Length);
                return c != 0 ? c : string.CompareOrdinal(a, b);
            });
            return result;
        }

        /// <summary>判断某个串是否本身就是合法完整音节。</summary>
        public bool IsSyllable(string s)
        {
            lock (_syllableLock)
            {
                EnsureSyllables();
                return _syllableSet.Contains(s);
            }
        }

        // ---- 音节表（从词库里收集出来的所有合法拼音）----
        private static readonly HashSet<string> _syllableSet = new HashSet<string>(StringComparer.Ordinal);
        private static readonly List<string> _syllables = new List<string>();
        private readonly object _syllableLock = new object();
        private bool _syllablesBuilt;

        private void EnsureSyllables()
        {
            if (_syllablesBuilt) return;
            _syllablesBuilt = true;

            foreach (var kv in _pinyin)
            {
                foreach (var e in kv.Value)
                {
                    // 只取单字的拼音作为音节来源，避免把多字词编码当成音节
                    if (e.Word.Length != 1) continue;
                    string code = kv.Key;
                    if (code.Length < 1 || code.Length > 6) continue;
                    if (_syllableSet.Add(code)) _syllables.Add(code);
                }
            }
        }

        /// <summary>英文：前缀补全。</summary>
        public List<DictEntry> LookupEnglish(string prefix, int max)
        {
            var result = new List<DictEntry>();
            if (prefix.Length == 0) return result;

            IEnumerable<DictEntry> src;
            if (prefix.Length >= 2)
            {
                List<DictEntry> bucket;
                src = _englishPrefix.TryGetValue(prefix.Substring(0, 2), out bucket)
                      ? (IEnumerable<DictEntry>)bucket : new List<DictEntry>();
            }
            else
            {
                src = _english;
            }

            foreach (var e in src)
            {
                if (e.Word.StartsWith(prefix, StringComparison.Ordinal))
                {
                    result.Add(e);
                    if (result.Count >= max * 3) break;
                }
            }
            result.Sort((a, b) => b.Weight.CompareTo(a.Weight));
            if (result.Count > max) result.RemoveRange(max, result.Count - max);
            return result;
        }

        private static string Normalize(string s)
        {
            if (s == null) return "";
            var sb = new StringBuilder(s.Length);
            foreach (char c in s)
                if (c != ' ' && c != '\'' && c != '\t') sb.Append(char.ToLowerInvariant(c));
            return sb.ToString();
        }
    }
}