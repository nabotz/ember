# Synthesizes one WAV per narration line with the Windows built-in voice.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/video/voiceover.ps1 [-Voice "Microsoft Zira Desktop"] [-Rate 0]
param(
  [string]$Voice = "Microsoft Zira Desktop",
  [int]$Rate = 0,
  [string]$Out = "video/build/vo"
)
Add-Type -AssemblyName System.Speech
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$lines = Get-Content -Raw -Encoding UTF8 (Join-Path $root "scripts/video/narration.json") | ConvertFrom-Json
$dir = Join-Path $root $Out
New-Item -ItemType Directory -Force $dir | Out-Null
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SelectVoice($Voice)
$synth.Rate = $Rate
foreach ($line in $lines) {
  $file = Join-Path $dir ($line.id + ".wav")
  $synth.SetOutputToWaveFile($file)
  $synth.Speak($line.text)
  $synth.SetOutputToNull()
  Write-Output $file
}
$synth.Dispose()
