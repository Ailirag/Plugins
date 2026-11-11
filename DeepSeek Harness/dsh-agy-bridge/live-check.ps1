param([string]$Model = 'gemini-3.8-flash', [switch]$Tools)
# Живая проверка моста: список моделей + один короткий запрос (расходует квоту подписки).
$k = [Environment]::GetEnvironmentVariable('AGY_BRIDGE_KEY', 'User')
$h = @{ Authorization = "Bearer $k" }
$base = 'http://127.0.0.1:8399'
try {
  $m = Invoke-WebRequest -UseBasicParsing "$base/v1/models" -Headers $h -TimeoutSec 90
  "models source: $($m.Headers['X-Agy-Models-Source'])"
  "models: " + ((($m.Content | ConvertFrom-Json).data.id) -join ', ')
} catch { "models ERR: $($_.Exception.Message)" }

$req = @{ model = $Model; messages = @(@{ role = 'user'; content = 'Reply with exactly one word: OK' }) }
if ($Tools) {
  $req.messages = @(@{ role = 'user'; content = 'Call the echo tool with text "ping".' })
  $req.tools = @(@{ type = 'function'; function = @{ name = 'echo'; description = 'Echo text back'; parameters = @{ type = 'object'; properties = @{ text = @{ type = 'string' } }; required = @('text') } } })
}
$body = [Text.Encoding]::UTF8.GetBytes(($req | ConvertTo-Json -Depth 10))
$sw = [Diagnostics.Stopwatch]::StartNew()
try {
  $r = Invoke-WebRequest -UseBasicParsing "$base/v1/chat/completions" -Method Post -Headers $h -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 240
  $j = [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json
  "status $($r.StatusCode) in $([int]$sw.Elapsed.TotalSeconds)s, prompt bytes $($r.Headers['X-Agy-Prompt-Bytes'])"
  "finish: $($j.choices[0].finish_reason)"
  "content: $($j.choices[0].message.content)"
  if ($j.choices[0].message.tool_calls) { "tool_calls: " + ($j.choices[0].message.tool_calls | ConvertTo-Json -Depth 6 -Compress) }
} catch {
  "chat ERR after $([int]$sw.Elapsed.TotalSeconds)s: $($_.Exception.Message)"
  if ($_.ErrorDetails) { $_.ErrorDetails.Message }
}
