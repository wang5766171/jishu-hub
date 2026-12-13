# Answer the native "choose folder" window that the dev instance opens (the one behind the "open folder" button
# on the projects page): put the folder into its edit box and press its OK button.
# Window messages only: no keystrokes, no focus stealing. Only ever talks to the dev instance (target\debug). ASCII only.
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File folder-picker.ps1 -TargetPid <pid> -Folder <path> [-WaitSec 20]
#   powershell -NoProfile -ExecutionPolicy Bypass -File folder-picker.ps1 -TargetPid <pid> -CloseOnly
# Exit codes: 0 answered / 2 refused (not the dev instance) / 3 no dialog / 4 no edit box / 5 no OK button.
param([uint32]$TargetPid, [string]$Folder = "", [int]$WaitSec = 20, [switch]$CloseOnly)
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class FolderPickerWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  public static List<IntPtr> Dialogs(uint target) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid != target) return true;
      var c = new StringBuilder(200); GetClassName(h, c, 200);
      if (c.ToString() == "#32770") found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found;
  }
  public static List<string> Children(IntPtr parent) {
    var rows = new List<string>();
    EnumChildWindows(parent, (h, l) => {
      var c = new StringBuilder(200); GetClassName(h, c, 200);
      string cls = c.ToString();
      if (cls == "Edit" || cls == "Button") rows.Add(h.ToInt64() + "|" + cls + "|" + GetDlgCtrlID(h) + "|" + IsWindowVisible(h));
      return true;
    }, IntPtr.Zero);
    return rows;
  }
}
"@
$exe = (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue).Path
if (-not $exe -or $exe -notlike '*\target\debug\*') { Write-Output "refused: pid $TargetPid is not the dev instance ($exe)"; exit 2 }
$deadline = (Get-Date).AddSeconds($WaitSec)
$dialogs = @()
while ($dialogs.Count -eq 0 -and (Get-Date) -lt $deadline) { $dialogs = [FolderPickerWin]::Dialogs($TargetPid); if ($dialogs.Count -eq 0) { Start-Sleep -Milliseconds 300 } }
if ($CloseOnly) { $n = 0; foreach ($d in [FolderPickerWin]::Dialogs($TargetPid)) { [void][FolderPickerWin]::PostMessage($d, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero); $n++ }; Write-Output ("closed dialogs: " + $n); exit 0 }
if ($dialogs.Count -eq 0) { Write-Output "no-dialog: the folder picker did not show up within $WaitSec seconds"; exit 3 }
$h = $dialogs[0]
Start-Sleep -Milliseconds 800
$rows = [FolderPickerWin]::Children($h)
# The folder box: the visible Edit with control id 1152 (the file-name box of the folder picker); else the first visible Edit.
$edit = [IntPtr]::Zero
foreach ($r in $rows) { $p = $r.Split("|"); if ($p[1] -eq "Edit" -and $p[2] -eq "1152") { $edit = [IntPtr][int64]$p[0]; break } }
if ($edit -eq [IntPtr]::Zero) { foreach ($r in $rows) { $p = $r.Split("|"); if ($p[1] -eq "Edit" -and $p[3] -eq "True") { $edit = [IntPtr][int64]$p[0]; break } } }
if ($edit -eq [IntPtr]::Zero) { Write-Output "no-edit: the folder picker has no edit box to type the folder into"; exit 4 }
[void][FolderPickerWin]::SendMessage($edit, 0x000C, [IntPtr]::Zero, $Folder)
Start-Sleep -Milliseconds 400
$ok = [IntPtr]::Zero
foreach ($r in $rows) { $p = $r.Split("|"); if ($p[1] -eq "Button" -and $p[2] -eq "1") { $ok = [IntPtr][int64]$p[0]; break } }
if ($ok -eq [IntPtr]::Zero) { Write-Output "no-ok-button"; exit 5 }
[void][FolderPickerWin]::SendMessage($ok, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
$value = New-Object System.Text.StringBuilder 600
[void][FolderPickerWin]::GetWindowText($edit, $value, 600)
Write-Output ("picked: " + $value.ToString())
exit 0
