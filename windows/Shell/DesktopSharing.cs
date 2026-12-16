namespace CodexPhone;

internal readonly record struct DesktopInstance(int Pid, long StartTicks);
internal readonly record struct DesktopSnapshot(DesktopInstance? App, bool Other = false, string? Bridge = null);

// All transitions run on the window thread. A launch after confirmation is
// allowed only after the selected instance and its helpers have all exited.
internal sealed class DesktopSharing(Func<DesktopSnapshot> inspect, Action launch,
    Func<DesktopInstance, bool> requestExit, Func<long> now)
{
    private DesktopInstance? observed;
    private long checkUntil, startUntil, quitUntil;
    private bool freshSignal, autoStart = true, opened, failedStart, failedQuit;
    private string signal = "off";
    public string Status { get; private set; } = "checking";

    public void Signal(string value)
    {
        signal = value;
        freshSignal = true;
        if (value == "connected") failedQuit = false;
    }

    public void Refresh()
    {
        var view = inspect();
        long time = now();
        bool first = autoStart, updated = freshSignal;
        freshSignal = false;
        autoStart = false;
        if (view.Other) {
            startUntil = quitUntil = 0;
            Status = "multiple";
            return;
        }
        if (quitUntil != 0) {
            if (time >= quitUntil) {
                quitUntil = 0;
                failedQuit = true;
            } else if (view.App == null) {
                quitUntil = 0;
                Start();
                return;
            } else {
                Status = "stopping";
                return;
            }
        }
        if (view.App == null) {
            if (first && signal == "off") { Start(); return; }
            if (startUntil > time) { Status = "starting"; return; }
            failedStart |= startUntil != 0;
            startUntil = 0;
            observed = null;
            failedQuit = false;
            signal = "off";
            Status = failedStart ? "startFailed" : "stopped";
            return;
        }
        if (observed != view.App) {
            if (observed != null && !updated) signal = "off";
            observed = view.App;
            opened = startUntil != 0;
            startUntil = 0;
            checkUntil = time + (opened ? 15000 : 4000);
            failedStart = failedQuit = false;
        }
        Status = signal switch {
            "connected" => "connected",
            "pair" => "pair",
            "pending" => "pending",
            "account" => "account",
            "capability" => "capability",
            "owner" => "owner",
            _ when failedQuit => "stopFailed",
            _ when view.Bridge == "fallback" => "fallback",
            _ when time < checkUntil => "checking",
            _ when view.Bridge == "ready" => "pipeFailed",
            _ when view.Bridge == "starting" => "sharingFailed",
            _ => opened ? "bridgeMissing" : "queue"
        };
    }

    public void Open()
    {
        if (Status is "stopped" or "startFailed") Start();
    }

    private void Start()
    {
        if (inspect() is not { App: null, Other: false }) return;
        observed = null;
        signal = "off";
        startUntil = now() + 15000;
        Status = "starting";
        try { launch(); }
        catch {
            startUntil = 0;
            failedStart = true;
            Status = "startFailed";
        }
    }

    public DesktopInstance? RestartCandidate()
    {
        if (Status is not ("queue" or "sharingFailed" or "stopFailed" or "fallback" or "pipeFailed" or "bridgeMissing")
            || signal != "off" || observed == null) return null;
        var current = inspect();
        return !current.Other && current.App == observed ? observed : null;
    }

    public void RestartAfterConfirmation(DesktopInstance target)
    {
        if (RestartCandidate() != target) return;
        if (!requestExit(target)) {
            failedQuit = true;
            Status = "stopFailed";
            return;
        }
        quitUntil = now() + 30000;
        Status = "stopping";
    }
}
