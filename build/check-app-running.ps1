$ErrorActionPreference = 'Stop'
try {
  $target = [IO.Path]::GetFullPath($env:HCOM_SETUP_TARGET_EXE)
  $running = Get-CimInstance Win32_Process | Where-Object {
    $_.ExecutablePath -and [String]::Equals($_.ExecutablePath, $target, 'OrdinalIgnoreCase')
  }
  if ($running) { exit 17 }
  exit 0
} catch {
  exit 18
}
