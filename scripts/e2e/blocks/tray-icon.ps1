param(
  [Parameter(Mandatory = $true)][string]$Prefix,
  [Parameter(Mandatory = $true)][string]$OutFile,
  [string]$Want = "",
  [string]$Shot = "",
  [switch]$Visible,
  [int]$SettleMs = 900
)
# Reads the tooltip of a Windows notification-area ("tray") icon through UI Automation.
# Used by scripts/e2e/blocks/tray.mjs. Written against the Windows 11 taskbar (XAML tray).
#
# What it does:
#   1. lists the tray icons on the taskbar whose tooltip starts with -Prefix;
#   2. none there -> invokes the "hidden icons" chevron (a real user action: the flyout opens on screen),
#      reads the flyout, then invokes the chevron again so the flyout closes, and gives focus back;
#   3. with -Want: picks the icon whose accessible name is exactly that text, or "<Prefix> <that text>"
#      (Windows 11 puts the tooltip an icon was created with in front of a tooltip that changed later);
#   4. with -Visible: gives the picked icon keyboard focus for a moment so its real tooltip shows, reads the
#      text of that tooltip (what a person hovering the icon would see), then gives focus back;
#   5. with -Shot: saves a 1x and a 6x PNG of the picked icon button and counts its reddish pixels
#      (a badge dot on the icon), so a test can assert on pixels without decoding PNGs.
# Nothing is clicked on the icons themselves. The flyout is closed and focus is given back even when reading
# fails (a `finally` block). The result is written to -OutFile as UTF-8 JSON.
# Keep this file ASCII-only: Windows PowerShell 5.1 reads a BOM-less file as ANSI.
# Variable names: PowerShell names are case-insensitive, so do not call a type variable $T next to a $t loop.

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class TrayProbeNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
# UI Automation returns physical pixels; a screen capture must use the same coordinates.
[void][TrayProbeNative]::SetProcessDPIAware()

$A = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]
$TrueCond = [System.Windows.Automation.Condition]::TrueCondition
$ButtonClass = "SystemTray.NormalButton"
$OverflowClass = "TopLevelWindowForOverflowXamlIsland"
$Result = [ordered]@{
  prefix = $Prefix
  found = @()
  matched = $null
  visibleTooltip = $null
  flyoutOpened = $false
  flyoutClosed = $true
  focusRestored = $null
  shot1x = $null
  shot6x = $null
  redPixels = $null
  error = ""
}

function Get-TopLevel { return $A::RootElement.FindAll($Scope::Children, $TrueCond) }
function Get-Taskbar {
  foreach ($w in (Get-TopLevel)) { if ($w.Current.ClassName -eq "Shell_TrayWnd") { return $w } }
  return $null
}
function Get-Rect($el) {
  $r = $el.Current.BoundingRectangle
  return [ordered]@{ x = [int]$r.X; y = [int]$r.Y; w = [int]$r.Width; h = [int]$r.Height }
}
function Get-TrayIcons($root, $where) {
  $cond = New-Object System.Windows.Automation.AndCondition(
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $ButtonClass)),
    (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, "NotifyItemIcon")))
  $out = New-Object System.Collections.ArrayList
  foreach ($el in $root.FindAll($Scope::Subtree, $cond)) {
    if ($el.Current.Name -like "$Prefix*") {
      [void]$out.Add([ordered]@{ name = $el.Current.Name; where = $where; rect = (Get-Rect $el) })
    }
  }
  return ,$out
}
# The "hidden icons" chevron: the leftmost tray button. Its name is localized, so it is not matched by name.
function Get-Chevron($bar) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $ButtonClass)
  $best = $null
  foreach ($el in $bar.FindAll($Scope::Subtree, $cond)) {
    if ($el.Current.Name -eq "") { continue }
    if (!$best -or $el.Current.BoundingRectangle.X -lt $best.Current.BoundingRectangle.X) { $best = $el }
  }
  return $best
}
function Test-FlyoutOpen {
  foreach ($w in (Get-TopLevel)) { if ($w.Current.ClassName -eq $OverflowClass) { return $true } }
  return $false
}
function Save-Shot($rect, $file, $scale) {
  # CopyFromScreen copies 1:1; upscaling is a second step (nearest neighbour, so single pixels stay visible).
  $src = New-Object System.Drawing.Bitmap($rect.w, $rect.h)
  $g0 = [System.Drawing.Graphics]::FromImage($src)
  $g0.CopyFromScreen($rect.x, $rect.y, 0, 0, (New-Object System.Drawing.Size($rect.w, $rect.h)))
  $g0.Dispose()
  if ($scale -eq 1) {
    $src.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
    $src.Dispose()
    return
  }
  $bmp = New-Object System.Drawing.Bitmap(($rect.w * $scale), ($rect.h * $scale))
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $g.DrawImage(
    $src,
    (New-Object System.Drawing.Rectangle(0, 0, ($rect.w * $scale), ($rect.h * $scale))),
    (New-Object System.Drawing.Rectangle(0, 0, $rect.w, $rect.h)),
    [System.Drawing.GraphicsUnit]::Pixel)
  $g.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  $src.Dispose()
}
function Count-RedPixels($file) {
  $bmp = New-Object System.Drawing.Bitmap($file)
  $n = 0
  for ($x = 0; $x -lt $bmp.Width; $x++) {
    for ($y = 0; $y -lt $bmp.Height; $y++) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.R -gt 150 -and ($c.R - $c.G) -gt 80 -and ($c.R - $c.B) -gt 80) { $n++ }
    }
  }
  $bmp.Dispose()
  return $n
}
# Keyboard focus on a tray icon makes Windows show its tooltip; read the text of the tooltip that is showing now.
function Read-VisibleTooltip {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::ToolTip)
  $text = $null
  foreach ($e in $A::RootElement.FindAll($Scope::Subtree, $cond)) {
    if ($e.Current.Name -ne "") { $text = $e.Current.Name }
  }
  return $text
}

$invoke = $null
$focusedBefore = $null
try {
  $bar = Get-Taskbar
  if (!$bar) { throw "The Windows taskbar (Shell_TrayWnd) was not found through UI Automation" }
  $icons = Get-TrayIcons $bar "taskbar"
  if ($icons.Count -eq 0) {
    $chevron = Get-Chevron $bar
    if (!$chevron) { throw "No tray icon starts with the given prefix and the taskbar has no 'hidden icons' button" }
    if (!$chevron.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
      throw "The 'hidden icons' button does not support Invoke"
    }
    $focusedBefore = $A::FocusedElement
    $Result.flyoutOpened = $true
    $invoke.Invoke()
    Start-Sleep -Milliseconds $SettleMs
    $flyout = $null
    foreach ($w in (Get-TopLevel)) { if ($w.Current.ClassName -eq $OverflowClass) { $flyout = $w } }
    if (!$flyout) { throw "The hidden-icons flyout did not appear after invoking the chevron" }
    $icons = Get-TrayIcons $flyout "overflow"
  }
  $Result.found = @($icons)
  # Pick the icon whose accessible name is the wanted tooltip (line breaks normalized), with or without
  # the "<created-with tooltip> " in front. Without -Want the first one is picked.
  $want = $Want -replace "`r`n", "`n"
  $createdWith = $Prefix -replace "`r`n", "`n"
  foreach ($icon in $icons) {
    $name = $icon.name -replace "`r`n", "`n"
    if ($want -eq "" -or $name -eq $want -or $name -eq ($createdWith + " " + $want)) { $Result.matched = $icon; break }
  }
  # Re-find the picked icon as a live element (the list above only holds name and rect).
  $picked = $null
  if ($Result.matched) {
    $cond = New-Object System.Windows.Automation.AndCondition(
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, $ButtonClass)),
      (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, "NotifyItemIcon")))
    foreach ($el in $bar.FindAll($Scope::Subtree, $cond)) {
      if ($el.Current.Name -eq $Result.matched.name) { $picked = $el; break }
    }
    if (!$picked -and $Result.flyoutOpened) {
      foreach ($w in (Get-TopLevel)) {
        if ($w.Current.ClassName -eq $OverflowClass) {
          foreach ($el in $w.FindAll($Scope::Subtree, $cond)) {
            if ($el.Current.Name -eq $Result.matched.name) { $picked = $el; break }
          }
        }
      }
    }
  }
  if ($Shot -and $picked) {
    $one = [IO.Path]::ChangeExtension($Shot, ".1x.png")
    Save-Shot $Result.matched.rect $one 1
    Save-Shot $Result.matched.rect $Shot 6
    $Result.shot1x = $one
    $Result.shot6x = $Shot
    $Result.redPixels = Count-RedPixels $one
  }
  if ($Visible -and $picked) {
    if (!$focusedBefore) { $focusedBefore = $A::FocusedElement }
    $picked.SetFocus()
    Start-Sleep -Milliseconds 1500
    $Result.visibleTooltip = Read-VisibleTooltip
  }
} catch {
  $Result.error = "$_"
} finally {
  # The flyout was opened and/or focus was moved on the user's screen: put things back the way they were.
  if ($Result.flyoutOpened -and $invoke) {
    try {
      $Result.flyoutClosed = $false
      for ($i = 0; $i -lt 3 -and -not $Result.flyoutClosed; $i++) {
        $invoke.Invoke()
        Start-Sleep -Milliseconds $SettleMs
        $Result.flyoutClosed = -not (Test-FlyoutOpen)
      }
    } catch {
      $Result.error = "$($Result.error) / could not close the flyout: $_"
    }
  }
  if ($focusedBefore) {
    try { $focusedBefore.SetFocus(); $Result.focusRestored = $true } catch { $Result.focusRestored = $false }
  }
}

$json = $Result | ConvertTo-Json -Depth 6
[IO.File]::WriteAllText($OutFile, $json, (New-Object Text.UTF8Encoding($false)))
