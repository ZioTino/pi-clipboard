# PowerShell clipboard daemon for pi-clipboard.
#
# Protocol: one request per stdin line, exactly one response line per request.
#   OK <base64 utf8 payload>   success, payload is the answer
#   NONE                       the clipboard answered and has nothing of that kind
#   UNAVAILABLE <base64 msg>   this Windows build does not expose the API
#   ERR <base64 msg>           the request failed
#   PONG                       answer to PING
#
# Everything payload-shaped is base64 so a response can never contain a raw
# newline: clipboard text and image bytes both do, and the framing must not
# depend on their content.
#
# Why WinForms rather than WinRT for the live clipboard: `Clipboard.GetImage()`
# reads the DIB on the clipboard and hands back a GDI+ bitmap, which works for
# every source that puts a bitmap there (snipping tool, browser copy, PowerShell
# SetImage). The WinRT `DataPackageView.GetBitmapAsync` path returns a
# `System.__ComObject` that PowerShell 5.1 cannot marshal to
# `IRandomAccessStreamWithContentType` — measured, and the reason the history
# path below goes through `SetHistoryItemAsContent` instead.
#
# Why WinRT for history: the clipboard history is only exposed through
# `Windows.ApplicationModel.DataTransfer.Clipboard`, which has no Win32
# equivalent. Windows builds without history enabled (or LTSC builds without
# the component) fail the type load, so that is reported as UNAVAILABLE and the
# feature degrades to "no /paste-history", never to a broken paste.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# UTF-8 both ways: pi sends ASCII commands today, but clipboard text is
# arbitrary, and a response must survive a German filename or an emoji.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

# Load once at startup. Both assemblies are GAC assemblies on a desktop Windows
# install; a Server Core / Nano image fails here and the daemon exits, which pi
# reports as "Windows clipboard bridge unavailable".
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function ConvertTo-B64([string]$value) {
  if ($null -eq $value) { $value = '' }
  return [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($value))
}

function Send([string]$line) {
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

function Send-Ok([string]$payload) { Send ('OK ' + (ConvertTo-B64 $payload)) }
function Send-Err([string]$message) { Send ('ERR ' + (ConvertTo-B64 $message)) }
function Send-Unavailable([string]$message) { Send ('UNAVAILABLE ' + (ConvertTo-B64 $message)) }

function ConvertTo-PngBase64($bitmap) {
  $stream = New-Object System.IO.MemoryStream
  try {
    $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    return [Convert]::ToBase64String($stream.ToArray())
  } finally {
    $stream.Dispose()
  }
}

# ------------------------------------------------------------------ history

$script:historyReady = $null
$script:historyError = ''
$script:asTaskOpen = $null

function Initialize-History {
  if ($null -ne $script:historyReady) { return $script:historyReady }
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    # PowerShell 5.1 has no await keyword. The standard bridge is
    # WindowsRuntimeSystemExtensions.AsTask; pick the IAsyncOperation<T>
    # overload once and close it over T per call in Invoke-Await.
    $script:asTaskOpen = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and
      $_.GetParameters().Count -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]
    $script:ClipboardType = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType = WindowsRuntime]
    $script:HistoryResultType = [Windows.ApplicationModel.DataTransfer.ClipboardHistoryItemsResult, Windows.ApplicationModel.DataTransfer, ContentType = WindowsRuntime]
    $script:historyReady = $true
  } catch {
    $script:historyReady = $false
    $script:historyError = $_.Exception.Message
  }
  return $script:historyReady
}

function Invoke-Await($operation, $resultType) {
  $task = $script:asTaskOpen.MakeGenericMethod($resultType).Invoke($null, @($operation))
  if (-not $task.Wait(15000)) { throw 'WinRT operation timed out' }
  return $task.Result
}

function Get-HistoryItems {
  $result = Invoke-Await ($script:ClipboardType::GetHistoryItemsAsync()) ($script:HistoryResultType)
  # `@(...)` matters: without it a one-item history is a single object and
  # `$items.Count` / `$items[$i]` misbehave (measured: casting the single item
  # to an array comparison threw "Could not compare 0 to 1 1 1 ...").
  return @($result.Items)
}

function Get-ItemFormats($item) {
  $formats = @()
  foreach ($format in $item.Content.AvailableFormats) { $formats += $format }
  return $formats
}

function Get-ItemKind($formats) {
  if ($formats -contains 'Bitmap') { return 'image' }
  if ($formats -contains 'Text') { return 'text' }
  return 'other'
}

# ------------------------------------------------------------------- clipboard

function Read-ClipboardImage {
  if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) { return $null }
  $image = [System.Windows.Forms.Clipboard]::GetImage()
  if ($null -eq $image) { return $null }
  try {
    return ConvertTo-PngBase64 $image
  } finally {
    $image.Dispose()
  }
}

# ------------------------------------------------------------------- main loop

Send 'READY'

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line.Length -eq 0) { continue }

  $space = $line.IndexOf(' ')
  if ($space -lt 0) {
    $command = $line
    $argument = ''
  } else {
    $command = $line.Substring(0, $space)
    $argument = $line.Substring($space + 1)
  }

  try {
    switch ($command) {
      'PING' {
        Send 'PONG'
      }

      # Everything a plain ctrl+v needs, in priority order, in one round trip:
      # image beats files beats text, matching what the user sees on screen.
      'PASTE' {
        $png = Read-ClipboardImage
        if ($null -ne $png) { Send-Ok ('image ' + $png); break }

        $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
        if ($files.Count -gt 0) {
          $paths = @()
          foreach ($file in $files) { $paths += [string]$file }
          Send-Ok ('files ' + ($paths -join "`n"))
          break
        }

        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
          Send-Ok ('text ' + [System.Windows.Forms.Clipboard]::GetText())
          break
        }

        Send 'NONE'
      }

      'IMAGE' {
        $png = Read-ClipboardImage
        if ($null -eq $png) { Send 'NONE' } else { Send-Ok $png }
      }

      'TEXT' {
        if (-not [System.Windows.Forms.Clipboard]::ContainsText()) { Send 'NONE'; break }
        Send-Ok ([System.Windows.Forms.Clipboard]::GetText())
      }

      'FILES' {
        $files = [System.Windows.Forms.Clipboard]::GetFileDropList()
        if ($files.Count -eq 0) { Send 'NONE'; break }
        $paths = @()
        foreach ($file in $files) { $paths += [string]$file }
        Send-Ok ($paths -join "`n")
      }

      # The Windows clipboard history, newest first. Text previews are trimmed
      # to one bounded line so a 2 MB log copy cannot flood the picker.
      'HISTORY' {
        if (-not (Initialize-History)) { Send-Unavailable $script:historyError; break }
        $entries = New-Object System.Collections.ArrayList
        foreach ($item in (Get-HistoryItems)) {
          $formats = Get-ItemFormats $item
          $kind = Get-ItemKind $formats
          $preview = ''
          if ($kind -eq 'text') {
            try {
              $text = Invoke-Await ($item.Content.GetTextAsync()) ([string])
              $preview = $text -replace "`r`n", ' ' -replace "`n", ' ' -replace "`r", ' '
              if ($preview.Length -gt 160) { $preview = $preview.Substring(0, 160) + '…' }
            } catch {
              $preview = ''
            }
          }
          $null = $entries.Add(@{ kind = $kind; preview = $preview })
        }
        Send-Ok (ConvertTo-Json -InputObject @($entries) -Compress -Depth 4)
      }

      # Restore one history entry, then read it back.
      #
      # The WinRT route to the bytes (GetBitmapAsync -> OpenReadAsync ->
      # AsStreamForRead) does not work from PowerShell 5.1: the stream comes
      # back as System.__ComObject and every cast to
      # IRandomAccessStreamWithContentType / IInputStream fails. Setting the
      # entry as the current clipboard content is a supported call, and then
      # the ordinary WinForms read (which does work) produces the PNG. This is
      # also exactly what Win+V does, so the user's clipboard afterwards holds
      # what they picked.
      'HISTORYPICK' {
        if (-not (Initialize-History)) { Send-Unavailable $script:historyError; break }
        $index = 0
        if (-not [int]::TryParse($argument, [ref]$index)) { Send-Err ('bad index: ' + $argument); break }
        $items = Get-HistoryItems
        if ($index -lt 0 -or $index -ge $items.Count) { Send 'NONE'; break }
        $item = $items[$index]
        $formats = Get-ItemFormats $item
        $kind = Get-ItemKind $formats

        if ($kind -eq 'text') {
          Send-Ok ('text ' + (Invoke-Await ($item.Content.GetTextAsync()) ([string])))
          break
        }
        if ($kind -ne 'image') { Send 'NONE'; break }

        $null = $script:ClipboardType::SetHistoryItemAsContent($item)
        $png = Read-ClipboardImage
        if ($null -eq $png) { Send 'NONE' } else { Send-Ok ('image ' + $png) }
      }

      # The clipboard-history mirror is only implemented in the compiled host
      # (scripts/clipboard-daemon.cs). A PowerShell scriptblock timer does not
      # run while the main thread is blocked in ReadLine — it needs a runspace
      # the sleeping thread cannot give it (measured: zero ticks) — and the
      # watcher has to work precisely while this process is idle waiting for
      # the next paste. Reporting it as unsupported is honest: copying inside
      # WSL then simply does not appear in Win+V, which is the behaviour before
      # the mirror existed.
      'MIRROR' {
        Send-Unavailable 'the clipboard-history mirror needs the compiled host'
      }

      'SHUTDOWN' {
        break
      }

      default {
        Send-Err ('unknown command: ' + $command)
      }
    }
  } catch {
    Send-Err ($_.Exception.GetType().Name + ': ' + $_.Exception.Message)
  }
}
