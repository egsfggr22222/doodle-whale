// ============================================================
//  TextLayout.cs —— 多行文本折行与光标定位（性能优化版）
//  ------------------------------------------------------------
//  输入框里的文字要按框宽自动换行，并且支持：
//    · 显式换行（\n）
//    · 光标在任意位置（包括跨行）
//    · 滚动（只显示其中若干行）
//
//  ★ 性能要点：
//    旧实现逐字符调用 measure(整行子串)，复杂度 O(n²)，
//    字符一多就卡成幻灯片。这里改为「逐字符宽度缓存」：
//      每个字符的宽度只测一次，累加即可判断是否超宽，复杂度 O(n)。
// ============================================================

using System;
using System.Collections.Generic;
using System.Drawing;

namespace AIControl
{
    /// <summary>一个视觉行：显示的文字 + 它在原文中的起始索引。</summary>
    public sealed class VisualLine
    {
        public string Text;       // 这一行显示的文字（不含 \n）
        public int Start;         // 在原文中的起始字符索引
        public int Length;        // 这一行包含的字符数
        public bool HardBreak;    // 是否以 \n 结尾（显式换行）
    }

    /// <summary>
    /// 按可用宽度把文本折成视觉行。
    /// </summary>
    public static class TextLayout
    {
        // ---- 字符宽度缓存 ----
        // 按 (字号, 粗体) 分成多套，各自独立保留。
        // ★ 为什么不能只存一套、字体变了就清空：
        //   历史区用户消息用加粗、assistant 用普通，折行时两者交替调用。
        //   若共用一套缓存、每次切换就 Clear，1.7 万字里每个字符都要重新测宽 ——
        //   滚动时整块重绘就卡死。分套后两套各自命中，不再互相清空。
        private static readonly Dictionary<string, Dictionary<char, float>> _caches
            = new Dictionary<string, Dictionary<char, float>>();
        private static readonly object _cwLock = new object();

        private static string CacheKey(Font font)
        {
            if (font == null) return "null";
            return font.Size.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture)
                 + "|" + (font.Bold ? "B" : "R");
        }

        /// <summary>清空字符宽度缓存（字体整体失效时才需要）。</summary>
        public static void ResetCharCache(Font font)
        {
            lock (_cwLock) { _caches.Clear(); }
        }

        // 取单个字符的宽度（带缓存，按字体分套）
        private static float CharWidth(char c, Font font, Func<string, float> measure)
        {
            if (measure == null) return 0f;

            lock (_cwLock)
            {
                string key = CacheKey(font);
                Dictionary<char, float> cache;
                if (!_caches.TryGetValue(key, out cache))
                {
                    cache = new Dictionary<char, float>();
                    _caches[key] = cache;
                }

                float w;
                if (cache.TryGetValue(c, out w)) return w;

                // 用"两个相同字符"测宽度再除以 2，抵消 TextRenderer 的取整误差
                float two = measure(new string(c, 2));
                w = two / 2f;
                cache[c] = w;
                return w;
            }
        }

        /// <summary>
        /// 生成视觉行（O(n)）。
        /// </summary>
        public static List<VisualLine> Build(string text, float maxWidth, Func<string, float> measure, Font font)
        {
            var lines = new List<VisualLine>();
            if (text == null) text = "";

            if (text.Length == 0)
            {
                lines.Add(new VisualLine { Text = "", Start = 0, Length = 0, HardBreak = false });
                return lines;
            }

            int n = text.Length;
            int lineStart = 0;
            int i = 0;

            while (i < n)
            {
                float w = 0f;
                int lineEnd = lineStart;

                while (lineEnd < n)
                {
                    char c = text[lineEnd];
                    if (c == '\n') break;

                    float cw = CharWidth(c, font, measure);
                    if (maxWidth > 0 && (w + cw) > maxWidth && lineEnd > lineStart)
                        break;

                    w += cw;
                    lineEnd++;
                }

                bool hard = lineEnd < n && text[lineEnd] == '\n';
                lines.Add(new VisualLine
                {
                    Text = text.Substring(lineStart, lineEnd - lineStart),
                    Start = lineStart,
                    Length = lineEnd - lineStart,
                    HardBreak = hard
                });

                if (hard) { i = lineEnd + 1; lineStart = i; }
                else if (lineEnd == lineStart) { i = lineStart + 1; lineStart = i; }
                else { i = lineEnd; lineStart = lineEnd; }
            }

            if (n > 0 && text[n - 1] == '\n')
                lines.Add(new VisualLine { Text = "", Start = n, Length = 0, HardBreak = false });

            return lines;
        }

        /// <summary>兼容旧调用（无 Font 时走 measure 直接测）。</summary>
        public static List<VisualLine> Build(string text, float maxWidth, Func<string, float> measure)
        {
            return Build(text, maxWidth, measure, null);
        }

        /// <summary>根据字符索引找出它所在的视觉行号。</summary>
        public static int LineIndexOf(List<VisualLine> lines, int charIndex)
        {
            for (int i = 0; i < lines.Count; i++)
            {
                var L = lines[i];
                int end = L.Start + L.Length;
                if (charIndex >= L.Start && charIndex <= end)
                {
                    if (charIndex == end && !L.HardBreak && i < lines.Count - 1)
                        continue;
                    return i;
                }
            }
            return Math.Max(0, lines.Count - 1);
        }

        /// <summary>
        /// 根据字符索引算出它在本行里的横向像素位置（O(长度) 次缓存命中）。
        /// </summary>
        public static float OffsetInLine(string lineText, int charIndexInLine,
                                         Func<string, float> measure, Font font)
        {
            if (string.IsNullOrEmpty(lineText) || charIndexInLine <= 0) return 0f;

            int upto = Math.Min(charIndexInLine, lineText.Length);
            float w = 0f;
            for (int i = 0; i < upto; i++)
                w += CharWidth(lineText[i], font, measure);
            return w;
        }

        public static float OffsetInLine(string lineText, int charIndexInLine, Func<string, float> measure)
        {
            return OffsetInLine(lineText, charIndexInLine, measure, null);
        }
    }
}