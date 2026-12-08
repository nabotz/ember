# Synthesizes one WAV per narration line.
# Default: Microsoft Edge neural voice via the edge-tts CLI (pip install edge-tts; set $env:EDGE_TTS
# to its path if it is not on PATH). -Engine sapi uses the built-in Windows voices instead.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/video/voiceover.ps1 [-Engine edge|sapi] [-Voice en-US-AndrewNeural]
param(
  [ValidateSet("edge", "sapi")][string]$Engine = "edge",
  [string]$Voice = "en-US-AndrewNeural",
  [string]$Out = "video/build/vo"
)
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$lines = Get-Content -Raw -Encoding UTF8 (Join-Path $root "scripts/video/narration.json") | ConvertFrom-Json
$dir = Join-Path $root $Out
New-Item -ItemType Directory -Force $dir | Out-Null
if ($Engine -eq "edge") {
  $tts = if ($env:EDGE_TTS) { $env:EDGE_TTS } else { "edge-tts" }
  foreach ($line in $lines) {
    $mp3 = Join-Path $dir ($line.id + ".mp3")
    & $tts --voice $Voice --text $line.text --write-media $mp3 2>$null
    & ffmpeg -y -loglevel error -i $mp3 -ar 48000 -ac 2 (Join-Path $dir ($line.id + ".wav"))
    Remove-Item $mp3
    Write-Output $line.id
  }
} else {
  Add-Type -AssemblyName System.Speech
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  if ($Voice -like "Microsoft*") { $synth.SelectVoice($Voice) }
  foreach ($line in $lines) {
    $synth.SetOutputToWaveFile((Join-Path $dir ($line.id + ".wav")))
    $synth.Speak($line.text)
    $synth.SetOutputToNull()
    Write-Output $line.id
  }
  $synth.Dispose()
}
