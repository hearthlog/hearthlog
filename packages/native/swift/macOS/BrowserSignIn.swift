import AppKit
import WebKit

/// Signs in through the person's own browser with Cloudflare's `cloudflared` command. Passkeys for an
/// identity provider such as Google do not work in an embedded web view, and Google refuses to log in
/// there at all; the browser has both. The command opens the Access login, waits for it, and hands over
/// the application token, which becomes the app's session cookie.
struct BrowserSignIn {
    enum Failure: LocalizedError {
        case notFinished
        case noSession
        case refused
        case unreachable

        var errorDescription: String? {
            switch self {
            case .notFinished: "The sign-in in your browser didn't finish."
            case .noSession: "Your browser signed in, but the session didn't reach the app."
            case .refused: "The site didn't accept the session from your browser."
            case .unreachable: "The site can't be reached. Check your connection."
            }
        }
    }

    let command: URL

    /// An app started from the Finder has no shell `PATH`, so look where Homebrew and the installer put it.
    init?() {
        var candidates = ["/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"]
        #if STOR_DEV
        if let override = DevTools.environment["STOR_DEV_CLOUDFLARED"] { candidates = [override] }
        #endif
        guard let path = candidates.first(where: FileManager.default.isExecutableFile(atPath:)) else { return nil }
        command = URL(fileURLWithPath: path)
    }

    /// Runs the login and stores the session. Cancelling the task stops the command.
    @MainActor
    func run(origin: URL, dataStore: WKWebsiteDataStore) async throws {
        // `--quiet` keeps the token out of the login's output; the second command prints only the token.
        guard try await Self.run(command, ["access", "login", "--quiet", "--auto-close", origin.absoluteString]) != nil
        else { throw Failure.notFinished }
        guard let output = try await Self.run(command, ["access", "token", "--app=\(origin.absoluteString)"]),
              let token = AccessToken(output), let cookie = token.cookie(for: origin)
        else { throw Failure.noSession }
        // A cached token can be revoked. Storing it would send the page straight back to the login.
        try await Self.check(token, origin: origin)
        try Task.checkCancellation()
        await dataStore.httpCookieStore.setCookie(cookie)
    }

    /// The command's output, or nil when it failed.
    private static func run(_ command: URL, _ arguments: [String]) async throws -> String? {
        try Task.checkCancellation()
        let process = Process()
        let output = Pipe()
        process.executableURL = command
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let succeeded: Bool = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                process.terminationHandler = { continuation.resume(returning: $0.terminationStatus == 0) }
                do { try process.run() } catch { continuation.resume(throwing: error) }
                if Task.isCancelled, process.isRunning { process.terminate() }
            }
        } onCancel: {
            if process.isRunning { process.terminate() }
        }
        try Task.checkCancellation()
        guard succeeded else { return nil }
        return String(data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)
    }

    private static func check(_ token: AccessToken, origin: URL) async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.timeoutIntervalForRequest = 20
        let session = URLSession(configuration: configuration, delegate: NoRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: origin)
        request.setValue("\(AccessToken.cookieName)=\(token.value)", forHTTPHeaderField: "Cookie")
        let response: URLResponse
        do { (_, response) = try await session.data(for: request) } catch {
            try Task.checkCancellation()
            throw Failure.unreachable
        }
        // Access answers a session it does not accept with a redirect to its login, or an error.
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else { throw Failure.refused }
    }

    /// The token goes to the app's own origin only, never on to where that redirects.
    private final class NoRedirects: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
    }
}

/// Offers the browser sign-in and waits for it. It asks first, because a session can end while nobody is
/// looking, and a browser tab should not open by itself.
@MainActor
final class BrowserSignInWindowController: NSWindowController, NSWindowDelegate {
    enum Outcome {
        case signedIn
        /// The person chose the login window inside the app.
        case useWindow
        case cancelled
    }

    private let signIn: BrowserSignIn
    private let origin: URL
    private let dataStore: WKWebsiteDataStore
    private let onFinished: (Outcome) -> Void
    private var task: Task<Void, Never>?
    private var finished = false

    private let message = NSTextField(wrappingLabelWithString: "")
    private let spinner = NSProgressIndicator()
    private let continueButton = NSButton(title: "Continue in Browser", target: nil, action: nil)
    private let windowButton = NSButton(title: "Sign In Here Instead", target: nil, action: nil)

    init(site: SiteConfig, signIn: BrowserSignIn, dataStore: WKWebsiteDataStore, onFinished: @escaping (Outcome) -> Void) {
        self.signIn = signIn
        origin = site.origin
        self.dataStore = dataStore
        self.onFinished = onFinished

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 400, height: 210),
            styleMask: [.titled, .closable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "Sign in to \(site.title)"
        // The heading says it; the title stays for the Window menu and VoiceOver.
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isReleasedWhenClosed = false
        super.init(window: window)
        window.delegate = self

        let heading = NSTextField(labelWithString: "Sign in to \(site.title)")
        heading.font = .systemFont(ofSize: 17, weight: .semibold)
        message.textColor = .secondaryLabelColor
        message.preferredMaxLayoutWidth = 352
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.isDisplayedWhenStopped = false
        continueButton.target = self
        continueButton.action = #selector(start)
        continueButton.keyEquivalent = "\r"
        continueButton.controlSize = .large
        windowButton.target = self
        windowButton.action = #selector(useWindow)
        windowButton.controlSize = .large

        let buttons = NSStackView(views: [spinner, windowButton, continueButton])
        buttons.spacing = 10
        let text = NSStackView(views: [heading, message])
        text.orientation = .vertical
        text.alignment = .leading
        text.spacing = 8
        let content = NSView()
        for view in [text, buttons] {
            view.translatesAutoresizingMaskIntoConstraints = false
            content.addSubview(view)
        }
        NSLayoutConstraint.activate([
            content.widthAnchor.constraint(equalToConstant: 400),
            text.topAnchor.constraint(equalTo: content.topAnchor, constant: 44),
            text.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
            text.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            buttons.topAnchor.constraint(equalTo: text.bottomAnchor, constant: 24),
            buttons.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
            buttons.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -20),
        ])
        window.contentView = content
        show("Your browser opens so you can use your passkey. The app continues when you're done.", waiting: false)
        window.setContentSize(content.fittingSize)
        window.center()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    @objc func start() {
        guard task == nil else { return }
        show("Finish in your browser, then come back here.", waiting: true)
        task = Task { [weak self, signIn, origin, dataStore] in
            do {
                try await signIn.run(origin: origin, dataStore: dataStore)
                self?.finish(.signedIn)
            } catch {
                self?.failed(error)
            }
        }
    }

    private func failed(_ error: Error) {
        guard !finished else { return }
        task = nil
        #if STOR_DEV
        DevTools.log("browser sign-in failed: \(error)")
        #endif
        continueButton.title = "Try Again"
        show(error.localizedDescription, waiting: false)
    }

    @objc private func useWindow() { finish(.useWindow) }

    func windowWillClose(_ notification: Notification) { finish(.cancelled) }

    private func show(_ text: String, waiting: Bool) {
        message.stringValue = text
        continueButton.isEnabled = !waiting
        if waiting { spinner.startAnimation(nil) } else { spinner.stopAnimation(nil) }
    }

    private func finish(_ outcome: Outcome) {
        guard !finished else { return }
        finished = true
        task?.cancel()
        onFinished(outcome)
        close()
    }
}
