import Cocoa
import SwiftUI

// MARK: - Models

enum InboxCategory: String, CaseIterable, Codable, Identifiable {
    case needAttention = "need_attention"
    case workInProgress = "work_in_progress"
    case chatCommunication = "chat_communication"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .needAttention: return "Atención"
        case .workInProgress: return "En curso"
        case .chatCommunication: return "Chat"
        }
    }

    var fullLabel: String {
        switch self {
        case .needAttention: return "Need Attention"
        case .workInProgress: return "Work in Progress"
        case .chatCommunication: return "Chat Communication"
        }
    }

    var iconName: String {
        switch self {
        case .needAttention: return "exclamationmark.triangle.fill"
        case .workInProgress: return "hammer.fill"
        case .chatCommunication: return "bubble.left.and.bubble.right.fill"
        }
    }

    var color: Color {
        switch self {
        case .needAttention: return Color.red
        case .workInProgress: return Color.orange
        case .chatCommunication: return Color.blue
        }
    }
}

struct InboxReply: Codable, Identifiable, Equatable {
    let id: String
    let sender: String
    let text: String
    let createdAt: String
}

struct InboxMessage: Codable, Identifiable, Equatable {
    let id: String
    let agent: String
    let project: String
    let category: String
    let title: String
    let body: String
    let status: String
    let muted: Bool
    let alarmCount: Int
    let lastAlarmAt: String?
    let nextAlarmAt: String?
    let replies: [InboxReply]
    let createdAt: String
    let updatedAt: String

    var parsedCategory: InboxCategory {
        InboxCategory(rawValue: category) ?? .chatCommunication
    }

    var isOpen: Bool {
        status == "open"
    }

    var isAlarmActive: Bool {
        parsedCategory == .needAttention && isOpen && !muted
    }
}

struct InboxSummary: Codable, Equatable {
    let total: Int
    let openTotal: Int
    let resolvedTotal: Int
    let needAttentionOpen: Int
    let activeAlarms: Int
    let workInProgressOpen: Int
    let chatOpen: Int
    let alarmIntervalMs: Int

    static let empty = InboxSummary(
        total: 0,
        openTotal: 0,
        resolvedTotal: 0,
        needAttentionOpen: 0,
        activeAlarms: 0,
        workInProgressOpen: 0,
        chatOpen: 0,
        alarmIntervalMs: 120_000
    )
}

struct MessagesResponse: Codable {
    let summary: InboxSummary
    let messages: [InboxMessage]
}

enum CategoryFilter: String, CaseIterable, Identifiable {
    case all = "all"
    case needAttention = "need_attention"
    case workInProgress = "work_in_progress"
    case chatCommunication = "chat_communication"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .all: return "Todos"
        case .needAttention: return "Atención"
        case .workInProgress: return "En curso"
        case .chatCommunication: return "Chat"
        }
    }
}

// MARK: - Date Formatting

private enum DateHelper {
    static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    static let isoStandard: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static let timeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "es_ES")
        f.dateFormat = "HH:mm"
        return f
    }()

    static let dateTimeFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "es_ES")
        f.dateFormat = "dd MMM, HH:mm"
        return f
    }()

    static func parse(_ raw: String?) -> Date? {
        guard let raw = raw, !raw.isEmpty else { return nil }
        return isoWithFractional.date(from: raw) ?? isoStandard.date(from: raw)
    }

    static func relativeString(_ raw: String?) -> String {
        guard let date = parse(raw) else { return "" }
        let diff = Date().timeIntervalSince(date)
        if diff < 60 { return "ahora" }
        if diff < 3600 { return "hace \(Int(diff / 60))m" }
        if Calendar.current.isDateInToday(date) {
            return timeFormatter.string(from: date)
        }
        return dateTimeFormatter.string(from: date)
    }
}

// MARK: - ViewModel & Daemon Bridge

@MainActor
final class InboxViewModel: ObservableObject {
    @Published var messages: [InboxMessage] = []
    @Published var summary: InboxSummary = .empty
    @Published var selectedFilter: CategoryFilter = .all
    @Published var showResolved: Bool = false
    @Published var selectedMessageId: String? = nil
    @Published var replyDraft: String = ""
    @Published var resolveOnReply: Bool = false
    @Published var isConnected: Bool = false
    @Published var statusError: String? = nil
    @Published var isSending: Bool = false

    let baseURL: String
    private var sseTask: Task<Void, Never>?
    private var pollTimer: Timer?
    var onSummaryChanged: ((InboxSummary, Bool) -> Void)?

    init() {
        let envPort = ProcessInfo.processInfo.environment["INBOX_PORT"] ?? "3199"
        let envURL = ProcessInfo.processInfo.environment["INBOX_URL"]
        self.baseURL = (envURL ?? "http://127.0.0.1:\(envPort)").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    var filteredMessages: [InboxMessage] {
        messages.filter { msg in
            if !showResolved && !msg.isOpen {
                return false
            }
            switch selectedFilter {
            case .all: return true
            case .needAttention: return msg.parsedCategory == .needAttention
            case .workInProgress: return msg.parsedCategory == .workInProgress
            case .chatCommunication: return msg.parsedCategory == .chatCommunication
            }
        }
    }

    var selectedMessage: InboxMessage? {
        if let id = selectedMessageId, let found = messages.first(where: { $0.id == id }) {
            return found
        }
        return filteredMessages.first
    }

    func start() {
        Task {
            await ensureDaemonAndConnect()
        }

        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.fetchMessages(silent: true)
            }
        }
    }

    func stop() {
        sseTask?.cancel()
        sseTask = nil
        pollTimer?.invalidate()
        pollTimer = nil
    }

    private func ensureDaemonAndConnect() async {
        let healthy = await checkHealth()
        if !healthy {
            launchDaemonIfConfigured()
            for _ in 0..<20 {
                try? await Task.sleep(nanoseconds: 150_000_000)
                if await checkHealth() { break }
            }
        }
        await fetchMessages(silent: false)
        startSseLoop()
    }

    private func checkHealth() async -> Bool {
        guard let url = URL(string: "\(baseURL)/health") else { return false }
        var req = URLRequest(url: url)
        req.timeoutInterval = 1.5
        do {
            let (_, response) = try await URLSession.shared.data(for: req)
            if let http = response as? HTTPURLResponse {
                return (200..<300).contains(http.statusCode)
            }
        } catch {}
        return false
    }

    private func launchDaemonIfConfigured() {
        let info = Bundle.main.infoDictionary
        guard let nodePath = info?["AgentInboxNodePath"] as? String,
              let daemonScript = info?["AgentInboxDaemonScript"] as? String,
              FileManager.default.isExecutableFile(atPath: nodePath),
              FileManager.default.fileExists(atPath: daemonScript) else {
            return
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        process.arguments = [daemonScript]
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }

    private func startSseLoop() {
        sseTask?.cancel()
        sseTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self = self else { return }
                guard let url = URL(string: "\(self.baseURL)/events") else { return }
                do {
                    var req = URLRequest(url: url)
                    req.timeoutInterval = 3600
                    let (bytes, response) = try await URLSession.shared.bytes(for: req)
                    guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                        throw URLError(.badServerResponse)
                    }
                    await MainActor.run {
                        self.isConnected = true
                        self.statusError = nil
                        self.onSummaryChanged?(self.summary, true)
                    }

                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix("data:") {
                            await self.fetchMessages(silent: true)
                        }
                    }
                } catch {
                    await MainActor.run {
                        self.isConnected = false
                        self.onSummaryChanged?(self.summary, false)
                    }
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                }
            }
        }
    }

    func fetchMessages(silent: Bool = false) async {
        guard let url = URL(string: "\(baseURL)/api/messages") else { return }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            let decoded = try JSONDecoder().decode(MessagesResponse.self, from: data)
            self.messages = decoded.messages
            self.summary = decoded.summary
            self.isConnected = true
            self.statusError = nil
            if let currentId = selectedMessageId, !messages.contains(where: { $0.id == currentId }) {
                selectedMessageId = filteredMessages.first?.id
            } else if selectedMessageId == nil {
                selectedMessageId = filteredMessages.first?.id
            }
            self.onSummaryChanged?(decoded.summary, true)
        } catch {
            self.isConnected = false
            if !silent {
                self.statusError = "Daemon desconectado (\(baseURL))"
            }
            self.onSummaryChanged?(self.summary, false)
        }
    }

    func sendReply(for message: InboxMessage) async {
        let trimmed = replyDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isSending = true
        defer { isSending = false }

        let payload: [String: Any] = [
            "sender": "user",
            "text": trimmed,
            "resolve": resolveOnReply
        ]
        if await postJSON(path: "/api/messages/\(message.id)/reply", payload: payload) {
            replyDraft = ""
            await fetchMessages(silent: true)
        }
    }

    func toggleMute(for message: InboxMessage) async {
        let payload: [String: Any] = ["muted": !message.muted]
        if await postJSON(path: "/api/messages/\(message.id)/mute", payload: payload) {
            await fetchMessages(silent: true)
        }
    }

    func toggleResolve(for message: InboxMessage) async {
        let route = message.isOpen
            ? "/api/messages/\(message.id)/resolve"
            : "/api/messages/\(message.id)/reopen"
        if await postJSON(path: route, payload: [:]) {
            await fetchMessages(silent: true)
        }
    }

    func deleteMessage(_ message: InboxMessage) async {
        guard let url = URL(string: "\(baseURL)/api/messages/\(message.id)") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "DELETE"
        do {
            let (_, resp) = try await URLSession.shared.data(for: req)
            if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                if selectedMessageId == message.id {
                    selectedMessageId = nil
                }
                await fetchMessages(silent: true)
            }
        } catch {
            statusError = "No se pudo eliminar el mensaje"
        }
    }

    func silenceAllAlarms() async {
        if await postJSON(path: "/api/silence-all", payload: [:]) {
            await fetchMessages(silent: true)
        }
    }

    private func postJSON(path: String, payload: [String: Any]) async -> Bool {
        guard let url = URL(string: "\(baseURL)\(path)") else { return false }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        do {
            let (_, response) = try await URLSession.shared.data(for: req)
            if let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                return true
            }
        } catch {
            statusError = "Error comunicando con el daemon"
        }
        return false
    }
}

// MARK: - SwiftUI Views

struct InboxRootView: View {
    @ObservedObject var viewModel: InboxViewModel
    let isDetachedWindow: Bool
    let onOpenWindow: () -> Void
    let onQuit: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            filterBar
            Divider()
            if viewModel.filteredMessages.isEmpty {
                emptyState
            } else {
                contentSplitView
            }
        }
        .frame(
            minWidth: isDetachedWindow ? 700 : 620,
            minHeight: isDetachedWindow ? 480 : 540
        )
        .background(Color(NSColor.windowBackgroundColor))
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 6) {
                Circle()
                    .fill(viewModel.isConnected ? Color.green : Color.red)
                    .frame(width: 8, height: 8)
                Text("Agent Inbox")
                    .font(.system(size: 14, weight: .semibold))
                if viewModel.summary.openTotal > 0 {
                    Text("\(viewModel.summary.openTotal)")
                        .font(.system(size: 11, weight: .bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(
                            Capsule().fill(
                                viewModel.summary.activeAlarms > 0
                                    ? Color.red.opacity(0.2)
                                    : Color.secondary.opacity(0.18)
                            )
                        )
                        .foregroundColor(viewModel.summary.activeAlarms > 0 ? .red : .secondary)
                }
            }

            Spacer()

            if viewModel.summary.activeAlarms > 0 {
                Button(action: {
                    Task { await viewModel.silenceAllAlarms() }
                }) {
                    Label("Silenciar (\(viewModel.summary.activeAlarms))", systemImage: "bell.slash.fill")
                        .font(.system(size: 11, weight: .semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .controlSize(.small)
            }

            Button(action: {
                Task { await viewModel.fetchMessages() }
            }) {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.borderless)
            .help("Refrescar")

            if !isDetachedWindow {
                Button(action: onOpenWindow) {
                    Image(systemName: "macwindow.badge.plus")
                }
                .buttonStyle(.borderless)
                .help("Abrir en ventana independiente")
            }

            Button(action: onQuit) {
                Image(systemName: "power")
            }
            .buttonStyle(.borderless)
            .help("Salir de Agent Inbox")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
    }

    private var filterBar: some View {
        HStack(spacing: 6) {
            ForEach(CategoryFilter.allCases) { filter in
                filterChip(filter)
            }
            Spacer()
            Toggle("Resueltos", isOn: $viewModel.showResolved)
                .toggleStyle(.checkbox)
                .font(.system(size: 11))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Color(NSColor.controlBackgroundColor).opacity(0.6))
    }

    private func filterCount(_ filter: CategoryFilter) -> Int {
        switch filter {
        case .all: return viewModel.summary.openTotal
        case .needAttention: return viewModel.summary.needAttentionOpen
        case .workInProgress: return viewModel.summary.workInProgressOpen
        case .chatCommunication: return viewModel.summary.chatOpen
        }
    }

    private func filterChip(_ filter: CategoryFilter) -> some View {
        let isSelected = viewModel.selectedFilter == filter
        let count = filterCount(filter)
        let accent: Color = {
            switch filter {
            case .all: return .accentColor
            case .needAttention: return .red
            case .workInProgress: return .orange
            case .chatCommunication: return .blue
            }
        }()

        return Button(action: {
            viewModel.selectedFilter = filter
            if let first = viewModel.filteredMessages.first,
               !viewModel.filteredMessages.contains(where: { $0.id == viewModel.selectedMessageId }) {
                viewModel.selectedMessageId = first.id
            }
        }) {
            HStack(spacing: 4) {
                Text(filter.label)
                    .font(.system(size: 11, weight: isSelected ? .semibold : .regular))
                if count > 0 {
                    Text("\(count)")
                        .font(.system(size: 10, weight: .bold))
                        .padding(.horizontal, 4)
                        .background(Capsule().fill(isSelected ? Color.white.opacity(0.25) : accent.opacity(0.18)))
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isSelected ? accent : Color.clear)
            )
            .foregroundColor(isSelected ? .white : .primary)
        }
        .buttonStyle(.plain)
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Spacer()
            Image(systemName: viewModel.isConnected ? "tray" : "wifi.slash")
                .font(.system(size: 32))
                .foregroundColor(.secondary)
            Text(viewModel.isConnected ? "Sin mensajes pendientes" : "Daemon desconectado")
                .font(.system(size: 14, weight: .semibold))
            Text(
                viewModel.statusError
                    ?? "Cuando tus agentes envíen avisos vía tool-inbox aparecerán aquí en tiempo real."
            )
            .font(.system(size: 12))
            .foregroundColor(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 320)
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var contentSplitView: some View {
        HStack(spacing: 0) {
            // Left column: Message list
            ScrollView {
                LazyVStack(spacing: 4) {
                    ForEach(viewModel.filteredMessages) { msg in
                        messageRow(msg)
                    }
                }
                .padding(8)
            }
            .frame(width: 235)
            .background(Color(NSColor.controlBackgroundColor).opacity(0.35))

            Divider()

            // Right column: Thread detail + Reply box
            if let message = viewModel.selectedMessage {
                messageDetailView(message)
            } else {
                VStack {
                    Text("Selecciona un mensaje")
                        .foregroundColor(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private func messageRow(_ msg: InboxMessage) -> some View {
        let isSelected = viewModel.selectedMessage?.id == msg.id
        let cat = msg.parsedCategory

        return Button(action: {
            viewModel.selectedMessageId = msg.id
        }) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    Image(systemName: cat.iconName)
                        .font(.system(size: 10))
                        .foregroundColor(cat.color)
                    Text(msg.agent)
                        .font(.system(size: 11, weight: .semibold))
                        .lineLimit(1)
                    Spacer()
                    Text(DateHelper.relativeString(msg.updatedAt))
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                }

                Text(msg.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(msg.isOpen ? .primary : .secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)

                HStack(spacing: 6) {
                    if !msg.project.isEmpty {
                        Text(msg.project)
                            .font(.system(size: 10))
                            .foregroundColor(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    if msg.isAlarmActive {
                        Label("2m", systemImage: "bell.fill")
                            .font(.system(size: 9, weight: .bold))
                            .foregroundColor(.red)
                    } else if !msg.isOpen {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 10))
                            .foregroundColor(.green)
                    }
                    if !msg.replies.isEmpty {
                        Label("\(msg.replies.count)", systemImage: "bubble.left")
                            .font(.system(size: 9))
                            .foregroundColor(.secondary)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(
                        isSelected
                            ? Color.accentColor.opacity(0.16)
                            : (msg.isAlarmActive ? Color.red.opacity(0.08) : Color.clear)
                    )
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(
                        isSelected
                            ? Color.accentColor.opacity(0.5)
                            : (msg.isAlarmActive ? Color.red.opacity(0.35) : Color.clear),
                        lineWidth: 1
                    )
            )
        }
        .buttonStyle(.plain)
    }

    private func messageDetailView(_ msg: InboxMessage) -> some View {
        let cat = msg.parsedCategory

        return VStack(spacing: 0) {
            // Detail header
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Label(cat.fullLabel, systemImage: cat.iconName)
                        .font(.system(size: 10, weight: .semibold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(cat.color.opacity(0.16)))
                        .foregroundColor(cat.color)

                    if msg.isAlarmActive {
                        Label("Alarma c/2 min (#\(msg.alarmCount))", systemImage: "alarm.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(.red)
                    } else if msg.parsedCategory == .needAttention && msg.muted && msg.isOpen {
                        Label("Alarma silenciada", systemImage: "bell.slash")
                            .font(.system(size: 10))
                            .foregroundColor(.secondary)
                    }

                    Spacer()

                    if msg.parsedCategory == .needAttention && msg.isOpen {
                        Button(action: {
                            Task { await viewModel.toggleMute(for: msg) }
                        }) {
                            Image(systemName: msg.muted ? "bell" : "bell.slash.fill")
                        }
                        .buttonStyle(.borderless)
                        .help(msg.muted ? "Reactivar alarma cada 2 min" : "Silenciar alarma")
                    }

                    Button(action: {
                        Task { await viewModel.toggleResolve(for: msg) }
                    }) {
                        Image(systemName: msg.isOpen ? "checkmark.circle" : "arrow.uturn.backward.circle")
                    }
                    .buttonStyle(.borderless)
                    .help(msg.isOpen ? "Marcar como resuelto" : "Reabrir mensaje")

                    Button(action: {
                        Task { await viewModel.deleteMessage(msg) }
                    }) {
                        Image(systemName: "trash")
                            .foregroundColor(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .help("Eliminar")
                }

                Text(msg.title)
                    .font(.system(size: 14, weight: .semibold))
                    .textSelection(.enabled)

                HStack(spacing: 8) {
                    Text("Agente: \(msg.agent)")
                    if !msg.project.isEmpty {
                        Text("·")
                        Text(msg.project)
                    }
                    Text("·")
                    Text(DateHelper.relativeString(msg.createdAt))
                }
                .font(.system(size: 11))
                .foregroundColor(.secondary)
            }
            .padding(12)

            Divider()

            // Conversation body & replies
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if !msg.body.isEmpty {
                            bubbleView(
                                senderLabel: msg.agent,
                                text: msg.body,
                                timestamp: msg.createdAt,
                                isUser: false
                            )
                        }

                        ForEach(msg.replies) { reply in
                            bubbleView(
                                senderLabel: reply.sender == "user" ? "Tú" : msg.agent,
                                text: reply.text,
                                timestamp: reply.createdAt,
                                isUser: reply.sender == "user"
                            )
                            .id(reply.id)
                        }
                    }
                    .padding(12)
                }
                .onChange(of: msg.replies.count) {
                    if let last = msg.replies.last {
                        withAnimation { proxy.scrollTo(last.id, anchor: .bottom) }
                    }
                }
            }

            Divider()

            // Reply composer
            VStack(spacing: 6) {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("Escribe tu respuesta para \(msg.agent)…", text: $viewModel.replyDraft)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit {
                            Task { await viewModel.sendReply(for: msg) }
                        }

                    Button(action: {
                        Task { await viewModel.sendReply(for: msg) }
                    }) {
                        Text("Enviar")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(viewModel.isSending || viewModel.replyDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                HStack {
                    Toggle("Marcar como resuelto al enviar", isOn: $viewModel.resolveOnReply)
                        .toggleStyle(.checkbox)
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                    Spacer()
                    Text("Enter para enviar")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                }
            }
            .padding(10)
            .background(Color(NSColor.controlBackgroundColor).opacity(0.5))
        }
    }

    private func bubbleView(senderLabel: String, text: String, timestamp: String, isUser: Bool) -> some View {
        HStack {
            if isUser { Spacer(minLength: 32) }
            VStack(alignment: isUser ? .trailing : .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(senderLabel)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.secondary)
                    Text(DateHelper.relativeString(timestamp))
                        .font(.system(size: 9))
                        .foregroundColor(.secondary)
                }
                Text(text)
                    .font(.system(size: 12))
                    .textSelection(.enabled)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                    .background(
                        RoundedRectangle(cornerRadius: 10)
                            .fill(isUser ? Color.accentColor : Color(NSColor.controlBackgroundColor))
                    )
                    .foregroundColor(isUser ? .white : .primary)
            }
            if !isUser { Spacer(minLength: 32) }
        }
    }
}

// MARK: - AppDelegate (Menu Bar + Optional Floating Window)

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var detachedWindow: NSWindow?
    private let viewModel = InboxViewModel()

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusButton(summary: .empty, connected: false)

        if let button = statusItem.button {
            button.action = #selector(togglePopover(_:))
            button.target = self
        }

        popover = NSPopover()
        popover.contentSize = NSSize(width: 660, height: 560)
        popover.behavior = .transient
        popover.contentViewController = NSHostingController(
            rootView: InboxRootView(
                viewModel: viewModel,
                isDetachedWindow: false,
                onOpenWindow: { [weak self] in self?.openDetachedWindow() },
                onQuit: { NSApp.terminate(nil) }
            )
        )

        viewModel.onSummaryChanged = { [weak self] summary, connected in
            self?.updateStatusButton(summary: summary, connected: connected)
        }
        viewModel.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        viewModel.stop()
    }

    private func updateStatusButton(summary: InboxSummary, connected: Bool) {
        guard let button = statusItem.button else { return }

        let symbolName: String
        let title: String
        let tintColor: NSColor?

        if !connected {
            symbolName = "tray"
            title = ""
            tintColor = NSColor.secondaryLabelColor
        } else if summary.activeAlarms > 0 {
            symbolName = "bell.badge.fill"
            title = " \(summary.needAttentionOpen)"
            tintColor = NSColor.systemRed
        } else if summary.needAttentionOpen > 0 {
            symbolName = "exclamationmark.bubble.fill"
            title = " \(summary.needAttentionOpen)"
            tintColor = NSColor.systemOrange
        } else if summary.openTotal > 0 {
            symbolName = "tray.full.fill"
            title = " \(summary.openTotal)"
            tintColor = nil
        } else {
            symbolName = "tray"
            title = ""
            tintColor = nil
        }

        if let image = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Agent Inbox") {
            let config = NSImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
            let configured = image.withSymbolConfiguration(config) ?? image
            configured.isTemplate = (tintColor == nil)
            button.image = configured
            button.contentTintColor = tintColor
        }
        button.title = title
        button.imagePosition = title.isEmpty ? .imageOnly : .imageLeft
    }

    @objc private func togglePopover(_ sender: AnyObject?) {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(sender)
        } else {
            NSApp.activate(ignoringOtherApps: true)
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
            Task { await viewModel.fetchMessages(silent: true) }
        }
    }

    private func openDetachedWindow() {
        popover.performClose(nil)
        if let existing = detachedWindow {
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 760, height: 540),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "Agent Inbox"
        window.center()
        window.isReleasedWhenClosed = false
        window.contentViewController = NSHostingController(
            rootView: InboxRootView(
                viewModel: viewModel,
                isDetachedWindow: true,
                onOpenWindow: {},
                onQuit: { NSApp.terminate(nil) }
            )
        )
        detachedWindow = window
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }
}

// MARK: - Entrypoint

MainActor.assumeIsolated {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
