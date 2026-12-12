// Tokentrail — native macOS menu-bar widget (prototype).
//
// A thin SwiftUI client over the local dashboard daemon. Polls
// `GET /api/today` on this user's 127.0.0.1 port every 60s and renders the same
// numbers + stacked-area trend the SwiftBar plugin does — but natively,
// with Swift Charts, in one persistent ~20 MB process instead of
// spawning an 85 MB Node process every minute.
//
// Two entry paths (see `Main.main`):
//   (default)       run as a MenuBarExtra agent
//   --render-png P  fetch once, render the panel to PNG at path P, exit
//                   (headless verification via ImageRenderer)

import SwiftUI
import Charts
import AppKit
import UserNotifications

// MARK: - Wire model (matches /api/today exactly)

struct TodayResponse: Decodable {
    let todayUsd: Double
    let topProjects: [Project]
    let anomalyCount: Int
    let topAnomaly: Anomaly?
    let lastEventAt: String?
    let menubar: Menubar
    let sourcesToday: SourcesResponse?
    let sources30d: SourcesResponse?
    let budget: Budget?
    // Nil when this Mac has no Claude subscription login, or the daemon
    // predates limits.
    let limits: ClaudeLimits?
    // Live sessions and their prompt-cache countdowns. Nil from a daemon
    // that predates "Running now".
    let running: [RunningSession]?
    // Findings to notify about, already filtered by settings. Nil from an
    // older daemon.
    let findingAlerts: [FindingAlert]?
}

// "Running now" (src/dashboard/data/running.ts). The cache's expiry is
// inferred from the ledger unless Claude Code's statusline reported it
// (basis "reported"); all figures are estimates.
struct RunningSession: Decodable, Identifiable {
    let sessionId: String
    let title: String?
    let href: String
    let feature: RunningFeature?
    let usd: Double
    let lastHourUsd: Double
    let cache: RunningCache
    var id: String { sessionId }
}

struct RunningFeature: Decodable {
    let name: String
    let href: String
}

struct RunningCache: Decodable {
    let ttl: String
    let expiresAt: String
    let warm: Bool
    let rebuildUsd: Double?
    let basis: String
    let from: String
}

// Claude subscription usage windows (src/services/claude-limits.ts). When
// `stale`, the latest refresh failed and the numbers are from fetchedAt.
struct ClaudeLimits: Decodable {
    let plan: String?
    let session: LimitWindow?   // nil on Ultra, which has no 5-hour window
    let weekly: LimitWindow?
    let models: [LimitWindow]
    // Both nil from daemons before they were read, or when the response
    // doesn't carry them.
    let credits: UsageCredits?
    let breakdown: [ProductShare]?
    // Conditions that hold now (src/services/limit-alerts.ts), already
    // filtered by the user's alert settings. Notified once per id.
    let alerts: [LimitAlert]?
    let fetchedAt: String?
    let stale: Bool
    let note: String?
    // Where the weekly window is heading (src/services/limit-forecast.ts).
    // Nil before 0.22.0 and early in a window.
    let forecast: WeeklyForecast?
}

struct LimitAlert: Decodable {
    let id: String
    let title: String
    let body: String
}

// Usage credits: dollars spent past the limits this month, against a cap.
struct UsageCredits: Decodable {
    let enabled: Bool
    let usedUsd: Double
    let limitUsd: Double?
}

// A product's share of this week's usage (Claude Code, Chats, Cowork).
struct ProductShare: Decodable {
    let key: String
    let label: String
    let pct: Double
}

struct WeeklyForecast: Decodable {
    let resetsAt: String
    let pct: Double
    let week: PaceProjection?    // the pace since the window opened
    let recent: PaceProjection?  // the pace over about the last day
}

struct PaceProjection: Decodable {
    let pctPerDay: Double
    let projectedPct: Double
    let runsOutAt: String?
}

enum LimitsExtraLine {
    // "This week: Claude Code 90% · Chats 8% · Cowork 2%". Products with no
    // share are left out; a lone product says nothing worth a line.
    static func shares(_ b: [ProductShare]?) -> String? {
        guard let b else { return nil }
        let shown = b.filter { $0.pct >= 0.5 }.sorted { $0.pct > $1.pct }
        guard shown.count > 1 else { return nil }
        return "This week: " + shown.map { "\($0.label) \(Fmt.pct($0.pct))" }.joined(separator: " · ")
    }

    // Shown when credits are on or have been spent this month.
    static func credits(_ c: UsageCredits?) -> String? {
        guard let c, c.enabled || c.usedUsd > 0 else { return nil }
        let spent = c.limitUsd.map { "\(Fmt.usd(c.usedUsd)) of \(Fmt.usd($0))" } ?? Fmt.usd(c.usedUsd)
        return "Usage credits: \(spent) this month" + (c.enabled ? "" : " (off)")
    }
}

enum ForecastLine {
    // One line under the rings. A run-out at either pace is the warning; the
    // last day's pace first, since it notices a busy stretch sooner.
    static func text(_ f: WeeklyForecast?) -> (text: String, warn: Bool)? {
        guard let f, f.pct < 100 else { return nil }
        if let at = f.recent?.runsOutAt, let t = Fmt.weekdayTime(at) {
            return ("Weekly: runs out \(t) at the last day's pace", true)
        }
        if let at = f.week?.runsOutAt, let t = Fmt.weekdayTime(at) {
            return ("Weekly: runs out \(t) at this week's pace", true)
        }
        if let w = f.week {
            return ("Weekly: on pace for about \(Int(w.projectedPct.rounded()))% at reset", false)
        }
        return nil
    }
}

struct LimitWindow: Decodable {
    let label: String
    let pct: Double
    let resetsAt: String?
    let severity: String?
}

struct Budget: Decodable {
    let budgetUsd: Double
    let cycleStart: String
    let cycleEnd: String
    let spentUsd: Double
    let projectedUsd: Double
    let pctUsed: Double
    let projectedPct: Double
    let daysElapsed: Int
    let daysInCycle: Int
    let projectionReliable: Bool
    let state: String   // "ok" | "warn" | "over"
    let sources: [SourceBudget]?
}

struct SourceBudget: Decodable, Identifiable {
    let key: String
    let label: String
    let budgetUsd: Double
    let spentUsd: Double
    let projectedUsd: Double
    let pctUsed: Double
    let projectedPct: Double
    let projectionReliable: Bool
    let state: String
    var id: String { key }
}

struct SourceCost: Decodable, Identifiable {
    let key: String
    let label: String
    let usd: Double
    let extra: Extra?
    struct Extra: Decodable { let aiLines: Int? }
    var id: String { key }
}
struct SourcesResponse: Decodable {
    let days: Int
    let totalUsd: Double
    let sources: [SourceCost]
}

struct Project: Decodable, Identifiable {
    let key: String
    let name: String
    let usd: Double
    let href: String
    let features: [Feature]
    var id: String { key }
}

struct Feature: Decodable, Identifiable {
    let key: String
    let name: String
    let usd: Double
    let href: String
    var id: String { key }
}

struct Anomaly: Decodable {
    let amount: Double
    let date: String
    let reason: String
    // "medium" or "high". Nil from an older daemon.
    let severity: String?
}

// One change in a finding's life (src/services/finding-alerts.ts): new,
// grown more severe, or back. Notified once per id. The copy names the
// kind and severity only, never a figure or a project.
struct FindingAlert: Decodable {
    let id: String
    let severity: String
    let title: String
    let body: String
}

struct Menubar: Decodable {
    let sparkline: [Double]
    let last7Usd: Double
    let last30Usd: Double
    // Infinity is serialized as null on the wire (JSON has no Infinity),
    // so this is optional: nil == "first day" (yesterday was $0).
    let deltaVsYesterday: Double?
    let yesterdayUsd: Double
    let trend: Trend
}

struct Trend: Decodable {
    let days: [TrendDay]
    let projects: [TrendProject]
    let others: [TrendOther]?
}

struct TrendDay: Decodable {
    let date: String
    let bands: [String: Double]
}

struct TrendProject: Decodable {
    let key: String
    let name: String
    let color: String
    let stackPosition: Int
}

struct TrendOther: Decodable {
    let key: String
    let name: String
    let totalUsd: Double
    let color: String
}

// MARK: - Trail health

// status.json (src/lib/status-file.ts): what trail health says now, written
// by the daemon beside settings.json. Read from disk each poll, so the panel
// says what the statusline and `tokentrail doctor` say. A file the daemon
// hasn't touched in a quarter hour is ignored, as they ignore it.
struct TrailIssue: Decodable, Identifiable {
    let id: String
    let level: String   // "bad": the figures are stale. "warn": needs a look.
    let label: String
    let detail: String
    let fix: String?
}

struct TrailStatus: Decodable {
    let schema: String
    let writtenAt: String
    /// The daemon's version, for the handshake below; null when it couldn't tell.
    let version: String?
    let state: String
    let label: String
    let issues: [TrailIssue]
}

enum StatusFile {
    static let schema = "tokentrail.status.v1"
    // Must match STATUS_STALE_MS in src/lib/status-file.ts.
    static let staleAfter: TimeInterval = 15 * 60

    // settingsDir() in src/lib/settings.ts: TOKENTRAIL_SETTINGS_DIR, else
    // Application Support.
    static var url: URL {
        if let dir = ProcessInfo.processInfo.environment["TOKENTRAIL_SETTINGS_DIR"],
           !dir.trimmingCharacters(in: .whitespaces).isEmpty {
            return URL(fileURLWithPath: dir).appendingPathComponent("status.json")
        }
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Tokentrail/status.json")
    }

    /// The status to show: nil when it doesn't decode, is another schema, or is stale.
    static func decode(_ data: Data, now: Date) -> TrailStatus? {
        guard let s = try? JSONDecoder().decode(TrailStatus.self, from: data),
              s.schema == schema,
              let at = Fmt.isoDate(s.writtenAt),
              now.timeIntervalSince(at) <= staleAfter else { return nil }
        return s
    }

    static func read(now: Date = Date()) -> TrailStatus? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return decode(data, now: now)
    }

    /// This app's own version, from its Info.plist.
    static var appVersion: String? {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
    }

    /// The handshake: an issue when this app and the daemon that wrote the
    /// status are different versions. After an upgrade the daemon replaces
    /// and reopens the app within a minute, so one that stays means the swap
    /// didn't happen, or this app was never reopened.
    static func versionIssue(app: String?, daemon: String?) -> TrailIssue? {
        guard let app, let daemon, !app.isEmpty, !daemon.isEmpty, app != daemon else { return nil }
        let older = app.compare(daemon, options: .numeric) == .orderedAscending
        return TrailIssue(
            id: "app-version",
            level: "warn",
            label: "App and daemon differ",
            detail: "This app is \(app); the daemon is \(daemon).",
            fix: older
                ? "Quit Tokentrail from this menu and open it again from ~/Applications. If it stays, run `tokentrail init`."
                : "The daemon restarts onto a new install within a minute. If it stays, run `tokentrail doctor`."
        )
    }

    /// What the panel lists: the daemon's issues, then the handshake's.
    static func panelIssues(_ s: TrailStatus, app: String?) -> [TrailIssue] {
        s.issues + [versionIssue(app: app, daemon: s.version)].compactMap { $0 }
    }

    /// The panel's colours for a level: the budget's warn and over tints.
    static func tint(_ level: String) -> Color {
        Color(hex: level == "bad" ? "#b5533f" : "#b88a3a")
    }
}

// MARK: - Networking

enum ApiError: Error {
    /// The port answered, but the daemon belongs to another macOS user.
    case foreignDaemon
}

enum Api {
    // Loopback is shared by every macOS user, so each user's daemon gets its
    // own port. Must match defaultDashboardPort() in src/lib/daemon-identity.ts.
    static let port: Int = {
        if let raw = ProcessInfo.processInfo.environment["TOKENTRAIL_PORT"],
           let n = Int(raw), n > 0, n < 65536 { return n }
        let uid = Int(getuid())
        return uid < 501 ? 4920 : 4920 + ((uid - 501) % 1000)
    }()
    static let base = ProcessInfo.processInfo.environment["TT_DASHBOARD_URL"]
        ?? "http://127.0.0.1:\(port)"
    static var todayURL: URL { URL(string: "\(base)/api/today")! }

    // Per-user secret the daemon writes (0600) on first start. Read fresh each
    // time: the daemon may create it after this app launched.
    static var token: String? {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Tokentrail/daemon-token")
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else { return nil }
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    // Dashboard links carry a one-time ?tt= token; the daemon swaps it for a
    // cookie so edits made in the browser are accepted as this user's.
    static func link(_ url: URL) -> URL {
        guard let t = token, url.absoluteString.hasPrefix(base),
              var c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        c.queryItems = (c.queryItems ?? []) + [URLQueryItem(name: "tt", value: t)]
        return c.url ?? url
    }

    static func link(_ path: String) -> URL {
        link(URL(string: base + path)!)
    }

    // The dashboard's per-project page. The key holds ":" and "/"
    // (e.g. "repo:loschenbd/tokentrail"), which must be percent-encoded —
    // the route 404s on the raw key.
    static func projectURL(_ key: String) -> URL {
        let allowed = CharacterSet(charactersIn: "-._~").union(.alphanumerics)
        let enc = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
        return link(URL(string: "\(base)/project/\(enc)") ?? URL(string: base)!)
    }

    static func fetch() async throws -> TodayResponse {
        var req = URLRequest(url: todayURL)
        req.timeoutInterval = 2
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        // Never show another user's spend. A daemon too old to send the
        // header is let through (upgrade window).
        if let owner = http.value(forHTTPHeaderField: "X-Tokentrail-Uid"),
           owner != String(getuid()) {
            throw ApiError.foreignDaemon
        }
        return try JSONDecoder().decode(TodayResponse.self, from: data)
    }

    // Blocking fetch for the headless --render-png path.
    static func fetchSync() -> TodayResponse? {
        let sem = DispatchSemaphore(value: 0)
        var out: TodayResponse?
        var req = URLRequest(url: todayURL)
        req.timeoutInterval = 3
        URLSession.shared.dataTask(with: req) { data, _, _ in
            if let data, let decoded = try? JSONDecoder().decode(TodayResponse.self, from: data) {
                out = decoded
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 4)
        return out
    }
}

// Limit alerts not yet notified. Pure, like newlyCrossed below.
func newLimitAlerts(seen: [String], alerts: [LimitAlert]) -> [LimitAlert] {
    let s = Set(seen)
    var out: [LimitAlert] = []
    for a in alerts where !s.contains(a.id) && !out.contains(where: { $0.id == a.id }) { out.append(a) }
    return out
}

// A findings notification: one change, or several folded into one.
struct FindingNote: Equatable {
    let title: String
    let body: String
    // High severity breaks through as a banner; medium arrives quietly.
    let high: Bool
}

let findingNoteGap: TimeInterval = 3600

// Which findings notification to send now, if any. Pure, like the others.
//   - seen nil: the first run. Take what is there as seen, send nothing:
//     a fresh install shouldn't open with old news.
//   - Each id once. A change that arrives within an hour of the last
//     notification waits (not marked seen) and goes out with whatever else
//     arrived, once the hour is up. One that settles meanwhile never does.
func findingNote(seen: [String]?, alerts: [FindingAlert], lastSent: Date?, now: Date)
    -> (note: FindingNote?, seen: [String], lastSent: Date?) {
    guard let seen else { return (nil, Array(alerts.map(\.id).suffix(200)), lastSent) }
    let s = Set(seen)
    var fresh: [FindingAlert] = []
    for a in alerts where !s.contains(a.id) && !fresh.contains(where: { $0.id == a.id }) { fresh.append(a) }
    if fresh.isEmpty { return (nil, seen, lastSent) }
    if let lastSent, now.timeIntervalSince(lastSent) < findingNoteGap { return (nil, seen, lastSent) }
    let high = fresh.contains { $0.severity == "high" }
    let note = fresh.count == 1
        ? FindingNote(title: fresh[0].title, body: fresh[0].body, high: high)
        : FindingNote(title: "\(fresh.count) findings",
                      body: "\(fresh.count) findings are new or changed. The menu has the details.",
                      high: high)
    return (note, Array((seen + fresh.map(\.id)).suffix(200)), now)
}

// Pure threshold-crossing decision. For each budget (global + sources), fire a
// notification the FIRST time cycle-to-date pctUsed crosses 80 or 100 within a
// cycle. Markers are keyed "<cycleStart>:<key>:<threshold>" so they auto-expire
// when the cycle rolls (a new cycleStart yields fresh keys). Uses actual spend
// (pctUsed), never the noisy projection. Testable without UNUserNotification.
func newlyCrossed(
    prevMarkers: Set<String>,
    statuses: [(key: String, pctUsed: Double, cycleStart: String)]
) -> (fired: [(key: String, threshold: Int)], next: Set<String>) {
    var next = prevMarkers
    var fired: [(key: String, threshold: Int)] = []
    for s in statuses {
        for threshold in [80, 100] {
            let marker = "\(s.cycleStart):\(s.key):\(threshold)"
            if s.pctUsed >= Double(threshold) && !next.contains(marker) {
                next.insert(marker)
                fired.append((key: s.key, threshold: threshold))
            }
        }
    }
    return (fired, next)
}

// MARK: - Store

// How often the app asks the daemon for today's figures: once a minute while
// someone could be looking, every five minutes while the screens are asleep
// or locked or another user's session is in front. Alerts still arrive then,
// up to five minutes late. Waking, unlocking or opening the panel fetches at
// once unless the figures are fresh.
enum Poll {
    static let seenEvery: TimeInterval = 60
    static let unseenEvery: TimeInterval = 300
    /// The panel fetches on opening unless the last fetch is this recent.
    static let freshFor: TimeInterval = 15

    static func every(seen: Bool) -> TimeInterval { seen ? seenEvery : unseenEvery }

    static func seen(screensAsleep: Bool, locked: Bool, sessionActive: Bool) -> Bool {
        !screensAsleep && !locked && sessionActive
    }

    /// Fetch now? Not when the last fetch began within `freshFor`.
    static func due(lastFetch: Date?, now: Date, freshFor: TimeInterval = freshFor) -> Bool {
        guard let last = lastFetch else { return true }
        return now.timeIntervalSince(last) >= freshFor
    }

    /// Whether this session's screen is locked right now.
    static func screenLocked() -> Bool {
        let d = CGSessionCopyCurrentDictionary() as? [String: Any]
        return d?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }
}

// Every notification and permission request goes through here. With
// TT_NOTIFICATIONS=off (the copy `tokentrail footprint --app` runs) the app
// decides what it would say as usual, but asks for nothing and posts nothing.
enum Notify {
    static func off(_ env: [String: String]) -> Bool { env["TT_NOTIFICATIONS"] == "off" }
    static let isOff = off(ProcessInfo.processInfo.environment)

    static func requestAuthorization() {
        guard !isOff else { return }
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    static func post(_ req: UNNotificationRequest) {
        guard !isOff else { return }
        UNUserNotificationCenter.current().add(req)
    }
}

@MainActor
final class Store: ObservableObject {
    @Published var today: TodayResponse?
    @Published var error: String?
    @Published var trail: TrailStatus?
    private var timer: Timer?
    /// Every poll timer made, the stopped ones included: the self-test
    /// checks only one is ever running.
    private(set) var timers: [Timer] = []
    /// The running timer's interval; nil before start().
    private(set) var pollEvery: TimeInterval?
    /// When the last fetch began. The self-test sets it to age a fetch.
    var lastFetchAt: Date?
    private var fetching = false
    private var screensAsleep = false
    private var locked = false
    private var sessionActive = true
    private var watchers: [(NotificationCenter, NSObjectProtocol)] = []
    private let fetch: () async throws -> TodayResponse
    private let readTrail: () -> TrailStatus?
    private let watch: Bool
    private var budgetMarkers: Set<String> =
        Set(UserDefaults.standard.stringArray(forKey: "budgetMarkers") ?? [])
    // Ids of limit alerts already notified, newest last. An id names one
    // window, so each alert fires once per window.
    private var limitAlertsSeen: [String] =
        UserDefaults.standard.stringArray(forKey: "limitAlertsSeen") ?? []
    // Ids of finding changes already notified (nil until the first look),
    // and when the last findings notification went out.
    private var findingAlertsSeen: [String]? =
        UserDefaults.standard.stringArray(forKey: "findingAlertsSeen")
    private var findingNoteSentAt: Date? =
        UserDefaults.standard.object(forKey: "findingNoteSentAt") as? Date
    private var didRequestAuth = false

    init(preloaded: TodayResponse? = nil, trail: TrailStatus? = nil,
         fetch: @escaping () async throws -> TodayResponse = { try await Api.fetch() },
         readTrail: @escaping () -> TrailStatus? = { StatusFile.read() },
         watch: Bool = true) {
        self.today = preloaded
        self.trail = trail
        self.fetch = fetch
        self.readTrail = readTrail
        self.watch = watch
    }

    /// Starts the poll, once for the app's life. The menu-bar label calls
    /// this at launch, and the panel each time it opens: a timer per call
    /// once had a long-running app polling many times a minute.
    func start() {
        guard timer == nil else { return }
        if watch {
            locked = Poll.screenLocked()
            watchSessions()
        }
        schedule(every: Poll.every(seen: isSeen))
        Task { await refresh() }
    }

    /// How many times the panel has opened: the footprint drill reports it.
    private(set) var panelOpenings = 0

    /// Whether the panel is showing. Its one-second clock runs only then: a
    /// TimelineView in a closed MenuBarExtra panel keeps ticking (and redoing
    /// the panel's layout) at its full rate.
    @Published private(set) var panelOpen = false

    /// The panel closed: its clock stops.
    func panelClosed() {
        panelOpen = false
    }

    /// The panel opened: current figures, unless the last fetch was moments ago.
    func panelOpened() {
        panelOpenings += 1
        panelOpen = true
        guard timer != nil else { return start() }
        if Poll.due(lastFetch: lastFetchAt, now: Date()) { Task { await refresh() } }
    }

    private var isSeen: Bool {
        Poll.seen(screensAsleep: screensAsleep, locked: locked, sessionActive: sessionActive)
    }

    /// Back to once a minute (fetching now if a minute has passed), or down
    /// to every five, as the screens and the session change.
    func seenChanged() {
        guard timer != nil else { return }
        let every = Poll.every(seen: isSeen)
        if every != pollEvery { schedule(every: every) }
        if isSeen, Poll.due(lastFetch: lastFetchAt, now: Date(), freshFor: Poll.seenEvery) {
            Task { await refresh() }
        }
    }

    /// For the self-test: as if the screens slept or woke.
    func setScreensAsleep(_ asleep: Bool) {
        screensAsleep = asleep
        seenChanged()
    }

    private func schedule(every: TimeInterval) {
        timer?.invalidate()
        pollEvery = every
        let t = Timer(timeInterval: every, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.refresh() }
        }
        // Lets macOS fold the wake-up in with others nearby.
        t.tolerance = every / 10
        RunLoop.main.add(t, forMode: .common)
        timer = t
        timers.append(t)
    }

    private func watchSessions() {
        let ws = NSWorkspace.shared.notificationCenter
        let dist = DistributedNotificationCenter.default()
        func on(_ center: NotificationCenter, _ name: Notification.Name, _ f: @escaping @MainActor (Store) -> Void) {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    f(self)
                    self.seenChanged()
                }
            }
            watchers.append((center, token))
        }
        on(ws, NSWorkspace.screensDidSleepNotification) { $0.screensAsleep = true }
        on(ws, NSWorkspace.screensDidWakeNotification) { $0.screensAsleep = false }
        on(ws, NSWorkspace.sessionDidResignActiveNotification) { $0.sessionActive = false }
        on(ws, NSWorkspace.sessionDidBecomeActiveNotification) { $0.sessionActive = true }
        on(dist, Notification.Name("com.apple.screenIsLocked")) { $0.locked = true }
        on(dist, Notification.Name("com.apple.screenIsUnlocked")) { $0.locked = false }
    }

    func refresh() async {
        // One fetch at a time: a slow daemon must not stack them up.
        guard !fetching else { return }
        fetching = true
        defer { fetching = false }
        lastFetchAt = Date()
        trail = readTrail()
        do {
            let t = try await fetch()
            today = t
            error = nil
            maybeNotify(t)
        } catch ApiError.foreignDaemon {
            today = nil
            self.error = "port \(Api.port) belongs to another Mac user's Tokentrail"
        } catch {
            self.error = "dashboard not running"
        }
    }

    // Fires a threshold notification the first time cycle-to-date spend
    // crosses 80% or 100% of a budget (global or a per-source one), once per
    // threshold per cycle. Markers persist across launches via UserDefaults.
    private func maybeNotify(_ t: TodayResponse) {
        notifyLimitAlerts(t.limits?.alerts ?? [])
        if let alerts = t.findingAlerts { notifyFindings(alerts) }
        guard let b = t.budget else { return }
        requestAuthOnce()
        var statuses: [(key: String, pctUsed: Double, cycleStart: String)] = []
        if b.budgetUsd > 0 { statuses.append(("global", b.pctUsed, b.cycleStart)) }
        for s in (b.sources ?? []) { statuses.append((s.key, s.pctUsed, b.cycleStart)) }
        let (fired, next) = newlyCrossed(prevMarkers: budgetMarkers, statuses: statuses)
        if next != budgetMarkers {
            budgetMarkers = next
            UserDefaults.standard.set(Array(next), forKey: "budgetMarkers")
        }
        for f in fired {
            let name = f.key == "global" ? "Budget" : label(for: f.key, in: b)
            let content = UNMutableNotificationContent()
            content.title = f.threshold >= 100 ? "\(name): over budget" : "\(name): trending over"
            content.body = f.threshold >= 100
                ? "Cycle-to-date spend has passed 100% of the cap."
                : "Cycle-to-date spend has passed 80% of the cap."
            let req = UNNotificationRequest(identifier: "tt-\(f.key)-\(f.threshold)-\(b.cycleStart)",
                content: content, trigger: nil)
            Notify.post(req)
        }
    }

    private func requestAuthOnce() {
        if !didRequestAuth {
            didRequestAuth = true
            Notify.requestAuthorization()
        }
    }

    private func notifyLimitAlerts(_ alerts: [LimitAlert]) {
        let fresh = newLimitAlerts(seen: limitAlertsSeen, alerts: alerts)
        guard !fresh.isEmpty else { return }
        requestAuthOnce()
        limitAlertsSeen = Array((limitAlertsSeen + fresh.map(\.id)).suffix(200))
        UserDefaults.standard.set(limitAlertsSeen, forKey: "limitAlertsSeen")
        for a in fresh {
            let content = UNMutableNotificationContent()
            content.title = a.title
            content.body = a.body
            Notify.post(UNNotificationRequest(identifier: "tt-limit-\(a.id)", content: content, trigger: nil))
        }
    }

    // Findings, at most one notification an hour (findingNote above).
    private func notifyFindings(_ alerts: [FindingAlert]) {
        let (note, seen, sentAt) = findingNote(seen: findingAlertsSeen, alerts: alerts,
                                               lastSent: findingNoteSentAt, now: Date())
        if seen != findingAlertsSeen {
            findingAlertsSeen = seen
            UserDefaults.standard.set(seen, forKey: "findingAlertsSeen")
        }
        guard let note else { return }
        findingNoteSentAt = sentAt
        UserDefaults.standard.set(sentAt, forKey: "findingNoteSentAt")
        requestAuthOnce()
        let content = UNMutableNotificationContent()
        content.title = note.title
        content.body = note.body
        // Honest urgency: high shows as usual; medium goes quietly to
        // Notification Center. Silent either way, like the limit alerts.
        content.interruptionLevel = note.high ? .active : .passive
        Notify.post(UNNotificationRequest(identifier: "tt-finding-\(seen.last ?? "")", content: content, trigger: nil))
    }

    private func label(for key: String, in b: Budget) -> String {
        (b.sources ?? []).first { $0.key == key }?.label ?? key
    }

    // Menu-bar title: "~$89.22". Tilde carries "estimated".
    var menuTitle: String {
        guard let t = today else { return "$—" }
        return "~" + Fmt.usd(t.todayUsd)
    }

    // A session wrote events in the last 5 minutes → live dot.
    var isLive: Bool {
        guard let iso = today?.lastEventAt,
              let d = Fmt.isoDate(iso) else { return false }
        return Date().timeIntervalSince(d) < 5 * 60
    }

    // Hot day: today is an unusual burn — ≥2× the median non-zero prior day
    // in the sparkline window, past a $25 floor so a quiet morning doesn't
    // flag against a tiny median. Mirrors the SwiftBar plugin's isHotDay.
    var isHot: Bool {
        guard let t = today, t.todayUsd >= 25 else { return false }
        let prior = t.menubar.sparkline.dropLast().filter { $0 > 0 }.sorted()
        guard prior.count >= 3 else { return false }
        let median = prior[prior.count / 2]
        return t.todayUsd >= 2 * median
    }

    // Twin bars ahead of the dollar figure: the 5-hour window on top, the
    // week below. Nil hides them (no Claude subscription login).
    var limitsGlyph: NSImage? {
        guard let l = today?.limits, l.session != nil || l.weekly != nil else { return nil }
        return LimitGlyph.image(session: l.session?.pct, weekly: l.weekly?.pct, hasSession: l.session != nil, stale: l.stale)
    }

    var limitsSummary: String? {
        guard let l = today?.limits else { return nil }
        let windows: [LimitWindow] = [l.session, l.weekly].compactMap { $0 }
        let parts = windows.map { "\($0.label) \(Fmt.pct($0.pct)) used" }
        return parts.isEmpty ? nil : "Claude limits: " + parts.joined(separator: ", ")
    }
}

// MARK: - Limits glyph

// Bar color by how much of a window is used: sage, then amber at 75%, clay
// at 90%. Shared by the menu-bar glyph and the panel's rings.
enum LimitTone {
    static func level(_ pct: Double) -> Int { pct >= 90 ? 2 : pct >= 75 ? 1 : 0 }
    static func color(_ pct: Double) -> Color {
        [Color(hex: "#5f6f5e"), Color(hex: "#b88a3a"), Color(hex: "#b5533f")][level(pct)]
    }
}

enum LimitGlyph {
    // Colored, so it can't be a template image; each color resolves against
    // the menu bar's own light or dark appearance when it's drawn.
    private static func dynamic(_ light: NSColor, _ dark: NSColor) -> NSColor {
        NSColor(name: nil) { $0.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light }
    }
    private static func hex(_ s: String) -> NSColor { NSColor(Color(hex: s)) }
    private static let fills = [
        dynamic(hex("#5f6f5e"), hex("#9aab97")),
        dynamic(hex("#9c7126"), hex("#d6a24e")),
        dynamic(hex("#a8462f"), hex("#e0765b")),
    ]
    private static let track = dynamic(NSColor(white: 0, alpha: 0.22), NSColor(white: 1, alpha: 0.25))

    static let width: CGFloat = 18

    // `hasSession` false (Ultra) draws the week as one bar instead of
    // leaving an empty track where the 5-hour window would be.
    static func image(session: Double?, weekly: Double?, hasSession: Bool = true, stale: Bool) -> NSImage {
        let img = NSImage(size: NSSize(width: width, height: 10), flipped: true) { _ in
            NSGraphicsContext.current?.cgContext.setAlpha(stale ? 0.45 : 1)
            if hasSession {
                bar(session, y: 0, height: 4)
                bar(weekly, y: 6, height: 3)
            } else {
                bar(weekly, y: 3, height: 4)
            }
            return true
        }
        img.isTemplate = false
        return img
    }

    private static func bar(_ pct: Double?, y: CGFloat, height: CGFloat) {
        let r = height / 2
        track.setFill()
        NSBezierPath(roundedRect: NSRect(x: 0, y: y, width: width, height: height), xRadius: r, yRadius: r).fill()
        guard let pct else { return }
        let w = max(height, width * min(1, max(0, pct / 100)))
        fills[LimitTone.level(pct)].setFill()
        NSBezierPath(roundedRect: NSRect(x: 0, y: y, width: w, height: height), xRadius: r, yRadius: r).fill()
    }
}

// MARK: - Formatting

enum Fmt {
    static func usd(_ n: Double) -> String {
        let f = NumberFormatter()
        f.numberStyle = .currency
        f.currencyCode = "USD"
        f.maximumFractionDigits = 2
        f.minimumFractionDigits = 2
        return f.string(from: NSNumber(value: n)) ?? "$\(n)"
    }
    static func usd0(_ n: Double) -> String {
        "$" + Int(n.rounded()).formatted()
    }
    static func pct(_ n: Double) -> String { "\(Int(n.rounded()))%" }
    // Seconds left as "4:05".
    static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded(.up)))
        return "\(s / 60):" + String(format: "%02d", s % 60)
    }
    // Time left until `iso`: "in 3h 39m", "in 12m".
    static func countdown(to iso: String?, now: Date = Date()) -> String? {
        guard let iso, let d = isoDate(iso) else { return nil }
        let m = max(0, Int(d.timeIntervalSince(now) / 60))
        if m < 1 { return "resetting" }
        return m < 60 ? "in \(m)m" : "in \(m / 60)h \(m % 60)m"
    }
    private static let weekdayTimeFmt: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "EEE h:mm a"
        f.timeZone = TimeZone.current
        return f
    }()
    // "Mon 2:00 AM" in local time. Rounded to the minute: Anthropic reports
    // the same reset as 08:59:59.7 one minute and 09:00:00.1 the next.
    static func weekdayTime(_ iso: String?) -> String? {
        guard let iso, let d = isoDate(iso) else { return nil }
        let rounded = Date(timeIntervalSinceReferenceDate: (d.timeIntervalSinceReferenceDate / 60).rounded() * 60)
        return weekdayTimeFmt.string(from: rounded)
    }
    static func delta(_ d: Double?) -> (text: String, up: Bool)? {
        guard let d else { return ("first day", true) }
        if d == 0 { return ("—", true) }
        let up = d > 0
        let abs = Swift.abs(d)
        if up && abs >= 300 { return ("▲ \(String(format: "%.1f", 1 + abs/100))x", true) }
        return ((up ? "▲ " : "▼ ") + "\(Int(abs))%", up)
    }
    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static func isoDate(_ s: String) -> Date? {
        iso.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }
    private static let day: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.timeZone = TimeZone.current
        return f
    }()
    static func dayDate(_ s: String) -> Date? { day.date(from: s) }
    private static let monthDayFmt: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "MMM d"
        f.timeZone = TimeZone.current
        return f
    }()
    // "2026-07-11" → "Jul 11" (falls back to the raw string if unparseable).
    static func monthDay(_ s: String) -> String {
        guard let d = dayDate(s) else { return s }
        return monthDayFmt.string(from: d)
    }
    // Strip the leading "`hash…` · " fragment and backticks from an anomaly
    // reason, leaving the human sentence ("$839 in one session.").
    static func anomalyReason(_ raw: String) -> String {
        let noTicks = raw.replacingOccurrences(of: "`", with: "")
        let parts = noTicks.components(separatedBy: " · ")
        if parts.count > 1, parts[0].contains("…") {
            return parts.dropFirst().joined(separator: " · ")
        }
        return noTicks
    }
}

extension Color {
    init(hex: String) {
        let h = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        var v: UInt64 = 0
        Scanner(string: h).scanHexInt64(&v)
        self = Color(
            red: Double((v >> 16) & 0xff) / 255,
            green: Double((v >> 8) & 0xff) / 255,
            blue: Double(v & 0xff) / 255
        )
    }
}

// A subtle rounded highlight on hover, marking a row as clickable. The
// negative horizontal padding lets the fill bleed slightly into the panel
// margin while keeping the row's text aligned with non-interactive rows.
struct HoverHighlight: ViewModifier {
    @State private var hovering = false
    func body(content: Content) -> some View {
        content
            .padding(.vertical, 4)
            .padding(.horizontal, 6)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(hovering ? Color.primary.opacity(0.08) : Color.clear)
            )
            .padding(.horizontal, -6)
            .contentShape(Rectangle())
            .onHover { hovering = $0 }
    }
}

extension View {
    func hoverHighlight() -> some View { modifier(HoverHighlight()) }
}

// MARK: - Chart

private struct StackPoint: Identifiable {
    let id = UUID()
    let date: Date
    let project: String
    let usd: Double
}

struct TrendChart: View {
    let trend: Trend
    // The focused project — shared with the breakdown list, so hovering a
    // row there dims the chart too. nil = nothing focused (all bands lit).
    @Binding var focused: String?
    // Cursor-local detail for the tooltip (which day + value). Only set while
    // the pointer is over the chart itself.
    @State private var hover: Hover?

    struct Hover: Equatable {
        let date: Date
        let project: String
        let usd: Double
    }

    // Chart-hover wins (it has a specific day); otherwise the list's focus.
    private var activeProject: String? { hover?.project ?? focused }

    // Projects ordered bottom→top by stackPosition; __other__ folded to gray.
    private var ordered: [TrendProject] {
        trend.projects.sorted { $0.stackPosition < $1.stackPosition }
    }
    private var domain: [String] { ordered.map(\.name) }
    private var range: [Color] {
        ordered.map { $0.key == "__other__" ? Color.gray.opacity(0.5) : Color(hex: $0.color) }
    }
    private var keyToName: [String: String] {
        Dictionary(uniqueKeysWithValues: ordered.map { ($0.key, $0.name) })
    }
    private var nameToColor: [String: Color] {
        Dictionary(uniqueKeysWithValues: ordered.map { p in
            (p.name, p.key == "__other__" ? Color.gray.opacity(0.5) : Color(hex: p.color))
        })
    }
    // Parsed (date, bands) per day — reused for the marks and hit-testing.
    private var byDay: [(date: Date, bands: [String: Double])] {
        trend.days.compactMap { d in
            guard let date = Fmt.dayDate(d.date) else { return nil }
            return (date, d.bands)
        }
    }
    private var points: [StackPoint] {
        var out: [StackPoint] = []
        for day in byDay {
            for p in ordered {
                out.append(StackPoint(date: day.date,
                                      project: keyToName[p.key] ?? p.key,
                                      usd: day.bands[p.key] ?? 0))
            }
        }
        return out
    }
    // The focused project's own daily values (independent of the stack), so
    // it can be redrawn from the zero baseline while hovered.
    private var focusedPoints: [StackPoint] {
        guard let active = activeProject,
              let proj = ordered.first(where: { $0.name == active }) else { return [] }
        return byDay.map {
            StackPoint(date: $0.date, project: active, usd: $0.bands[proj.key] ?? 0)
        }
    }

    var body: some View {
        Chart {
            // The stacked backdrop. Full color normally; dimmed to a faint
            // ghost when a project is focused so the overlay below reads clearly.
            ForEach(points) { pt in
                AreaMark(
                    x: .value("Date", pt.date),
                    y: .value("USD", pt.usd),
                    stacking: .standard
                )
                .foregroundStyle(by: .value("Project", pt.project))
                .interpolationMethod(.monotone)
                .opacity(activeProject == nil ? 1 : 0.12)
            }
            // The focused project, redrawn un-stacked from the zero baseline in
            // full color (+ a crisp top line) — so even small days stay visible
            // instead of becoming a sliver floating on the stack.
            if let active = activeProject {
                ForEach(focusedPoints) { pt in
                    AreaMark(
                        x: .value("Date", pt.date),
                        y: .value("USD", pt.usd),
                        stacking: .unstacked
                    )
                    .foregroundStyle((nameToColor[active] ?? .gray).opacity(0.85))
                    .interpolationMethod(.monotone)
                }
                ForEach(focusedPoints) { pt in
                    LineMark(x: .value("Date", pt.date), y: .value("USD", pt.usd))
                        .foregroundStyle(nameToColor[active] ?? .gray)
                        .interpolationMethod(.monotone)
                        .lineStyle(StrokeStyle(lineWidth: 1.5))
                }
            }
            if let h = hover {
                RuleMark(x: .value("Date", h.date))
                    .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .foregroundStyle(Color.secondary.opacity(0.5))
                    .annotation(position: .top, spacing: 2,
                                overflowResolution: .init(x: .fit(to: .chart), y: .disabled)) {
                        tooltip(h)
                    }
            }
        }
        .chartForegroundStyleScale(domain: domain, range: range)
        .chartLegend(.hidden)
        .chartXAxis {
            AxisMarks(values: .stride(by: .day, count: 7)) { _ in
                AxisGridLine().foregroundStyle(.quaternary)
                AxisValueLabel(format: .dateTime.month(.abbreviated).day(),
                               collisionResolution: .greedy)
                    .font(.system(size: 9))
            }
        }
        .chartYAxis {
            AxisMarks(position: .trailing) { value in
                AxisGridLine().foregroundStyle(.quaternary)
                AxisValueLabel {
                    if let d = value.as(Double.self) {
                        Text(Fmt.usd0(d)).font(.system(size: 9))
                    }
                }
            }
        }
        .frame(height: 96)
        .chartOverlay { proxy in
            GeometryReader { geo in
                Rectangle().fill(Color.clear).contentShape(Rectangle())
                    .onContinuousHover { phase in
                        switch phase {
                        case .active(let loc): updateHover(loc, proxy: proxy, geo: geo)
                        case .ended: hover = nil; focused = nil
                        }
                    }
            }
        }
    }

    private func tooltip(_ h: Hover) -> some View {
        HStack(spacing: 5) {
            Circle().fill(nameToColor[h.project] ?? .gray).frame(width: 7, height: 7)
            Text(h.project).font(.system(size: 11, weight: .medium))
            Text(Fmt.usd(h.usd)).font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.secondary)
            Text(Fmt.monthDay(dayString(h.date))).font(.system(size: 10))
                .foregroundStyle(.tertiary)
        }
        .padding(.horizontal, 7).padding(.vertical, 3)
        .background(RoundedRectangle(cornerRadius: 5).fill(.regularMaterial))
        .overlay(RoundedRectangle(cornerRadius: 5).stroke(Color.secondary.opacity(0.2)))
        .fixedSize()
    }

    // Map the cursor to the stacked band beneath it: convert x→nearest day,
    // y→a dollar level, then walk the day's bands bottom→top to find which
    // one's cumulative range contains that level.
    private func updateHover(_ loc: CGPoint, proxy: ChartProxy, geo: GeometryProxy) {
        guard let plotFrame = proxy.plotFrame else { return }
        let frame = geo[plotFrame]
        let x = loc.x - frame.origin.x
        let y = loc.y - frame.origin.y
        guard x >= 0, x <= frame.width, y >= 0, y <= frame.height,
              let rawDate: Date = proxy.value(atX: x),
              let usdAtY: Double = proxy.value(atY: y) else { hover = nil; focused = nil; return }
        guard let day = byDay.min(by: {
            abs($0.date.timeIntervalSince(rawDate)) < abs($1.date.timeIntervalSince(rawDate))
        }) else { hover = nil; focused = nil; return }
        var cum = 0.0
        for p in ordered {
            let v = day.bands[p.key] ?? 0
            if v > 0, usdAtY >= cum, usdAtY < cum + v {
                let name = keyToName[p.key] ?? p.key
                let next = Hover(date: day.date, project: name, usd: v)
                if hover != next { hover = next }
                if focused != name { focused = name }
                return
            }
            cum += v
        }
        hover = nil; focused = nil  // above the stacked total → nothing to focus
    }

    private static let dayFmt: DateFormatter = {
        let f = DateFormatter(); f.dateFormat = "yyyy-MM-dd"; f.timeZone = .current; return f
    }()
    private func dayString(_ d: Date) -> String { Self.dayFmt.string(from: d) }
}

// MARK: - Panel

struct PanelView: View {
    @ObservedObject var store: Store
    // Live app caps the panel height and scrolls the overflow (the breakdown +
    // top-projects lists can run taller than the screen). The headless
    // --render-png path passes false so the whole panel renders to one image.
    var bounded: Bool = true
    // Which project is focused (dimming every other chart band). Driven by
    // hovering either the chart or a row in the breakdown list. TT_FOCUS seeds
    // it for the headless preview, which can't hover.
    @State private var focused: String? = ProcessInfo.processInfo.environment["TT_FOCUS"]
    // Which source is selected in the picker. TT_SOURCE seeds it for the
    // headless preview (mirrors TT_FOCUS above), since the picker can't be
    // clicked in a headless --render-png run.
    @State private var sourceTab: SourceTab =
        SourceTab(rawValue: ProcessInfo.processInfo.environment["TT_SOURCE"] ?? "") ?? .all

    // Budget detail (forecast, cycle line, per-source rows) folds away so the
    // panel stays short; the header + main bar stay for an at-a-glance read.
    // Persisted so the choice sticks across relaunches.
    @AppStorage("tt.budgetCollapsed") private var budgetCollapsed = false

    // Measured intrinsic height of scrollBody. A ScrollView reports no intrinsic
    // height, so inside the self-sizing MenuBarExtra .window panel it would
    // collapse to nothing — we measure the content and give the ScrollView a
    // concrete height (capped at maxScrollHeight) instead.
    @State private var scrollBodyHeight: CGFloat = 0

    private struct ScrollContentHeightKey: PreferenceKey {
        static var defaultValue: CGFloat = 0
        static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
    }

    enum SourceTab: String, CaseIterable { case all = "All", claude = "Claude", copilot = "Copilot", cursor = "Cursor" }

    var body: some View {
        // Content scrolls; the actions row stays pinned so Quit/Settings are
        // always reachable no matter how long the lists get.
        VStack(alignment: .leading, spacing: 0) {
            if bounded {
                ScrollView {
                    scrollBody
                        .background(GeometryReader { g in
                            Color.clear.preference(key: ScrollContentHeightKey.self, value: g.size.height)
                        })
                }
                // Until measured, fall back to the cap so the panel never opens
                // at zero height; then fit content exactly up to the cap.
                .frame(height: scrollBodyHeight == 0 ? maxScrollHeight : min(scrollBodyHeight, maxScrollHeight))
                .onPreferenceChange(ScrollContentHeightKey.self) { scrollBodyHeight = $0 }
            } else {
                scrollBody
            }
            Divider()
            actions()
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
        }
        .frame(width: 320)
    }

    // Everything above the pinned actions row. Its own padding so the ScrollView
    // clips at the panel edges, not inside an outer pad.
    private var scrollBody: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let s = store.trail, !StatusFile.panelIssues(s, app: StatusFile.appVersion).isEmpty {
                trailHealthView(s)
                Divider()
            }
            if let t = store.today {
                if hasCursor(t) || hasCopilot(t) {
                    Picker("", selection: $sourceTab) {
                        ForEach(visibleTabs(t), id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                }
                if sourceTab == .cursor {
                    cursorView(t)
                } else if sourceTab == .copilot {
                    copilotView(t)
                } else {
                    if let l = t.limits { limitsView(l); Divider() }
                    header(t)
                    Divider()
                    statBlock(t)
                    if let r = t.running, !r.isEmpty { Divider(); runningNow(r) }
                    if sourceTab == .all {
                        if let b = t.budget { budgetView(b) } else { budgetEmptyView() }
                    }
                    if sourceTab == .all { sourceSplit(t) }
                    if t.menubar.trend.days.count >= 2 {
                        TrendChart(trend: t.menubar.trend, focused: $focused)
                        BreakdownView(trend: t.menubar.trend, focused: $focused)
                    }
                    Divider(); worthALook(t)
                    if !t.topProjects.isEmpty { Divider(); projects(t) }
                }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Tokentrail").font(.headline)
                    Text(store.error ?? "loading…")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // Cap the scroll area to the screen (leaving room for the pinned footer and
    // the menu-bar gap), clamped so it's sane on both laptop and large displays.
    private var maxScrollHeight: CGFloat {
        let screenH = NSScreen.main?.visibleFrame.height ?? 900
        return min(max(screenH - 200, 400), 780)
    }

    private func hasCursor(_ t: TodayResponse) -> Bool {
        (t.sourcesToday?.sources.contains { $0.key == "cursor" } ?? false)
        || (t.sources30d?.sources.contains { $0.key == "cursor" } ?? false)
    }

    private func hasCopilot(_ t: TodayResponse) -> Bool {
        (t.sourcesToday?.sources.contains { $0.key == "copilot" } ?? false)
        || (t.sources30d?.sources.contains { $0.key == "copilot" } ?? false)
    }

    // Only offer tabs that have data: All + Claude always; Copilot / Cursor
    // only when present. Keeps the segmented control from listing empty sources.
    private func visibleTabs(_ t: TodayResponse) -> [SourceTab] {
        var tabs: [SourceTab] = [.all, .claude]
        if hasCopilot(t) { tabs.append(.copilot) }
        if hasCursor(t) { tabs.append(.cursor) }
        return tabs
    }

    @ViewBuilder private func sourceSplit(_ t: TodayResponse) -> some View {
        if let s = t.sources30d, s.sources.count > 1 {
            HStack(spacing: 8) {
                Text("30d by source").font(.caption).foregroundStyle(.secondary)
                Spacer()
                Text(s.sources.map { "\($0.label) \(Fmt.usd($0.usd))" }.joined(separator: " · "))
                    .font(.caption)
            }
        }
    }

    @ViewBuilder private func cursorView(_ t: TodayResponse) -> some View {
        let today = t.sourcesToday?.sources.first { $0.key == "cursor" }
        let d30 = t.sources30d?.sources.first { $0.key == "cursor" }
        VStack(alignment: .leading, spacing: 6) {
            Text("Cursor").font(.headline)
            Text("\(Fmt.usd(today?.usd ?? 0)) today · \(Fmt.usd(d30?.usd ?? 0)) this cycle (est.)")
                .font(.callout)
            if let lines = d30?.extra?.aiLines, lines > 0 {
                Text("\(lines) AI-authored lines (all-time)")
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private func copilotView(_ t: TodayResponse) -> some View {
        let today = t.sourcesToday?.sources.first { $0.key == "copilot" }
        let d30 = t.sources30d?.sources.first { $0.key == "copilot" }
        VStack(alignment: .leading, spacing: 6) {
            Text("GitHub Copilot").font(.headline)
            Text("\(Fmt.usd(today?.usd ?? 0)) today · \(Fmt.usd(d30?.usd ?? 0)) last 30d (est.)")
                .font(.callout)
            Text("Token cost from the Copilot CLI, attributed to repo/branch like Claude Code.")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    private func header(_ t: TodayResponse) -> some View {
        // Projects that logged spend today — the last trend day is today.
        let activeToday = t.menubar.trend.days.last?.bands.values.filter { $0 > 0 }.count ?? 0
        return HStack(spacing: 6) {
            if store.isLive {
                Circle().fill(Color(hex: "#5f6f5e")).frame(width: 7, height: 7)
            }
            Text("~" + Fmt.usd(t.todayUsd))
                .font(.system(size: 20, weight: .semibold, design: .rounded))
            Spacer()
            VStack(alignment: .trailing, spacing: 1) {
                if let iso = t.lastEventAt, let d = Fmt.isoDate(iso) {
                    Text(agoText(d)).font(.caption).foregroundStyle(.secondary)
                }
                if activeToday > 0 {
                    Text("\(activeToday) active today")
                        .font(.caption2).foregroundStyle(.tertiary)
                }
            }
        }
    }

    private func statRow(_ label: String, _ value: String, bold: Bool = false, trailing: AnyView? = nil) -> some View {
        HStack {
            Text(label).font(bold ? .system(size: 13, weight: .semibold) : .system(size: 12))
                .foregroundStyle(bold ? .primary : .secondary)
            Spacer()
            if let trailing { trailing }
            Text(value).font(.system(size: bold ? 13 : 12, weight: bold ? .semibold : .regular, design: .monospaced))
        }
    }

    private func statBlock(_ t: TodayResponse) -> some View {
        VStack(spacing: 5) {
            let delta = Fmt.delta(t.menubar.deltaVsYesterday)
            statRow("Today", Fmt.usd(t.todayUsd), bold: true, trailing: delta.map { d in
                AnyView(Text(d.text).font(.system(size: 11, weight: .medium))
                    .foregroundStyle(d.up ? Color(hex: "#b88a3a") : Color(hex: "#5f6f5e")))
            })
            statRow("Yesterday", Fmt.usd(t.menubar.yesterdayUsd))
            statRow("Last 7d", Fmt.usd(t.menubar.last7Usd))
            statRow("Last 30d", Fmt.usd(t.menubar.last30Usd))
        }
    }

    // Cycle-to-date spend vs the configured monthly budget, with a run-rate
    // forecast. The bar fills to spent%; a caret marks the projected month-end
    // position. Color tracks `state` (ok/warn/over). Only rendered when a
    // budget is configured server-side (t.budget non-nil).
    private func budgetView(_ b: Budget) -> some View {
        let tint: Color = b.state == "over" ? Color(hex: "#b5533f")
            : b.state == "warn" ? Color(hex: "#b88a3a")
            : Color(hex: "#5f6f5e")
        let spentFrac = min(1.0, max(0.0, b.pctUsed / 100.0))
        // A day-1 projection extrapolates one spendy day into a wild month, so
        // hide the marker + figure until the server marks it reliable.
        let projFrac = b.projectionReliable ? min(1.0, max(0.0, b.projectedPct / 100.0)) : spentFrac
        // No global monthly budget configured (per-source caps only) — a
        // supported config where the server sends budgetUsd: 0. Skip the
        // global figure/bar/projection/cycle-day line, but keep a plain
        // header so the per-source rows below aren't headerless.
        return VStack(alignment: .leading, spacing: 4) {
            // Tappable header — chevron folds the detail below. Header + main bar
            // always show; the forecast, cycle line, and per-source rows fold.
            HStack(spacing: 5) {
                Image(systemName: budgetCollapsed ? "chevron.right" : "chevron.down")
                    .font(.system(size: 9, weight: .semibold)).foregroundStyle(.secondary)
                Text("Budget").font(.system(size: 12, weight: .semibold))
                Spacer()
                if b.budgetUsd > 0 {
                    Text("\(Fmt.usd(b.spentUsd)) / \(Fmt.usd(b.budgetUsd))")
                        .font(.system(size: 12, design: .monospaced)).foregroundStyle(.secondary)
                }
            }
            .contentShape(Rectangle())
            .onTapGesture { withAnimation(.easeInOut(duration: 0.15)) { budgetCollapsed.toggle() } }

            if b.budgetUsd > 0 {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.secondary.opacity(0.18))
                        Capsule().fill(tint).frame(width: max(2, geo.size.width * spentFrac))
                        // Projected month-end marker (only when it exceeds spend so far).
                        if projFrac > spentFrac {
                            Rectangle().fill(tint.opacity(0.9))
                                .frame(width: 2)
                                .offset(x: min(geo.size.width - 2, geo.size.width * projFrac))
                        }
                    }
                }
                .frame(height: 6)
            }

            if !budgetCollapsed {
                if b.budgetUsd > 0 {
                    HStack {
                        Text(b.projectionReliable
                             ? "Projected \(Fmt.usd(b.projectedUsd)) · \(Int(b.projectedPct.rounded()))%"
                             : "Too early to forecast")
                            .font(.system(size: 11)).foregroundStyle(.secondary)
                        Spacer()
                        if b.state != "ok" {
                            Text(b.state == "over" ? "over" : "trending over")
                                .font(.system(size: 11, weight: .medium)).foregroundStyle(tint)
                        }
                    }
                    Text("\(Fmt.monthDay(b.cycleStart)) – \(Fmt.monthDay(b.cycleEnd)) · day \(b.daysElapsed)/\(b.daysInCycle)")
                        .font(.system(size: 10)).foregroundStyle(.tertiary)
                }
                ForEach((b.sources ?? [])) { s in sourceBudgetRow(s) }
            }
        }
    }

    // Claude subscription windows: a ring per window (5-hour, weekly) with
    // the time to reset, plan and per-model weekly caps in the header. When
    // the latest refresh failed, a footnote says how old the numbers are.
    private func limitsView(_ l: ClaudeLimits) -> some View {
        let header = ([l.plan] + l.models.map { "\($0.label) wk \(Fmt.pct($0.pct))" })
            .compactMap { $0 }.joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                // Opens the meter audit: what a point of the week bought.
                Link(destination: Api.link("/meter")) {
                    Text("Limits").font(.system(size: 12, weight: .semibold)).foregroundStyle(.primary)
                }.buttonStyle(.plain).help("Meter audit")
                Spacer()
                Text(header).font(.system(size: 11)).foregroundStyle(.secondary)
            }
            if l.session != nil || l.weekly != nil {
                HStack(spacing: 18) {
                    if let s = l.session {
                        limitRing(s, detail: Fmt.countdown(to: s.resetsAt) ?? "new window")
                    }
                    if let w = l.weekly {
                        limitRing(w, detail: Fmt.weekdayTime(w.resetsAt) ?? "new window")
                    }
                }
            }
            if !l.stale, let line = ForecastLine.text(l.forecast) {
                Text(line.text)
                    .font(.system(size: 11))
                    .foregroundStyle(line.warn ? Color(hex: "#b88a3a") : Color.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let shares = LimitsExtraLine.shares(l.breakdown) {
                Text(shares)
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let credits = LimitsExtraLine.credits(l.credits) {
                Text(credits)
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
            if l.stale, let note = l.note {
                let asOf = l.fetchedAt.flatMap(Fmt.isoDate).map { "As of \(agoText($0)). " } ?? ""
                Text(asOf + note)
                    .font(.system(size: 10)).foregroundStyle(.tertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .opacity(l.stale ? 0.75 : 1)
    }

    private func limitRing(_ w: LimitWindow, detail: String) -> some View {
        let frac = min(1.0, max(0.0, w.pct / 100))
        return HStack(spacing: 8) {
            ZStack {
                Circle().stroke(Color.secondary.opacity(0.18), lineWidth: 4)
                Circle().trim(from: 0, to: max(0.02, frac))
                    .stroke(LimitTone.color(w.pct), style: StrokeStyle(lineWidth: 4, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Text(Fmt.pct(w.pct)).font(.system(size: 10, weight: .semibold, design: .rounded))
            }
            .frame(width: 38, height: 38)
            VStack(alignment: .leading, spacing: 1) {
                Text(w.label).font(.system(size: 12, weight: .medium))
                Text(detail).font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
    }

    private func sourceBudgetRow(_ s: SourceBudget) -> some View {
        let tint: Color = s.state == "over" ? Color(hex: "#b5533f")
            : s.state == "warn" ? Color(hex: "#b88a3a") : Color(hex: "#5f6f5e")
        let frac = min(1.0, max(0.0, s.pctUsed / 100.0))
        return HStack(spacing: 6) {
            Text(s.label).font(.system(size: 10)).foregroundStyle(.secondary).frame(width: 78, alignment: .leading)
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.secondary.opacity(0.18))
                    Capsule().fill(tint).frame(width: max(2, geo.size.width * frac))
                }
            }.frame(height: 4)
            Text("\(Fmt.usd(s.spentUsd))/\(Fmt.usd(s.budgetUsd))")
                .font(.system(size: 10, design: .monospaced)).foregroundStyle(.secondary)
        }
    }

    private func budgetEmptyView() -> some View {
        Link(destination: Api.link("/settings#budget")) {
            HStack(spacing: 6) {
                Image(systemName: "target").font(.system(size: 11)).foregroundStyle(.secondary)
                Text("Set a budget in Settings").font(.system(size: 12)).foregroundStyle(.secondary)
                Spacer()
                Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(.tertiary)
            }
        }.buttonStyle(.plain)
    }

    // Live Claude Code sessions: cost so far, the last hour, and how long the
    // prompt cache has left. One TimelineView ticks every row each second
    // while the panel is open, and only then (store.panelOpen); the list
    // itself refreshes with each fetch.
    private func runningNow(_ list: [RunningSession]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("RUNNING NOW")
                    .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
                Spacer()
                Text("estimated").font(.system(size: 10)).foregroundStyle(.tertiary)
            }
            if store.panelOpen {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in runningRows(list, now: ctx.date) }
            } else {
                runningRows(list, now: Date())
            }
        }
    }

    private func runningRows(_ list: [RunningSession], now: Date) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(list.prefix(4)) { s in runningRow(s, now: now) }
        }
    }

    private func runningRow(_ s: RunningSession, now: Date) -> some View {
        let expires = Fmt.isoDate(s.cache.expiresAt)
        let left = expires.map { $0.timeIntervalSince(now) } ?? 0
        let warm = s.cache.warm && left > 0
        let inferred = s.cache.basis != "reported"
        let ttl = s.cache.ttl == "1h" ? "1-hour" : "5-minute"
        let fromClock = Fmt.isoDate(s.cache.from).map { $0.formatted(date: .omitted, time: .shortened) } ?? "its last call"
        let how = inferred
            ? "Inferred: a \(ttl) cache, judged from this session's cache writes and counted from its last main-thread call at \(fromClock). Transcripts don't record when a cache expires."
            : "As Claude Code's statusline reported it: a \(ttl) cache."
        let rebuild = s.cache.rebuildUsd.map { Fmt.usd($0) }
        return Link(destination: Api.link(URL(string: s.href) ?? Api.link("/"))) {
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(s.title ?? "Untitled session")
                        .font(.system(size: 12, weight: .medium))
                        .lineLimit(1).truncationMode(.tail)
                    Spacer()
                    Text(Fmt.usd(s.usd)).font(.system(size: 12, design: .monospaced))
                }
                HStack(spacing: 4) {
                    Text([s.feature?.name, "\(Fmt.usd(s.lastHourUsd)) last hour"].compactMap { $0 }.joined(separator: " · "))
                        .lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 6)
                    // Inferred figures carry a dotted underline, as on the dashboard.
                    Text(warm ? "cache \(Fmt.clock(left))" : "cache lapsed")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(warm ? Color.secondary : Color(hex: "#b88a3a"))
                        .underline(inferred, pattern: .dot)
                        .help(how)
                }
                .font(.system(size: 11)).foregroundStyle(.secondary)
                if let rebuild {
                    Text(warm ? "rebuild ≈ \(rebuild) if it lapses" : "the next call rewrites it: ≈ \(rebuild)")
                        .font(.system(size: 10)).foregroundStyle(.tertiary)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverHighlight()
    }

    private func worthALook(_ t: TodayResponse) -> some View {
        // The whole callout links to the dashboard's anomaly page, so a
        // click goes straight to "what needs a look".
        Link(destination: Api.link("/worth-a-look")) {
            VStack(alignment: .leading, spacing: 3) {
                HStack {
                    // Urgency colour: terracotta when the top finding is
                    // high, amber when medium.
                    Image(systemName: t.anomalyCount > 0 ? "exclamationmark.triangle.fill" : "checkmark.circle")
                        .foregroundStyle(t.anomalyCount == 0 ? .secondary
                            : Color(hex: t.topAnomaly?.severity == "high" ? "#b5533f" : "#b88a3a"))
                        .font(.system(size: 12))
                    Text("Worth a look").font(.system(size: 13, weight: t.anomalyCount > 0 ? .semibold : .regular))
                    Spacer()
                    if let a = t.topAnomaly {
                        Text(Fmt.usd0(a.amount) + (t.anomalyCount > 1 ? " +\(t.anomalyCount - 1)" : ""))
                            .font(.system(size: 12, weight: .medium, design: .monospaced))
                    } else {
                        Text("—").font(.system(size: 12, design: .monospaced)).foregroundStyle(.secondary)
                    }
                }
                // The largest anomaly's date + reason, so the dollar figure has
                // context instead of being a bare number.
                if let a = t.topAnomaly {
                    Text("\(Fmt.monthDay(a.date)) · \(Fmt.anomalyReason(a.reason))")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverHighlight()
    }

    private func projects(_ t: TodayResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("TOP PROJECTS · TODAY")
                .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            ForEach(t.topProjects.prefix(3)) { p in
                Link(destination: Api.link(URL(string: p.href)!)) {
                    HStack {
                        Text(p.name).font(.system(size: 13, weight: .medium))
                        Spacer()
                        Text(Fmt.usd(p.usd)).font(.system(size: 13, design: .monospaced))
                    }
                    .contentShape(Rectangle())
                }.buttonStyle(.plain).hoverHighlight()
                // Break a multi-branch/PR project into its features, so a
                // project's spend isn't an opaque lump. Single-feature
                // projects would just duplicate the parent row, so skip them.
                if p.features.count > 1 {
                    ForEach(Array(p.features.enumerated()), id: \.element.id) { idx, f in
                        Link(destination: Api.link(URL(string: f.href)!)) {
                            HStack {
                                Text((idx == p.features.count - 1 ? "└ " : "├ ") + f.name)
                                    .font(.system(size: 11)).foregroundStyle(.secondary)
                                Spacer()
                                Text(Fmt.usd(f.usd))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.secondary)
                            }
                            .contentShape(Rectangle())
                        }.buttonStyle(.plain).hoverHighlight()
                    }
                }
            }
        }
    }

    // Trail health, when something is wrong: each issue's few words in its
    // tint, what happened, and what to do. Commands in the fix are code and
    // can be selected to copy.
    private func trailHealthView(_ s: TrailStatus) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(StatusFile.panelIssues(s, app: StatusFile.appVersion)) { i in
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Circle().fill(StatusFile.tint(i.level)).frame(width: 7, height: 7)
                        Text(i.label)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(StatusFile.tint(i.level))
                    }
                    Text(i.detail)
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if let fix = i.fix {
                        Text((try? AttributedString(markdown: fix)) ?? AttributedString(fix))
                            .font(.system(size: 11))
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                }
            }
        }
    }

    private func actions() -> some View {
        HStack(spacing: 4) {
            Link("Open dashboard", destination: Api.link("/"))
                .hoverHighlight()
            Text("·").foregroundStyle(.secondary)
            Link("Settings", destination: Api.link("/settings"))
                .hoverHighlight()
            Spacer()
            Button("Quit") { NSApplication.shared.terminate(nil) }
                .buttonStyle(.plain).foregroundStyle(.secondary)
                .hoverHighlight()
        }
        .font(.system(size: 12))
    }

    private func agoText(_ d: Date) -> String {
        let s = max(0, Int(Date().timeIntervalSince(d)))
        if s < 60 { return "\(s)s ago" }
        if s < 3600 { return "\(s/60)m ago" }
        return "\(s/3600)h ago"
    }
}

// MARK: - Breakdown (30-day project totals, hover to expand the tail)

struct BreakdownView: View {
    let trend: Trend
    // Shared with the chart: hovering a row here dims every other band.
    @Binding var focused: String?
    @State private var expanded = false

    // Set/clear the shared focus without clobbering another row's focus when
    // the leave-event of one row races the enter-event of the next.
    private func focus(_ name: String, _ inside: Bool) {
        focused = inside ? name : (focused == name ? nil : focused)
    }

    // Window totals per band key.
    private var totals: [String: Double] {
        trend.days.reduce(into: [:]) { acc, day in
            for (k, v) in day.bands { acc[k, default: 0] += v }
        }
    }
    // The distinct-colored bands (everything except the folded "__other__").
    private var named: [(proj: TrendProject, total: Double)] {
        trend.projects
            .filter { $0.key != "__other__" }
            .map { (proj: $0, total: totals[$0.key] ?? 0) }
            .filter { $0.total > 0 }
            .sorted { $0.total > $1.total }
    }

    var body: some View {
        // The "__other__" band folds many small projects; trend.others is its
        // itemized breakdown, revealed on hover.
        let otherBand = totals["__other__"] ?? 0
        let others = (trend.others ?? []).sorted { $0.totalUsd > $1.totalUsd }
        let othersShown = Array(others.prefix(8))
        let othersRest = others.count - othersShown.count

        return VStack(alignment: .leading, spacing: 4) {
            Text("LAST 30 DAYS")
                .font(.system(size: 10, weight: .semibold)).foregroundStyle(.secondary)
            ForEach(named, id: \.proj.key) { row in
                Link(destination: Api.projectURL(row.proj.key)) {
                    breakdownRow(color: row.proj.color, name: row.proj.name, value: row.total)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain).hoverHighlight()
                .onHover { focus(row.proj.name, $0) }
            }
            if otherBand > 0 {
                // Click the "Other" row to unfold its itemized tail.
                Button {
                    expanded.toggle()
                } label: {
                    HStack(spacing: 6) {
                        Circle().fill(Color(hex: "#a8a29a")).frame(width: 7, height: 7)
                        Text("Other").font(.system(size: 11)).foregroundStyle(.tertiary)
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 8, weight: .semibold)).foregroundStyle(.tertiary)
                        if !expanded {
                            Text("\(others.count)").font(.system(size: 10)).foregroundStyle(.tertiary)
                        }
                        Spacer()
                        Text(Fmt.usd0(otherBand))
                            .font(.system(size: 11, design: .monospaced)).foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverHighlight()
                .onHover { focus("Other", $0) }
                if expanded {
                    // Tail projects are all folded into the one gray "__other__"
                    // band, so hovering any of them focuses "Other" as a group;
                    // clicking opens that specific project.
                    ForEach(othersShown, id: \.key) { o in
                        Link(destination: Api.projectURL(o.key)) {
                            breakdownRow(color: o.color, name: o.name, value: o.totalUsd,
                                         muted: true, indent: true)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain).hoverHighlight()
                        .onHover { focus("Other", $0) }
                    }
                    if othersRest > 0 {
                        Text("+\(othersRest) smaller")
                            .font(.system(size: 10)).foregroundStyle(.tertiary)
                            .padding(.leading, 13)
                    }
                }
            }
        }
    }

    private func breakdownRow(color: String, name: String, value: Double,
                              muted: Bool = false, indent: Bool = false) -> some View {
        HStack(spacing: 6) {
            Circle().fill(Color(hex: color)).frame(width: 7, height: 7)
            Text(name).font(.system(size: 11)).foregroundStyle(muted ? .tertiary : .secondary)
                .lineLimit(1).truncationMode(.middle)
            Spacer()
            Text(Fmt.usd0(value))
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(muted ? .tertiary : .secondary)
        }
        .padding(.leading, indent ? 13 : 0)
    }
}

// MARK: - App

struct TokentrailApp: App {
    @StateObject private var store = Store()

    var body: some Scene {
        MenuBarExtra {
            PanelView(store: store)
                .onAppear { store.panelOpened() }
                .onDisappear { store.panelClosed() }
        } label: {
            // Today's number in the menu bar, with a flame when it's an
            // unusual burn day (hot wins over the panel's live dot). An
            // offline/loading state shows a bare "$—". The Claude limits
            // glyph leads when there's a subscription login.
            HStack(spacing: 5) {
                if let glyph = store.limitsGlyph { Image(nsImage: glyph) }
                if store.isHot {
                    Text("\(Image(systemName: "flame.fill")) \(store.menuTitle)")
                } else {
                    Text(store.menuTitle)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([store.menuTitle, store.limitsSummary].compactMap { $0 }.joined(separator: ". "))
            // The label is drawn at launch, so the title and the alerts
            // don't wait for the panel's first opening.
            .onAppear {
                store.start()
                FootprintDrill.startIfAsked(store)
            }
        }
        .menuBarExtraStyle(.window)
    }
}

// MARK: - Footprint drill

// `tokentrail footprint --app` measures a copy of this app. With
// TT_FOOTPRINT_PANEL=N the copy opens and closes its panel N times, by
// clicking its own menu-bar item as a person would, and writes each step to
// TT_FOOTPRINT_LOG with the openings its store counted. An app that adds a
// poll with each opening (as 0.24.1 did) shows in the footprint's poll count.
@MainActor
enum FootprintDrill {
    static let firstAt: TimeInterval = 30
    static let every: TimeInterval = 20
    static let openFor: TimeInterval = 3

    /// Each opening and closing, in seconds after launch.
    static func schedule(openings: Int) -> [(open: TimeInterval, close: TimeInterval)] {
        (0..<max(0, openings)).map { i in
            let at = firstAt + Double(i) * every
            return (at, at + openFor)
        }
    }

    private static var started = false

    static func startIfAsked(_ store: Store, env: [String: String] = ProcessInfo.processInfo.environment) {
        guard !started, let n = Int(env["TT_FOOTPRINT_PANEL"] ?? ""), n > 0 else { return }
        started = true
        let log = env["TT_FOOTPRINT_LOG"].map { URL(fileURLWithPath: $0) }
        func write(_ line: String) {
            guard let log, let data = (line + "\n").data(using: .utf8) else { return }
            if let h = try? FileHandle(forWritingTo: log) {
                h.seekToEndOfFile()
                h.write(data)
                try? h.close()
            } else {
                try? data.write(to: log)
            }
        }
        Task { @MainActor in
            let t0 = Date()
            func wait(until s: TimeInterval) async {
                let d = s - Date().timeIntervalSince(t0)
                if d > 0 { try? await Task.sleep(nanoseconds: UInt64(d * 1_000_000_000)) }
            }
            for (i, step) in schedule(openings: n).enumerated() {
                await wait(until: step.open)
                guard let button = statusButton() else {
                    write("no status item")
                    return
                }
                button.performClick(nil)
                await wait(until: step.open + 1)
                write("open \(i + 1) counted \(store.panelOpenings)")
                await wait(until: step.close)
                statusButton()?.performClick(nil)
                write("closed \(i + 1)")
            }
        }
    }

    /// The menu-bar item's button, found through the window that holds it.
    static func statusButton() -> NSStatusBarButton? {
        for w in NSApp.windows where w.className == "NSStatusBarWindow" {
            if let b = w.contentView as? NSStatusBarButton { return b }
            if let b = w.contentView?.subviews.lazy.compactMap({ $0 as? NSStatusBarButton }).first { return b }
            if w.responds(to: Selector(("statusItem"))),
               let item = w.value(forKey: "statusItem") as? NSStatusItem,
               let b = item.button { return b }
        }
        return nil
    }
}

// MARK: - Entry point

@main
enum Main {
    static func main() {
        if CommandLine.arguments.contains("--selftest-notifications") {
            runNotificationSelftest()
            return
        }
        if let i = CommandLine.arguments.firstIndex(of: "--render-png"),
           i + 1 < CommandLine.arguments.count {
            renderPNG(to: CommandLine.arguments[i + 1])
            return
        }
        TokentrailApp.main()
    }

    @MainActor
    static func runNotificationSelftest() {
        func check(_ cond: Bool, _ msg: String) {
            if !cond { FileHandle.standardError.write("FAIL: \(msg)\n".data(using: .utf8)!); exit(1) }
        }
        // First crossing of 80 fires; 100 not yet.
        var (fired, markers) = newlyCrossed(prevMarkers: [], statuses: [("global", 85, "2026-08-01")])
        check(fired.count == 1 && fired[0].threshold == 80, "80 should fire once")
        // Same cycle, same pct: no re-fire.
        (fired, markers) = newlyCrossed(prevMarkers: markers, statuses: [("global", 85, "2026-08-01")])
        check(fired.isEmpty, "no re-fire within a cycle")
        // Crossing 100 now fires only 100.
        (fired, markers) = newlyCrossed(prevMarkers: markers, statuses: [("global", 102, "2026-08-01")])
        check(fired.count == 1 && fired[0].threshold == 100, "100 fires once")
        // New cycle resets — 80 fires again under the new cycleStart.
        (fired, _) = newlyCrossed(prevMarkers: markers, statuses: [("global", 85, "2026-09-01")])
        check(fired.count == 1 && fired[0].threshold == 80, "new cycle re-arms 80")

        // Findings: first look seeds, each id once, an hour between notes.
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        let a = FindingAlert(id: "1:new:x", severity: "medium", title: "New finding", body: "Cache rebuilds, medium severity.")
        let b = FindingAlert(id: "2:new:y", severity: "high", title: "New finding", body: "A runaway agent, high severity.")
        let c = FindingAlert(id: "3:raised:z", severity: "medium", title: "A finding grew", body: "A spending spike is now medium severity.")
        var r = findingNote(seen: nil, alerts: [a], lastSent: nil, now: t0)
        check(r.note == nil && r.seen == ["1:new:x"] && r.lastSent == nil, "first look seeds without a note")
        r = findingNote(seen: [], alerts: [], lastSent: nil, now: t0)
        check(r.note == nil && r.seen == [] && r.lastSent == nil, "nothing to say")
        r = findingNote(seen: ["1:new:x"], alerts: [a, b], lastSent: nil, now: t0)
        check(r.note == FindingNote(title: "New finding", body: "A runaway agent, high severity.", high: true), "one change, its own copy")
        check(r.seen == ["1:new:x", "2:new:y"] && r.lastSent == t0, "marked seen, clock started")
        r = findingNote(seen: r.seen, alerts: [a, b], lastSent: r.lastSent, now: t0 + 60)
        check(r.note == nil && r.lastSent == t0, "no repeat")
        let held = findingNote(seen: r.seen, alerts: [a, b, c], lastSent: t0, now: t0 + 3599)
        check(held.note == nil && held.seen == r.seen && held.lastSent == t0, "within the hour: held, not seen")
        r = findingNote(seen: held.seen, alerts: [c], lastSent: t0, now: t0 + 3600)
        check(r.note == FindingNote(title: "A finding grew", body: "A spending spike is now medium severity.", high: false), "after the hour: medium, quiet")
        let d = FindingAlert(id: "4:reopened:w", severity: "medium", title: "A finding is back", body: "Retry loops, medium severity.")
        r = findingNote(seen: ["1:new:x"], alerts: [d, b, d], lastSent: t0 - 7200, now: t0)
        check(r.note == FindingNote(title: "2 findings", body: "2 findings are new or changed. The menu has the details.", high: true), "folded into one, high if any is")
        check(r.seen == ["1:new:x", "4:reopened:w", "2:new:y"], "each id once")
        let many = (0..<250).map { FindingAlert(id: "m\($0)", severity: "medium", title: "t", body: "b") }
        check(findingNote(seen: nil, alerts: many, lastSent: nil, now: t0).seen.count == 200, "seen list capped")
        let old = (0..<150).map { "o\($0)" }
        let grown = findingNote(seen: old, alerts: Array(many.prefix(100)), lastSent: nil, now: t0).seen
        check(grown.count == 200 && grown.last == "m99", "capped as it grows, newest kept")

        // status.json: shown while fresh; stale, another schema or garbage is nothing.
        func status(_ writtenAt: String, schema: String = "tokentrail.status.v1", version: String? = nil) -> Data {
            let v = version.map { "\"\($0)\"" } ?? "null"
            return Data(("{\"schema\":\"\(schema)\",\"writtenAt\":\"\(writtenAt)\",\"pid\":1,\"version\":\(v)," +
                "\"state\":\"stalled\",\"label\":\"Capture stalled\",\"detail\":\"d\"," +
                "\"issues\":[{\"id\":\"capture-stalled\",\"state\":\"stalled\",\"level\":\"bad\"," +
                "\"label\":\"Capture stalled\",\"detail\":\"d\"}]}").utf8)
        }
        let written = Date(timeIntervalSince1970: 1_800_000_000)
        let stamp = "2027-01-15T08:00:00.000Z"
        check(Fmt.isoDate(stamp) == written, "the stamp is the date the checks use")
        let fresh = StatusFile.decode(status(stamp), now: written + 15 * 60)
        check(fresh?.state == "stalled" && fresh?.issues.first?.level == "bad" && fresh?.issues.first?.fix == nil,
              "a fresh status decodes, fix optional")
        check(StatusFile.decode(status(stamp), now: written + 15 * 60 + 1) == nil, "stale after a quarter hour")
        check(StatusFile.decode(status(stamp, schema: "tokentrail.status.v2"), now: written) == nil, "another schema")
        check(StatusFile.decode(Data("{not json".utf8), now: written) == nil, "garbage")

        // The handshake: this app against the daemon that wrote the status.
        check(StatusFile.versionIssue(app: "0.25.0", daemon: "0.25.0") == nil, "same version, no issue")
        check(StatusFile.versionIssue(app: "0.25.0", daemon: nil) == nil, "a daemon that can't tell, no issue")
        check(StatusFile.versionIssue(app: nil, daemon: "0.25.0") == nil, "an app that can't tell, no issue")
        let behind = StatusFile.versionIssue(app: "0.24.1", daemon: "0.25.0")
        check(behind?.detail == "This app is 0.24.1; the daemon is 0.25.0." && behind?.level == "warn"
              && behind?.fix?.contains("open it again") == true, "an app behind the daemon: reopen it")
        check(StatusFile.versionIssue(app: "0.9.0", daemon: "0.10.0")?.fix?.contains("open it again") == true,
              "versions compare by number, not as text")
        check(StatusFile.versionIssue(app: "0.26.0", daemon: "0.25.0")?.fix?.contains("tokentrail doctor") == true,
              "a daemon behind the app: doctor")
        let shaken = StatusFile.decode(status(stamp, version: "0.25.0"), now: written)
        check(shaken?.version == "0.25.0", "the daemon's version decodes")
        check(shaken.map { StatusFile.panelIssues($0, app: "0.24.1").map(\.id) } == ["capture-stalled", "app-version"],
              "the panel lists the daemon's issues, then the handshake's")
        check(shaken.map { StatusFile.panelIssues($0, app: "0.25.0").map(\.id) } == ["capture-stalled"],
              "and nothing extra when they agree")
        runPollSelftest(check)
        FileHandle.standardError.write("selftest-notifications OK\n".data(using: .utf8)!)
        exit(0)
    }

    // The poll: one timer however often it's started, slower when no one can
    // see the menu bar, one fetch at a time. A stub stands in for the daemon.
    @MainActor
    static func runPollSelftest(_ check: (Bool, String) -> Void) {
        check(Poll.every(seen: true) == 60 && Poll.every(seen: false) == 300, "once a minute seen, every five unseen")
        check(Poll.seen(screensAsleep: false, locked: false, sessionActive: true), "awake, unlocked, in front: seen")
        check(!Poll.seen(screensAsleep: true, locked: false, sessionActive: true), "screens asleep: unseen")
        check(!Poll.seen(screensAsleep: false, locked: true, sessionActive: true), "locked: unseen")
        check(!Poll.seen(screensAsleep: false, locked: false, sessionActive: false), "another user in front: unseen")

        // The footprint's copy: notifications off only when asked; the drill
        // opens the panel 20 s apart from 30 s after launch, 3 s each.
        check(Notify.off(["TT_NOTIFICATIONS": "off"]) && !Notify.off([:]) && !Notify.off(["TT_NOTIFICATIONS": "on"]),
              "notifications off only with TT_NOTIFICATIONS=off")
        let drill = FootprintDrill.schedule(openings: 3)
        check(drill.map(\.open) == [30, 50, 70] && drill.map(\.close) == [33, 53, 73], "drill: three openings, 20 s apart")
        check(FootprintDrill.schedule(openings: 0).isEmpty && FootprintDrill.schedule(openings: -2).isEmpty,
              "drill: none asked, none run")
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        check(Poll.due(lastFetch: nil, now: t0), "never fetched: due")
        check(!Poll.due(lastFetch: t0, now: t0 + 14), "fetched 14 s ago: fresh")
        check(Poll.due(lastFetch: t0, now: t0 + 15), "fetched 15 s ago: due")

        final class Count { var n = 0 }
        let calls = Count()
        let store = Store(fetch: {
            calls.n += 1
            try await Task.sleep(nanoseconds: 100_000_000)
            throw URLError(.cannotConnectToHost)
        }, readTrail: { nil }, watch: false)
        func spin(_ seconds: TimeInterval) {
            let end = Date() + seconds
            while Date() < end { RunLoop.main.run(mode: .default, before: Date() + 0.01) }
        }
        let running = { store.timers.filter(\.isValid).count }

        check(store.pollEvery == nil && running() == 0, "nothing runs before start")
        store.start()
        spin(0.3)
        check(calls.n == 1, "starting fetches at once (got \(calls.n))")
        check(store.lastFetchAt != nil, "the fetch is remembered")
        store.start()
        store.panelOpened()
        store.panelOpened()
        check(running() == 1 && store.timers.count == 1, "started four times, one timer")
        check(store.panelOpenings == 2, "each opening counted, for the footprint drill (got \(store.panelOpenings))")
        check(store.panelOpen, "open: the running rows' clock ticks")
        store.panelClosed()
        check(!store.panelOpen, "closed: the running rows' clock stops")
        store.panelOpened()
        check(store.panelOpen, "opened again: it ticks again")
        check(store.pollEvery == 60, "once a minute")
        spin(0.5)
        check(calls.n == 1, "no more fetches for the starts and openings right after it (got \(calls.n))")

        store.setScreensAsleep(true)
        check(store.pollEvery == 300 && running() == 1 && store.timers.count == 2, "asleep: one timer, every five minutes")
        spin(0.3)
        check(calls.n == 1, "falling asleep fetches nothing")
        store.setScreensAsleep(false)
        check(store.pollEvery == 60 && running() == 1, "awake again: once a minute, still one timer")
        spin(0.3)
        check(calls.n == 1, "waking within a minute of the last fetch doesn't fetch again")

        Task { await store.refresh() }
        Task { await store.refresh() }
        spin(0.5)
        check(calls.n == 2, "two refreshes at once make one fetch (got \(calls.n))")
        store.panelOpened()
        spin(0.3)
        check(calls.n == 2, "opening the panel right after a fetch doesn't fetch again")
        store.lastFetchAt = Date() - 20
        store.panelOpened()
        spin(0.3)
        check(calls.n == 3, "opening the panel 20 s after a fetch fetches")

        let made = store.timers.count
        store.seenChanged()
        check(store.timers.count == made && running() == 1, "nothing changed: no new timer")
        store.lastFetchAt = Date() - 30
        store.setScreensAsleep(true)
        store.setScreensAsleep(false)
        spin(0.3)
        check(calls.n == 3, "waking 30 s after a fetch: the minute's poll comes soon enough")
        store.lastFetchAt = Date() - 61
        store.setScreensAsleep(true)
        store.setScreensAsleep(false)
        spin(0.3)
        check(calls.n == 4, "waking a minute after the last fetch fetches at once")

        let asleep = Store(fetch: { throw URLError(.cannotConnectToHost) }, readTrail: { nil }, watch: false)
        asleep.setScreensAsleep(true)
        check(asleep.pollEvery == nil, "nothing runs before start, asleep or not")
        asleep.start()
        check(asleep.pollEvery == 300, "started while asleep: every five minutes")
        spin(0.2)
        for t in store.timers + asleep.timers { t.invalidate() }
    }

    // Headless verification: fetch once, render the panel to a PNG, exit.
    @MainActor
    static func renderPNG(to path: String) {
        let data = Api.fetchSync()
        let store = Store(preloaded: data, trail: StatusFile.read())
        let view = PanelView(store: store, bounded: false)
            .background(Color(nsColor: .windowBackgroundColor))
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        if let img = renderer.nsImage,
           let tiff = img.tiffRepresentation,
           let rep = NSBitmapImageRep(data: tiff),
           let png = rep.representation(using: .png, properties: [:]) {
            try? png.write(to: URL(fileURLWithPath: path))
            FileHandle.standardError.write("rendered \(img.size) → \(path)\n".data(using: .utf8)!)
        } else {
            FileHandle.standardError.write("render failed\n".data(using: .utf8)!)
        }
        exit(0)
    }
}
