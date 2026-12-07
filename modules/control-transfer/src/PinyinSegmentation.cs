// ============================================================
//  PinyinSegmentation.cs —— 简拼 / 混拼切分
//  ------------------------------------------------------------
//  让 "jtwhkx" → 今天我很开心、"wojdbuh" → 我觉得不好 这类输入成立。
//
//  思路（参考 Rime 的权重阶梯）：
//    把输入串切成若干段，每段是一个"音节"：
//      · 完整音节      代价 0      （全拼，最优先）
//      · 缩写（首字母） 代价 2.3    （简拼，用户明确想缩）
//      · 前缀补全      代价 3.0    （还没打完，猜的）
//    总分 = 各段代价之和，代价越低越靠前。
//
//  然后用「音节序列」去词库里找匹配的词：
//    词条的拼音音节数必须和切分段数一致，逐段比对：
//      · 切分段 == 词条音节            → 完全匹配
//      · 切分段 == 词条音节的首字母     → 简拼匹配
//
//  例：
//    jtwhkx  → j|t|w|h|k|x  → 找 6 音节词 "jin tian wo hen kai xin" = 今天我很开心
//    wojdbuh → wo|j|d|b|u|h → "wo jue de bu hao"（u/b 合并成 bu，见下方说明）
// ============================================================

using System;
using System.Collections.Generic;
using System.Text;

namespace AIControl
{
    /// <summary>一种切分方案：音节序列 + 总代价。</summary>
    public sealed class Segmentation
    {
        public List<string> Segments = new List<string>();
        public double Cost;
        public bool AllFull;      // 是否全部是完整音节（即纯全拼）
    }

    public static class PinyinSegmentation
    {
        private const double CostFull = 0;
        private const double CostAbbrev = 2.3;
        private const double CostCompletion = 3.0;

        private const int MaxSegmentCount = 8;      // 最多切 8 段
        private const int MaxResults = 40;          // 最多返回多少种切分

        /// <summary>
        /// 枚举所有合法切分，按代价从低到高排序。
        /// </summary>
        public static List<Segmentation> Cut(string input, PinyinDictionary dict)
        {
            var results = new List<Segmentation>();
            if (string.IsNullOrEmpty(input) || dict == null) return results;

            input = input.ToLowerInvariant();
            var current = new List<string>();
            var currentCost = new List<double>();

            Recurse(input, 0, dict, current, currentCost, results);

            results.Sort((a, b) =>
            {
                // 先按代价（全拼优先于简拼/补全）
                int c = a.Cost.CompareTo(b.Cost);
                if (c != 0) return c;
                // 代价相同时，段数少的优先（ni|hao 优于 ni|ha|o）
                return a.Segments.Count.CompareTo(b.Segments.Count);
            });
            if (results.Count > MaxResults) results.RemoveRange(MaxResults, results.Count - MaxResults);
            return results;
        }

        private static void Recurse(string s, int pos, PinyinDictionary dict,
                                    List<string> segs, List<double> costs, List<Segmentation> outList)
        {
            if (outList.Count >= MaxResults * 3) return;
            if (segs.Count >= MaxSegmentCount) return;

            int n = s.Length;
            if (pos >= n)
            {
                var result = new Segmentation();
                double total = 0;
                bool allFull = true;
                for (int i = 0; i < segs.Count; i++)
                {
                    result.Segments.Add(segs[i]);
                    total += costs[i];
                    if (costs[i] != CostFull) allFull = false;
                }
                result.Cost = total;
                result.AllFull = allFull;
                outList.Add(result);
                return;
            }

            // 从最长 6 个字母到 1 个字母，依次尝试
            for (int len = Math.Min(6, n - pos); len >= 1; len--)
            {
                string tok = s.Substring(pos, len);

                if (dict.IsSyllable(tok))
                {
                    // 完整音节：代价 0
                    segs.Add(tok); costs.Add(CostFull);
                    Recurse(s, pos + len, dict, segs, costs, outList);
                    segs.RemoveAt(segs.Count - 1); costs.RemoveAt(costs.Count - 1);
                }
                else if (len == 1)
                {
                    // 单字母：当作某个音节的首字母（简拼），代价 2.3
                    if (dict.SyllablesStartingWith(tok).Count > 0)
                    {
                        segs.Add(tok); costs.Add(CostAbbrev);
                        Recurse(s, pos + 1, dict, segs, costs, outList);
                        segs.RemoveAt(segs.Count - 1); costs.RemoveAt(costs.Count - 1);
                    }
                }
                else
                {
                    // 多字母但不是完整音节：当作音节前缀（还没打完），代价 3.0
                    if (dict.SyllablesStartingWith(tok).Count > 0)
                    {
                        segs.Add(tok); costs.Add(CostCompletion);
                        Recurse(s, pos + len, dict, segs, costs, outList);
                        segs.RemoveAt(segs.Count - 1); costs.RemoveAt(costs.Count - 1);
                    }
                }
            }
        }

        // ---------- 用音节序列去词库里找词 ----------

        /// <summary>
        /// 某段切割能否匹配某条词：
        /// 词条拼音音节数为 k，切分段数也必须为 k；
        /// 每段要么等于该音节（全拼），要么等于该音节的首字母（简拼）。
        /// </summary>
        public static bool Matches(List<string> segments, string[] syllables)
        {
            if (segments == null || syllables == null) return false;
            if (segments.Count != syllables.Length) return false;

            for (int i = 0; i < segments.Count; i++)
            {
                string seg = segments[i];
                string syl = syllables[i];
                if (seg == syl) continue;                                  // 全拼
                if (seg.Length == 1 && syl.Length > 0 && syl[0] == seg[0])  // 简拼
                    continue;
                if (syl.StartsWith(seg, StringComparison.Ordinal))          // 前缀
                    continue;
                return false;
            }
            return true;
        }

        /// <summary>把一个拼音编码（如 "jin tian"）拆成音节数组。</summary>
        public static string[] SplitCode(string code)
        {
            if (string.IsNullOrEmpty(code)) return new string[0];
            var parts = code.Split(new[] { ' ', '\'' }, StringSplitOptions.RemoveEmptyEntries);
            return parts;
        }
    }
}