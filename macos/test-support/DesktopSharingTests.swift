// Compile with CodexHub.swift, UpdateConfiguration.swift and -D DESKTOP_SHARING_TEST.
// The mock launch and terminate callbacks never interact with a real application.
import Foundation

private final class MockApp: DesktopInstance {
    let processIdentifier: pid_t
    var isTerminated = false
    var bundleURL: URL? = DesktopSharing.app
    var acceptsQuit = true
    var quits = 0

    init(_ pid: pid_t) { processIdentifier = pid }
    func terminate() -> Bool {
        quits += 1
        return acceptsQuit
    }
}

@main
private enum DesktopSharingTests {
    static func main() throws {
        let fm = FileManager.default
        let home = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: home, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: home) }
        let directory = DesktopSharing.prepareDirectory(in: home)!
        let metadata = try fm.attributesOfItem(atPath: directory.path)
        precondition((metadata[.posixPermissions] as? Int) == 0o700)
        try fm.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        precondition(DesktopSharing.prepareDirectory(in: home) == nil)
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try fm.removeItem(at: directory)
        try fm.createSymbolicLink(at: directory, withDestinationURL: home)
        precondition(DesktopSharing.prepareDirectory(in: home) == nil)

        var clock: TimeInterval = 0
        var apps: [MockApp] = []
        var launches = 0
        var success = true
        let manager = DesktopSharing(directory: directory, running: { apps }, now: { clock }) { done in
            launches += 1
            done(success)
        }

        // Auto-start once. A second window action cannot spawn a duplicate.
        manager.openIfStopped()
        manager.openIfStopped()
        precondition(manager.status == .starting && launches == 1)
        let first = MockApp(1)
        apps = [first]
        manager.connectionChanged(true)
        precondition(manager.status == .connected)
        manager.openIfStopped()
        precondition(launches == 1 && manager.restartCandidate() == nil)
        manager.connectionChanged(false)
        clock += 12
        precondition(manager.restartCandidate() == nil)
        clock += 4
        let candidate = manager.restartCandidate()!
        precondition(manager.status == .sharingFailed && first.quits == 0)
        // Reconnection or a PID change during confirmation must cancel restart.
        manager.connectionChanged(true)
        manager.restartAfterConfirmation(candidate)
        manager.connectionChanged(false)
        clock += 16
        let second = MockApp(2)
        apps = [second]
        manager.restartAfterConfirmation(candidate)
        precondition(first.quits == 0 && second.quits == 0)
        clock += 16
        apps = [first, second]
        precondition(manager.restartCandidate() == nil && manager.status == .multiple)
        apps = [second]
        manager.refresh()
        precondition(manager.status == .sharingFailed)

        // Refusal, duplicate confirmation and timeout never lead to a forced quit.
        second.acceptsQuit = false
        manager.restartAfterConfirmation(manager.restartCandidate()!)
        precondition(manager.status == .stopFailed && second.quits == 1)
        second.acceptsQuit = true
        manager.restartAfterConfirmation(manager.restartCandidate()!)
        manager.restartAfterConfirmation(second)
        precondition(manager.status == .stopping && second.quits == 2)
        clock += 31
        manager.refresh()
        precondition(manager.status == .stopFailed && second.quits == 2 && launches == 1)

        // Wait for a clean exit before opening. Closing the desktop manually
        // after a successful restart must not trigger another launch.
        manager.restartAfterConfirmation(manager.restartCandidate()!)
        second.isTerminated = true
        apps = []
        manager.refresh()
        precondition(manager.status == .starting && launches == 2)
        apps = [MockApp(3)]
        manager.connectionChanged(true)
        apps = []
        manager.refresh()
        precondition(manager.status == .stopped && launches == 2)
        success = false
        manager.openIfStopped()
        precondition(manager.status == .startFailed && launches == 3)
        print("DesktopSharingTests passed")
    }
}
