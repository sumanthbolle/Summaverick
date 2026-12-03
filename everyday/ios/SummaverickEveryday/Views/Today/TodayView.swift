// Today (spec §6.1): greeting, suggestions waiting for a Yes, memories to check, reminders for the next few days,
// open to-dos, one insight, and a bar that jumps to Ask.
import AVFoundation
import CryptoKit
import SwiftUI
import UniformTypeIdentifiers
import UserNotifications

/// One time a reminder goes off, for the Reminders list.
struct ReminderOccurrence: Identifiable, Equatable {
    let reminder: Reminder
    let day: Date        // start of that day
    let date: Date       // the exact time
    let hhmm: String
    var id: String { "\(reminder.id).\(AssistantFormat.ymd(day)).\(hhmm)" }

    /// Occurrences from today through `days - 1` days ahead, soonest first. Mirrors ReminderScheduler's rules
    /// (start/until dates, once/daily/twice_daily/weekly) but includes today's earlier times too.
    static func upcoming(_ reminders: [Reminder], now: Date, calendar: Calendar, days: Int = 4) -> [ReminderOccurrence] {
        let today = calendar.startOfDay(for: now)
        var out: [ReminderOccurrence] = []
        for r in reminders where r.active && !r.times.isEmpty {
            let start = r.startDate.flatMap { ReminderScheduler.day($0, calendar) }
            if r.startDate != nil && start == nil { continue }
            let until = r.untilDate.flatMap { ReminderScheduler.day($0, calendar) }
            if r.untilDate != nil && until == nil { continue }
            let created = r.createdAt.map { calendar.startOfDay(for: Date(timeIntervalSince1970: TimeInterval($0))) }
            let onceDay = start ?? created ?? today
            let weekday = calendar.component(.weekday, from: start ?? created ?? today)
            for k in 0..<days {
                guard let d = calendar.date(byAdding: .day, value: k, to: today) else { continue }
                if let start, d < start { continue }
                if let until, d > until { continue }
                let on: Bool
                switch r.repeat ?? "once" {
                case "daily", "twice_daily": on = true
                case "weekly": on = calendar.component(.weekday, from: d) == weekday
                default: on = d == onceDay
                }
                guard on else { continue }
                for t in r.times {
                    guard let (h, m) = ReminderScheduler.clock(t),
                          let at = calendar.date(bySettingHour: h, minute: m, second: 0, of: d) else { continue }
                    out.append(ReminderOccurrence(reminder: r, day: d, date: at, hhmm: String(format: "%02d:%02d", h, m)))
                }
            }
        }
        return out.sorted { $0.date != $1.date ? $0.date < $1.date : $0.id < $1.id }
    }
}

struct TodayView: View {
    @Environment(Router.self) private var router
    @Environment(\.scenePhase) private var scenePhase
    @State private var pipeline = ProcessingPipeline.shared
    @State private var models = ModelManager.shared
    @State private var lock = AppLock.shared

    @State private var loaded = false
    /// Pending suggestions, without those shown inside a memory's card in "To check".
    @State private var suggestions: [Suggestion] = []
    /// Recordings whose people, decisions and open questions wait to be checked before they reach the map.
    @State private var relationReviews: [RelationReview] = []
    /// Memories waiting for the person to check, newest recording first.
    @State private var queue: [ReviewItem] = []
    @State private var showAllToCheck = false
    /// The last read of the queue failed: the cards from before stay, with a line to try again.
    @State private var queueFailed = false
    @State private var reminders: [Reminder] = []
    @State private var tasks: [TaskItem] = []
    /// Coming meetings from recordings, with what is open from them (MeetingBrief).
    @State private var briefs: [BriefData] = []
    @State private var insight: Insight?
    @State private var profile: Profile?
    @State private var titles: [Int64: String] = [:]
    @State private var staleIDs: Set<Int64> = []
    @State private var busyIDs: Set<Int64> = []
    @State private var errorMessage: String?
    @State private var notificationsOff = false
    @State private var now = Date()
    @State private var showSetup = false
    @State private var medicineCount = 0
    /// The diary: today's entries, a few from before, and an unsaved new entry (nil: none).
    @State private var todayEntries: [DiaryEntry] = []
    @State private var earlierEntries: [DiaryEntry] = []
    @State private var newDraft: DiaryDraft?
    @State private var diaryFailed = false
    @State private var compose: DiaryComposeRequest?
    @State private var path = NavigationPath()
    @State private var picking = false
    @State private var importing: ImportCandidate?
    @State private var importFailure: DiaryImport.Failure?
    /// One bookmarked entry worth reopening (Worth revisiting), or nil.
    @State private var revisit: DiaryEntry?
    /// Entries the person asked to come back to by today ("Anything changed since …?"), oldest ask first.
    @State private var comeBacks: [DiaryEntry] = []
    @AppStorage(SetupFlow.dayCardDismissedKey) private var dayCardDismissed = false
    @AppStorage("ai.unsupportedShown") private var unsupportedShown = false

    var body: some View {
        NavigationStack(path: $path) {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    greeting
                    captureRow
                    diarySection
                    if pipeline.isBusy || isFailed || isPaused {
                        StatusBanner(stage: pipeline.stage, line: pipeline.progressLine).clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                    if models.status == .unsupported {
                        if !unsupportedShown { AIUnsupportedCard { unsupportedShown = true } }
                    } else if !models.isReady {
                        AIDownloadCard()
                    }
                    if loaded && needsProfile { setupProfileCard }
                    ForEach(briefs) { b in
                        BeforeMeetingCard(brief: b, selfName: profile?.name, onDone: { t in Task { await setDone(t) } })
                    }
                    waitingSection
                    if !queue.isEmpty || queueFailed { toCheckSection }
                    remindersSection
                    tasksSection
                    if let insight { insightCard(insight) }
                    if models.isReady { askBar }
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 32)
            }
            .themedPage()
            .alert("I couldn't save this. Please try again.", isPresented: errorShown) {
                Button("OK", role: .cancel) {}
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { BrandTitleInline() }
                ToolbarItem(placement: .topBarTrailing) {
                    Button { router.showSettings = true } label: {
                        Image(systemName: "gearshape").frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel(Text("Settings"))
                }
            }
            .navigationDestination(for: DiaryRoute.self) { route in
                switch route {
                case .diary: DiaryView()
                case .entry(let id): NoteDetailView(noteID: id)
                case .moment(let id, let sec): NoteDetailView(noteID: id, startAt: sec, autoplay: true)
                }
            }
            .sheet(item: $compose) { req in
                DiaryComposer(editing: req.editing, prefill: req.prefill, aiAccess: req.aiAccess, follows: req.follows,
                              followsDay: req.followsDay)
            }
            // Type instead, from Talk it out (and Write on a follow-up): the composer with the same choices.
            .onChange(of: router.writeRequest?.id) { _, _ in
                guard let w = router.writeRequest else { return }
                router.writeRequest = nil
                router.tab = .today
                compose = DiaryComposeRequest(editing: nil, aiAccess: w.aiAccess, follows: w.follows, followsDay: w.followsDay)
            }
            .fileImporter(isPresented: $picking, allowedContentTypes: DiaryImport.types, allowsMultipleSelection: false) { result in
                if case .success(let urls) = result, let url = urls.first { prepareImport(url) }
            }
            .sheet(item: $importing) { c in
                ImportSheet(candidate: c) { id in path.append(DiaryRoute.entry(id)) }
            }
            .alert(importFailure?.message ?? "", isPresented: Binding(get: { importFailure != nil }, set: { if !$0 { importFailure = nil } })) {
                Button("OK", role: .cancel) {}
            }
            // A file opened in Summaverick from another app (Files, Voice Memos' Save to Files, Mail).
            .onChange(of: router.importURL) { _, _ in takeOpenedFile() }
            // A file handed over while locked waits: nothing about it (name, words) shows before unlock.
            .onChange(of: lock.isLocked) { _, _ in takeOpenedFile() }
            .onChange(of: compose != nil || picking || importing != nil || importFailure != nil) { _, open in
                PresentationGate.shared.set("today.compose", open)
            }
            .refreshable { await reload() }
            .task { await reload() }
            .onReceive(NotificationCenter.default.publisher(for: .assistantChanged)) { _ in Task { await reload() } }
            .onReceive(NotificationCenter.default.publisher(for: .notesChanged)) { _ in Task { await reload() } }
            .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await reload() } } }
            .onChange(of: notificationsOff || errorMessage != nil) { _, open in PresentationGate.shared.set("today", open) }
            .sheet(isPresented: $showSetup, onDismiss: { Task { await reload() } }) {
                // With a profile (setup saved the name and language), it starts at the day's times.
                ProfileSetupView(startAtDay: profile != nil)
            }
            .onChange(of: lock.isLocked) { _, _ in offerSetupIfNeeded() }
            .onChange(of: SetupState.shared.progress) { _, _ in offerSetupIfNeeded() }
            .alert("Notifications are off", isPresented: $notificationsOff) {
                Button("Open Settings") {
                    if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }
                }
                Button("Not now", role: .cancel) {}
            } message: {
                Text("The reminder is saved, but it cannot ring until notifications are on for Summaverick.")
            }
        }
    }

    private var isFailed: Bool { if case .failed = pipeline.stage { return true } else { return false } }
    private var isPaused: Bool { if case .paused = pipeline.stage { return true } else { return false } }
    /// No profile saved yet, or one without a routine or medicines (setup saves only the name and language) that the
    /// person has not put off with Not now.
    private var needsProfile: Bool {
        SetupFlow.showsDayCard(hasProfile: profile != nil, hasRoutine: profile?.routine != nil,
                               medicineCount: medicineCount, dismissed: dayCardDismissed)
    }
    private var errorShown: Binding<Bool> {
        Binding(get: { errorMessage != nil }, set: { if !$0 { errorMessage = nil } })
    }

    // MARK: greeting

    /// The date leads; the greeting and what needs the person follow.
    private var greeting: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(now.formatted(.dateTime.weekday(.wide).day().month(.wide))).font(.largeTitle.bold())
                .fixedSize(horizontal: false, vertical: true)
            Text(verbatim: "\(greetingLine) · \(needLine)").font(.title3).foregroundStyle(Theme.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    private var greetingLine: String {
        let hour = Calendar.current.component(.hour, from: now)
        let name = profile?.name?.trimmingCharacters(in: .whitespaces) ?? ""
        switch (hour, name.isEmpty) {
        case (..<12, true): return String(localized: "Good morning")
        case (..<12, false): return String(localized: "Good morning, \(name)")
        case (..<17, true): return String(localized: "Good afternoon")
        case (..<17, false): return String(localized: "Good afternoon, \(name)")
        case (_, true): return String(localized: "Good evening")
        case (_, false): return String(localized: "Good evening, \(name)")
        }
    }

    private var needLine: String {
        let n = needCount
        return n == 0 ? String(localized: "Nothing needs you today") : String(localized: "\(n) things need you today")
    }

    /// Pending suggestions + memories to check + reminders still to come today + open tasks due today or earlier.
    private var needCount: Int {
        let cal = Calendar.current
        let todayYMD = AssistantFormat.ymd(now)
        let rem = occurrences.filter { cal.isDateInToday($0.day) && $0.date >= now }.count
        let due = tasks.filter { t in t.dueDate.map { $0 <= todayYMD } ?? false }.count
        return suggestions.count + relationReviews.count + queue.count + rem + due
    }

    private var occurrences: [ReminderOccurrence] {
        ReminderOccurrence.upcoming(reminders, now: now, calendar: .current)
    }

    // MARK: diary

    /// Write leads; Record stays in the tab bar below.
    private var captureRow: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Write and Import side by side, in the same places every visit; stacked at accessibility text sizes.
            talkButton
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) { writeButton; importButton }
                VStack(spacing: 10) { writeButton; importButton }
            }
            if let d = newDraft {
                Button { compose = DiaryComposeRequest(editing: nil) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "doc.text").foregroundStyle(Theme.secondary).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Unsaved entry").font(.subheadline.weight(.semibold))
                            Text(verbatim: draftExcerpt(d)).font(.footnote).foregroundStyle(Theme.secondary).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Theme.secondary)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(Text("Not saved to your diary yet"))
            }
        }
    }

    private func takeOpenedFile() {
        guard !lock.isLocked, let url = router.importURL else { return }
        router.importURL = nil
        prepareImport(url)
    }

    private func prepareImport(_ url: URL) {
        Task {
            let result = await Task.detached(priority: .userInitiated) { DiaryImport.prepare(url) }.value
            // A file another app handed over sits in the app's Inbox: the app's own copy, removed once read.
            if url.path.contains("/Documents/Inbox/") { try? FileManager.default.removeItem(at: url) }
            switch result {
            case .success(let c): importing = c
            case .failure(let f): importFailure = f
            }
        }
    }

    /// Talk it out: speak as in a voice note to yourself; Diary only unless chosen otherwise before speaking.
    private var talkButton: some View {
        Button { router.talkRequest = TalkRequest() } label: {
            Label("Talk it out", systemImage: "waveform")
                .font(.headline).lineLimit(1).frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.pillProminent)
        .accessibilityHint(Text("Say what's on your mind. Saved in your diary only."))
    }

    private var writeButton: some View {
        Button { compose = DiaryComposeRequest(editing: nil) } label: {
            Label(newDraft == nil ? "Write" : "Continue writing", systemImage: "square.and.pencil")
                .font(.headline).lineLimit(1).frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.pill)
    }

    /// Files (a Voice Memo saved there, an audio or text file), or the clipboard into a new entry.
    private var importButton: some View {
        Menu {
            Button { picking = true } label: { Label("From Files", systemImage: "folder") }
            Button {
                compose = DiaryComposeRequest(editing: nil, prefill: UIPasteboard.general.string ?? "")
            } label: { Label("Paste text", systemImage: "doc.on.clipboard") }
        } label: {
            Label("Import", systemImage: "square.and.arrow.down")
                .font(.headline).lineLimit(1).frame(maxWidth: .infinity, minHeight: 50)
        }
        .buttonStyle(.pill)
        .accessibilityHint(Text("A Voice Memo, an audio or text file, or pasted text"))
    }

    private func draftExcerpt(_ d: DiaryDraft) -> String {
        let t = d.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { return t }
        return d.body.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    }

    private var diarySection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text("Diary").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Spacer()
                if !todayEntries.isEmpty || !earlierEntries.isEmpty {
                    NavigationLink(value: DiaryRoute.diary) {
                        Text("All entries").font(.subheadline.weight(.semibold)).frame(minHeight: 44)
                    }
                }
            }
            ForEach(comeBacks) { comeBackCard($0) }
            if diaryFailed {
                HStack(spacing: 12) {
                    Label("I couldn't open your diary.", systemImage: "exclamationmark.triangle.fill")
                        .font(.callout.weight(.medium)).foregroundStyle(Theme.warning)
                    Spacer(minLength: 0)
                    Button("Try again") { Task { await reload() } }.buttonStyle(.pill).frame(minHeight: 44)
                }
            } else if loaded && todayEntries.isEmpty && earlierEntries.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Start with a recording you know").font(.headline)
                    Text("Choose a Voice Memo or text file from Files. Then ask about it, and play the sentence that answers you.")
                        .font(.body).foregroundStyle(Theme.secondary).fixedSize(horizontal: false, vertical: true)
                    Button { picking = true } label: {
                        Text("Choose from Files").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .buttonStyle(.pill)
                    Text("Or write a few words. Entries stay on this iPhone.").font(.footnote).foregroundStyle(Theme.secondary)
                }
                .padding(14)
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            } else {
                if !todayEntries.isEmpty {
                    Text("Today's entries").font(.headline).foregroundStyle(Theme.secondary).accessibilityAddTraits(.isHeader)
                    diaryCards(todayEntries, showsDay: false)
                }
                if let r = revisit { revisitCard(r) }
                if !earlierEntries.isEmpty {
                    Text("Earlier").font(.headline).foregroundStyle(Theme.secondary).accessibilityAddTraits(.isHeader)
                    diaryCards(earlierEntries, showsDay: true)
                }
            }
        }
    }

    private func diaryCards(_ entries: [DiaryEntry], showsDay: Bool) -> some View {
        VStack(spacing: 0) {
            ForEach(entries) { e in
                NavigationLink(value: DiaryRoute.open(e)) {
                    HStack(spacing: 8) {
                        DiaryCard(entry: e, showsDay: showsDay)
                        Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Theme.secondary)
                            .accessibilityHidden(true)
                    }
                    .padding(.horizontal, 14).padding(.vertical, 10)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if e.id != entries.last?.id { Divider().padding(.leading, 14) }
            }
        }
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
    }

    /// Today's entries (all of them) and the three before today, read first so the diary never waits on the rest.
    private func reloadDiary() async {
        let e = CoreEngine.shared
        let today = AssistantFormat.ymd(Date())
        let t = await e.diaryEntries(day: today)
        let before = Calendar.current.date(byAdding: .day, value: -1, to: Date()).map { AssistantFormat.ymd($0) } ?? today
        let older = await e.diaryEntries(to: before, limit: 3)
        diaryFailed = t == nil || older == nil
        if let t { todayEntries = t }
        if let older { earlierEntries = older }
        newDraft = await e.draft(key: "new")
        revisit = await Revisit.pick()
        comeBacks = (await e.diaryEntries(limit: 3, comeBackDue: today) ?? []).reversed()
    }

    private func comeBackCard(_ r: DiaryEntry) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Anything changed since \(AssistantFormat.day(r.entry_day))?").font(.headline)
                .accessibilityAddTraits(.isHeader)
            if let line = r.kept_line {
                Text(verbatim: "“\(line)”").font(.body.italic()).lineLimit(3)
            } else {
                Text(r.heading).font(.body).foregroundStyle(Theme.secondary).lineLimit(2)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { comeBackButtons(r) }
                VStack(alignment: .leading, spacing: 8) { comeBackButtons(r) }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder private func comeBackButtons(_ r: DiaryEntry) -> some View {
        Button("Talk") {
            router.talkRequest = TalkRequest(aiAccess: r.allowsAI, follows: r.id, followsDay: r.entry_day)
        }
        .buttonStyle(.pillProminent).frame(minHeight: 44)
        Button("Write") {
            compose = DiaryComposeRequest(editing: nil, aiAccess: r.allowsAI, follows: r.id, followsDay: r.entry_day)
        }
        .buttonStyle(.pill).frame(minHeight: 44)
        Button("Open") { path.append(DiaryRoute.open(r)) }.buttonStyle(.pill).frame(minHeight: 44)
        Button("Not now") {
            Task {
                if await CoreEngine.shared.updateEntry(r.id, ["come_back_on": ""]) { ComeBack.cancel(noteID: r.id) }
                await reloadDiary()
            }
        }
        .buttonStyle(.pill).frame(minHeight: 44)
    }

    private func revisitCard(_ r: DiaryEntry) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Worth revisiting").font(.headline).foregroundStyle(Theme.secondary).accessibilityAddTraits(.isHeader)
            Text("You bookmarked this on \(r.day.formatted(.dateTime.weekday(.wide).day().month(.wide))).")
                .font(.footnote).foregroundStyle(Theme.secondary)
            Text(r.heading).font(.body.weight(.semibold)).lineLimit(2)
            HStack(spacing: 8) {
                Button("Open") { path.append(DiaryRoute.entry(r.id)) }.buttonStyle(.pill).frame(minHeight: 44)
                Button("Later") { Task { await Revisit.later(r.id); revisit = await Revisit.pick() } }
                    .buttonStyle(.pill).frame(minHeight: 44)
                Button("Don't resurface") { Task { await Revisit.hide(r.id); revisit = await Revisit.pick() } }
                    .buttonStyle(.pill).frame(minHeight: 44)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
    }

    // MARK: sections

    private func sectionTitle(_ title: LocalizedStringKey, count: Int? = nil) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title).font(.title2.bold())
            if let count, count > 0 {
                Text(verbatim: "\(count)").font(.headline).foregroundStyle(Theme.badgeLabel)
                    .padding(.horizontal, 8).padding(.vertical, 2)
                    .background(Theme.badgeFill, in: Capsule())
            }
            Spacer()
        }
        .accessibilityAddTraits(.isHeader)
    }

    private func emptyLine(_ text: LocalizedStringKey) -> some View {
        Text(text).font(.body).foregroundStyle(Theme.secondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(14)
            .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private var waitingSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            sectionTitle("Waiting for you", count: suggestions.count + relationReviews.count)
            if suggestions.isEmpty && relationReviews.isEmpty {
                emptyLine("All clear. When I spot something in your recordings, it shows up here.")
            }
            ForEach(suggestions) { s in
                SuggestionCard(suggestion: s,
                               noteTitle: s.noteID.flatMap { titles[$0] },
                               isStale: staleIDs.contains(s.id),
                               isBusy: busyIDs.contains(s.id),
                               onAccept: { edited in beginAccept(s, edited: edited) },
                               onReject: { beginReject(s) })
            }
            ForEach(relationReviews) { RelationsReviewCard(review: $0).id($0.noteID) }
        }
    }

    /// Cards shown before "Show all": the next one moves up as each is checked.
    private static let toCheckCollapsed = 3

    private var toCheckSection: some View {
        let shown = showAllToCheck ? queue : Array(queue.prefix(Self.toCheckCollapsed))
        return VStack(alignment: .leading, spacing: 12) {
            sectionTitle("To check", count: queue.count)
            if queueFailed {
                HStack(spacing: 12) {
                    Label("I couldn't open this.", systemImage: "exclamationmark.triangle.fill")
                        .font(.callout.weight(.medium)).foregroundStyle(Theme.warning)
                    Spacer(minLength: 0)
                    Button("Try again") { Task { await reload() } }
                        .buttonStyle(.pill).frame(minHeight: 44)
                }
            }
            ForEach(shown) { item in
                MemoryReviewCard(item: item,
                                 suggestionBusy: item.suggestion.map { busyIDs.contains($0.id) } ?? false,
                                 suggestionStale: item.suggestion.map { staleIDs.contains($0.id) } ?? false,
                                 onAcceptSuggestion: { s, edited in await acceptLinked(s, edited: edited) },
                                 onRejectSuggestion: { s in await rejectLinked(s) },
                                 onPlay: { id, sec in router.openNote = (id, sec) })
                    .transition(.asymmetric(insertion: .opacity, removal: .move(edge: .leading).combined(with: .opacity)))
            }
            if queue.count > Self.toCheckCollapsed {
                Button { withAnimation { showAllToCheck.toggle() } } label: {
                    Text(showAllToCheck ? "Show fewer" : "Show all \(queue.count)")
                        .font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.pill)
            }
        }
    }

    private var remindersSection: some View {
        let items = occurrences
        let days = Dictionary(grouping: items, by: \.day).keys.sorted()
        return VStack(alignment: .leading, spacing: 12) {
            sectionTitle("Reminders")
            if items.isEmpty { emptyLine("No reminders today or in the next 3 days.") }
            ForEach(days, id: \.self) { day in
                VStack(alignment: .leading, spacing: 0) {
                    Text(dayLabel(day)).font(.headline).foregroundStyle(Theme.secondary)
                        .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 4)
                    ForEach(items.filter { $0.day == day }) { o in reminderRow(o) }
                }
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            }
        }
    }

    private func dayLabel(_ day: Date) -> String {
        let cal = Calendar.current
        if cal.isDateInToday(day) { return String(localized: "Today") }
        if cal.isDateInTomorrow(day) { return String(localized: "Tomorrow") }
        return day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }

    private func reminderRow(_ o: ReminderOccurrence) -> some View {
        let r = o.reminder
        let past = o.date < now
        let canOpen = r.noteID != nil && !r.fromDeleted
        return Button {
            if let id = r.noteID, !r.fromDeleted { router.openNote = (id, r.startSec) }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(AssistantFormat.time(o.hhmm)).font(.headline.monospacedDigit())
                    .frame(minWidth: 72, alignment: .leading)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        if r.medicineID != nil { Image(systemName: "pills.fill").foregroundStyle(Theme.medicineIcon).accessibilityHidden(true) }
                        Text(r.text).font(.body).multilineTextAlignment(.leading)
                    }
                    if r.fromDeleted {
                        Text("From a deleted recording").font(.footnote).foregroundStyle(Theme.secondary)
                    }
                }
                Spacer(minLength: 0)
                if canOpen { Image(systemName: "chevron.right").font(.footnote).foregroundStyle(Theme.secondary) }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
            .foregroundStyle(past ? Theme.secondary : Theme.text)
        }
        .buttonStyle(.plain)
        .disabled(!canOpen)
    }

    private var tasksSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            sectionTitle("To do")
            if tasks.isEmpty { emptyLine("No open to-dos.") }
            if !tasks.isEmpty {
                VStack(spacing: 0) {
                    ForEach(tasks) { t in
                        taskRow(t)
                        if t.id != tasks.last?.id { Divider().padding(.leading, 58) }
                    }
                }
                .background(Theme.card, in: RoundedRectangle(cornerRadius: 12))
            }
        }
    }

    private func taskRow(_ t: TaskItem) -> some View {
        let todayYMD = AssistantFormat.ymd(now)
        let overdue = t.dueDate.map { $0 < todayYMD } ?? false
        return HStack(alignment: .center, spacing: 6) {
            Button { Task { await setDone(t) } } label: {
                Image(systemName: "circle").font(.title2).foregroundStyle(Theme.accent)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Mark as done: \(t.text)"))
            VStack(alignment: .leading, spacing: 2) {
                Text(t.text).font(.body)
                HStack(spacing: 6) {
                    if let d = t.dueDate {
                        Text("Due \(AssistantFormat.day(d))").foregroundStyle(overdue ? Theme.warning : Theme.secondary)
                    }
                    if let who = t.who, !who.isEmpty { Text(verbatim: "· \(who)").foregroundStyle(Theme.secondary) }
                }
                .font(.footnote)
            }
            Spacer(minLength: 0)
            if let id = t.noteID, !t.fromDeleted {
                Button { router.openNote = (id, t.startSec) } label: {
                    Image(systemName: "play.circle").font(.title3).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
                .accessibilityLabel(Text("Open the recording"))
            }
        }
        .padding(.horizontal, 8).padding(.vertical, 4)
    }

    private func insightCard(_ i: Insight) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Something I noticed", systemImage: "sparkles").font(.headline).foregroundStyle(Theme.accent)
                Spacer()
                Button { Task { await dismissInsight(i) } } label: {
                    Image(systemName: "xmark").font(.headline).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.secondary)
                .accessibilityLabel(Text("Dismiss"))
            }
            Text(i.text).font(.body).fixedSize(horizontal: false, vertical: true)
            if let id = i.noteID {
                Button { router.openNote = (id, nil) } label: {
                    Text("Open the recording").font(.subheadline.weight(.semibold)).underline().frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)
            }
        }
        .padding(.leading, 16).padding(.trailing, 4).padding(.bottom, 8)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
    }

    private var askBar: some View {
        Button { router.tab = .ask } label: {
            HStack(spacing: 10) {
                Image(systemName: "bubble.left.and.bubble.right").accessibilityHidden(true)
                Text("Ask Summaverick…")
                Spacer()
            }
            .font(.body)
            .foregroundStyle(Theme.secondary)
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity, minHeight: 52)
            .background(Theme.card, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
    }

    private var setupProfileCard: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { showSetup = true } label: {
                HStack(spacing: 12) {
                    Image(systemName: "person.crop.circle.badge.plus").font(.largeTitle).foregroundStyle(Theme.accent)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        if profile == nil {
                            Text("Set up your profile").font(.headline).foregroundStyle(Theme.text)
                            Text("Your name, your day and your medicines help me time your reminders.")
                                .font(.subheadline).foregroundStyle(Theme.secondary).multilineTextAlignment(.leading)
                        } else {
                            Text("Add your day and your medicines").font(.headline).foregroundStyle(Theme.text)
                            Text("Your mealtimes and medicines help me time your reminders.")
                                .font(.subheadline).foregroundStyle(Theme.secondary).multilineTextAlignment(.leading)
                        }
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").foregroundStyle(Theme.secondary)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if profile != nil {
                Button("Not now") { dayCardDismissed = true }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Theme.link)
                    .frame(minHeight: 44)
                    .padding(.leading, 50)
            }
        }
        .padding(16)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
    }

    // MARK: data

    private func reload() async {
        await reloadDiary()
        let e = CoreEngine.shared
        let s = await e.suggestions(status: "pending")
        await e.backfillRelationReviewsOnce()
        let rv = await e.relationReviews()
        let q = await e.reviewQueue()
        let r = await e.reminders(activeOnly: true)
        let t = await e.tasks(openOnly: true)
        let i = await e.latestInsight()
        let p = await e.profile()
        let m = await e.medicines()
        let notes = await e.notes()
        // A failed read keeps the cards from before (and so the suggestions they hold stay out of the list).
        queueFailed = q == nil
        if let q { withAnimation { queue = q } }
        let inCards = ReviewItem.suggestionIDsShown(in: queue)
        suggestions = s.filter { !inCards.contains($0.id) }
        relationReviews = rv
        reminders = r
        tasks = t
        briefs = await Self.loadBriefs(reminders: r, tasks: t)
        insight = i.flatMap { $0.dismissed ? nil : $0 }
        profile = p
        medicineCount = m.count
        titles = Dictionary(notes.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
        staleIDs.formIntersection(s.map(\.id))
        now = Date()
        loaded = true
        offerSetupIfNeeded()
    }

    /// Opens the setup sheet once per launch while there is no profile, never over the lock screen or
    /// another sheet. The card stays on Today as the way back in.
    private func offerSetupIfNeeded() {
        // Never during, or before the decision on, the first-time setup.
        guard SetupState.shared.progress == .done else { return }
        guard loaded, SetupFlow.offersProfileSheet(hasProfile: profile != nil), !ProfileSetupView.shownThisLaunch, !lock.isLocked, !router.showSettings,
              router.openNote == nil, PresentationGate.shared.open.isEmpty else { return }
        ProfileSetupView.shownThisLaunch = true
        showSetup = true
    }

    /// After any change: reschedule notifications, then tell the rest of the app (which also reloads this view).
    private func changed() async {
        await ReminderScheduler.shared.resync()
        NotificationCenter.default.post(name: .assistantChanged, object: nil)
    }

    /// Marks the card busy synchronously, so a second tap cannot queue a second accept.
    private func beginAccept(_ s: Suggestion, edited: SuggestionPayload?) {
        guard !busyIDs.contains(s.id) else { return }
        busyIDs.insert(s.id)
        Task { await accept(s, edited: edited) }
    }

    private func beginReject(_ s: Suggestion) {
        guard !busyIDs.contains(s.id) else { return }
        busyIDs.insert(s.id)
        Task { await reject(s) }
    }

    /// Only called through beginAccept, which has already marked the card busy.
    private func accept(_ s: Suggestion, edited: SuggestionPayload?) async {
        defer { busyIDs.remove(s.id) }
        do {
            _ = try await acceptInCore(s, edited: edited)
        } catch {
            errorMessage = error.localizedDescription
        }
        await changed()
    }

    /// true when accepted; false when it came back re-flagged (the card then says it changed).
    private func acceptInCore(_ s: Suggestion, edited: SuggestionPayload?) async throws -> Bool {
        let makesReminder = s.kind == .reminder || (s.kind == .profile && s.payload.medicine != nil)
        switch try await CoreEngine.shared.accept(s.id, edited: edited) {
        case .staleReflagged:
            staleIDs.insert(s.id)
            return false
        case .created, .applied:
            staleIDs.remove(s.id)
            if makesReminder { await ensureNotificationsAllowed() }
            return true
        }
    }

    private func reject(_ s: Suggestion) async {
        defer { busyIDs.remove(s.id) }
        await CoreEngine.shared.reject(s.id)
        staleIDs.remove(s.id)
        await changed()
    }

    /// Yes on a memory card's linked row. The memory card shows a failure inline and tells the app when done;
    /// notifications are rescheduled here.
    private func acceptLinked(_ s: Suggestion, edited: SuggestionPayload?) async -> SuggestionStepResult {
        guard !busyIDs.contains(s.id) else { return .failed }
        busyIDs.insert(s.id)
        defer { busyIDs.remove(s.id) }
        let result: SuggestionStepResult
        do { result = try await acceptInCore(s, edited: edited) ? .done : .stale } catch { result = .failed }
        if result == .done { await ReminderScheduler.shared.resync() }
        return result
    }

    /// No on a memory card's linked row, or Wrong on its memory.
    private func rejectLinked(_ s: Suggestion) async -> Bool {
        guard !busyIDs.contains(s.id) else { return false }
        busyIDs.insert(s.id)
        defer { busyIDs.remove(s.id) }
        let ok = await CoreEngine.shared.reject(s.id)
        if ok { staleIDs.remove(s.id) }
        return ok
    }

    /// The meetings coming up in the next two days that come from a recording with something still open.
    private static func loadBriefs(reminders: [Reminder], tasks: [TaskItem]) async -> [BriefData] {
        let now = Date()
        let occ = ReminderOccurrence.upcoming(reminders, now: now, calendar: .current, days: 3)
            .map { (noteID: $0.reminder.fromDeleted ? nil : $0.reminder.noteID, date: $0.date, text: $0.reminder.text) }
        var out: [BriefData] = []
        for d in MeetingBrief.due(occ, now: now) {
            let mems = await CoreEngine.shared.memories(MemoryFilter(noteID: d.noteID, types: ["decision", "question"]))
            let b = BriefData(noteID: d.noteID, date: d.date, title: d.text,
                              tasks: tasks.filter { $0.noteID == d.noteID && !$0.done },
                              decisions: mems.filter { $0.type == "decision" },
                              questions: mems.filter { $0.type == "question" && !$0.done })
            if !b.tasks.isEmpty || !b.decisions.isEmpty || !b.questions.isEmpty { out.append(b) }
        }
        return out
    }

    private func setDone(_ t: TaskItem) async {
        await CoreEngine.shared.setTaskDone(t.id, true)
        await changed()
    }

    private func dismissInsight(_ i: Insight) async {
        await CoreEngine.shared.dismissInsight(i.id)
        insight = nil
        NotificationCenter.default.post(name: .assistantChanged, object: nil)
    }

    /// Asks once for notification permission; if it was turned off, says so, since a medicine
    /// reminder that cannot ring is worse than none.
    private func ensureNotificationsAllowed() async {
        let center = UNUserNotificationCenter.current()
        let status = await center.notificationSettings().authorizationStatus
        switch status {
        case .notDetermined:
            if !(await ReminderScheduler.shared.requestAuthorization()) { notificationsOff = true }
        case .denied:
            notificationsOff = true
        default:
            break
        }
    }
}


/// One coming meeting and what is open from the recording it was set in.
struct BriefData: Identifiable {
    let noteID: Int64
    let date: Date
    let title: String
    let tasks: [TaskItem]
    let decisions: [BrainMemory]
    let questions: [BrainMemory]
    var id: Int64 { noteID }
}

/// "Before your meeting": the actions with who and when (tick to mark done), what was decided, what is still open.
struct BeforeMeetingCard: View {
    let brief: BriefData
    let selfName: String?
    let onDone: (TaskItem) -> Void
    @Environment(Router.self) private var router

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "person.3.sequence.fill").font(.title3).foregroundStyle(Theme.accent).frame(width: 28)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Before \(brief.title)").font(.headline)
                    Text(brief.date, format: .dateTime.weekday(.wide).hour().minute())
                        .font(.subheadline).foregroundStyle(Theme.secondary)
                }
                Spacer(minLength: 0)
            }
            if !brief.tasks.isEmpty {
                group("Open actions") {
                    ForEach(brief.tasks) { t in
                        HStack(alignment: .top, spacing: 10) {
                            Button { onDone(t) } label: {
                                Image(systemName: "circle").font(.title3).frame(width: 44, height: 44)
                            }
                            .buttonStyle(.plain).foregroundStyle(Theme.secondary)
                            .accessibilityLabel(Text("Mark done"))
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: t.text).font(.body).fixedSize(horizontal: false, vertical: true)
                                Text(verbatim: actionLine(t)).font(.footnote).foregroundStyle(Theme.secondary)
                            }
                            .padding(.top, 10)
                        }
                    }
                }
            }
            if !brief.decisions.isEmpty {
                group("Decided") { ForEach(brief.decisions) { line($0.text) } }
            }
            if !brief.questions.isEmpty {
                group("Still open") { ForEach(brief.questions) { line($0.text) } }
            }
            Button { router.openNote = (brief.noteID, nil) } label: {
                Label("Open the meeting", systemImage: "play.circle").font(.subheadline.weight(.medium))
                    .frame(minHeight: 44)
            }
            .buttonStyle(.plain).foregroundStyle(Theme.accent)
        }
        .padding(16)
        .background(Theme.card, in: RoundedRectangle(cornerRadius: 16))
    }

    private func actionLine(_ t: TaskItem) -> String {
        var parts: [String] = []
        if let who = MeetingBrief.owner(t.who, selfName: selfName) { parts.append(who) }
        if let d = t.dueDate, let day = ReminderScheduler.day(d, .current) {
            parts.append(String(localized: "by \(day.formatted(.dateTime.weekday(.wide).day().month()))"))
        }
        return parts.isEmpty ? String(localized: "Nobody named") : parts.joined(separator: " · ")
    }

    private func group<Content: View>(_ title: LocalizedStringKey, @ViewBuilder _ content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.secondary).accessibilityAddTraits(.isHeader)
            content()
        }
    }

    private func line(_ text: String) -> some View {
        Text(verbatim: "• " + text).font(.body).fixedSize(horizontal: false, vertical: true)
    }
}

// MARK: - diary

/// What the Today stack pushes for the diary.
enum DiaryRoute: Hashable {
    case diary
    case entry(Int64)
    /// A kept line: the recording opens playing the moment it was said.
    case moment(Int64, Int)

    /// Where an entry's row goes: its kept line plays when it has one and its audio, else it opens.
    static func open(_ e: DiaryEntry) -> DiaryRoute {
        if let sec = e.kept_sec, e.hasAudio, !e.isWritten { return .moment(e.id, sec) }
        return .entry(e.id)
    }
}

/// What the composer is opened for: a new entry, or an edit of a written one.
struct DiaryComposeRequest: Identifiable {
    let editing: DiaryEntry?
    /// Words to start a new entry with (Paste text).
    var prefill: String? = nil
    /// Who can use it, already chosen (Type instead from Talk it out); nil: the person's default.
    var aiAccess: Bool? = nil
    /// The entry it answers ("Anything changed since Tuesday?") and that entry's day.
    var follows: Int64? = nil
    var followsDay: String? = nil
    var id: String { editing.map { "note.\($0.id)" } ?? "new" }
}

/// One entry on Today or in the diary: day or time, the heading, a short excerpt, and what it holds.
struct DiaryCard: View {
    let entry: DiaryEntry
    /// Today's cards show the time; the diary's rows sit under their day and show it too.
    var showsDay = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(when).font(.footnote.weight(.medium)).foregroundStyle(Theme.secondary)
                Spacer(minLength: 0)
                if entry.isBookmarked {
                    Image(systemName: "bookmark.fill").font(.footnote).foregroundStyle(Theme.accent)
                        .accessibilityLabel(Text("Bookmarked"))
                }
                if entry.hasAudio {
                    Image(systemName: "waveform").font(.footnote).foregroundStyle(Theme.secondary)
                        .accessibilityLabel(Text("Has audio"))
                }
                if !entry.allowsAI {
                    Image(systemName: "lock").font(.footnote).foregroundStyle(Theme.secondary)
                        .accessibilityLabel(Text("Diary only"))
                }
            }
            if let line = entry.kept_line {
                // The line they kept, in their own words; the row plays it in their voice.
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    if entry.kept_sec != nil && entry.hasAudio {
                        Image(systemName: "play.circle").foregroundStyle(Theme.accent).accessibilityHidden(true)
                    }
                    Text(verbatim: "“\(line)”").font(.headline.italic()).lineLimit(3).multilineTextAlignment(.leading)
                }
            } else {
                Text(entry.heading).font(.headline).lineLimit(2).multilineTextAlignment(.leading)
            }
            if let d = entry.follows_day {
                Label("Follows up \(AssistantFormat.day(d))", systemImage: "arrow.turn.down.right")
                    .font(.caption).foregroundStyle(Theme.secondary)
            }
            if let excerpt, !excerpt.isEmpty {
                Text(excerpt).font(.subheadline).foregroundStyle(Theme.secondary).lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var when: String {
        let time = entry.timeOfDay?.formatted(date: .omitted, time: .shortened)
        if showsDay {
            let day = entry.day.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))
            return time.map { "\(day) · \($0)" } ?? day
        }
        return time ?? entry.day.formatted(.dateTime.weekday(.wide).day().month(.wide))
    }

    /// The excerpt, without the line already used as the heading.
    private var excerpt: String? {
        let text = (entry.preview ?? entry.body ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard entry.title.trimmingCharacters(in: .whitespaces).isEmpty else { return text }
        var lines = text.split(whereSeparator: \.isNewline).map(String.init)
        if !lines.isEmpty { lines.removeFirst() }
        return lines.joined(separator: " ")
    }
}

/// A citation, the same everywhere: the entry's day and title and exactly where it goes, Play m:ss for a recording
/// with its audio, Read passage for written words or a recording whose audio has gone. A deleted entry says so and
/// opens nothing. Read aloud as "Play evidence, Beta review, Thursday, 42 seconds".
struct SourceButton: View {
    let noteID: Int64
    let startSec: Int
    let title: String
    @Environment(Router.self) private var router
    @State private var entry: DiaryEntry?
    @State private var resolved = false

    var body: some View {
        Button {
            // Play means play: the recording opens already playing from the cited second.
            router.autoplay = plays && entry?.isWritten != true
            router.openNote = (noteID, startSec)
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: icon).accessibilityHidden(true)
                Text(verbatim: line).multilineTextAlignment(.leading)
            }
            .font(.subheadline.weight(.medium))
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(gone ? Theme.secondary : Theme.accent)
        .disabled(gone)
        .accessibilityLabel(Text(verbatim: spoken))
        .task(id: noteID) {
            entry = await CoreEngine.shared.diaryEntry(noteID)
            resolved = true
        }
    }

    private var gone: Bool { resolved && entry == nil }
    /// A recording whose audio is still kept (expired audio: its transcript is read instead).
    private var plays: Bool { entry.map { !$0.isWritten && $0.hasAudio } ?? true }
    private var name: String {
        let t = title.trimmingCharacters(in: .whitespaces)
        return t.isEmpty ? (entry?.heading ?? String(localized: "Entry")) : t
    }
    private var icon: String { gone ? "trash.slash" : (entry?.isWritten == true || !plays ? "text.alignleft" : "play.fill") }
    private var action: String {
        if gone { return String(localized: "Deleted entry") }
        if entry?.isWritten == true { return String(localized: "Read passage") }
        return plays ? String(localized: "Play \(AssistantFormat.mmss(startSec))") : String(localized: "Read passage \(AssistantFormat.mmss(startSec))")
    }
    private var line: String {
        guard let e = entry else { return "\(name) · \(action)" }
        return "\(e.day.formatted(.dateTime.weekday(.abbreviated).day().month(.abbreviated))) · \(name) · \(action)"
    }
    private var spoken: String {
        if gone { return String(localized: "\(name), deleted entry") }
        let day = entry?.day.formatted(.dateTime.weekday(.wide)) ?? ""
        if entry?.isWritten == true || !plays { return String(localized: "Read evidence, \(name), \(day)") }
        return String(localized: "Play evidence, \(name), \(day), \(startSec) seconds")
    }
}

/// Writing an entry. The words are kept as a draft as they are typed (Draft saved shows only after the draft is on
/// disk), so an interrupted entry comes back at its last durable edit. A draft is never an entry: it stays out of
/// the diary, search and Ask until Save.
struct DiaryComposer: View {
    let editing: DiaryEntry?
    var prefill: String? = nil
    var aiAccess: Bool? = nil
    var follows: Int64? = nil
    var followsDay: String? = nil
    var onSaved: (Int64) -> Void = { _ in }

    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var title = ""
    @State private var text = ""
    @State private var day = Date()
    @State private var includeAI = false
    @State private var loaded = false
    @State private var restored = false
    @State private var status: Status = .idle
    @State private var draftTask: Task<Void, Never>?
    @State private var confirmDiscard = false
    @FocusState private var bodyFocused: Bool

    enum Status: Equatable { case idle, draftSaved, draftFailed, saving, saved, saveFailed }

    private var key: String { editing.map { "note.\($0.id)" } ?? "new" }
    private var isEmpty: Bool { text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// Only a written entry's words and AI access are edited here (a recording keeps what was said).
    private var editsWords: Bool { editing?.isWritten ?? true }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if restored {
                        Label("Your unsaved words are back.", systemImage: "arrow.uturn.backward.circle")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                    }
                    TextField("Title (optional)", text: $title, prompt: Theme.prompt("Title (optional)"), axis: .vertical)
                        .font(.title3.weight(.semibold))
                    if editsWords {
                        TextEditor(text: $text)
                            .font(.body)
                            .focused($bodyFocused)
                            .frame(minHeight: 260)
                            .scrollContentBackground(.hidden)
                            .overlay(alignment: .topLeading) {
                                if text.isEmpty {
                                    Text(followsDay.map { String(localized: "Anything changed since \(AssistantFormat.day($0))?") }
                                         ?? String(localized: "What happened today?")).font(.body).foregroundStyle(Theme.secondary)
                                        .padding(.top, 8).padding(.leading, 5).allowsHitTesting(false)
                                        .accessibilityHidden(true)
                                }
                            }
                            .accessibilityLabel(Text("Entry"))
                    }
                    Divider()
                    DatePicker("Day", selection: $day, in: ...Date(), displayedComponents: .date)
                        .frame(minHeight: 44)
                    if editsWords {
                        Picker("Who can read it", selection: $includeAI) {
                            Text("Diary only").tag(false)
                            Text("Include in Ask & reflections").tag(true)
                        }
                        .pickerStyle(.menu)
                        .frame(minHeight: 44)
                        Text(includeAI
                             ? "Ask and reflections can read this entry, on this phone only."
                             : "Only you can find this entry, by browsing and search. Ask and reflections never read it.")
                            .font(.footnote).foregroundStyle(Theme.secondary)
                    }
                    statusLine
                }
                .padding(16)
            }
            .themedPage()
            .navigationTitle(editing == nil ? Text("New entry") : Text("Edit entry"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(editing == nil ? "Close" : "Cancel") { close() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(!loaded || (editsWords && isEmpty) || status == .saving || status == .saved)
                }
                ToolbarItem(placement: .bottomBar) {
                    if restored || (editing == nil && !isEmpty) {
                        Button("Discard", role: .destructive) { confirmDiscard = true }
                    }
                }
            }
            .confirmationDialog("Discard these words?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard", role: .destructive) { Task { await discard() } }
                Button("Keep writing", role: .cancel) {}
            }
        }
        .interactiveDismissDisabled(status == .saving)
        .task { await load() }
        .onChange(of: title) { _, _ in scheduleDraft() }
        .onChange(of: text) { _, _ in scheduleDraft() }
        .onChange(of: day) { _, _ in scheduleDraft() }
        .onChange(of: includeAI) { _, _ in scheduleDraft() }
        // Leaving the app writes the draft at once.
        .onChange(of: scenePhase) { _, p in if p != .active { draftTask?.cancel(); Task { await writeDraft() } } }
        .onChange(of: confirmDiscard) { _, open in PresentationGate.shared.set("diary.compose", open) }
    }

    @ViewBuilder
    private var statusLine: some View {
        switch status {
        case .idle, .saving: EmptyView()
        case .draftSaved:
            Label("Draft saved on this phone", systemImage: "checkmark").font(.footnote).foregroundStyle(Theme.secondary)
        case .draftFailed:
            Label("I couldn't keep a draft. Save to keep your words.", systemImage: "exclamationmark.triangle.fill")
                .font(.footnote).foregroundStyle(Theme.warning)
        case .saved:
            Label("Saved", systemImage: "checkmark.circle.fill").font(.callout.weight(.semibold)).foregroundStyle(Theme.accent)
        case .saveFailed:
            Label("I couldn't save this. Your words are kept as a draft.", systemImage: "exclamationmark.triangle.fill")
                .font(.footnote).foregroundStyle(Theme.warning)
        }
    }

    private func load() async {
        guard !loaded else { return }
        let engine = CoreEngine.shared
        var entry = editing
        if let e = editing { entry = await engine.diaryEntry(e.id) ?? e }
        if let e = entry {
            title = e.title
            text = e.body ?? ""
            day = e.day
            includeAI = e.allowsAI
        } else {
            includeAI = aiAccess ?? AppSettings.shared.diaryIncludesAI
        }
        let pasted = prefill?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let d = await engine.draft(key: key) {
            // An edit's draft older than the entry's last save is out of date.
            if let e = entry, d.updated_at < e.updated_at {
                await engine.deleteDraft(key: key)
            } else {
                title = d.title
                if editsWords { text = d.body }
                if let ymd = d.entry_day, let dd = ReminderScheduler.day(ymd, .current) { day = dd }
                if editsWords, let ai = d.ai_access { includeAI = ai != 0 }
                restored = true
            }
        }
        // Pasted words go after any recovered draft's (never in place of them).
        if !pasted.isEmpty { text = text.isEmpty ? pasted : text + "\n\n" + pasted }
        // The edits above are the loaded state, not new typing (pasted words are new: kept as a draft at once).
        try? await Task.sleep(for: .milliseconds(50))
        loaded = true
        if !pasted.isEmpty { scheduleDraft() }
        if editsWords { bodyFocused = true }
    }

    private func scheduleDraft() {
        guard loaded, status != .saving, status != .saved else { return }
        draftTask?.cancel()
        draftTask = Task {
            try? await Task.sleep(for: .milliseconds(400))
            guard !Task.isCancelled else { return }
            await writeDraft()
        }
    }

    private func writeDraft() async {
        guard loaded, status != .saving, status != .saved else { return }
        let ok = await CoreEngine.shared.putDraft(key: key, noteID: editing?.id, title: title, body: editsWords ? text : "",
                                                  day: AssistantFormat.ymd(day), aiAccess: includeAI)
        // A failed Save keeps its message: the draft is the fallback, not news.
        if status == .saveFailed { if !ok { status = .draftFailed }; return }
        if status != .saving && status != .saved { status = ok ? (isEmpty && title.isEmpty ? .idle : .draftSaved) : .draftFailed }
    }

    private func save() async {
        draftTask?.cancel()
        status = .saving
        let engine = CoreEngine.shared
        let ymd = AssistantFormat.ymd(day)
        var savedID: Int64?
        if let e = editing {
            var f: [String: Any] = ["title": title, "entry_day": ymd, "draft_key": key]
            if e.isWritten { f["body"] = text; f["ai_access"] = includeAI }
            if await engine.updateEntry(e.id, f) { savedID = e.id }
        } else {
            savedID = await engine.createEntry(title: title, body: text, day: ymd, aiAccess: includeAI, draftKey: key, follows: follows)
            if let follows { ComeBack.cancel(noteID: follows) }
        }
        guard let id = savedID else {
            status = .saveFailed
            await writeDraft()
            return
        }
        status = .saved
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        NotificationCenter.default.post(name: .notesChanged, object: nil)
        onSaved(id)
        try? await Task.sleep(for: .milliseconds(700))
        dismiss()
    }

    /// Close keeps the draft (Today offers it back); an untouched edit leaves none.
    private func close() {
        draftTask?.cancel()
        Task {
            if let e = editing, title == e.title, text == (e.body ?? ""), AssistantFormat.ymd(day) == e.entry_day,
               includeAI == e.allowsAI {
                await CoreEngine.shared.deleteDraft(key: key)
            } else {
                await writeDraft()
            }
            NotificationCenter.default.post(name: .notesChanged, object: nil)
            dismiss()
        }
    }

    private func discard() async {
        draftTask?.cancel()
        status = .saved   // no more draft writes
        await CoreEngine.shared.deleteDraft(key: key)
        NotificationCenter.default.post(name: .notesChanged, object: nil)
        dismiss()
    }
}

/// The whole diary: grouped by the entry's day, newest first, with search, bookmarks and a calendar to jump to a
/// day. Pushed in Today's stack, so coming back from an entry keeps the scroll position and the filter.
struct DiaryView: View {
    @Environment(\.scenePhase) private var scenePhase
    @State private var entries: [DiaryEntry] = []
    @State private var loaded = false
    @State private var failed = false
    @State private var query = ""
    @State private var bookmarkedOnly = false
    @State private var showCalendar = false
    @State private var jumpTo: String?
    @State private var compose: DiaryComposeRequest?
    /// More entries older than the last one loaded (pages of pageSize).
    @State private var hasMore = false
    @State private var loadingMore = false
    /// A day picked in the calendar: the list shows that day's entries, read for that day alone (nil: every entry).
    @State private var dayFilter: String?
    @State private var dayEntries: [DiaryEntry] = []
    private static let pageSize = 200

    private var groups: [(day: String, entries: [DiaryEntry])] {
        var out: [(day: String, entries: [DiaryEntry])] = []
        for e in (dayFilter == nil ? entries : dayEntries) {
            if out.last?.day == e.entry_day { out[out.count - 1].entries.append(e) } else { out.append((e.entry_day, [e])) }
        }
        return out
    }

    var body: some View {
        ScrollViewReader { proxy in
            List {
                if failed {
                    Label("I couldn't open your diary.", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(Theme.warning)
                    Button("Try again") { Task { await reload() } }.frame(minHeight: 44)
                } else if loaded && entries.isEmpty {
                    ContentUnavailableView(
                        query.isEmpty ? (bookmarkedOnly ? "No bookmarks yet" : "Your diary is empty") : "Nothing found",
                        systemImage: query.isEmpty ? (bookmarkedOnly ? "bookmark" : "book.closed") : "magnifyingglass",
                        description: Text(query.isEmpty
                            ? (bookmarkedOnly ? "Bookmark an entry to find it here." : "Write a few words, or record a thought.")
                            : "Try a different word."))
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
                if let d = dayFilter {
                    HStack {
                        Text("Showing \(AssistantFormat.day(d))").font(.subheadline.weight(.semibold))
                        Spacer()
                        Button("Show all") { dayFilter = nil }.frame(minHeight: 44)
                    }
                    .listRowBackground(Color.clear)
                }
                ForEach(groups, id: \.day) { g in
                    Section {
                        ForEach(g.entries) { e in
                            NavigationLink(value: DiaryRoute.open(e)) { DiaryCard(entry: e) }
                                .swipeActions(edge: .leading) {
                                    Button { Task { await toggleBookmark(e) } } label: {
                                        Label(e.isBookmarked ? "Remove bookmark" : "Bookmark",
                                              systemImage: e.isBookmarked ? "bookmark.slash" : "bookmark")
                                    }
                                    .tint(Theme.accent)
                                }
                        }
                    } header: {
                        Text(AssistantFormat.day(g.day)).font(.subheadline.weight(.semibold))
                    }
                    .id(g.day)
                }
                if hasMore && dayFilter == nil {
                    HStack { Spacer(); ProgressView(); Spacer() }
                        .frame(minHeight: 44)
                        .listRowBackground(Color.clear)
                        .onAppear { Task { await loadMore() } }
                }
            }
            .themedForm()
            .listStyle(.insetGrouped)
            .searchable(text: $query, prompt: "Search your diary")
            .onChange(of: jumpTo) { _, day in
                guard let day else { return }
                jumpTo = nil
                Task { await showDay(day) }
            }
        }
        .navigationTitle("Diary")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { bookmarkedOnly.toggle() } label: {
                    Image(systemName: bookmarkedOnly ? "bookmark.fill" : "bookmark").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel(Text(bookmarkedOnly ? "Show every entry" : "Show bookmarks only"))
                Button { showCalendar = true } label: {
                    Image(systemName: "calendar").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel(Text("Jump to a day"))
                Button { compose = DiaryComposeRequest(editing: nil) } label: {
                    Image(systemName: "square.and.pencil").frame(minWidth: 44, minHeight: 44)
                }
                .accessibilityLabel(Text("Write"))
            }
        }
        .sheet(isPresented: $showCalendar) {
            DiaryCalendar { jumpTo = $0 }.presentationDetents([.medium, .large])
        }
        .sheet(item: $compose) { DiaryComposer(editing: $0.editing) }
        .onChange(of: showCalendar || compose != nil) { _, open in PresentationGate.shared.set("diary.list", open) }
        .task { await reload() }
        .onChange(of: query) { _, _ in Task { await reload() } }
        .onChange(of: bookmarkedOnly) { _, _ in Task { await reload() } }
        .onReceive(NotificationCenter.default.publisher(for: .notesChanged)) { _ in Task { await reload() } }
        .onChange(of: scenePhase) { _, p in if p == .active { Task { await reload() } } }
    }

    /// The first page again, or as many pages as were shown (a change keeps the place the person scrolled to).
    private func reload() async {
        let want = max(Self.pageSize, entries.count)
        let rows = await CoreEngine.shared.diaryEntries(query: query, bookmarked: bookmarkedOnly, limit: want)
        failed = rows == nil
        if let rows {
            entries = rows
            hasMore = rows.count == want
        }
        if let d = dayFilter {
            dayEntries = await CoreEngine.shared.diaryEntries(query: query, day: d, bookmarked: bookmarkedOnly, limit: 10_000) ?? dayEntries
        }
        loaded = true
    }

    /// The calendar's day, read for itself (however far back, whatever pages are loaded): its entries, or the
    /// nearest older day's when it has none, or the oldest day after it.
    private func showDay(_ day: String) async {
        let e = CoreEngine.shared
        var target = day
        if await e.diaryEntries(query: query, day: day, bookmarked: bookmarkedOnly, limit: 1)?.isEmpty != false {
            if let older = await e.diaryEntries(query: query, to: day, bookmarked: bookmarkedOnly, limit: 1)?.first {
                target = older.entry_day
            } else if query.isEmpty, !bookmarkedOnly,
                      let newer = await e.diaryDays(from: day, to: AssistantFormat.ymd(Date())).first {
                target = newer.day
            } else { return }
        }
        guard let rows = await e.diaryEntries(query: query, day: target, bookmarked: bookmarkedOnly, limit: 10_000) else {
            failed = true
            return
        }
        dayEntries = rows
        dayFilter = target
    }

    /// The next page. False when it could not be read or there was none.
    @discardableResult
    private func loadMore() async -> Bool {
        guard hasMore, !loadingMore, let last = entries.last else { return false }
        loadingMore = true
        defer { loadingMore = false }
        guard let rows = await CoreEngine.shared.diaryEntries(query: query, bookmarked: bookmarkedOnly,
                                                               limit: Self.pageSize, after: last) else { return false }
        let known = Set(entries.map(\.id))
        entries += rows.filter { !known.contains($0.id) }
        hasMore = rows.count == Self.pageSize
        return !rows.isEmpty
    }

    private func toggleBookmark(_ e: DiaryEntry) async {
        if await CoreEngine.shared.updateEntry(e.id, ["bookmarked": !e.isBookmarked]) {
            NotificationCenter.default.post(name: .notesChanged, object: nil)
        }
    }
}

/// A month at a time, a dot under each day with an entry; a tap jumps the diary there.
struct DiaryCalendar: View {
    let onPick: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var month = Calendar.current.date(from: Calendar.current.dateComponents([.year, .month], from: Date())) ?? Date()
    @State private var days: [String: DiaryDay] = [:]

    private var cal: Calendar { Calendar.current }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                HStack {
                    Button { shift(-1) } label: { Image(systemName: "chevron.left").frame(minWidth: 44, minHeight: 44) }
                        .accessibilityLabel(Text("Previous month"))
                    Spacer()
                    Text(month.formatted(.dateTime.month(.wide).year())).font(.headline).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button { shift(1) } label: { Image(systemName: "chevron.right").frame(minWidth: 44, minHeight: 44) }
                        .accessibilityLabel(Text("Next month"))
                        .disabled(cal.date(byAdding: .month, value: 1, to: month).map { $0 > Date() } ?? true)
                }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 7), spacing: 6) {
                    ForEach(weekdaySymbols.indices, id: \.self) { i in
                        Text(weekdaySymbols[i]).font(.caption.weight(.semibold)).foregroundStyle(Theme.secondary)
                            .accessibilityHidden(true)
                    }
                    ForEach(cells.indices, id: \.self) { i in
                        if let d = cells[i] { dayCell(d) } else { Color.clear.frame(height: 44) }
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(16)
            .themedPage()
            .navigationTitle("Jump to a day")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
        }
        .task(id: month) { await load() }
    }

    private var weekdaySymbols: [String] {
        let s = cal.veryShortStandaloneWeekdaySymbols
        let first = cal.firstWeekday - 1
        return Array(s[first...] + s[..<first])
    }

    /// Blank leading cells, then each day of the month.
    private var cells: [Date?] {
        guard let range = cal.range(of: .day, in: .month, for: month) else { return [] }
        let lead = (cal.component(.weekday, from: month) - cal.firstWeekday + 7) % 7
        return Array(repeating: nil, count: lead) + range.compactMap { cal.date(byAdding: .day, value: $0 - 1, to: month) }
    }

    private func dayCell(_ d: Date) -> some View {
        let ymd = AssistantFormat.ymd(d)
        let info = days[ymd]
        let future = d > Date()
        return Button {
            onPick(ymd)
            dismiss()
        } label: {
            VStack(spacing: 3) {
                Text(verbatim: "\(cal.component(.day, from: d))")
                    .font(.body.monospacedDigit().weight(cal.isDateInToday(d) ? .bold : .regular))
                Circle().fill(info == nil ? Color.clear : Theme.accent).frame(width: 6, height: 6)
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(info == nil ? Theme.secondary : Theme.text)
        .disabled(future)
        .accessibilityLabel(Text(accessibility(d, info)))
    }

    private func accessibility(_ d: Date, _ info: DiaryDay?) -> String {
        let day = d.formatted(.dateTime.weekday(.wide).day().month(.wide))
        guard let info else { return day }
        return String(localized: "\(day), \(info.entries) entries")
    }

    private func shift(_ months: Int) {
        if let m = cal.date(byAdding: .month, value: months, to: month) { month = m }
    }

    private func load() async {
        guard let last = cal.date(byAdding: DateComponents(month: 1, day: -1), to: month) else { return }
        let rows = await CoreEngine.shared.diaryDays(from: AssistantFormat.ymd(month), to: AssistantFormat.ymd(last))
        days = Dictionary(rows.map { ($0.day, $0) }, uniquingKeysWith: { a, _ in a })
    }
}

// MARK: - import

/// A file brought in from Files (or opened in the app from another app), before it is an entry: what it is, a look at
/// it, and the date the file itself suggests. The copy is the app's own (a temporary folder), removed when the import
/// is saved or cancelled; the original stays where it was.
struct ImportCandidate: Identifiable {
    enum Kind { case audio(seconds: Double), text(String) }
    let id = UUID()
    let copy: URL
    let kind: Kind
    let name: String
    /// The file's own date (modified, else created): only a suggestion for the entry's day.
    let fileDate: Date?
    let sha: String

    var isAudio: Bool { if case .audio = kind { return true } else { return false } }
}

enum DiaryImport {
    enum Failure: Error, Equatable {
        case unreadable, unsupported, tooLarge, noSpace, empty, conversion
        var message: String {
            switch self {
            case .unreadable: return String(localized: "I couldn't open this file. Check that it has finished downloading, then try again.")
            case .unsupported: return String(localized: "This kind of file can't be imported. Choose an audio file or a text or Markdown file.")
            case .tooLarge: return String(localized: "This text file is too large to import. Split it into smaller files.")
            case .noSpace: return String(localized: "There isn't enough free space on this iPhone. Free some space, then try again.")
            case .empty: return String(localized: "This file is empty.")
            case .conversion: return String(localized: "I couldn't read all of the audio in this file, so nothing was saved. Try again, or export it again as M4A or WAV.")
            }
        }
    }

    static let types: [UTType] = [.audio, .plainText, .utf8PlainText, .text, UTType("net.daringfireball.markdown")].compactMap { $0 }
    static let maxTextBytes = 2_000_000
    private static var inbox: URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("import", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Copies the picked file into the app's temporary folder and reads what the sheet shows.
    static func prepare(_ url: URL) -> Result<ImportCandidate, Failure> {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let values = try? url.resourceValues(forKeys: [.contentTypeKey, .contentModificationDateKey, .creationDateKey, .fileSizeKey])
        let type = values?.contentType ?? UTType(filenameExtension: url.pathExtension)
        guard let type else { return .failure(.unsupported) }
        let audio = type.conforms(to: .audio)
        guard audio || type.conforms(to: .text) else { return .failure(.unsupported) }
        if !audio, (values?.fileSize ?? 0) > maxTextBytes { return .failure(.tooLarge) }
        let copy = inbox.appendingPathComponent(UUID().uuidString).appendingPathExtension(url.pathExtension)
        do { try FileManager.default.copyItem(at: url, to: copy) } catch { return .failure(.unreadable) }
        guard let bytes = try? Data(contentsOf: copy, options: .mappedIfSafe) else {
            try? FileManager.default.removeItem(at: copy)
            return .failure(.unreadable)
        }
        guard !bytes.isEmpty else { try? FileManager.default.removeItem(at: copy); return .failure(.empty) }
        let data = bytes
        let sha = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        let name = url.deletingPathExtension().lastPathComponent
        let date = values?.contentModificationDate ?? values?.creationDate
        if audio {
            guard !wavCutShort(data), let f = try? AVAudioFile(forReading: copy), f.processingFormat.sampleRate > 0, f.length > 0 else {
                try? FileManager.default.removeItem(at: copy)
                return .failure(.conversion)
            }
            let seconds = Double(f.length) / f.processingFormat.sampleRate
            return .success(ImportCandidate(copy: copy, kind: .audio(seconds: seconds), name: name, fileDate: date, sha: sha))
        }
        guard let text = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .utf16)
                ?? String(data: data, encoding: .isoLatin1) else {
            try? FileManager.default.removeItem(at: copy)
            return .failure(.unreadable)
        }
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            try? FileManager.default.removeItem(at: copy)
            return .failure(.empty)
        }
        return .success(ImportCandidate(copy: copy, kind: .text(text), name: name, fileDate: date, sha: sha))
    }

    /// A WAV whose header promises more audio than the file holds (a copy cut short): AVFoundation would read what is
    /// there and call it whole, so it is refused here.
    nonisolated static func wavCutShort(_ data: Data) -> Bool {
        let b = [UInt8](data.prefix(4096))
        guard b.count >= 12, b[0..<4] == [0x52, 0x49, 0x46, 0x46], b[8..<12] == [0x57, 0x41, 0x56, 0x45] else { return false }
        func le32(_ i: Int) -> UInt32 { UInt32(b[i]) | UInt32(b[i + 1]) << 8 | UInt32(b[i + 2]) << 16 | UInt32(b[i + 3]) << 24 }
        var p = 12
        while p + 8 <= b.count {
            let size = le32(p + 4)
            if b[p..<p + 4] == [0x64, 0x61, 0x74, 0x61] {   // "data"
                // 0 or 0xFFFFFFFF: written by a recorder that never finished its header; nothing promised.
                guard size != 0, size != 0xFFFF_FFFF else { return false }
                return UInt64(data.count) < UInt64(p + 8) + UInt64(size)
            }
            p += 8 + Int(size) + Int(size & 1)
        }
        return false
    }

    static func discard(_ c: ImportCandidate) { try? FileManager.default.removeItem(at: c.copy) }

    /// The entry the same file was imported as before, if it is still in the diary.
    static func earlier(_ c: ImportCandidate) async -> Int64? {
        guard let v = await CoreEngine.shared.setting("import.sha.\(c.sha)"), let id = Int64(v),
              await CoreEngine.shared.diaryEntry(id) != nil else { return nil }
        return id
    }

    /// Saves the entry. Text: a written entry with the file's words, exactly. Audio: converted to the 16 kHz mono WAV
    /// the recorder writes, kept in the recordings folder as a recording on the chosen day, queued to be written down.
    /// A partial file is removed on any failure; the temporary copy goes once the entry is saved (kept for a retry).
    static func save(_ c: ImportCandidate, title: String, day: String, aiAccess: Bool) async -> Result<Int64, Failure> {
        let engine = CoreEngine.shared
        let id: Int64
        switch c.kind {
        case .text(let text):
            guard let made = await engine.createEntry(title: title, body: text, day: day, aiAccess: aiAccess, draftKey: nil) else {
                return .failure(.unreadable)
            }
            id = made
        case .audio(let seconds):
            // 16 kHz × 16 bit: 32 kB a second, with room to spare.
            let need = Int64(seconds * 32_000) + 50_000_000
            if let free = try? URL(fileURLWithPath: NSHomeDirectory()).resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
                .volumeAvailableCapacityForImportantUsage, free < need { return .failure(.noSpace) }
            let ms = Int64(Date().timeIntervalSince1970 * 1000)
            let wav = AudioRecorder.recordingsDirectory.appendingPathComponent("import-\(ms).wav")
            let frames: AVAudioFramePosition
            do { frames = try await Task.detached(priority: .userInitiated) { try convert(c.copy, to: wav) }.value } catch {
                try? FileManager.default.removeItem(at: wav)
                try? FileManager.default.removeItem(at: partial(wav))
                return .failure(.conversion)
            }
            // Saved with its day and who can read it in one write: no moment where it has access it was not given.
            guard let made = await engine.createRecordingEntry(title: title, audioPath: wav.path,
                                                               durationSeconds: Int64((Double(frames) / 16_000).rounded()),
                                                               day: day, aiAccess: aiAccess) else {
                try? FileManager.default.removeItem(at: wav)
                return .failure(.unreadable)
            }
            id = made
        }
        discard(c)
        await engine.setSetting("import.sha.\(c.sha)", String(id))
        NotificationCenter.default.post(name: .notesChanged, object: nil)
        if c.isAudio { Task { await ProcessingPipeline.shared.processWaitingNotes() } }
        return .success(id)
    }

    /// Where convert writes before the file is complete: still a .wav (AVAudioFile picks the format from the extension).
    nonisolated static func partial(_ wav: URL) -> URL {
        wav.deletingPathExtension().appendingPathExtension("part.wav")
    }

    /// Any audio AVFoundation reads (M4A from Voice Memos, MP3, WAV, CAF, AIFF) → 16 kHz mono 16-bit WAV, written to
    /// <name>.part.wav and moved into place when complete. Returns the frames written.
    nonisolated static func convert(_ source: URL, to wav: URL) throws -> AVAudioFramePosition {
        let input = try AVAudioFile(forReading: source)
        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: input.processingFormat, to: outFormat) else { throw Failure.conversion }
        let part = partial(wav)
        // One import at a time: a .part.wav left by a kill mid-import goes now.
        let dir = wav.deletingLastPathComponent()
        for f in (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? [] where f.hasSuffix(".part.wav") {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent(f))
        }
        let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1,
                                       AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false]
        var written: AVAudioFramePosition = 0
        do {
            defer { if written == 0 { try? FileManager.default.removeItem(at: part) } }
            let output = try AVAudioFile(forWriting: part, settings: settings, commonFormat: .pcmFormatInt16, interleaved: true)
            let chunk: AVAudioFrameCount = 32_768
            guard let inBuf = AVAudioPCMBuffer(pcmFormat: input.processingFormat, frameCapacity: chunk),
                  let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat,
                                                frameCapacity: AVAudioFrameCount(Double(chunk) * 16_000 / input.processingFormat.sampleRate) + 1024)
            else { throw Failure.conversion }
            var ended = false
            // A read that fails part way is an error, never the end: a recording cut short must not be saved as whole.
            var readFailed = false
            while true {
                var error: NSError?
                let status = converter.convert(to: outBuf, error: &error) { _, outStatus in
                    if ended { outStatus.pointee = .endOfStream; return nil }
                    if input.framePosition >= input.length { ended = true; outStatus.pointee = .endOfStream; return nil }
                    do {
                        try input.read(into: inBuf, frameCount: chunk)
                    } catch { readFailed = true; ended = true; outStatus.pointee = .endOfStream; return nil }
                    if inBuf.frameLength == 0 { readFailed = true; ended = true; outStatus.pointee = .endOfStream; return nil }
                    outStatus.pointee = .haveData
                    return inBuf
                }
                if readFailed { throw Failure.conversion }
                if status == .error { throw error ?? Failure.conversion }
                if outBuf.frameLength > 0 {
                    try output.write(from: outBuf)
                    written += AVAudioFramePosition(outBuf.frameLength)
                }
                if status == .endOfStream || (ended && outBuf.frameLength == 0) { break }
            }
        }
        // Every source frame read, and about as long as the source (resampling rounds a little).
        let expected = Double(input.length) * 16_000 / input.processingFormat.sampleRate
        guard written > 0, input.framePosition >= input.length, Double(written) >= expected * 0.99 - 16_000 else {
            try? FileManager.default.removeItem(at: part)
            throw Failure.conversion
        }
        try? FileManager.default.removeItem(at: wav)
        try FileManager.default.moveItem(at: part, to: wav)
        return written
    }
}

/// What a picked file becomes: its title, the day it belongs to (today unless the person sets the original day; the
/// file's date is offered, never taken), and who can read it. Nothing is processed before Import.
struct ImportSheet: View {
    let candidate: ImportCandidate
    var onOpen: (Int64) -> Void = { _ in }
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var day = Date()
    @State private var includeAI = AppSettings.shared.diaryIncludesAI
    @State private var earlier: Int64?
    @State private var anotherCopy = false
    /// The recording's own date (its metadata), when it has one: the default day, and said so.
    @State private var recordedOn: Date?
    @State private var player: AVAudioPlayer?
    @State private var playing = false
    @State private var saving = false
    @State private var failure: DiaryImport.Failure?
    @State private var finished = false

    init(candidate: ImportCandidate, onOpen: @escaping (Int64) -> Void = { _ in }) {
        self.candidate = candidate
        self.onOpen = onOpen
        _title = State(initialValue: candidate.name)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let earlier, !anotherCopy {
                    Section {
                        Text(candidate.isAudio ? "This recording is already in your diary." : "This file is already in your diary.")
                            .font(.subheadline.weight(.semibold))
                        Button("Open existing") { finished = true; DiaryImport.discard(candidate); dismiss(); onOpen(earlier) }
                            .frame(minHeight: 44)
                        Button("Save another copy") { anotherCopy = true }.frame(minHeight: 44)
                    }
                    .listRowBackground(Theme.formRow)
                }
                Section {
                    TextField("Title", text: $title, prompt: Theme.prompt("Title"))
                    preview
                }
                .listRowBackground(Theme.formRow)
                Section {
                    DatePicker("Entry date", selection: $day, in: ...Date(), displayedComponents: .date)
                    if let f = candidate.fileDate, recordedOn == nil, AssistantFormat.ymd(f) != AssistantFormat.ymd(day), f <= Date() {
                        Button("Use the file's date: \(f.formatted(date: .abbreviated, time: .omitted))") { day = f }
                            .frame(minHeight: 44)
                    }
                } footer: {
                    if let r = recordedOn, AssistantFormat.ymd(r) == AssistantFormat.ymd(day) {
                        Text("From the recording: it was made on this day. You can change it now or later.")
                    } else {
                        Text("The day this happened. Today unless you set it; you can change it later.")
                    }
                }
                .listRowBackground(Theme.formRow)
                Section {
                    Picker("Who can read it", selection: $includeAI) {
                        Text("Diary only").tag(false)
                        Text("Include in Ask & reflections").tag(true)
                    }
                } header: {
                    Text("Who can use this entry?")
                } footer: {
                    Text(includeAI
                         ? (candidate.isAudio ? "It is written down on this phone, then Ask, notes and reflections can read it." :
                            "Ask and reflections can read this entry, on this phone only.")
                         : "Diary only keeps this entry out of answers and reflections. You can still read and search it.")
                }
                .listRowBackground(Theme.formRow)
                if let failure {
                    Section {
                        Label(failure.message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(Theme.warning)
                    }
                    .listRowBackground(Theme.formRow)
                }
            }
            .themedForm()
            .navigationTitle("Import entry")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { finished = true; DiaryImport.discard(candidate); dismiss() }.disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView() } else { Button("Save entry") { Task { await save() } } }
                }
            }
        }
        .interactiveDismissDisabled(saving)
        .task {
            earlier = await DiaryImport.earlier(candidate)
            // A recording's own creation date (Voice Memos keeps it) is reliable enough to start from; a file's
            // modified date is not, so it is only offered.
            if candidate.isAudio, let d = try? await AVURLAsset(url: candidate.copy).load(.creationDate),
               let date = try? await d.load(.dateValue), date <= Date() {
                recordedOn = date
                day = date
            }
        }
        // Swiped away: the temporary copy goes too.
        .onDisappear {
            player?.stop()
            if !finished && !saving { DiaryImport.discard(candidate) }
        }
    }

    @ViewBuilder private var preview: some View {
        switch candidate.kind {
        case .audio(let seconds):
            HStack {
                Label(Duration.seconds(seconds).formatted(.time(pattern: seconds >= 3600 ? .hourMinuteSecond : .minuteSecond)),
                      systemImage: "waveform")
                    .foregroundStyle(Theme.secondary)
                Spacer()
                Button(playing ? "Stop preview" : "Play preview") { togglePreview() }.frame(minHeight: 44)
            }
        case .text(let text):
            Text(text.split(whereSeparator: \.isNewline).prefix(6).joined(separator: "\n"))
                .font(.callout).foregroundStyle(Theme.secondary).lineLimit(6)
        }
    }

    private func togglePreview() {
        if playing { player?.stop(); playing = false; return }
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        player = try? AVAudioPlayer(contentsOf: candidate.copy)
        playing = player?.play() ?? false
    }

    private func save() async {
        player?.stop()
        playing = false
        saving = true
        failure = nil
        let t = title.trimmingCharacters(in: .whitespacesAndNewlines)
        switch await DiaryImport.save(candidate, title: t.isEmpty ? candidate.name : t, day: AssistantFormat.ymd(day), aiAccess: includeAI) {
        case .success(let id):
            finished = true
            saving = false
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
            onOpen(id)
        case .failure(let f):
            saving = false
            failure = f   // the copy is kept: Import tries again
        }
    }
}


/// Worth revisiting on Today: one bookmarked entry from before today, not put off with Later (a week) and not hidden
/// with Don't resurface (for good; it stays in the diary and search). Choices are kept in the store's settings.
enum Revisit {
    static let laterDays = 7

    static func pick(now: Date = Date()) async -> DiaryEntry? {
        let e = CoreEngine.shared
        let today = AssistantFormat.ymd(now)
        guard let marked = await e.diaryEntries(bookmarked: true, limit: 50) else { return nil }
        for r in marked where r.entry_day < today {
            if await e.setting("revisit.hidden.\(r.id)") == "1" { continue }
            if let until = await e.setting("revisit.later.\(r.id)").flatMap(Double.init), until > now.timeIntervalSince1970 { continue }
            return r
        }
        return nil
    }

    static func later(_ id: Int64) async {
        let until = Date().addingTimeInterval(TimeInterval(laterDays * 86_400)).timeIntervalSince1970
        await CoreEngine.shared.setSetting("revisit.later.\(id)", String(until))
    }

    static func hide(_ id: Int64) async { await CoreEngine.shared.setSetting("revisit.hidden.\(id)", "1") }
}
