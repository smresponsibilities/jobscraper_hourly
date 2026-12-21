# scripts/virtual-desktop.ps1
# Windows 10/11 Virtual Desktop isolation via official IVirtualDesktopManager COM + Explorer Registry.
# Lets automation browsers & HITL popups run decluttered on Virtual Desktop #2 while Desktop #1 stays clean.
param(
    [switch]$Status,
    [switch]$EnsureSecondDesktop,
    [switch]$StayOnFirst,
    [switch]$MoveAutomationBrowsers,
    [switch]$MoveAllOvernightWindows,
    [int]$SwitchToDesktop = 0
)

$ErrorActionPreference = 'SilentlyContinue'

if (-not ([System.Management.Automation.PSTypeName]'Win32VDesktopHelper').Type) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

[ComImport]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
[Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B")]
public interface IVirtualDesktopManager {
    bool IsWindowOnCurrentVirtualDesktop(IntPtr TopLevelWindow);
    Guid GetWindowDesktopId(IntPtr TopLevelWindow);
    void MoveWindowToDesktop(IntPtr TopLevelWindow, [In] ref Guid CurrentDesktop);
}

public static class Win32VDesktopHelper {
    [DllImport("user32.dll")]
    public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const byte VK_LWIN = 0x5B;
    private const byte VK_CONTROL = 0x11;
    private const byte VK_D = 0x44;
    private const byte VK_LEFT = 0x25;
    private const byte VK_RIGHT = 0x27;

    public static void SendWinCtrlKey(byte vk) {
        keybd_event(VK_LWIN, 0, 0, UIntPtr.Zero);
        keybd_event(VK_CONTROL, 0, 0, UIntPtr.Zero);
        keybd_event(vk, 0, 0, UIntPtr.Zero);
        System.Threading.Thread.Sleep(40);
        keybd_event(vk, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
        keybd_event(VK_LWIN, 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }

    public static void NewDesktop() { SendWinCtrlKey(VK_D); }
    public static void SwitchLeft() { SendWinCtrlKey(VK_LEFT); }
    public static void SwitchRight() { SendWinCtrlKey(VK_RIGHT); }

    public static bool MoveHwndToDesktop(IntPtr hwnd, Guid desktopId) {
        if (hwnd == IntPtr.Zero || desktopId == Guid.Empty) return false;
        try {
            Type vdmType = Type.GetTypeFromCLSID(new Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A"));
            IVirtualDesktopManager vdm = (IVirtualDesktopManager)Activator.CreateInstance(vdmType);
            Guid cur = vdm.GetWindowDesktopId(hwnd);
            if (cur == desktopId) return true;
            Guid target = desktopId;
            vdm.MoveWindowToDesktop(hwnd, ref target);
            return true;
        } catch {
            return false;
        }
    }

    public static System.Collections.Generic.List<Tuple<long, uint, string>> ListVisibleWindows() {
        var list = new System.Collections.Generic.List<Tuple<long, uint, string>>();
        EnumWindows((hwnd, lParam) => {
            if (!IsWindowVisible(hwnd)) return true;
            StringBuilder sb = new StringBuilder(512);
            GetWindowText(hwnd, sb, sb.Capacity);
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            list.Add(Tuple.Create(hwnd.ToInt64(), pid, title));
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
'@
}

function Get-VirtualDesktopState {
    $regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops'
    $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue
    $guids = @()
    if ($props -and $props.VirtualDesktopIDs -and $props.VirtualDesktopIDs.Length -ge 16) {
        $bytes = [byte[]]$props.VirtualDesktopIDs
        for ($i = 0; $i + 15 -lt $bytes.Length; $i += 16) {
            $slice = [byte[]]$bytes[$i..($i + 15)]
            $guids += [Guid]::new($slice)
        }
    }
    $current = [Guid]::Empty
    if ($props -and $props.CurrentVirtualDesktop -and $props.CurrentVirtualDesktop.Length -eq 16) {
        $current = [Guid]::new([byte[]]$props.CurrentVirtualDesktop)
    }
    $idx = -1
    for ($k = 0; $k -lt $guids.Count; $k++) {
        if ($guids[$k] -eq $current) { $idx = $k; break }
    }
    [pscustomobject]@{
        Guids = $guids
        Count = $guids.Count
        CurrentGuid = $current
        CurrentIndex = $idx
    }
}

function Ensure-SecondVirtualDesktop {
    param([switch]$StayFirst)
    $st = Get-VirtualDesktopState
    if ($st.Count -ge 2) { return $st }
    $origIdx = [Math]::Max(0, $st.CurrentIndex)
    [Win32VDesktopHelper]::NewDesktop()
    for ($w = 0; $w -lt 20; $w++) {
        Start-Sleep -Milliseconds 120
        $st = Get-VirtualDesktopState
        if ($st.Count -ge 2) { break }
    }
    if ($StayFirst -and $st.Count -ge 2 -and $st.CurrentIndex -ne $origIdx) {
        while ($st.CurrentIndex -gt $origIdx -and $st.CurrentIndex -ge 0) {
            [Win32VDesktopHelper]::SwitchLeft()
            Start-Sleep -Milliseconds 150
            $st = Get-VirtualDesktopState
        }
    }
    return $st
}

function Switch-ToDesktopNumber {
    param([int]$TargetOneBased)
    $st = Ensure-SecondVirtualDesktop
    $targetIdx = [Math]::Max(0, [Math]::Min($st.Count - 1, $TargetOneBased - 1))
    for ($step = 0; $step -lt 8 -and $st.CurrentIndex -ne $targetIdx; $step++) {
        if ($st.CurrentIndex -lt $targetIdx) {
            [Win32VDesktopHelper]::SwitchRight()
        } else {
            [Win32VDesktopHelper]::SwitchLeft()
        }
        Start-Sleep -Milliseconds 180
        $st = Get-VirtualDesktopState
    }
    return $st
}

function Move-MatchingWindowsToDesktop {
    param(
        [Guid]$TargetGuid,
        [switch]$IncludeClineHosts
    )
    if ($TargetGuid -eq [Guid]::Empty) { return 0 }
    $procMap = @{}
    foreach ($p in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
        $procMap[[uint32]$p.ProcessId] = $p
    }
    $moved = 0
    foreach ($win in ([Win32VDesktopHelper]::ListVisibleWindows())) {
        $hwnd = [IntPtr]$win.Item1
        $pid = [uint32]$win.Item2
        $title = $win.Item3
        $proc = $procMap[$pid]
        if (-not $proc) { continue }
        $name = [string]$proc.Name
        $cmd = [string]$proc.CommandLine

        $isAutoBrowser = (
            ($name -match 'chrome|camoufox|chromium|firefox') -and (
                $cmd -match 'manual-cu-profile|state\\autoapply|remote-debugging-port=9333|autoapply' -or
                $title -match '^AUTOAPPLY-HITL'
            )
        )
        $isClineOverlay = (
            ($name -match 'python|cline-app|Code') -and (
                $title -match 'Cline Auto-Resume|^Cline(?:\s|$)|Jobscraper-next' -or
                $cmd -match 'cline_auto_continue\.py'
            )
        )
        if ($isAutoBrowser -or ($IncludeClineHosts -and $isClineOverlay)) {
            if ([Win32VDesktopHelper]::MoveHwndToDesktop($hwnd, $TargetGuid)) {
                $moved++
            }
        }
    }
    return $moved
}

$state = Get-VirtualDesktopState
if ($EnsureSecondDesktop) {
    $state = Ensure-SecondVirtualDesktop -StayFirst:$StayOnFirst
}

$movedCount = 0
if ($MoveAutomationBrowsers -or $MoveAllOvernightWindows) {
    if ($state.Count -lt 2) {
        $state = Ensure-SecondVirtualDesktop -StayFirst:(!$SwitchToDesktop)
    }
    if ($state.Count -ge 2) {
        $movedCount = Move-MatchingWindowsToDesktop -TargetGuid $state.Guids[1] -IncludeClineHosts:$MoveAllOvernightWindows
    }
}

if ($SwitchToDesktop -gt 0) {
    $state = Switch-ToDesktopNumber -TargetOneBased $SwitchToDesktop
}

if ($Status -or $EnsureSecondDesktop -or $MoveAutomationBrowsers -or $MoveAllOvernightWindows -or $SwitchToDesktop -gt 0) {
    [pscustomobject]@{
        desktopCount = $state.Count
        currentDesktopIndex = $state.CurrentIndex + 1
        movedWindows = $movedCount
        desktopGuids = @($state.Guids | ForEach-Object { $_.ToString() })
    } | ConvertTo-Json -Compress
}
