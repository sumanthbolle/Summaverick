import SwiftUI
import UserNotifications

struct RecordView: View {
    /// Talk it out (nil: a recording for notes).
    var talk: TalkRequest? = nil
    @Environment(Router.self) private var router
    /// Talk it out: who can use it (Diary only unless the person picks otherwise, before or while speaking).
    @State private var talkAI = false
    /// Talk it out after Done: the recording's file, until its note exists (TalkAfterView).
    @State private var talkDone: String?
    @State private var confirmDiscard = false
    /// The moment just marked, for its confirmation and Undo (nil once it fades).
    @State private var lastMark: Int?
    @Environment(\.dismiss) private var dismiss
    @State private var controller = RecordingController.shared
    @State private var live = LiveTranscriber.shared
    @State private var permissionDenied = false
    /// Stopped with this screen's button (the app in front): "Finish now" is offered before the screen closes.
    @State private var stoppedHere = false
    /// What is left at Stop (the pieces live transcription has not written down, the sections and parts it has not
    /// written), for the estimate.
    @State private var workAtStop = FinishNow.Work(durationSeconds: 0)
    /// The highest note id before this recording: the note it becomes is newer (FinishNow.followed).
    @State private var newestBefore: Int64 = 0

    var body: some View {
        if let path = talkDone { TalkAfterView(audioPath: path) { dismiss() } }
        else if stoppedHere { finishNowOffer } else { recorder }
    }

    /// After Stop: the recording is saved and the notes are under way. Finish now keeps the app open (the GPU) until
    /// they are ready; Done closes this screen and they carry on in the background.
    private var finishNowOffer: some View {
        return VStack(spacing: 20) {
            Spacer()
            Image(systemName: "checkmark.circle").font(.system(size: 48)).foregroundStyle(Theme.positiveIcon)
                .accessibilityHidden(true)
            Text("Saved. I'm writing your notes now.")
                .font(.title3.weight(.semibold)).multilineTextAlignment(.center)
            Text("With the phone locked, it takes about \(FinishNow.estimateMinutes(workAtStop, onGPU: false)) min.")
                .font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
            Spacer()
            Button {
                FinishNowController.shared.startAfterStop(newerThan: newestBefore)
                dismiss()
            } label: {
                Label(String(localized: "Finish now · about \(FinishNow.estimateMinutes(workAtStop, onGPU: true)) min"),
                      systemImage: "bolt")
                    .font(.title3.weight(.semibold))
                    .frame(maxWidth: .infinity).padding(.vertical, 16)
            }
            .buttonStyle(.pillProminent)
            .buttonBorderShape(.capsule)
            Button { dismiss() } label: { Text("Done").frame(maxWidth: .infinity, minHeight: 44) }
                .buttonStyle(.pill)
                .padding(.bottom, 24)
        }
        .padding(.horizontal, 24)
        .padding(.top)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.background)
        .interactiveDismissDisabled()
    }

    /// Talk it out has its question and choice above: a smaller circle leaves room for the words.
    private var pulseSize: CGFloat {
        if talk != nil { return live.lines.isEmpty ? 180 : 110 }
        return live.lines.isEmpty ? 320 : 220
    }

    /// Mark moment, its confirmation, and Stop (Done for Talk it out): always on screen.
    private var controls: some View {
        VStack(spacing: 12) {
            if controller.isRecording {
                Button { markMoment() } label: {
                    Label("Mark moment", systemImage: "bookmark")
                        .font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.pill)
                .padding(.horizontal, 24)
                .accessibilityHint(Text("Saves this point in the recording to play later"))
            }
            if let m = lastMark {
                HStack(spacing: 12) {
                    Text("Moment marked · \(timeString(TimeInterval(m)))").font(.footnote.weight(.semibold))
                    Button("Undo") { undoMark(m) }.font(.footnote.weight(.semibold)).frame(minHeight: 44)
                }
                .padding(.horizontal, 16)
                .background(Theme.chip, in: Capsule())
                .transition(.opacity)
                .accessibilityElement(children: .contain)
            }

            Button { stopAndProcess() } label: {
                Label(talk == nil ? "Stop and write my notes" : "Done", systemImage: talk == nil ? "stop.fill" : "checkmark")
                    .font(.title3.weight(.semibold))
                    .frame(maxWidth: .infinity).padding(.vertical, 16)
            }
            .buttonStyle(.pillProminent)
            .buttonBorderShape(.capsule)
            .disabled(!controller.isRecording)
            .padding(.horizontal, 24)
            .padding(.bottom, 12)
        }
        .padding(.top, 8)
        .background(Theme.background)
    }

    private var recorder: some View {
        VStack(spacing: talk == nil ? 28 : 18) {
            HStack {
                if talk != nil {
                    Button("Discard", role: .destructive) { confirmDiscard = true }
                } else {
                    Button("Cancel", role: .cancel) { cancel() }
                }
                Spacer()
                if talk != nil {
                    Button("Type instead") { typeInstead() }.frame(minHeight: 44)
                }
            }
            .padding(.horizontal)
            .confirmationDialog("Discard this?", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("Discard", role: .destructive) { cancel() }
                Button("Keep talking", role: .cancel) {}
            } message: {
                Text("The recording is deleted from this iPhone. Nothing is saved.")
            }
            if let t = talk {
                VStack(spacing: 10) {
                    Text(t.followsDay.map { String(localized: "Anything changed since \(AssistantFormat.day($0))?") }
                         ?? String(localized: "What's on your mind?"))
                        .font(.title.weight(.semibold)).multilineTextAlignment(.center)
                        .accessibilityAddTraits(.isHeader)
                    Picker("Who can use this entry?", selection: $talkAI) {
                        Text("Diary only").tag(false)
                        Text("Include in Ask").tag(true)
                    }
                    .pickerStyle(.segmented)
                    Text(talkAI
                         ? "Written down on this iPhone. Ask and reflections can use it."
                         : "Written down on this iPhone so you can read it. Diary only keeps it out of Ask and reflections.")
                        .font(.footnote).foregroundStyle(Theme.secondary).multilineTextAlignment(.center)
                }
                .padding(.horizontal, 24)
            }

            Spacer()

            RecordingPulseView(level: controller.recorder.level, active: controller.isRecording)
                .frame(width: pulseSize, height: pulseSize)
                .animation(.easeInOut, value: live.lines.isEmpty)

            // 0 until this recording runs (the shared recorder keeps the last one's time after Stop).
            Text(timeString(controller.isRecording ? controller.elapsed : 0))
                .font(.largeTitle.weight(.light).monospacedDigit())
                .contentTransition(.numericText())

            Text(controller.isRecording ? "Recording on this phone. Lock the screen if you like; recording continues." : "Starting…")
                .font(.footnote).foregroundStyle(Theme.secondary)
                .multilineTextAlignment(.center).padding(.horizontal, 32)

            if let e = controller.recorder.lastError { Text(e).font(.footnote).foregroundStyle(Theme.warning) }

            // Stop when quiet: in front, this line takes the place of the notification.
            if controller.isRecording && controller.quietWarning { quietWarning }

            if controller.isRecording { liveTranscript }

            Spacer()

        }
        .padding(.top)
        // Done (Stop) and Mark moment are pinned to the bottom, so no amount of content above can push them off the
        // screen (Talk it out's question and choice once did, owner's iPhone 16e, 2026-12-01).
        .safeAreaInset(edge: .bottom, spacing: 0) { controls }
        .background(Theme.background)
        .interactiveDismissDisabled()
        .task { await begin() }
        .onAppear { talkAI = talk?.aiAccess ?? false }
        // The choice follows the recording's file from its first second, so a kill or a Stop elsewhere keeps it.
        .onChange(of: talkAI) { _, _ in saveTalkOptions() }
        .onChange(of: controller.recorder.currentURL) { _, _ in saveTalkOptions() }
        .task { newestBefore = await FinishNowController.highestNoteID() }
        .onAppear { controller.recordScreenShown = true }
        .onDisappear { controller.recordScreenShown = false }
        // Stopped from the Live Activity, a shortcut or the control: this screen has nothing left to show.
        .onChange(of: controller.isRecording) { was, now in if was && !now && !stoppedHere { dismiss() } }
        .alert("Microphone access needed", isPresented: $permissionDenied) {
            Button("Open Settings") { if let u = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(u) }; dismiss() }
            Button("Cancel", role: .cancel) { dismiss() }
        } message: { Text("Allow the microphone for Summaverick in Settings.") }
    }

    private var quietWarning: some View {
        VStack(spacing: 8) {
            Text("It's gone quiet. I'll stop recording in 30 seconds.")
                .font(.footnote.weight(.medium)).foregroundStyle(Theme.caution)
                .multilineTextAlignment(.center)
            Button("Keep recording") { controller.keepRecording() }
                .buttonStyle(.pill)
                .frame(minHeight: 44)
        }
        .padding(.horizontal, 32)
    }

    /// The transcript so far (last lines, newest at the bottom) and one status line.
    private var liveTranscript: some View {
        VStack(spacing: 8) {
            if !live.lines.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(Array(live.lines.suffix(6).enumerated()), id: \.offset) { i, line in
                                Text(line).font(.callout).frame(maxWidth: .infinity, alignment: .leading).id(i)
                            }
                        }
                        .padding(.horizontal, 24)
                    }
                    .frame(maxHeight: 150)
                    .onAppear { proxy.scrollTo(min(5, live.lines.count - 1), anchor: .bottom) }
                    .onChange(of: live.lines.count) { _, n in
                        withAnimation { proxy.scrollTo(min(5, n - 1), anchor: .bottom) }
                    }
                }
            }
            Text(live.statusLine)
                .font(.footnote.weight(.medium)).foregroundStyle(Theme.secondary)
                .multilineTextAlignment(.center).padding(.horizontal, 32)
            // Warm while recording (LivePace.showsWarmTip): a calm tip; the recording itself goes on.
            if live.phoneWarm {
                Text("The phone is warm. Put it on a table, out of your pocket, and I'll catch up after.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                    .multilineTextAlignment(.center).padding(.horizontal, 32)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// Already recording (started by a shortcut): this screen shows that recording. A start that fails shows the
    /// recorder's error, as before.
    private func begin() async {
        switch await controller.start() {
        case .started, .alreadyRecording, .failed: saveTalkOptions()
        case .micDenied: permissionDenied = true
        case .needsConsent: dismiss()   // the record button asks for it first; never record without it
        case .stoppedWhileStarting: dismiss()   // stopped from a shortcut or the control before it began
        }
    }

    private func saveTalkOptions() {
        guard let t = talk, let p = controller.recorder.currentURL?.path, controller.isRecording || controller.isStarting else { return }
        TalkOptions.set(.init(aiAccess: talkAI, follows: t.follows), audioPath: p)
    }

    /// Type instead: nothing said is kept; the composer opens with the same choices.
    private func typeInstead() {
        guard let t = talk else { return }
        var w = t
        w.aiAccess = talkAI
        cancel()
        router.writeRequest = w
    }

    private func cancel() {
        if let p = controller.recorder.currentURL?.path { RecordingMarks.discard(audioPath: p); TalkOptions.clear(audioPath: p) }
        controller.cancel()   // deletes the audio after the piece in flight is dropped
        dismiss()
    }

    /// Saved at once with the recording's file; the line confirms it without stopping anything.
    private func markMoment() {
        guard let p = controller.recorder.currentURL?.path else { return }
        let sec = Int(controller.elapsed)
        RecordingMarks.add(sec, audioPath: p)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        withAnimation { lastMark = sec }
        UIAccessibility.post(notification: .announcement, argument: String(localized: "Moment marked"))
        let shown = sec
        Task {
            try? await Task.sleep(for: .seconds(4))
            if lastMark == shown { withAnimation { lastMark = nil } }
        }
    }

    private func undoMark(_ sec: Int) {
        if let p = controller.recorder.currentURL?.path { RecordingMarks.remove(sec, audioPath: p) }
        withAnimation { lastMark = nil }
    }

    private func stopAndProcess() {
        // Synchronous, before anything awaits: claims the work and the background time right in the tap.
        let seconds = controller.elapsed
        let audioPath = controller.recorder.currentURL?.path
        if talk != nil {
            saveTalkOptions()
            guard controller.stop() else { return }
            stoppedHere = true
            talkDone = audioPath ?? ""
            return
        }
        // Finish now only when the notes will be written now (the language pack is ready), for 3 minutes or more.
        stoppedHere = ModelManager.shared.isReady && FinishNow.offersAfterStop(recordedSeconds: seconds)
        guard controller.stop() else { stoppedHere = false; return }
        if !stoppedHere { dismiss(); return }
        workAtStop = Self.workLeft(durationSeconds: seconds, audioPath: audioPath)
    }

    /// The work left at Stop from the recording's sidecar: written down so far, the sections and parts written live.
    private static func workLeft(durationSeconds: TimeInterval, audioPath: String?) -> FinishNow.Work {
        var w = FinishNow.Work(durationSeconds: durationSeconds)
        guard let audioPath else { return w }
        let live = TranscriptSidecar.load(audioPath: audioPath)
        let lang = AppSettings.shared.notesLanguage
        let sections = NoteSection.validPrefix(live.sections, pieceCount: live.pieces.count)
        w.transcribedSeconds = live.transcribedSeconds
        w.sectionsDone = sections.count
        w.partsUndone = sections.filter { s in
            [LivePart.notes, LivePart.questions].contains { live.part(s, kind: $0, lang: lang) == nil }
        }.count
        return w
    }

    private func timeString(_ t: TimeInterval) -> String {
        let s = Int(t)
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60) : String(format: "%02d:%02d", s / 60, s % 60)
    }
}

/// Talk it out after Done: "Saved" only once the note exists, then two optional things, keeping a line (a sentence
/// they said, editable, or their own) and coming back to it on a day they choose. Done (or leaving) is always fine.
struct TalkAfterView: View {
    let audioPath: String
    let onDone: () -> Void
    @State private var noteID: Int64?
    @State private var gaveUp = false
    @State private var sentences: [TalkSentence] = []
    @State private var choosing: TalkSentence?
    @State private var lineText = ""
    @State private var kept: String?
    @State private var comeBack: Date?
    @State private var pickingDay = false
    @State private var pickedDay = Calendar.current.date(byAdding: .day, value: 3, to: Date()) ?? Date()
    @State private var failed = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let _ = noteID {
                    Label("Saved in your diary.", systemImage: "checkmark.circle.fill")
                        .font(.title3.weight(.semibold)).foregroundStyle(Theme.positiveIcon)
                    Text("You can leave now. Both of these are optional.").font(.footnote).foregroundStyle(Theme.secondary)
                    keepLine
                    comeBackSection
                } else if gaveUp {
                    Label("Saved. It will be in your diary shortly.", systemImage: "checkmark.circle")
                        .font(.title3.weight(.semibold))
                } else {
                    HStack(spacing: 10) { ProgressView(); Text("Saving…") }
                }
                if failed {
                    Label("I couldn't save that. Please try again.", systemImage: "exclamationmark.triangle.fill")
                        .font(.footnote).foregroundStyle(Theme.warning)
                }
            }
            .padding(24)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .safeAreaInset(edge: .bottom) {
            Button { onDone() } label: { Text("Done").font(.headline).frame(maxWidth: .infinity, minHeight: 50) }
                .buttonStyle(.pillProminent)
                .padding(.horizontal, 24).padding(.bottom, 12)
        }
        .background(Theme.background)
        .interactiveDismissDisabled()
        .task { await waitForNote() }
        .sheet(isPresented: $pickingDay) {
            NavigationStack {
                DatePicker("Come back on", selection: $pickedDay, in: Date()..., displayedComponents: .date)
                    .datePickerStyle(.graphical).padding()
                    .navigationTitle("Come back to this").navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { pickingDay = false } }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Save") { pickingDay = false; Task { await setComeBack(pickedDay) } }
                        }
                    }
            }
            .presentationDetents([.medium, .large])
        }
    }

    // MARK: keep a line

    @ViewBuilder private var keepLine: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Keep a line").font(.headline).accessibilityAddTraits(.isHeader)
            if let kept {
                Text(verbatim: "“\(kept)”").font(.body.italic())
                Button("Choose another") { self.kept = nil }.font(.footnote).frame(minHeight: 44)
            } else if let c = choosing {
                TextField("Your line", text: $lineText, axis: .vertical)
                    .textFieldStyle(.roundedBorder)
                HStack {
                    Button("Keep this line") { Task { await keep(lineText, sec: c.startSec) } }
                        .buttonStyle(.pill).disabled(lineText.trimmingCharacters(in: .whitespaces).isEmpty)
                    Button("Cancel") { choosing = nil }.frame(minHeight: 44)
                }
            } else {
                Text(sentences.isEmpty
                     ? "Your words are being written down on this iPhone. Tap a sentence when it appears, or write your own line."
                     : "Tap the sentence you want to remember. You can fix its words before keeping it.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                ForEach(sentences) { s in
                    Button { choosing = s; lineText = s.text } label: {
                        Text(s.text).font(.body).multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .padding(.horizontal, 12).padding(.vertical, 6)
                            .background(Theme.card, in: RoundedRectangle(cornerRadius: 10))
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(Text("Keeps this sentence as the line for this entry"))
                }
                Button("Write my own line") { choosing = TalkSentence(startSec: nil, text: ""); lineText = "" }
                    .frame(minHeight: 44)
            }
        }
    }

    private func keep(_ text: String, sec: Int?) async {
        guard let id = noteID else { return }
        var f: [String: Any] = ["kept_line": text]
        if let sec { f["kept_sec"] = sec }
        if await CoreEngine.shared.updateEntry(id, f) {
            kept = text.trimmingCharacters(in: .whitespacesAndNewlines)
            choosing = nil
            failed = false
            NotificationCenter.default.post(name: .notesChanged, object: nil)
        } else { failed = true }
    }

    // MARK: come back

    @ViewBuilder private var comeBackSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Come back to this").font(.headline).accessibilityAddTraits(.isHeader)
            if let d = comeBack {
                Text("On \(d.formatted(.dateTime.weekday(.wide).day().month(.wide))), your diary will ask what changed.")
                    .font(.footnote)
                Button("Don't ask") { Task { await setComeBack(nil) } }.font(.footnote).frame(minHeight: 44)
            } else {
                Text("Your diary asks \"Anything changed?\" on the day you choose.")
                    .font(.footnote).foregroundStyle(Theme.secondary)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) { dayChips }
                    VStack(alignment: .leading, spacing: 8) { dayChips }
                }
            }
        }
    }

    @ViewBuilder private var dayChips: some View {
        let cal = Calendar.current
        Button("Tomorrow") { Task { await setComeBack(cal.date(byAdding: .day, value: 1, to: Date())) } }.buttonStyle(.pill)
        Button("In 3 days") { Task { await setComeBack(cal.date(byAdding: .day, value: 3, to: Date())) } }.buttonStyle(.pill)
        Button("Pick a day") { pickingDay = true }.buttonStyle(.pill)
    }

    private func setComeBack(_ day: Date?) async {
        guard let id = noteID else { return }
        let ymd = day.map { AssistantFormat.ymd($0) } ?? ""
        guard await CoreEngine.shared.updateEntry(id, ["come_back_on": ymd]) else { failed = true; return }
        failed = false
        comeBack = day
        await ComeBack.schedule(noteID: id, day: day)
        NotificationCenter.default.post(name: .notesChanged, object: nil)
    }

    // MARK: loading

    /// The note is made at Stop (or by the pipeline a moment later); its sentences come as they are written down.
    private func waitForNote() async {
        for i in 0..<100 {
            if let id = TalkOptions.note(audioPath: audioPath) { noteID = id; break }
            if i == 50 { gaveUp = true }
            try? await Task.sleep(for: .milliseconds(200))
        }
        guard let id = noteID else { gaveUp = true; return }
        while !Task.isCancelled {
            let stored = await CoreEngine.shared.pieces(id)
            let pieces = stored.isEmpty ? TranscriptRun.pieces(TranscriptSidecar.load(audioPath: audioPath)) : stored
            let next = TalkSentence.split(pieces)
            if next != sentences { sentences = next }
            if !stored.isEmpty { break }
            try? await Task.sleep(for: .seconds(2))
        }
    }
}

/// One sentence of a talk, with the second its piece starts (where playing it begins).
struct TalkSentence: Identifiable, Equatable {
    var id: String { "\(startSec ?? -1).\(text)" }
    let startSec: Int?
    let text: String

    static func split(_ pieces: [TranscriptPiece]) -> [TalkSentence] {
        var out: [TalkSentence] = []
        for p in pieces {
            let t = p.text
            t.enumerateSubstrings(in: t.startIndex..<t.endIndex, options: .bySentences) { sub, _, _, _ in
                let s = (sub ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if s.count >= 3 { out.append(TalkSentence(startSec: p.startSec, text: s)) }
            }
        }
        return out
    }
}

/// Come back to this: on the chosen day Today asks "Anything changed since …?". The optional notification says only
/// "A moment for your diary." (nothing from the entry on the lock screen), at 9:00 that day.
enum ComeBack {
    static func id(_ noteID: Int64) -> String { "comeback.\(noteID)" }

    static func schedule(noteID: Int64, day: Date?) async {
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [id(noteID)])
        guard let day else { return }
        // Asked here, when it becomes useful; a no leaves Today's question, which is the real one.
        guard (try? await center.requestAuthorization(options: [.alert, .sound])) == true else { return }
        var at = Calendar.current.dateComponents([.year, .month, .day], from: day)
        at.hour = 9
        let content = UNMutableNotificationContent()
        content.body = String(localized: "A moment for your diary.")
        let request = UNNotificationRequest(identifier: id(noteID), content: content,
                                            trigger: UNCalendarNotificationTrigger(dateMatching: at, repeats: false))
        try? await center.add(request)
    }

    static func cancel(noteID: Int64) {
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [id(noteID)])
    }
}
