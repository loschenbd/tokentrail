// Tokentrail — native macOS menu-bar app.
//
// A thin SwiftUI client over the local dashboard daemon. Polls
// `GET /api/today` on this user's 127.0.0.1 port every 60s and draws a
// glance: what today cost and where it's heading, how close a limit is,
// whether a cache is about to lapse, and the one finding worth a look. The
// daemon writes the words (src/dashboard/data/glance.ts), the same code that
// writes Today and Limits; this app draws them.
//
// Entry paths (see `Main.main`):
//   (default)                  run as a MenuBarExtra agent
//   --render-png P             fetch once, render the panel to PNG at path P,
//                              exit (headless verification via ImageRenderer;
//                              TT_APPEARANCE=dark renders it dark)
//   --selftest-notifications   the pure logic's checks (the release gate runs them)

import SwiftUI
import AppKit
import UserNotifications

// MARK: - Wire model (the parts of /api/today this app reads)

struct TodayResponse: Decodable {
    let todayUsd: Double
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
    // The glance. Nil from a daemon before it, or when it couldn't be built:
    // the panel then shows today's figure alone.
    let glance: Glance?
}

// "Running now" (src/dashboard/data/running.ts). The cache's expiry is
// inferred from the ledger unless Claude Code's statusline reported it
// (basis "reported"); all figures are estimates.
struct RunningSession: Decodable, Identifiable {
    let sessionId: String
    let title: String?
    let href: String
    let usd: Double
    let cache: RunningCache
    var id: String { sessionId }
}

struct RunningCache: Decodable {
    let ttl: String
    let expiresAt: String
    let warm: Bool
    let rebuildUsd: Double?
    let basis: String
    let from: String
}

// Claude subscription usage windows (src/services/claude-limits.ts): the
// weekly one for the menu-bar title, and the alerts to notify once each.
struct ClaudeLimits: Decodable {
    let weekly: LimitWindow?
    // Conditions that hold now (src/services/limit-alerts.ts), already
    // filtered by the user's alert settings. Notified once per id.
    let alerts: [LimitAlert]?
    let stale: Bool
}

struct LimitWindow: Decodable {
    let pct: Double
}

struct LimitAlert: Decodable {
    let id: String
    let title: String
    let body: String
}

// The budget, for its 80% and 100% notifications.
struct Budget: Decodable {
    let budgetUsd: Double
    let cycleStart: String
    let pctUsed: Double
    let sources: [SourceBudget]?
}

struct SourceBudget: Decodable, Identifiable {
    let key: String
    let label: String
    let pctUsed: Double
    var id: String { key }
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

// The glance (src/dashboard/data/glance.ts). Every sentence is the daemon's.
struct Glance: Decodable {
    // Today so far: the trail's own total, so the figure and the sparkline agree.
    let todayUsd: Double
    // "On pace for about $310. A usual Thursday ends near $220."
    let sentence: String
    let trail: GlanceTrail
    // The weekly limit and the 5-hour window; the budget when no limits are read.
    let gauges: [GlanceGauge]
    // Each tool with spend today, most first. Empty when only one has any; nil
    // from a daemon before it.
    let tools: [GlanceTool]?
    // "Limits as of 09:05; the last read failed", when they're stale.
    let limitsNote: String?
    let finding: GlanceFinding?
}

struct GlanceTrail: Decodable {
    let nowH: Double
    // [hour, running total] each quarter hour from midnight, then now.
    let line: [[Double]]
    // Running totals at hours 0...24 across a usual same weekday's middle half.
    let band: GlanceBand?
    // Where today ends if the rest goes the usual way; nil when that adds nothing.
    let projection: Double?
    // The range today is likely to end in; nil without a projection.
    let fan: GlanceRange?
}

struct GlanceRange: Decodable {
    let low: Double
    let high: Double
}

struct GlanceTool: Decodable, Identifiable {
    let key: String
    let label: String
    let usd: Double
    // Its share of today, 0...100.
    let share: Double
    let line: [[Double]]
    let projection: Projection?
    var id: String { key }

    struct Projection: Decodable {
        let usd: Double
        let low: Double
        let high: Double
    }
}

struct GlanceBand: Decodable {
    let p25: [Double]
    let p75: [Double]
}

struct GlanceGauge: Decodable, Identifiable {
    let key: String
    let label: String
    let pct: Double
    // Where a steady pace would be now, and the forecast at the end (hatched).
    let pace: Double?
    let forecast: Double?
    let figure: String
    let vsPace: VsPace?
    let resets: String
    let warn: String?
    var id: String { key }

    struct VsPace: Decodable {
        let text: String
        let over: Bool
    }
}

struct GlanceFinding: Decodable {
    let title: String
    let figure: String?
    // A dashboard path; Api.link puts this app's own base URL on it.
    let path: String
    let aside: String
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
    // cookie so edits made in the browser are accepted as this user's. The
    // token goes in the query, ahead of any #fragment (/#jump), which the
    // browser keeps across the daemon's redirect.
    static func link(_ url: URL) -> URL { link(url, token: token) }

    static func link(_ url: URL, token: String?) -> URL {
        guard let t = token, url.absoluteString.hasPrefix(base),
              var c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        c.queryItems = (c.queryItems ?? []) + [URLQueryItem(name: "tt", value: t)]
        return c.url ?? url
    }

    // A dashboard path ("/findings", "/session/…") on this app's own base URL.
    static func link(_ path: String) -> URL {
        link(URL(string: base + path) ?? URL(string: base)!)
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
    /// When `today` last came back from the daemon. The self-test sets it to age an answer.
    @Published var lastGoodAt: Date?

    /// When the shown figures were read, if they're stale (Freshness); nil when current.
    func staleSince(now: Date = Date()) -> Date? {
        today == nil ? nil : Freshness.staleSince(lastGood: lastGoodAt, failing: error != nil, now: now)
    }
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
            lastGoodAt = Date()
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

    /// Today so far: the glance's figure, which its sparkline draws, else the
    /// older total. Nil before the first answer.
    var todayFigure: Double? {
        today.map { $0.glance?.todayUsd ?? $0.todayUsd }
    }
}

// MARK: - Menu-bar title

// The title carries today and the weekly limit ("~$184 · 41%"), and the
// panel's menu switches either off. The tilde is "estimated": every cost
// Tokentrail shows is one. With both off, the label is the mark alone.
//
// A title stays put when the daemon stops answering, but it says when its
// figures are from ("~$184 · 41% · as of 14:02"), so an old number never
// passes for a current one. Once the day has turned, yesterday's total isn't
// today's, so the title goes back to the dash.
enum MenuTitle {
    static let todayKey = "tt.title.today"
    static let weeklyKey = "tt.title.weekly"

    /// `asOf`: when the figures were read, if they're stale (Freshness.staleSince).
    static func text(todayUsd: Double?, weeklyPct: Double?, showToday: Bool, showWeekly: Bool,
                     asOf: Date? = nil, now: Date = Date(), calendar: Calendar = .current,
                     time: (Date) -> String = Fmt.time) -> String? {
        if let asOf, !calendar.isDate(asOf, inSameDayAs: now) {
            return showToday ? "$—" : showWeekly ? "—" : nil
        }
        var parts: [String] = []
        if showToday { parts.append(todayUsd.map { "~" + Fmt.money($0) } ?? "$—") }
        if showWeekly, let w = weeklyPct { parts.append(Fmt.pct(w)) }
        if parts.isEmpty { return nil }
        if let asOf { parts.append("as of \(time(asOf))") }
        return parts.joined(separator: " · ")
    }

    /// What VoiceOver reads, whichever parts are shown.
    static func spoken(todayUsd: Double?, weeklyPct: Double?, asOf: Date? = nil, now: Date = Date(),
                       calendar: Calendar = .current, time: (Date) -> String = Fmt.time) -> String {
        if let asOf, !calendar.isDate(asOf, inSameDayAs: now) {
            return "Tokentrail: no figures for today. The dashboard isn't answering"
        }
        let today = todayUsd.map { "About \(Fmt.money($0)) today, estimated" } ?? "Tokentrail: no figures yet"
        let weekly = weeklyPct.map { ". Weekly limit \(Fmt.pct($0)) used" } ?? ""
        let stamp = asOf.map { ". As of \(time($0)); the dashboard isn't answering" } ?? ""
        return today + weekly + stamp
    }
}

// When figures count as stale: the latest fetch failed and the last good
// answer is over two minutes old. One missed poll (a daemon restarting onto
// an upgrade) doesn't mark them; two do. Asking "did it fail" too means a
// screen waking after five-minute polls doesn't flash a stamp before its
// first fresh answer lands.
enum Freshness {
    static let after: TimeInterval = 2 * 60

    /// When the shown figures were read, if they're stale; nil when current.
    static func staleSince(lastGood: Date?, failing: Bool, now: Date) -> Date? {
        guard failing, let lastGood, now.timeIntervalSince(lastGood) > after else { return nil }
        return lastGood
    }

    /// The panel's line over stale figures.
    static func note(asOf: Date, error: String?, now: Date = Date(), calendar: Calendar = .current,
                     time: (Date) -> String = Fmt.time) -> String {
        let when = calendar.isDate(asOf, inSameDayAs: now) ? time(asOf) : Fmt.dayTime(asOf)
        return "These figures are from \(when): \(error ?? "the dashboard isn't answering")."
    }
}

// MARK: - Glance pieces (pure, so the self-test can check them)

// A live session's cache, in a line and a bar: the bar is the time left as a
// share of the cache's life, and turns to warning in its last minute.
enum CacheLine {
    static let soon: TimeInterval = 60

    // The words the dashboard's Running now uses (render/running.ts).
    static func text(warm: Bool, left: TimeInterval, rebuildUsd: Double?) -> (text: String, soon: Bool, lapsed: Bool) {
        let rebuild = rebuildUsd.map(Fmt.usd)
        if !warm || left <= 0 {
            return ("cache lapsed" + (rebuild.map { " · the next call rewrites it: ≈ \($0)" } ?? ""), false, true)
        }
        let line = "cache \(Fmt.clock(left)) left" + (rebuild.map { " · rebuild ≈ \($0) if it lapses" } ?? "")
        return (line, left < soon, false)
    }

    /// The order the panel lists live sessions in: warm caches first, the
    /// one with least time left on top, then the lapsed ones as they came.
    static func order(_ list: [RunningSession], now: Date) -> [RunningSession] {
        func left(_ s: RunningSession) -> TimeInterval? {
            guard s.cache.warm, let at = Fmt.isoDate(s.cache.expiresAt) else { return nil }
            let l = at.timeIntervalSince(now)
            return l > 0 ? l : nil
        }
        let warm = list.compactMap { s in left(s).map { (s, $0) } }.sorted { $0.1 < $1.1 }.map(\.0)
        let lapsed = list.filter { left($0) == nil }
        return warm + lapsed
    }

    /// Time left over the cache's life (five minutes, or an hour), 0...1.
    static func fraction(left: TimeInterval, ttl: String) -> Double {
        let life: TimeInterval = ttl == "1h" ? 3600 : 300
        return min(1, max(0, left / life))
    }
}

// The sparkline's frame: hours across, dollars up from zero to the highest
// of today, the usual band and the projection. Inset so the line's ends and
// the now dot aren't clipped.
enum Spark {
    static let inset: CGFloat = 4

    static func top(_ t: GlanceTrail) -> Double {
        let line = t.line.compactMap { $0.count == 2 ? $0[1] : nil }.max() ?? 0
        let band = t.band?.p75.max() ?? 0
        return max(1, line, band, t.projection ?? 0)
    }

    // With tools, the band is left off and the fans take its place.
    static func top(_ t: GlanceTrail, tools: [GlanceTool]) -> Double {
        let line = t.line.compactMap { $0.count == 2 ? $0[1] : nil }.max() ?? 0
        return max(1, line, t.fan?.high ?? 0, tools.compactMap { $0.projection?.high }.max() ?? 0)
    }

    static func point(h: Double, usd: Double, top: Double, size: CGSize) -> CGPoint {
        let w = size.width - 2 * inset
        let ht = size.height - 2 * inset
        let x = inset + w * CGFloat(min(24, max(0, h)) / 24)
        let y = inset + ht * CGFloat(1 - min(1, max(0, usd / top)))
        return CGPoint(x: x, y: y)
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
    // Whole dollars, as the dashboard writes them; cents under $10 when
    // there are any ("$3.40", "$184", "$1,204").
    static func money(_ n: Double) -> String {
        if n > 0 && n < 10 && n.truncatingRemainder(dividingBy: 1) != 0 { return usd(n) }
        return "$" + Int(n.rounded()).formatted()
    }
    static func pct(_ n: Double) -> String { "\(Int(n.rounded()))%" }
    // A time of day in the person's own style ("14:02" or "2:02 PM").
    static func time(_ d: Date) -> String { d.formatted(date: .omitted, time: .shortened) }
    // A weekday and time, for a stamp from an earlier day ("Sun 23:58").
    static func dayTime(_ d: Date) -> String {
        d.formatted(.dateTime.weekday(.abbreviated).hour().minute())
    }
    // Seconds left as "4:05".
    static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds.rounded(.up)))
        return "\(s / 60):" + String(format: "%02d", s % 60)
    }
    private static let iso: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    static func isoDate(_ s: String) -> Date? {
        iso.date(from: s) ?? ISO8601DateFormatter().date(from: s)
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

// The dashboard's colours (src/dashboard/tokens.ts), paper and night. Chosen
// by the view's colour scheme, so a headless render can be either.
struct Palette {
    let dark: Bool
    init(_ scheme: ColorScheme) { dark = scheme == .dark }
    private func pick(_ light: String, _ night: String) -> Color { Color(hex: dark ? night : light) }
    var ink: Color { pick("#2a2825", "#ebe8e2") }
    var accent: Color { pick("#5f6f5e", "#9aab97") }
    var warm: Color { pick("#c9916b", "#d4a07a") }
    var warmDeep: Color { pick("#8f4f38", "#b87d5c") }
    var warnInk: Color { pick("#87601c", "#d8b06a") }
    var track: Color { dark ? Color.white.opacity(0.12) : Color.black.opacity(0.08) }
    var band: Color { accent.opacity(dark ? 0.24 : 0.17) }
    // Each tool's own colour (tokens.ts TOOLS); ink for one this app doesn't know.
    func tool(_ key: String) -> Color { ToolMark.hex(key, dark: dark).map { Color(hex: $0) } ?? ink }
    var sageWash: Color { accent.opacity(dark ? 0.2 : 0.13) }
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

// MARK: - Sparkline and gauge

// Today's running total against a usual same weekday's middle half, with a
// dashed run to where today ends if the rest goes the usual way. The
// sentence above it says the same in words, so it's hidden from VoiceOver.
struct Sparkline: View {
    let trail: GlanceTrail
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = Palette(scheme)
        Canvas { ctx, size in
            let top = Spark.top(trail)
            func pt(_ h: Double, _ v: Double) -> CGPoint { Spark.point(h: h, usd: v, top: top, size: size) }
            if let b = trail.band, b.p25.count == 25, b.p75.count == 25 {
                var band = Path()
                band.move(to: pt(0, b.p75[0]))
                for i in 1...24 { band.addLine(to: pt(Double(i), b.p75[i])) }
                for i in stride(from: 24, through: 0, by: -1) { band.addLine(to: pt(Double(i), b.p25[i])) }
                band.closeSubpath()
                ctx.fill(band, with: .color(p.band))
            }
            let pts = trail.line.compactMap { $0.count == 2 ? pt($0[0], $0[1]) : nil }
            guard let last = pts.last else { return }
            if let proj = trail.projection {
                var run = Path()
                run.move(to: last)
                run.addLine(to: pt(24, proj))
                ctx.stroke(run, with: .color(p.ink.opacity(0.6)), style: StrokeStyle(lineWidth: 1.3, dash: [3, 4]))
            }
            var line = Path()
            line.addLines(pts)
            ctx.stroke(line, with: .color(p.ink), style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            ctx.fill(Path(ellipseIn: CGRect(x: last.x - 3.5, y: last.y - 3.5, width: 7, height: 7)), with: .color(p.ink))
        }
        .frame(height: 54)
        .accessibilityHidden(true)
    }
}

// The same day by tool: one line for each in its company's colour, one in sage
// for them all, and a fan from each out to where it's likely to end. No usual
// band: it describes every tool together. The rows below say the figures.
struct ToolSparkline: View {
    let trail: GlanceTrail
    let tools: [GlanceTool]
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = Palette(scheme)
        Canvas { ctx, size in
            let top = Spark.top(trail, tools: tools)
            func pt(_ h: Double, _ v: Double) -> CGPoint { Spark.point(h: h, usd: v, top: top, size: size) }
            struct Series { let color: Color; let line: [[Double]]; let end: Double?; let low: Double; let high: Double }
            let all = Series(color: p.accent, line: trail.line, end: trail.projection, low: trail.fan?.low ?? 0, high: trail.fan?.high ?? 0)
            let series = [all] + tools.map {
                Series(color: p.tool($0.key), line: $0.line, end: $0.projection?.usd, low: $0.projection?.low ?? 0, high: $0.projection?.high ?? 0)
            }
            let ends = series.map { s in s.line.last.flatMap { $0.count == 2 ? pt($0[0], $0[1]) : nil } }
            // Every fan before any line, so none covers one.
            for (s, end) in zip(series, ends) {
                guard let end, s.end != nil, s.high > s.low else { continue }
                var fan = Path()
                fan.addLines([end, pt(24, s.high), pt(24, s.low)])
                fan.closeSubpath()
                ctx.fill(fan, with: .color(s.color.opacity(p.dark ? 0.22 : 0.18)))
            }
            for (s, end) in zip(series, ends).reversed() {
                guard let end else { continue }
                if let to = s.end {
                    var run = Path()
                    run.move(to: end)
                    run.addLine(to: pt(24, to))
                    ctx.stroke(run, with: .color(s.color), style: StrokeStyle(lineWidth: 1.2, dash: [3, 4]))
                }
                var line = Path()
                line.addLines(s.line.compactMap { $0.count == 2 ? pt($0[0], $0[1]) : nil })
                ctx.stroke(line, with: .color(s.color), style: StrokeStyle(lineWidth: 1.8, lineCap: .round, lineJoin: .round))
                ctx.fill(Path(ellipseIn: CGRect(x: end.x - 3, y: end.y - 3, width: 6, height: 6)), with: .color(s.color))
            }
        }
        .frame(height: 84)
        .accessibilityHidden(true)
    }
}

// Each tool's mark and colours, as the dashboard has them
// (src/dashboard/lib/tools.ts and tokens.ts; tests/tool-icons.test.ts holds
// the two to each other). AppKit reads SVG itself, so the marks stay as they
// are there. The marks belong to their companies.
enum ToolMark {
    static func hex(_ key: String, dark: Bool) -> String? {
        switch key {
        case "claude": return "#D97757"
        case "codex": return dark ? "#7A9DFF" : "#3941FF"
        case "cursor": return dark ? "#F7F7F4" : "#14120B"
        case "copilot": return dark ? "#B870FF" : "#8534F3"
        default: return nil
        }
    }

    private static let paths: [String: String] = [
        "claude": "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 0 1 -.104 -.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
        "codex": "M9.064 3.344a4.578 4.578 0 0 1 2.285 -.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09 .09 0 0 0 .043 0 4.55 4.55 0 0 1 3.046 .275l.047.022.116.057a4.581 4.581 0 0 1 2.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 0 1 -.134 1.223 .123 .123 0 0 0 .03 .115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 0 1 -2.201 1.388 .123 .123 0 0 0 -.081 .076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107 .107 0 0 0 -.105 -.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 0 1 -1.945 -.466 4.544 4.544 0 0 1 -1.61 -1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 0 1 -.37 -.961 4.582 4.582 0 0 1 -.014 -2.298 .124 .124 0 0 0 .006 -.056 .085 .085 0 0 0 -.027 -.048 4.467 4.467 0 0 1 -1.034 -1.651 3.896 3.896 0 0 1 -.251 -1.192 5.189 5.189 0 0 1 .141 -1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098 .098 0 0 0 .065 -.066 4.51 4.51 0 0 1 .829 -1.615 4.535 4.535 0 0 1 1.837 -1.388zm3.482 10.565a.637 .637 0 0 0 0 1.272h3.636a.637 .637 0 1 0 0 -1.272h-3.636zM8.462 9.23a.637 .637 0 0 0 -1.106 .631l1.272 2.224-1.266 2.136a.636 .636 0 1 0 1.095 .649l1.454-2.455a.636 .636 0 0 0 .005 -.64L8.462 9.23z",
        "cursor": "M22.106 5.68L12.5.135a.998 .998 0 0 0 -.998 0L1.893 5.68a.84 .84 0 0 0 -.419 .726v11.186c0 .3.16.577.42.727l9.607 5.547a.999 .999 0 0 0 .998 0l9.608-5.547a.84 .84 0 0 0 .42 -.727V6.407a.84 .84 0 0 0 -.42 -.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59 .59 0 0 0 -.295 -.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z",
        "copilot": "M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 0 0 -.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854 .854 0 0 0 .51 -.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964 .964 0 0 1 -.976 -.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964 .964 0 0 1 -.976 -.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 0 1 -.014 .25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 0 0 -.84 -.044z",
    ]

    static func svg(_ key: String, dark: Bool) -> String? {
        guard let d = paths[key], let color = hex(key, dark: dark) else { return nil }
        let codex = key == "codex"
        let grad = codex
            ? "<defs><linearGradient id=\"g\" gradientUnits=\"userSpaceOnUse\" x1=\"12\" x2=\"12\" y1=\"3\" y2=\"21\"><stop offset=\"0\" stop-color=\"#B1A7FF\"/><stop offset=\"0.5\" stop-color=\"#7A9DFF\"/><stop offset=\"1\" stop-color=\"#3941FF\"/></linearGradient></defs>"
            : ""
        let box = codex ? "2.2 2.2 19.6 19.6" : "0 0 24 24"
        return "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"24\" height=\"24\" viewBox=\"\(box)\">\(grad)<path fill-rule=\"evenodd\" fill=\"\(codex ? "url(#g)" : color)\" d=\"\(d)\"/></svg>"
    }

    // Read once for each mark and appearance, not on every draw.
    private static var cache: [String: NSImage] = [:]
    @MainActor
    static func image(_ key: String, dark: Bool) -> NSImage? {
        let id = "\(key)-\(dark)"
        if let hit = cache[id] { return hit }
        guard let s = svg(key, dark: dark), let img = NSImage(data: Data(s.utf8)) else { return nil }
        cache[id] = img
        return img
    }
}

// A gauge as on Limits: the fill is what's used, the tick where a steady
// pace would be now, the hatching where the forecast ends it. Warm when the
// forecast passes the limit.
struct GaugeBar: View {
    let gauge: GlanceGauge
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = Palette(scheme)
        let hot = (gauge.forecast ?? 0) > 100
        // Ochre, not clay: clay is a shade from Claude's own orange.
        let tint = hot ? p.warnInk : p.accent
        GeometryReader { geo in
            let w = geo.size.width
            let x = { (v: Double) in w * CGFloat(min(100, max(0, v)) / 100) }
            ZStack(alignment: .leading) {
                Capsule().fill(p.track).frame(height: 6)
                if let f = gauge.forecast, f > gauge.pct {
                    Hatch(color: tint)
                        .frame(width: max(0, x(f) - x(gauge.pct)), height: 6)
                        .offset(x: x(gauge.pct))
                        .opacity(0.55)
                }
                if gauge.pct > 0 {
                    Capsule().fill(tint).frame(width: max(6, x(gauge.pct)), height: 6)
                }
                if let pace = gauge.pace {
                    RoundedRectangle(cornerRadius: 1)
                        .fill(p.ink.opacity(0.55))
                        .frame(width: 2, height: 14)
                        .offset(x: x(pace) - 1)
                }
            }
            .frame(width: w, height: geo.size.height)
        }
        .frame(height: 14)
    }
}

// Stripes at 135°, as the dashboard's hatching.
struct Hatch: View {
    let color: Color
    var body: some View {
        Canvas { ctx, size in
            var stripes = Path()
            var x = -size.height
            while x < size.width {
                stripes.move(to: CGPoint(x: x, y: size.height))
                stripes.addLine(to: CGPoint(x: x + size.height, y: 0))
                x += 5
            }
            ctx.stroke(stripes, with: .color(color), lineWidth: 2)
        }
        .clipped()
    }
}

// MARK: - Panel

struct PanelView: View {
    @ObservedObject var store: Store
    // The live app caps the panel's height and scrolls the overflow. The
    // headless --render-png path passes false, so the whole panel renders
    // to one image and the menu is drawn as its button alone.
    var bounded: Bool = true
    @AppStorage(MenuTitle.todayKey) private var titleToday = true
    @AppStorage(MenuTitle.weeklyKey) private var titleWeekly = true
    @Environment(\.colorScheme) private var scheme

    // Measured intrinsic height of the body. A ScrollView reports no intrinsic
    // height, so inside the self-sizing MenuBarExtra .window panel it would
    // collapse to nothing: the content is measured and the ScrollView given a
    // concrete height (capped at maxScrollHeight) instead.
    @State private var scrollBodyHeight: CGFloat = 0

    private struct ScrollContentHeightKey: PreferenceKey {
        static var defaultValue: CGFloat = 0
        static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
    }

    private var palette: Palette { Palette(scheme) }

    var body: some View {
        // The glance scrolls if it must; the footer stays pinned.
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
            footer
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
        }
        .frame(width: 340)
    }

    private var scrollBody: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let s = store.trail, !StatusFile.panelIssues(s, app: StatusFile.appVersion).isEmpty {
                trailHealthView(s)
                Divider()
            }
            if let t = store.today {
                if let asOf = store.staleSince() {
                    Text(Freshness.note(asOf: asOf, error: store.error))
                        .font(.callout).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                head(t)
                if let g = t.glance {
                    if let tools = g.tools, !tools.isEmpty { toolRows(tools); Divider() }
                    if !g.gauges.isEmpty { gauges(g) }
                }
                if let r = t.running, !r.isEmpty { Divider(); runningNow(r) }
                if let f = t.glance?.finding { Divider(); finding(f) }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Tokentrail").font(.headline)
                    Text(store.error ?? "loading…")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 14)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // Cap the scroll area to the screen (leaving room for the pinned footer and
    // the menu-bar gap), clamped so it's sane on both laptop and large displays.
    private var maxScrollHeight: CGFloat {
        let screenH = NSScreen.main?.visibleFrame.height ?? 900
        return min(max(screenH - 200, 400), 780)
    }

    // Today's figure, where it's heading in a sentence, and the sparkline.
    private func head(_ t: TodayResponse) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(Fmt.money(t.glance?.todayUsd ?? t.todayUsd))
                    .font(.system(size: 34, weight: .regular, design: .serif))
                    .monospacedDigit()
                Spacer()
                Text("today, estimated").font(.system(size: 12.5)).foregroundStyle(.secondary)
            }
            if let g = t.glance {
                Text(g.sentence)
                    .font(.system(size: 13)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if let tools = g.tools, !tools.isEmpty {
                    ToolSparkline(trail: g.trail, tools: tools).padding(.top, 4)
                } else {
                    Sparkline(trail: g.trail).padding(.top, 4)
                }
            }
        }
    }

    // "✳ Claude Code ▬▬▬▬░░ $19": today by tool, the bar its share of today.
    private func toolRows(_ tools: [GlanceTool]) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(tools) { t in
                HStack(spacing: 8) {
                    Group {
                        if let img = ToolMark.image(t.key, dark: palette.dark) {
                            Image(nsImage: img).resizable().interpolation(.high)
                        } else {
                            Circle().fill(palette.tool(t.key)).padding(3)
                        }
                    }
                    .frame(width: 15, height: 15)
                    .accessibilityHidden(true)
                    Text(t.label).font(.system(size: 12.5)).frame(width: 78, alignment: .leading)
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(palette.track)
                            Capsule().fill(palette.tool(t.key))
                                .frame(width: max(4, geo.size.width * CGFloat(min(100, max(0, t.share)) / 100)))
                        }
                    }
                    .frame(height: 6)
                    .accessibilityHidden(true)
                    Text(Fmt.money(t.usd)).font(.system(size: 12.5, weight: .medium)).monospacedDigit()
                        .frame(minWidth: 46, alignment: .trailing)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }

    private func gauges(_ g: Glance) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            // Beside other tools, say whose limits these are.
            if g.tools?.isEmpty == false, g.gauges.contains(where: { $0.key != "budget" }) {
                Text("Claude limits").font(.system(size: 14, weight: .medium, design: .serif)).foregroundStyle(.secondary)
            }
            ForEach(g.gauges) { gauge in gaugeRow(gauge) }
            if let note = g.limitsNote {
                Text(note).font(.system(size: 11)).foregroundStyle(.tertiary)
            }
        }
    }

    // "Weekly ▬▬▬▬|▬░░ 41%", then "6 points under pace · resets Mon 09:00".
    private func gaugeRow(_ g: GlanceGauge) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 10) {
                Text(g.label).font(.system(size: 12.5)).foregroundStyle(.secondary)
                    .frame(width: 62, alignment: .leading)
                GaugeBar(gauge: g)
                Text(g.figure).font(.system(size: 12.5, weight: .medium)).monospacedDigit()
                    .frame(minWidth: 38, alignment: .trailing)
            }
            if g.vsPace != nil || !g.resets.isEmpty {
                let vs = Text(g.vsPace?.text ?? "")
                    .foregroundColor(g.vsPace?.over == true ? palette.warmDeep : .secondary)
                let rest = Text((g.vsPace != nil && !g.resets.isEmpty ? " · " : "") + g.resets)
                    .foregroundColor(.secondary)
                Text("\(vs)\(rest)")
                    .font(.system(size: 12))
                    .padding(.leading, 72)
            }
            if let warn = g.warn {
                Text(warn)
                    .font(.system(size: 12)).foregroundStyle(palette.warmDeep)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 72)
            }
        }
    }

    private func sectionHead(_ name: String, aside: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(name).font(.system(size: 14, weight: .medium, design: .serif)).foregroundStyle(.secondary)
            Spacer()
            Text(aside).font(.system(size: 12)).foregroundStyle(.secondary)
        }
    }

    // Live Claude Code sessions: cost so far and how long the prompt cache
    // has left. One TimelineView ticks every row each second while the panel
    // is open, and only then (store.panelOpen); the list itself refreshes
    // with each fetch.
    private func runningNow(_ list: [RunningSession]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            sectionHead("Running now", aside: "Claude Code · \(list.count) live")
            if store.panelOpen {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in runningRows(list, now: ctx.date) }
            } else {
                runningRows(list, now: Date())
            }
        }
    }

    // Three at most; the rest are a line away, on Today.
    private func runningRows(_ list: [RunningSession], now: Date) -> some View {
        let shown = CacheLine.order(list, now: now).prefix(3)
        return VStack(alignment: .leading, spacing: 4) {
            ForEach(shown) { s in runningRow(s, now: now) }
            if list.count > shown.count {
                Link(destination: Api.link("/#running-card")) {
                    Text("\(list.count - shown.count) more on Today")
                        .font(.system(size: 12)).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverHighlight()
            }
        }
    }

    private func runningRow(_ s: RunningSession, now: Date) -> some View {
        let left = Fmt.isoDate(s.cache.expiresAt).map { $0.timeIntervalSince(now) } ?? 0
        let line = CacheLine.text(warm: s.cache.warm, left: left, rebuildUsd: s.cache.rebuildUsd)
        let frac = line.lapsed ? 0 : CacheLine.fraction(left: left, ttl: s.cache.ttl)
        let inferred = s.cache.basis != "reported"
        let ttl = s.cache.ttl == "1h" ? "1-hour" : "5-minute"
        let fromClock = Fmt.isoDate(s.cache.from).map { $0.formatted(date: .omitted, time: .shortened) } ?? "its last call"
        let how = inferred
            ? "Inferred: a \(ttl) cache, judged from this session's cache writes and counted from its last main-thread call at \(fromClock). Transcripts don't record when a cache expires."
            : "As Claude Code's statusline reported it: a \(ttl) cache."
        let p = palette
        return Link(destination: Api.link(URL(string: s.href) ?? Api.link("/"))) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline) {
                    Text(s.title ?? "Untitled session")
                        .font(.system(size: 12.5, weight: .medium))
                        .lineLimit(1).truncationMode(.tail)
                    Spacer(minLength: 8)
                    Text(Fmt.usd(s.usd)).font(.system(size: 15, design: .serif)).monospacedDigit()
                }
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(p.track)
                        if frac > 0 {
                            Capsule().fill(line.soon ? p.warnInk : p.warm)
                                .frame(width: max(4, geo.size.width * CGFloat(frac)))
                        }
                    }
                }
                .frame(height: 4)
                // Inferred figures carry a dotted underline, as on the dashboard.
                Text(line.text)
                    .font(.system(size: 12)).monospacedDigit()
                    .foregroundStyle(line.soon ? p.warnInk : line.lapsed ? p.warmDeep : Color.secondary)
                    .underline(inferred, pattern: .dot)
                    .help(how)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverHighlight()
    }

    // The finding Today leads with: what happened, what it's worth, and a
    // way to it.
    private func finding(_ f: GlanceFinding) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            sectionHead("Findings", aside: f.aside)
            Link(destination: Api.link(f.path)) {
                HStack(alignment: .firstTextBaseline) {
                    Text(f.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    if let fig = f.figure {
                        Text(fig).font(.system(size: 15, design: .serif)).monospacedDigit()
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverHighlight()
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

    // Open Tokentrail (⌘O); Jump to… (⌘K), which opens the dashboard with its
    // search open (/#jump); and a menu for the title, Settings and Quit.
    private var footer: some View {
        HStack(spacing: 6) {
            // Its own width (an even split cuts "Open Tokentrail" short); Jump
            // to… takes the rest.
            footerKey("Open Tokentrail", key: "o", path: "/", filled: true)
                .fixedSize(horizontal: true, vertical: false)
            footerKey("Jump to…", key: "k", path: "/#jump", filled: false)
                .help("Find a project, feature, PR, session or day on the dashboard")
            if bounded {
                Menu {
                    Toggle("Today in the menu bar", isOn: $titleToday)
                    Toggle("Weekly limit in the menu bar", isOn: $titleWeekly)
                    Divider()
                    Button("Settings…") { NSWorkspace.shared.open(Api.link("/settings")) }
                    Divider()
                    Button("Quit Tokentrail") { NSApplication.shared.terminate(nil) }
                } label: {
                    Image(systemName: "ellipsis.circle")
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("The menu-bar title, Settings and Quit")
            } else {
                // ImageRenderer can't draw an AppKit menu button: its glyph stands in.
                Image(systemName: "ellipsis.circle").foregroundStyle(.secondary)
            }
        }
    }

    // One of the footer's two keys: a dashboard link with its ⌘ shortcut
    // written on it.
    private func footerKey(_ title: String, key: Character, path: String, filled: Bool) -> some View {
        Button { NSWorkspace.shared.open(Api.link(path)) } label: {
            HStack(spacing: 4) {
                Text(title).lineLimit(1)
                Spacer(minLength: 14)
                Text("⌘" + String(key).uppercased()).foregroundStyle(.secondary)
            }
            .font(.system(size: 13))
            .padding(.horizontal, 10)
            .frame(maxWidth: .infinity, minHeight: 30)
            .background(RoundedRectangle(cornerRadius: 7).fill(filled ? palette.sageWash : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .keyboardShortcut(KeyEquivalent(key), modifiers: .command)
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
            MenuLabel(store: store)
        }
        .menuBarExtraStyle(.window)
    }
}

// The menu-bar item: today and the weekly limit as plain figures, whichever
// the panel's menu leaves on, or the mark alone with both off.
struct MenuLabel: View {
    @ObservedObject var store: Store
    @AppStorage(MenuTitle.todayKey) private var showToday = true
    @AppStorage(MenuTitle.weeklyKey) private var showWeekly = true

    var body: some View {
        let weekly = store.today?.limits?.weekly?.pct
        // Drawn again whenever the store publishes, a failed fetch's error
        // included, so the stamp appears on the poll that makes it stale.
        let now = Date()
        let asOf = store.staleSince(now: now)
        Group {
            if let title = MenuTitle.text(todayUsd: store.todayFigure, weeklyPct: weekly,
                                          showToday: showToday, showWeekly: showWeekly, asOf: asOf, now: now) {
                Text(title)
            } else {
                Image(systemName: "point.topleft.down.to.point.bottomright.curvepath")
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(MenuTitle.spoken(todayUsd: store.todayFigure, weeklyPct: weekly, asOf: asOf, now: now))
        // The label is drawn at launch, so the title and the alerts don't
        // wait for the panel's first opening.
        .onAppear {
            store.start()
            FootprintDrill.startIfAsked(store)
        }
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
        runGlanceSelftest(check)
        runPollSelftest(check)
        FileHandle.standardError.write("selftest-notifications OK\n".data(using: .utf8)!)
        exit(0)
    }

    // The glance: the title, the cache line, the sparkline's frame, and that
    // the daemon's payload decodes, from an older daemon's too.
    @MainActor
    static func runGlanceSelftest(_ check: (Bool, String) -> Void) {
        // The title: today and the weekly limit, each of which can be off.
        check(MenuTitle.text(todayUsd: 184.4, weeklyPct: 41.4, showToday: true, showWeekly: true) == "~$184 · 41%", "both")
        check(MenuTitle.text(todayUsd: 184.4, weeklyPct: 41.4, showToday: true, showWeekly: false) == "~$184", "today alone")
        check(MenuTitle.text(todayUsd: 184.4, weeklyPct: 41.4, showToday: false, showWeekly: true) == "41%", "the weekly limit alone")
        check(MenuTitle.text(todayUsd: 184.4, weeklyPct: nil, showToday: true, showWeekly: true) == "~$184", "no limits read: today alone")
        check(MenuTitle.text(todayUsd: nil, weeklyPct: nil, showToday: true, showWeekly: true) == "$—", "no figures yet")
        check(MenuTitle.text(todayUsd: 184.4, weeklyPct: 41.4, showToday: false, showWeekly: false) == nil, "both off: the mark")
        check(MenuTitle.text(todayUsd: 3.4, weeklyPct: nil, showToday: true, showWeekly: false) == "~$3.40", "cents under $10")
        check(MenuTitle.spoken(todayUsd: 184.4, weeklyPct: 41.4) == "About $184 today, estimated. Weekly limit 41% used", "spoken")
        check(Fmt.money(1204) == "$1,204" || Fmt.money(1204) == "$1.204" || Fmt.money(1204) == "$1 204", "thousands group")
        check(Fmt.money(7) == "$7" && Fmt.money(0) == "$0", "whole dollars stay whole")

        // Stale figures: the title says when they're from, and after midnight
        // yesterday's total isn't today's.
        var utc = Calendar(identifier: .gregorian)
        utc.timeZone = TimeZone(identifier: "UTC")!
        let noon = Date(timeIntervalSince1970: 1_800_014_400) // 2027-01-15 12:00 UTC
        let read = noon - 3 * 60
        let hhmm: (Date) -> String = { d in
            let c = utc.dateComponents([.hour, .minute], from: d)
            return String(format: "%02d:%02d", c.hour!, c.minute!)
        }
        func title(_ asOf: Date?, today: Bool = true, weekly: Bool = true, at now: Date = noon) -> String? {
            MenuTitle.text(todayUsd: 184.4, weeklyPct: 41.4, showToday: today, showWeekly: weekly,
                           asOf: asOf, now: now, calendar: utc, time: hhmm)
        }
        check(title(nil) == "~$184 · 41%", "current figures: no stamp")
        check(title(read) == "~$184 · 41% · as of 11:57", "stale: the time they're from (got \(title(read) ?? "nil"))")
        check(title(read, weekly: false) == "~$184 · as of 11:57", "stale, today alone")
        check(title(read, today: false) == "41% · as of 11:57", "stale, the weekly limit alone")
        check(title(read, today: false, weekly: false) == nil, "both off: the mark, stale or not")
        let late = Date(timeIntervalSince1970: 1_800_000_000 - 3600) // 2027-01-15 07:00 UTC
        check(title(late - 8 * 3600) == "$—", "from yesterday: the dash, not yesterday's total as today's")
        check(title(late - 8 * 3600, today: false) == "—", "from yesterday, the weekly limit alone: its dash")
        check(MenuTitle.spoken(todayUsd: 184.4, weeklyPct: 41.4, asOf: read, now: noon, calendar: utc, time: hhmm)
              == "About $184 today, estimated. Weekly limit 41% used. As of 11:57; the dashboard isn't answering", "spoken, stale")
        check(MenuTitle.spoken(todayUsd: 184.4, weeklyPct: 41.4, asOf: late - 8 * 3600, now: noon, calendar: utc, time: hhmm)
              == "Tokentrail: no figures for today. The dashboard isn't answering", "spoken, from yesterday")
        check(Freshness.staleSince(lastGood: noon - 60, failing: true, now: noon) == nil, "one missed poll: still current")
        check(Freshness.staleSince(lastGood: noon - 121, failing: true, now: noon) == noon - 121, "two: stale")
        check(Freshness.staleSince(lastGood: noon - 600, failing: false, now: noon) == nil,
              "old but the daemon answers (a screen just woke): not stale")
        check(Freshness.staleSince(lastGood: nil, failing: true, now: noon) == nil, "no answer yet: the dash says it")
        check(Freshness.note(asOf: read, error: "dashboard not running", now: noon, calendar: utc, time: hhmm)
              == "These figures are from 11:57: dashboard not running.", "the panel's line")
        let answer = try? JSONDecoder().decode(TodayResponse.self, from: Data(#"{"todayUsd":12.5,"limits":null,"budget":null}"#.utf8))
        let stub = Store(preloaded: answer, fetch: { throw URLError(.cannotConnectToHost) }, readTrail: { nil }, watch: false)
        stub.lastGoodAt = noon - 300
        check(stub.staleSince(now: noon) == nil, "the store: an answer, no failure yet")
        stub.error = "dashboard not running"
        check(stub.staleSince(now: noon) == noon - 300, "the store: a failure on an old answer is stale")
        stub.today = nil
        check(stub.staleSince(now: noon) == nil, "the store: nothing shown, nothing stale")

        // A live session's cache: warm, its last minute, lapsed.
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        check(CacheLine.text(warm: true, left: 192, rebuildUsd: 1.4) == ("cache 3:12 left · rebuild ≈ $1.40 if it lapses", false, false), "warm")
        check(CacheLine.text(warm: true, left: 52, rebuildUsd: 0.9) == ("cache 0:52 left · rebuild ≈ $0.90 if it lapses", true, false), "last minute")
        check(CacheLine.text(warm: true, left: 52, rebuildUsd: nil) == ("cache 0:52 left", true, false), "last minute, unpriced")
        check(CacheLine.text(warm: false, left: 40, rebuildUsd: 0.9) == ("cache lapsed · the next call rewrites it: ≈ $0.90", false, true),
              "cold is lapsed, whatever the clock says")
        check(CacheLine.text(warm: true, left: 0, rebuildUsd: nil) == ("cache lapsed", false, true), "out of time: lapsed")
        func live(_ id: String, warm: Bool, in s: TimeInterval) -> RunningSession {
            let at = ISO8601DateFormatter().string(from: t0 + s)
            return RunningSession(sessionId: id, title: nil, href: "/session/\(id)", usd: 1,
                                  cache: RunningCache(ttl: "5m", expiresAt: at, warm: warm, rebuildUsd: nil, basis: "inferred", from: at))
        }
        let order = CacheLine.order([live("cold", warm: false, in: 100), live("late", warm: true, in: 250),
                                     live("past", warm: true, in: -5), live("soon", warm: true, in: 40)], now: t0)
        check(order.map(\.id) == ["soon", "late", "cold", "past"], "warm caches first, least time left on top (got \(order.map(\.id)))")
        check(CacheLine.fraction(left: 192, ttl: "5m") == 0.64, "the bar: time left over five minutes")
        check(CacheLine.fraction(left: 1800, ttl: "1h") == 0.5, "over an hour for an hour's cache")
        check(CacheLine.fraction(left: 900, ttl: "5m") == 1 && CacheLine.fraction(left: -5, ttl: "5m") == 0, "clamped")

        // The sparkline's frame: midnight at the bottom left, the day's top at the right.
        let trail = GlanceTrail(nowH: 12, line: [[0, 0], [12, 50]], band: GlanceBand(p25: Array(repeating: 10, count: 25), p75: Array(repeating: 80, count: 25)), projection: 120, fan: nil)
        check(Spark.top(trail) == 120, "the top is the highest of line, band and projection")
        let size = CGSize(width: 308, height: 54)
        check(Spark.point(h: 0, usd: 0, top: 120, size: size) == CGPoint(x: 4, y: 50), "midnight, nothing spent: bottom left, inset")
        check(Spark.point(h: 24, usd: 120, top: 120, size: size) == CGPoint(x: 304, y: 4), "the end of the day at the top: top right")
        check(Spark.point(h: 30, usd: -5, top: 120, size: size) == CGPoint(x: 304, y: 50), "clamped to the frame")
        check(Spark.top(GlanceTrail(nowH: 1, line: [[0, 0]], band: nil, projection: nil, fan: nil)) == 1, "an empty day still has a frame")

        // The payload decodes; an older daemon's (no glance) still does.
        let json = """
        {"todayUsd":30.5,"budget":null,"limits":{"weekly":{"pct":84},"stale":false,"alerts":[]},"running":[],"findingAlerts":[],
         "glance":{"todayUsd":30.51,"sentence":"Already past a usual Saturday.","limitsNote":null,
          "trail":{"nowH":11.9,"line":[[0,0],[11.9,30.51]],"band":null,"projection":null},
          "gauges":[{"key":"weekly","label":"Weekly","pct":84,"pace":77.3,"forecast":108.6,"figure":"84%",
            "vsPace":{"text":"7 points over pace","over":true},"resets":"resets Mon 02:00","warn":"It runs out Sun 12:40."},
           {"key":"session","label":"5-hour","pct":38,"pace":null,"forecast":null,"figure":"38%","vsPace":null,"resets":"","warn":null}],
          "finding":{"title":"One run cost 38.3× a typical big run","figure":null,"path":"/session/x","aside":"8 new"}}}
        """
        let decoded = try? JSONDecoder().decode(TodayResponse.self, from: Data(json.utf8))
        check(decoded?.glance?.gauges.map(\.key) == ["weekly", "session"], "the glance decodes")
        check(decoded?.glance?.gauges.first?.vsPace?.over == true && decoded?.glance?.gauges.last?.pace == nil, "its gauges, pace or none")
        check(decoded?.glance?.finding?.figure == nil && decoded?.glance?.finding?.path == "/session/x", "the finding, unpriced")
        check(decoded?.glance?.tools == nil && decoded?.glance?.trail.fan == nil, "a glance from before tools still decodes")
        let split = try? JSONDecoder().decode(Glance.self, from: Data(#"{"todayUsd":31,"sentence":"","limitsNote":null,"finding":null,"gauges":[],"trail":{"nowH":12,"line":[[0,0],[12,31]],"band":null,"projection":36,"fan":{"low":33,"high":40}},"tools":[{"key":"claude","label":"Claude Code","usd":25,"share":80.6,"line":[[0,0],[12,25]],"projection":{"usd":29,"low":26,"high":33}},{"key":"cursor","label":"Cursor","usd":6,"share":19.4,"line":[[0,0],[12,6]],"projection":null}]}"#.utf8))
        check(split?.tools?.map(\.key) == ["claude", "cursor"] && split?.tools?.last?.projection == nil, "today by tool decodes, forecast or none")
        check(split.map { Spark.top($0.trail, tools: $0.tools ?? []) } == 40, "the frame holds the highest fan")
        for key in ["claude", "codex", "cursor", "copilot"] {
            check(ToolMark.svg(key, dark: false).flatMap { NSImage(data: Data($0.utf8)) }?.isValid == true, "\(key)'s mark draws")
        }
        check(ToolMark.svg("other", dark: false) == nil, "a tool this app doesn't know gets a dot")
        check(decoded?.limits?.weekly?.pct == 84, "the weekly limit for the title")
        let older = try? JSONDecoder().decode(TodayResponse.self, from: Data(#"{"todayUsd":12.5,"limits":null,"budget":null}"#.utf8))
        check(older != nil && older?.glance == nil && older?.running == nil, "an older daemon's answer still decodes")
        let store = Store(preloaded: older, fetch: { throw URLError(.cannotConnectToHost) }, readTrail: { nil }, watch: false)
        check(store.todayFigure == 12.5, "without a glance, today's figure is the older total")
        check(Store(preloaded: decoded, fetch: { throw URLError(.cannotConnectToHost) }, readTrail: { nil }, watch: false).todayFigure == 30.51,
              "with one, the glance's: the figure and the sparkline agree")
        check(Api.link("/findings").absoluteString.hasPrefix(Api.base + "/findings"), "a path goes on this app's own base URL")
        check(Api.link(URL(string: Api.base + "/#jump")!, token: "t").absoluteString == Api.base + "/?tt=t#jump",
              "Jump to…: the token goes ahead of #jump, which the browser keeps across the redirect")
        check(Api.link(URL(string: Api.base + "/spend?days=7")!, token: "t").absoluteString == Api.base + "/spend?days=7&tt=t",
              "a token joins a query the link already has")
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
    // TT_APPEARANCE=dark renders it dark, on a night panel's colour.
    @MainActor
    static func renderPNG(to path: String) {
        let data = Api.fetchSync()
        let store = Store(preloaded: data, trail: StatusFile.read())
        let dark = ProcessInfo.processInfo.environment["TT_APPEARANCE"] == "dark"
        let view = PanelView(store: store, bounded: false)
            .background(dark ? Color(hex: "#2b2a28") : Color(hex: "#f6f4ef"))
            .environment(\.colorScheme, dark ? .dark : .light)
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
