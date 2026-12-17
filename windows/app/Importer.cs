// 从其他客户端导入：以当前用户身份只读其他客户端的配置，原样交给面板解析（lib/import.js）。
// 只在面板里点「检测」时读；不修改、不移动它们的任何文件，也不交给以 SYSTEM 运行的助手。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace NeuV6Free
{
    static class Importer
    {
        const long MaxFile = 10 << 20, MaxTotal = 40 << 20, MaxDB = 64 << 20;
        static readonly Regex SafeName = new Regex(@"^[A-Za-z0-9_.-]+\.ya?ml$");

        /// <summary>{ clients: [{ id, name, index?, files?, rows?, current?, warning?, error? }] }</summary>
        public static Dictionary<string, object> Scan()
        {
            var roaming = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            var clients = new List<object>();
            var cvr = ClashVerge(Path.Combine(roaming, "io.github.clash-verge-rev.clash-verge-rev"));
            if (cvr != null) clients.Add(cvr);
            // FlClash 的数据目录按 exe 的公司名、产品名定，不同版本可能不同：都看一下，用第一个有内容的
            foreach (var d in new[] { @"com.follow\FlClash", "com.follow.clash", "FlClash" })
            {
                var fl = FlClash(Path.Combine(roaming, d));
                if (fl != null) { clients.Add(fl); break; }
            }
            return new Dictionary<string, object> { ["clients"] = clients };
        }

        static string Read(string path, ref long budget)
        {
            try
            {
                var fi = new FileInfo(path);
                // 不跟随链接（重解析点），只读普通文件
                if (!fi.Exists || (fi.Attributes & FileAttributes.ReparsePoint) != 0 || fi.Length > MaxFile || fi.Length > budget) return null;
                var b = File.ReadAllBytes(path);
                budget -= b.Length;
                return Encoding.UTF8.GetString(b).TrimStart('﻿');
            }
            catch { return null; }
        }

        static Dictionary<string, object> ProfileFiles(string dir, ref long budget)
        {
            var o = new Dictionary<string, object>();
            if (!Directory.Exists(dir) || (File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) return o;
            foreach (var f in Directory.GetFiles(dir).Select(Path.GetFileName).Where(n => SafeName.IsMatch(n)).OrderBy(n => n, StringComparer.Ordinal))
            {
                var t = Read(Path.Combine(dir, f), ref budget);
                if (t != null) o[f] = t;
            }
            return o;
        }

        static Dictionary<string, object> ClashVerge(string dir)
        {
            var index = Path.Combine(dir, "profiles.yaml");
            if (!File.Exists(index)) return null;
            var c = new Dictionary<string, object> { ["id"] = "cvr", ["name"] = "Clash Verge Rev" };
            long budget = MaxTotal;
            var text = Read(index, ref budget);
            if (text == null) { c["error"] = "读取 profiles.yaml 失败"; return c; }
            c["index"] = text;
            c["files"] = ProfileFiles(Path.Combine(dir, "profiles"), ref budget);
            return c;
        }

        /// <summary>FlClash 0.8.92 起订阅列表在 database.sqlite；更早的版本只有 profiles\*.yaml（按节点快照导入）</summary>
        static Dictionary<string, object> FlClash(string dir)
        {
            string profiles = Path.Combine(dir, "profiles"), db = Path.Combine(dir, "database.sqlite");
            if (!Directory.Exists(profiles) && !File.Exists(db)) return null;
            long budget = MaxTotal;
            var c = new Dictionary<string, object> { ["id"] = "flclash", ["name"] = "FlClash", ["files"] = ProfileFiles(profiles, ref budget) };
            if (File.Exists(db))
            {
                var rows = Sqlite.Rows(db, "profiles");
                if (rows != null) c["rows"] = rows; else c["warning"] = "读取订阅列表失败，仅导入节点";
            }
            // 当前使用的配置：shared_preferences 在 Windows 上是同目录的 JSON（读不到只是少一个「当前」标记）
            long small = 1 << 20;
            var prefs = Json.Parse(Read(Path.Combine(dir, "shared_preferences.json"), ref small));
            if (prefs.Get("flutter.config") is string cfg && Json.Parse(cfg).Get("currentProfileId") is object id) c["current"] = Convert.ToString(id);
            return c;
        }

        /// <summary>系统自带的 winsqlite3.dll（Windows 10 起）。复制数据库（连同 WAL）到临时目录再读，不在原文件上加锁</summary>
        static class Sqlite
        {
            const string Dll = "winsqlite3.dll";
            const CallingConvention CC = CallingConvention.StdCall;
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_open_v2(byte[] filename, out IntPtr db, int flags, IntPtr vfs);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_close(IntPtr db);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_prepare_v2(IntPtr db, byte[] sql, int n, out IntPtr stmt, IntPtr tail);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_step(IntPtr stmt);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_finalize(IntPtr stmt);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_column_count(IntPtr stmt);
            [DllImport(Dll, CallingConvention = CC)] static extern IntPtr sqlite3_column_name(IntPtr stmt, int i);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_column_type(IntPtr stmt, int i);
            [DllImport(Dll, CallingConvention = CC)] static extern long sqlite3_column_int64(IntPtr stmt, int i);
            [DllImport(Dll, CallingConvention = CC)] static extern double sqlite3_column_double(IntPtr stmt, int i);
            [DllImport(Dll, CallingConvention = CC)] static extern IntPtr sqlite3_column_text(IntPtr stmt, int i);
            [DllImport(Dll, CallingConvention = CC)] static extern int sqlite3_column_bytes(IntPtr stmt, int i);
            const int OK = 0, ROW = 100, INTEGER = 1, FLOAT = 2, TEXT = 3, OPEN_READWRITE = 2;

            static byte[] Z(string s) => Encoding.UTF8.GetBytes(s + "\0");

            static string Utf8(IntPtr p, int n)
            {
                if (p == IntPtr.Zero) return null;
                if (n < 0) { n = 0; while (Marshal.ReadByte(p, n) != 0) n++; }
                var b = new byte[n];
                Marshal.Copy(p, b, 0, n);
                return Encoding.UTF8.GetString(b);
            }

            public static List<object> Rows(string db, string table)
            {
                string tmp = null;
                try
                {
                    var fi = new FileInfo(db);
                    if ((fi.Attributes & FileAttributes.ReparsePoint) != 0 || fi.Length > MaxDB) return null;
                    tmp = Path.Combine(Path.GetTempPath(), "neu-import-" + Guid.NewGuid().ToString("N"));
                    Directory.CreateDirectory(tmp);
                    var copy = Path.Combine(tmp, "db.sqlite");
                    // 对方正在运行时文件可能被占用写入：共享读写方式复制
                    CopyShared(db, copy);
                    if (File.Exists(db + "-wal") && (File.GetAttributes(db + "-wal") & FileAttributes.ReparsePoint) == 0 && new FileInfo(db + "-wal").Length <= MaxDB) CopyShared(db + "-wal", copy + "-wal");
                    if (sqlite3_open_v2(Z(copy), out var h, OPEN_READWRITE, IntPtr.Zero) != OK) { sqlite3_close(h); return null; }
                    try
                    {
                        if (sqlite3_prepare_v2(h, Z($"SELECT * FROM \"{table}\""), -1, out var st, IntPtr.Zero) != OK) return null;
                        try
                        {
                            var rows = new List<object>();
                            while (sqlite3_step(st) == ROW && rows.Count < 500)
                            {
                                var r = new Dictionary<string, object>();
                                for (int i = 0; i < sqlite3_column_count(st); i++)
                                {
                                    var name = Utf8(sqlite3_column_name(st, i), -1);
                                    switch (sqlite3_column_type(st, i))
                                    {
                                        case INTEGER:  // FlClash 的 id 是 64 位雪花 ID，超过 JS 能精确表示的范围就按文本交出
                                            var v = sqlite3_column_int64(st, i);
                                            r[name] = Math.Abs(v) > 1L << 53 ? (object)v.ToString() : v;
                                            break;
                                        case FLOAT: r[name] = sqlite3_column_double(st, i); break;
                                        case TEXT:
                                            var p = sqlite3_column_text(st, i);
                                            r[name] = Utf8(p, sqlite3_column_bytes(st, i));
                                            break;
                                    }
                                }
                                rows.Add(r);
                            }
                            return rows;
                        }
                        finally { sqlite3_finalize(st); }
                    }
                    finally { sqlite3_close(h); }
                }
                catch { return null; }  // 没有 winsqlite3.dll（Windows 10 之前）、文件读不了
                finally
                {
                    if (tmp != null) try { Directory.Delete(tmp, true); } catch { }
                }
            }

            static void CopyShared(string src, string dst)
            {
                using var i = new FileStream(src, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                using var o = new FileStream(dst, FileMode.CreateNew, FileAccess.Write);
                i.CopyTo(o);
            }
        }
    }
}
