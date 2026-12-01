// ============================================================
//  TextSelection.cs —— 输入框内的文字选中
//  ------------------------------------------------------------
//  支持：
//    · 蓝环按住拖动 → 选中一段文字
//    · 选中区间用高亮底色画出来
//    · 选中内容可以复制到"内部剪切板"
//
//  选区用两个字符索引表示：[Start, End)，End 不含。
// ============================================================

using System;

namespace AIControl
{
    public sealed class TextSelection
    {
        /// <summary>选区起点（较大索引之前的那个）。</summary>
        public int Anchor { get; private set; }
        /// <summary>选区活动端（拖动中会跟着变）。</summary>
        public int Active { get; private set; }

        public bool IsDragging { get; private set; }

        public TextSelection()
        {
            Clear();
        }

        public void Clear()
        {
            Anchor = 0;
            Active = 0;
            IsDragging = false;
        }

        /// <summary>开始拖选。</summary>
        public void Begin(int charIndex)
        {
            Anchor = charIndex;
            Active = charIndex;
            IsDragging = true;
        }

        /// <summary>拖动中更新活动端。</summary>
        public void Update(int charIndex)
        {
            if (!IsDragging) return;
            Active = charIndex;
        }

        /// <summary>结束拖选。</summary>
        public void End(int charIndex)
        {
            if (!IsDragging) return;
            Active = charIndex;
            IsDragging = false;
        }

        /// <summary>是否有有效选区（长度 &gt; 0）。</summary>
        public bool HasSelection
        {
            get { return StartIndex < EndIndex; }
        }

        public int StartIndex { get { return Math.Min(Anchor, Active); } }
        public int EndIndex { get { return Math.Max(Anchor, Active); } }

        public int Length { get { return EndIndex - StartIndex; } }

        /// <summary>取出选中的文字。</summary>
        public string Extract(string text)
        {
            if (text == null || !HasSelection) return "";
            int s = StartIndex;
            int e = Math.Min(EndIndex, text.Length);
            if (s >= text.Length) return "";
            return text.Substring(s, e - s);
        }

        /// <summary>判断某个字符索引是否落在选区内。</summary>
        public bool Contains(int charIndex)
        {
            return HasSelection && charIndex >= StartIndex && charIndex < EndIndex;
        }

        /// <summary>判断某段区间是否与选区有交集。</summary>
        public bool Overlaps(int from, int to)
        {
            if (!HasSelection) return false;
            return from < EndIndex && to > StartIndex;
        }

        /// <summary>某段区间与选区的交集（返回绝对索引）。</summary>
        public void Intersect(int from, int to, out int a, out int b)
        {
            a = Math.Max(from, StartIndex);
            b = Math.Min(to, EndIndex);
            if (b < a) b = a;
        }
    }
}