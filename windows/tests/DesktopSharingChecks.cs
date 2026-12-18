using CodexPhone;

// Run the same controller as the tray app with a deterministic clock.
// No desktop process is opened or closed by these checks.
internal static class DesktopSharingChecks
{
    private static void CheckInstallations()
    {
        var temp = Directory.CreateTempSubdirectory("cpa-app-");
        try {
            string Layout(string name, params string[] entries) {
                var root = temp.CreateSubdirectory(name);
                var resources = root.CreateSubdirectory("resources");
                File.WriteAllText(Path.Combine(resources.FullName, "app.asar"), "");
                File.WriteAllText(Path.Combine(resources.FullName, "codex.exe"), "");
                foreach (var file in entries) File.WriteAllText(Path.Combine(root.FullName, file), "");
                return root.FullName;
            }
            var unified = Layout("unified", "ChatGPT.exe", "Codex.exe");
            var legacy = Layout("legacy", "Codex.exe");
            var other = Layout("other", "ChatGPT.exe");
            if (WindowsDesktop.InstalledCandidates([unified, unified]).Single() != Path.Combine(unified, "ChatGPT.exe"))
                throw new Exception("Duplicate desktop launcher");
            if (WindowsDesktop.InstalledCandidates([legacy]).Single() != Path.Combine(legacy, "Codex.exe"))
                throw new Exception("Legacy installation lost");
            if (WindowsDesktop.InstalledCandidates([unified, other]).Count() != 2)
                throw new Exception("Ambiguous desktop installations collapsed");
        } finally { temp.Delete(true); }
    }

    internal static void Run()
    {
        CheckInstallations();
        long now = 0;
        int launches = 0, exits = 0;
        bool allowExit = true;
        var app = new DesktopInstance(123, 1);
        DesktopSnapshot view = new(null);
        DesktopSharing Create() => new(() => view, () => launches++, target => {
            if (target != app) throw new Exception("unexpected restart target");
            exits++;
            return allowExit;
        }, () => now);
        var controller = Create();
        void Expect(string state, int started, int closed)
        {
            controller.Refresh();
            if (controller.Status != state || launches != started || exits != closed)
                throw new Exception($"Expected {state}/{started}/{closed}, got {controller.Status}/{launches}/{exits}");
        }
        Expect("starting", 1, 0);
        controller.Open();
        now += 15001;
        Expect("startFailed", 1, 0);
        controller.Open();
        view = new(app);
        Expect("checking", 2, 0);
        now += 15001;
        Expect("sharingFailed", 2, 0);
        foreach (var state in new[] { "pair", "pending", "owner", "account", "capability", "connected" }) {
            controller.Signal(state);
            Expect(state, 2, 0);
            if (controller.RestartCandidate() != null) throw new Exception("unexpected restart");
        }
        view = new(new DesktopInstance(123, 2));
        controller.Signal("connected");
        Expect("connected", 2, 0);
        view = new(app);
        Expect("checking", 2, 0);
        now += 4001;
        Expect("sharingFailed", 2, 0);
        if (controller.RestartCandidate() != app) throw new Exception("missing restart candidate");
        // Cancelling the dialog sends no confirmation. Changing PID or
        // receiving a late connection invalidates an outstanding confirmation.
        Expect("sharingFailed", 2, 0);
        view = new(new DesktopInstance(123, 3));
        controller.RestartAfterConfirmation(app);
        view = new(app);
        controller.Signal("connected");
        controller.RestartAfterConfirmation(app);
        Expect("connected", 2, 0);
        controller.Signal("off");
        view = new(app, Bridge: "ready");
        Expect("pipeFailed", 2, 0);
        view = new(app, Bridge: "starting");
        Expect("sharingFailed", 2, 0);
        view = new(app, Bridge: "fallback");
        Expect("fallback", 2, 0);
        allowExit = false;
        controller.RestartAfterConfirmation(app);
        Expect("stopFailed", 2, 1);
        allowExit = true;
        controller.RestartAfterConfirmation(app);
        Expect("stopping", 2, 2);
        now += 30001;
        Expect("stopFailed", 2, 2);
        controller.RestartAfterConfirmation(app);
        controller.RestartAfterConfirmation(app);
        Expect("stopping", 2, 3);
        view = new(null);
        Expect("starting", 3, 3);
        Expect("starting", 3, 3);
        controller = Create();
        view = new(null, Other: true);
        Expect("multiple", 3, 3);
        view = new(app);
        Expect("checking", 3, 3);
        now += 4001;
        Expect("sharingFailed", 3, 3);
        view = new(null);
        Expect("stopped", 3, 3);
    }
}
