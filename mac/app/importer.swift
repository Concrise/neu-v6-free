// 从其他客户端导入：以当前用户身份只读其他客户端的配置，原样交给面板解析（lib/import.js）。
// 只在面板里点「检测」时读；不修改、不移动它们的任何文件，也不交给以 root 运行的助手。
import Foundation
import SQLite3

enum Importer {
    static let maxFile = 10 << 20  // 单个配置文件
    static let maxTotal = 40 << 20  // 一个客户端全部文件
    static let maxDB = 64 << 20

    final class Budget { var left = Importer.maxTotal }

    /// { clients: [{ id, name, index?, files?, rows?, current?, warning?, error? }] }
    static func scan(home: URL = FileManager.default.homeDirectoryForCurrentUser) -> [String: Any] {
        let support = home.appendingPathComponent("Library/Application Support")
        var clients: [[String: Any]] = []
        if let c = clashVerge(support.appendingPathComponent("io.github.clash-verge-rev.clash-verge-rev")) { clients.append(c) }
        if let c = flClash(support.appendingPathComponent("com.follow.clash")) { clients.append(c) }
        return ["clients": clients]
    }

    static func regularSize(_ url: URL) -> Int? {
        guard let a = try? FileManager.default.attributesOfItem(atPath: url.path),
            a[.type] as? FileAttributeType == .typeRegular, let size = a[.size] as? Int
        else { return nil }
        return size
    }

    static func read(_ url: URL, _ b: Budget) -> String? {
        guard let size = regularSize(url), size <= maxFile, size <= b.left, let d = try? Data(contentsOf: url) else { return nil }
        b.left -= d.count
        return String(data: d, encoding: .utf8)
    }

    /// profiles 目录里的配置文件：只认简单文件名，不跟随子目录
    static func profileFiles(_ dir: URL, _ b: Budget) -> [String: String] {
        var out: [String: String] = [:]
        guard isDirectory(dir) else { return out }
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        for n in names.sorted() where n.range(of: #"^[A-Za-z0-9_.-]+\.ya?ml$"#, options: .regularExpression) != nil {
            if let t = read(dir.appendingPathComponent(n), b) { out[n] = t }
        }
        return out
    }

    static func isDirectory(_ dir: URL) -> Bool {
        (try? FileManager.default.attributesOfItem(atPath: dir.path)[.type] as? FileAttributeType) == .typeDirectory
    }

    static func clashVerge(_ dir: URL) -> [String: Any]? {
        guard isDirectory(dir) else { return nil }
        let index = dir.appendingPathComponent("profiles.yaml")
        guard FileManager.default.fileExists(atPath: index.path) else { return nil }
        var c: [String: Any] = ["id": "cvr", "name": "Clash Verge Rev"]
        let b = Budget()
        guard let text = read(index, b) else { c["error"] = "读取 profiles.yaml 失败"; return c }
        c["index"] = text
        c["files"] = profileFiles(dir.appendingPathComponent("profiles"), b)
        return c
    }

    /// FlClash 0.8.92 起订阅列表在 database.sqlite；更早的版本只有 profiles/*.yaml（按节点快照导入）
    static func flClash(_ dir: URL) -> [String: Any]? {
        guard isDirectory(dir) else { return nil }
        let fm = FileManager.default
        let profiles = dir.appendingPathComponent("profiles"), db = dir.appendingPathComponent("database.sqlite")
        guard fm.fileExists(atPath: profiles.path) || fm.fileExists(atPath: db.path) else { return nil }
        var c: [String: Any] = ["id": "flclash", "name": "FlClash", "files": profileFiles(profiles, Budget())]
        if fm.fileExists(atPath: db.path) {
            if let rows = sqliteRows(db, table: "profiles") { c["rows"] = rows } else { c["warning"] = "读取订阅列表失败，仅导入节点" }
        }
        // 当前使用的配置：shared_preferences 存在 App 的偏好设置里（读不到只是少一个「当前」标记）。
        // 偏好设置按用户存，只在扫的是本人目录时读（测试用的假目录不碰真实设置）
        if dir.path.hasPrefix(NSHomeDirectory() + "/"),
            let s = CFPreferencesCopyAppValue("flutter.config" as CFString, "com.follow.clash" as CFString) as? String,
            let o = try? JSONSerialization.jsonObject(with: Data(s.utf8)) as? [String: Any], let id = o["currentProfileId"]
        {
            c["current"] = "\(id)"
        }
        return c
    }

    /// 复制数据库（连同 WAL）到临时目录再读：不在原文件上加锁，也不会触发对方的写入。读完删掉
    static func sqliteRows(_ db: URL, table: String) -> [[String: Any]]? {
        guard let size = regularSize(db), size <= maxDB else { return nil }
        let fm = FileManager.default
        let tmp = fm.temporaryDirectory.appendingPathComponent("neu-import-" + UUID().uuidString)
        defer { try? fm.removeItem(at: tmp) }
        do {
            try fm.createDirectory(at: tmp, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            let copy = tmp.appendingPathComponent("db.sqlite")
            try fm.copyItem(at: db, to: copy)
            let wal = URL(fileURLWithPath: db.path + "-wal")
            if let s = regularSize(wal), s <= maxDB { try fm.copyItem(at: wal, to: URL(fileURLWithPath: copy.path + "-wal")) }
            var h: OpaquePointer?
            guard sqlite3_open_v2(copy.path, &h, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK else { sqlite3_close(h); return nil }
            defer { sqlite3_close(h) }
            var st: OpaquePointer?
            guard sqlite3_prepare_v2(h, "SELECT * FROM \"\(table)\"", -1, &st, nil) == SQLITE_OK else { return nil }
            defer { sqlite3_finalize(st) }
            var rows: [[String: Any]] = []
            while sqlite3_step(st) == SQLITE_ROW && rows.count < 500 {
                var r: [String: Any] = [:]
                for i in 0..<sqlite3_column_count(st) {
                    let name = String(cString: sqlite3_column_name(st, i))
                    switch sqlite3_column_type(st, i) {
                    case SQLITE_INTEGER:  // FlClash 的 id 是 64 位雪花 ID，超过 JS 能精确表示的范围就按文本交出
                        let v = sqlite3_column_int64(st, i)
                        r[name] = v.magnitude > 1 << 53 ? String(v) as Any : v as Any
                    case SQLITE_FLOAT: r[name] = sqlite3_column_double(st, i)
                    case SQLITE_TEXT: r[name] = String(cString: sqlite3_column_text(st, i))
                    default: break
                    }
                }
                rows.append(r)
            }
            return rows
        } catch { return nil }
    }
}
