# smtc-poll.ps1 — Polls Windows System Media Transport Controls every 2 seconds
# Outputs one JSON line per tick to stdout.
# Spawned by Vizzard Electron main process as a child PowerShell process.

Add-Type -AssemblyName System.Runtime.WindowsRuntime

# Grab the single AsTask<IAsyncOperation<T>> overload we need
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    $netTask.Result
}

# Load the WinRT type (registers it without storing the result)
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime] | Out-Null

$manager = $null
$lastLine = ''

while ($true) {
    $sleepSec = 3
    $line = '{"status":"NoSession","title":"","artist":"","album":"","appId":"","positionMs":0,"durationMs":0}'
    try {
        if ($null -eq $manager) {
            $manager = Await `
                ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) `
                ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
        }

        $session = $manager.GetCurrentSession()

        if ($null -ne $session) {
            $media    = Await ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
            $pb       = $session.GetPlaybackInfo()
            $timeline = $session.GetTimelineProperties()
            $statusStr = [string]$pb.PlaybackStatus
            if ($statusStr -eq 'Playing') {
                $sleepSec = 2
            }

            $obj = [ordered]@{
                status     = $statusStr   # e.g. "Playing", "Paused", "Stopped"
                title      = if ($media.Title)       { $media.Title }       else { '' }
                artist     = if ($media.Artist)      { $media.Artist }      else { '' }
                album      = if ($media.AlbumTitle)  { $media.AlbumTitle }  else { '' }
                appId      = $session.SourceAppUserModelId
                positionMs = [long]$timeline.Position.TotalMilliseconds
                durationMs = [long]$timeline.EndTime.TotalMilliseconds
            }
            $line = $obj | ConvertTo-Json -Compress
        }
    } catch {
        $manager = $null
        $line = '{"status":"Error","title":"","artist":"","album":"","appId":"","positionMs":0,"durationMs":0}'
    }

    if ($line -ne $lastLine) {
        $lastLine = $line
        $line
        [System.Console]::Out.Flush()
    }
    Start-Sleep -Seconds $sleepSec
}
