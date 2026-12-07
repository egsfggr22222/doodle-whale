// ============================================================
//  VirtualIme.cs —— 自带的虚拟输入法
//  ------------------------------------------------------------
//  完全不经过 Windows 输入法，是程序内部的一套输入逻辑：
//    · 中文模式：敲字母累积拼音，显示候选，选词后替换成汉字
//    · 英文模式：敲字母累积，显示英文单词候选
//    · Shift 切换中/英；CapsLock 强制大写（优先）
//    · 回车 / 点击框外 = 取消候选，把当前输入原样固定
//
//  文本模型（两部分）：
//     已固定 committed  —— 灰色
//     正在输入 composing —— 蓝色
//   选词（或回车）时：committed += 结果，composing 清空
// ============================================================

using System;
using System.Collections.Generic;
using System.Text;

namespace AIControl
{
    public enum ImeMode { Chinese, English }

    public sealed class VirtualIme
    {
        public const int MaxCandidates = 9;

        private readonly PinyinDictionary _dict;

        // ---- 文本模型 ----
        public StringBuilder Committed { get; private set; }   // 灰色
        public string Composing { get; private set; }          // 蓝色（正在输入）

        /// <summary>光标在 Committed 中的位置（0..Length）。</summary>
        public int Caret { get; private set; }

        // ---- 状态 ----
        public ImeMode Mode { get; private set; }
        private ImeMode _modeBeforeCaps;
        public bool CapsLock { get; private set; }

        // ---- 候选（支持翻页）----
        private List<string> _allCandidates;      // 完整候选列表
        public List<string> Candidates { get; private set; }   // 当前页
        public int Page { get; private set; }
        public int PageCount
        {
            get { return _allCandidates == null || _allCandidates.Count == 0 ? 1
                  : (_allCandidates.Count + MaxCandidates - 1) / MaxCandidates; }
        }
        public bool HasCandidates { get { return Candidates.Count > 0; } }
        public bool HasPrevPage { get { return Page > 0; } }
        public bool HasNextPage { get { return Page < PageCount - 1; } }

        // ---- 是否可关闭（有内容时不能关） ----
        public bool IsEmpty
        {
            get { return Committed.Length == 0 && string.IsNullOrEmpty(Composing); }
        }

        public VirtualIme(PinyinDictionary dict)
        {
            _dict = dict;
            Committed = new StringBuilder();
            Composing = "";
            Candidates = new List<string>();
            _allCandidates = new List<string>();
            Page = 0;
            Mode = ImeMode.English;
            _modeBeforeCaps = ImeMode.English;
            CapsLock = false;
        }

        // ---- 切换 CAPS ----
        public void ToggleCaps()
        {
            CapsLock = !CapsLock;

            if (CapsLock)
            {
                // 记住进入大写前的模式，关掉时还原
                _modeBeforeCaps = Mode;
            }
            else
            {
                // 还原之前的模式
                Mode = _modeBeforeCaps;
            }

            RefreshCandidates();
        }

        // ---- 切换中/英（Shift） ----
        public void ToggleMode()
        {
            if (CapsLock)
            {
                // 大写锁定期间，Shift 只改"还原时回到哪个模式"，界面仍显示大写 E
                _modeBeforeCaps = _modeBeforeCaps == ImeMode.Chinese ? ImeMode.English : ImeMode.Chinese;
                return;
            }

            Mode = Mode == ImeMode.Chinese ? ImeMode.English : ImeMode.Chinese;
            RefreshCandidates();
        }

        // ---- 当前实际生效的模式（大写锁定时视作英文大写） ----
        public ImeMode EffectiveMode
        {
            get { return CapsLock ? ImeMode.English : Mode; }
        }

        // ================= 输入 =================
        // 字母键：累积到 composing
        // 大小写在这一刻就定下来（大写锁定 → 直接存大写），
        // 之后切换大小写不会回头改动已经打进去的字符。
        public bool InputLetter(char ch)
        {
            if (!((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z'))) return false;

            char c;
            if (CapsLock && EffectiveMode == ImeMode.English)
                c = char.ToUpperInvariant(ch);   // 大写锁定：立刻大写
            else
                c = char.ToLowerInvariant(ch);   // 中文/英文小写：立刻小写

            Composing = Composing + c;
            RefreshCandidates();
            return true;
        }

        // 非字母字符（数字、符号）：直接固定为灰色，不留在蓝色撰写区
        // 理由：数字和符号没有候选可谈，用户敲出来就想立刻看到它定下来。
        public void InputChar(char ch)
        {
            if (ch < 0x20 || ch == 0x7F) return;

            // 先把正在撰写的内容原样固定（大小写已在上一个字输入时定好）
            if (Composing.Length > 0)
            {
                InsertText(Composing);
                Composing = "";
            }

            InsertText(ch.ToString());
            Candidates.Clear();
        }

        // 数字键：选候选（1-9）；没有候选时当作普通数字输入
        public bool TryChooseCandidate(int index)
        {
            if (index < 1 || index > Candidates.Count) return false;
            ApplyCandidate(Candidates[index - 1]);
            return true;
        }

        // 空格：有候选就选第一个（上屏后【不加空格】），没有候选才打一个空格
        public void Space()
        {
            if (Candidates.Count > 0)
            {
                // 选词上屏即可，后面不跟空格
                ApplyCandidate(Candidates[0]);
                return;
            }

            // 没有候选：把正在输入的固定下来，再打一个空格
            Commit();
            InsertText(" ");
        }

        // 回车：
        //   · 有候选 / 正在输入拼音  → 只取消候选、把当前输入原样固定，【不换行】
        //   · 没有候选、没有拼音      → 插入换行
        public void Enter()
        {
            bool wasComposing = Composing.Length > 0 || Candidates.Count > 0;

            Commit();   // 固定正在输入的内容（拼音或字母原样上屏）

            if (!wasComposing)
                InsertText("\n");
        }

        // 退格：删光标前一个字符
        // 删除指定范围内的文字（供"有选区时整段删除"使用）
        // 返回是否真的删了东西
        public bool DeleteRange(int start, int end)
        {
            if (Committed.Length == 0) return false;

            if (start < 0) start = 0;
            if (end > Committed.Length) end = Committed.Length;
            if (end <= start) return false;

            Committed.Remove(start, end - start);

            // 光标放到删除位置
            Caret = Math.Min(start, Committed.Length);
            return true;
        }

        // 整段清空：发送成功后用。
        public void ClearAll()
        {
            Committed.Clear();
            Composing = "";
            Candidates.Clear();
            // 分页状态也要清 —— 不清的话下次输入会从上次的页码开始，
            // 候选栏直接空着（Page 指到了不存在的页）。
            _allCandidates.Clear();
            Page = 0;
            Caret = 0;
        }

        public void Backspace()
        {
            if (Composing.Length > 0)
            {
                Composing = Composing.Substring(0, Composing.Length - 1);
                RefreshCandidates();
                return;
            }

            if (Caret > 0 && Committed.Length > 0)
            {
                Committed.Remove(Caret - 1, 1);
                Caret--;
            }
        }

        // 删除：删光标后一个字符
        public void DeleteForward()
        {
            if (Committed.Length > 0 && Caret < Committed.Length)
                Committed.Remove(Caret, 1);
        }

        // 光标移动（左右键）
        public void MoveCaretLeft()
        {
            if (Caret > 0) Caret--;
        }

        public void MoveCaretRight()
        {
            if (Caret < Committed.Length) Caret++;
        }

        public void MoveCaretHome() { Caret = 0; }
        public void MoveCaretEnd() { Caret = Committed.Length; }

        /// <summary>直接把光标放到指定位置（上下键按视觉行移动时用）。</summary>
        public void SetCaret(int pos)
        {
            if (pos < 0) pos = 0;
            if (pos > Committed.Length) pos = Committed.Length;
            Caret = pos;
        }

        // 把文字插到光标处
        private void InsertText(string s)
        {
            if (string.IsNullOrEmpty(s)) return;
            if (Caret < 0) Caret = 0;
            if (Caret > Committed.Length) Caret = Committed.Length;
            Committed.Insert(Caret, s);
            Caret += s.Length;
        }

        // 在光标处插入一段文字（粘贴用）
        public void InsertAtCaret(string s)
        {
            if (string.IsNullOrEmpty(s)) return;
            InsertText(s);
        }

        // 把 composing 原样固定下来（大小写已在输入那一刻定好，不再改动）
        public void Commit()
        {
            if (Composing.Length > 0)
            {
                InsertText(Composing);
                Composing = "";
            }
            Candidates.Clear();
        }

        // 应用一个候选
        // ★ 逐字组词：如果选中的是【单字】且拼音还有剩余音节，
        //   就把这个字上屏、从 composing 里剥掉对应的第一个音节，
        //   剩下的拼音继续留在蓝色区，可以接着选下一个字。
        //   例如 dajiahao 选「大」→ 剩下 jiahao，再选「家」→ 剩下 hao。
        private void ApplyCandidate(string word)
        {
            bool isSingleChar = word != null && word.Length == 1;
            int headLen = HeadSyllableLength;

            if (isSingleChar && headLen > 0 && Composing.Length > headLen)
            {
                // 逐字：上屏这个字，保留剩余拼音
                InsertText(word);
                Composing = Composing.Substring(headLen);
                RefreshCandidates();
                return;
            }

            // 整词上屏（或只剩一个音节）
            InsertText(word);
            Composing = "";
            Candidates.Clear();
        }

        // ================= 候选刷新 =================
        private void RefreshCandidates()
        {
            _allCandidates.Clear();
            Candidates.Clear();
            Page = 0;

            if (Composing.Length == 0) return;

            if (EffectiveMode == ImeMode.Chinese)
                BuildChineseCandidates();
            else
                BuildEnglishCandidates();

            ShowPage(0);
        }

// 估算一段拼音有几个音节（贪心最长匹配，和音节表对齐）
        private int CountSyllables(string code)
        {
            if (string.IsNullOrEmpty(code)) return 1;
            int pos = 0, n = 0;
            while (pos < code.Length && n < 16)
            {
                int len = Math.Min(6, code.Length - pos);
                int found = 1;
                for (int l = len; l >= 1; l--)
                {
                    if (_dict.IsSyllable(code.Substring(pos, l))) { found = l; break; }
                }
                pos += found;
                n++;
            }
            return Math.Max(1, n);
        }

        // 中文候选：整词优先，其余一律【逐字选】
        // 原则：不猜整句。输入串的第一个音节给出单字候选，选完一个字后
        //       剩余的拼音继续走同样的流程，由用户自己一个字一个字挑。
        //
        //   nihao      → 你好（整词命中就直接给）/ 尼 你 泥…（逐字）
        //   dajiahao   → 大家好（整词）/ 大 打 达…（选完「大」后剩下 jiahao）
        //   jtwhkx     → j 的所有字（就 九 酒…）→ 选完剩下 twhkx → t 的字 …
        private void BuildChineseCandidates()
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);

            // 1) 整串精确匹配（词库里真有的词，最优先）
            var exact = _dict.LookupPinyin(Composing);
            if (exact != null)
            {
                foreach (var e in exact)
                    if (seen.Add(e.Word)) _allCandidates.Add(e.Word);
            }

            // 2) 前缀匹配：只收"填补候选"的词
            //    ★ 过滤掉音节数不相干的词（例如输入 nihao 时，n 开头的"嗯""唔"不该混进来）。
            //      规则：候选字数必须在 [2, 输入音节数+1] 之间。
            int inputSyls = Math.Max(1, CountSyllables(Composing));
            var prefix = _dict.LookupPinyinPrefix(Composing, MaxCandidates * 8);
            int prefixTaken = 0;
            foreach (var e in prefix)
            {
                int candSyls = e.Word.Length;
                if (candSyls < 2 || candSyls > inputSyls + 1) continue;

                if (seen.Add(e.Word)) { _allCandidates.Add(e.Word); prefixTaken++; }
                if (prefixTaken >= MaxCandidates * 2) break;
            }

            // 3) ★ 逐字候选：第一个音节的单字，全列出来让用户挑
            foreach (var w in FindHeadSyllableCandidates(Composing))
                if (seen.Add(w)) _allCandidates.Add(w);
        }

        // 取第一个音节对应的所有单字。
        //
        // ★ 匹配规则：从【最长】音节开始试——nihao 必须认出 ni，不能认成 n。
        //   单字母音节（n/m 这类"嗯 唔"）优先级最低：
        //   只有在一个更长音节都不成立时，才当作单字母音节用。
        //
        // ★ 找不到任何音节 → 退回"首字母简拼"（jtwhkx 的 j → ji/jia/jin...）。
        //
        // ★ 不取样、不截断：所有候选都收进来，按词频从高到低排，
        //   低频字放在后面，靠翻页一样能拿到。
        private List<string> FindHeadSyllableCandidates(string code)
        {
            var result = new List<string>();
            if (string.IsNullOrEmpty(code)) return result;

            var seenWord = new HashSet<string>(StringComparer.Ordinal);

            // ---------- 1) 从最长音节开始（2 字母以上）----------
            int maxLen = Math.Min(6, code.Length);
            for (int cut = maxLen; cut >= 2; cut--)
            {
                string head = code.Substring(0, cut);
                if (!_dict.IsSyllable(head)) continue;

                var list = _dict.LookupPinyin(head);
                if (list == null) continue;

                foreach (var e in list)   // 已按词频降序
                {
                    if (e.Word.Length != 1) continue;
                    if (seenWord.Add(e.Word)) result.Add(e.Word);
                }

                if (result.Count > 0) return result;
            }

            // ---------- 2) 单字母音节（n/m 这类），最低优先级 ----------
            if (code.Length >= 1)
            {
                string one = code.Substring(0, 1);
                if (_dict.IsSyllable(one))
                {
                    var list = _dict.LookupPinyin(one);
                    if (list != null)
                    {
                        foreach (var e in list)
                        {
                            if (e.Word.Length != 1) continue;
                            if (seenWord.Add(e.Word)) result.Add(e.Word);
                        }
                        if (result.Count > 0) return result;
                    }
                }
            }

            // ---------- 3) 退路：首字母简拼 ----------
            var syllables = _dict.SyllablesStartingWith(code.Substring(0, 1));
            foreach (var syl in syllables)
            {
                var list = _dict.LookupPinyin(syl);
                if (list == null) continue;
                foreach (var e in list)   // 已按词频降序
                {
                    if (e.Word.Length != 1) continue;
                    if (seenWord.Add(e.Word)) result.Add(e.Word);
                }
            }

            // 跨多个音节收集的顺序不是全局词频序，这里重新整体排序：
            // 高频在前、低频在后，但一个都不丢。
            return SortByFreq(result);
        }

        // 按词频给候选排序（简拼退路用）
        // 给候选按词频从高到低排序（用于简拼退路：跨了多个音节，需要全局重排）
        private List<string> SortByFreq(List<string> words)
        {
            var scored = new List<KeyValuePair<int, string>>(words.Count);
            foreach (var w in words)
                scored.Add(new KeyValuePair<int, string>(_dict.WeightOfWord(w), w));

            scored.Sort((a, b) => b.Key.CompareTo(a.Key));

            var r = new List<string>(scored.Count);
            foreach (var kv in scored) r.Add(kv.Value);
            return r;
        }

        // 取出第一个音节的长度（用于选字后从 composing 里剥掉）
        public int HeadSyllableLength
        {
            get
            {
                if (string.IsNullOrEmpty(Composing)) return 0;

                // 与 FindHeadSyllableCandidates 的优先级一致：
                //   ① 最长音节（≥2 字母）  ② 单字母音节（n/m 这类）  ③ 只吃一个字母（简拼）
                for (int cut = Math.Min(6, Composing.Length); cut >= 2; cut--)
                {
                    var list = _dict.LookupPinyin(Composing.Substring(0, cut));
                    if (list == null) continue;
                    foreach (var e in list)
                        if (e.Word.Length == 1) return cut;
                }

                // 单字母音节
                if (_dict.IsSyllable(Composing.Substring(0, 1)))
                    return 1;

                // 简拼退路：只吃一个字母
                return Composing.Length > 0 ? 1 : 0;
            }
        }

        // 把拼音串按音节切分并组合成短语候选
        // 返回形如 ["我们在", "我们", ...] 的字符串
        private List<string> BuildSegmentedCandidates(string code, int depth, int maxSplits)
        {
            var results = new List<string>();
            if (depth > 3 || maxSplits > 6 || code.Length == 0) return results;
            if (results.Count > MaxCandidates * 3) return results;

            // 尝试在 1..6 个字母处切一刀
            for (int cut = 1; cut <= Math.Min(6, code.Length - 1); cut++)
            {
                string head = code.Substring(0, cut);
                string tail = code.Substring(cut);

                var headList = _dict.LookupPinyin(head);
                if (headList == null || headList.Count == 0) continue;

                // 剩余部分还能不能继续切？
                var tailList = _dict.LookupPinyin(tail);
                if (tailList != null && tailList.Count > 0)
                {
                    // 头 + 尾，各取前几个，组合
                    for (int i = 0; i < Math.Min(3, headList.Count); i++)
                    {
                        for (int j = 0; j < Math.Min(3, tailList.Count); j++)
                        {
                            results.Add(headList[i].Word + tailList[j].Word);
                            if (results.Count >= MaxCandidates * 3) return results;
                        }
                    }
                }

                // 递归：继续往后切
                var subTail = BuildSegmentedCandidates(tail, depth + 1, maxSplits + 1);
                foreach (var s in subTail)
                {
                    for (int i = 0; i < Math.Min(2, headList.Count); i++)
                    {
                        results.Add(headList[i].Word + s);
                        if (results.Count >= MaxCandidates * 3) return results;
                    }
                }
            }

            return results;
        }

        // 英文：单词补全
        private void BuildEnglishCandidates()
        {
            // 补全单词（按当前是否大写锁定决定大小写形态）
            var list = _dict.LookupEnglish(Composing, MaxCandidates * 4);
            var seen = new HashSet<string>(StringComparer.Ordinal);
            bool upper = CapsLock && EffectiveMode == ImeMode.English;
            foreach (var e in list)
            {
                string w = upper ? e.Word.ToUpperInvariant() : e.Word;
                if (seen.Add(w)) _allCandidates.Add(w);
            }

            // 把用户输入的原样作为第一个候选（回车式固定）
            if (seen.Add(Composing)) _allCandidates.Insert(0, Composing);
        }

        // 显示第 n 页
        private void ShowPage(int page)
        {
            Candidates.Clear();
            if (_allCandidates.Count == 0) { Page = 0; return; }

            int pages = PageCount;
            if (page < 0) page = 0;
            if (page >= pages) page = pages - 1;
            Page = page;

            int start = page * MaxCandidates;
            for (int i = start; i < _allCandidates.Count && Candidates.Count < MaxCandidates; i++)
                Candidates.Add(_allCandidates[i]);
        }

        public void NextPage() { if (HasNextPage) { ShowPage(Page + 1); } }
        public void PrevPage() { if (HasPrevPage) { ShowPage(Page - 1); } }

        // ================= 状态圈 =================
        // 返回显示字符与是否为"蓝色"（大写）
        public char StatusGlyph
        {
            get
            {
                if (CapsLock) return 'E';
                return Mode == ImeMode.Chinese ? '中' : 'e';
            }
        }

        public bool StatusHighlight { get { return CapsLock; } }
    }
}
