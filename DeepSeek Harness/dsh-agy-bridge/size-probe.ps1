param([int]$Kb = 300, [int]$Port = 8398, [string]$Model = 'gemini-3.8-flash')
# Проверка, принимает ли agy ACP большой промпт без обрезки: метки в начале, середине и конце.
$key = 'probe-' + [guid]::NewGuid().ToString('N')
$env:AGY_BRIDGE_KEY = $key
$env:AGY_BRIDGE_PORT = "$Port"
$env:AGY_BRIDGE_PROMPT_MAX_BYTES = "$([int]($Kb * 1024 * 1.5))"
$bridge = Join-Path $PSScriptRoot 'agy_openai_bridge.js'
$p = Start-Process -FilePath (Get-Command node).Source -ArgumentList "`"$bridge`"" -NoNewWindow -PassThru
try {
  Start-Sleep 2
  $line = 'Filler line with neutral text about warehouses, invoices and SQL indexes. Строка-заполнитель про склады и накладные. '
  $n = [int](($Kb * 1024) / [Text.Encoding]::UTF8.GetByteCount($line + "`n"))
  $half = [int]($n / 2)
  $sb = New-Object Text.StringBuilder
  [void]$sb.AppendLine('MARKER_START=ALPHA-7319')
  for ($i = 0; $i -lt $n; $i++) { if ($i -eq $half) { [void]$sb.AppendLine('MARKER_MIDDLE=BRAVO-2846') }; [void]$sb.AppendLine($line) }
  [void]$sb.AppendLine('MARKER_END=CHARLIE-5501')
  [void]$sb.AppendLine('Task: output the three MARKER values (START, MIDDLE, END) exactly, one per line, nothing else.')
  $content = $sb.ToString()
  "prompt bytes: $([Text.Encoding]::UTF8.GetByteCount($content))"
  $body = [Text.Encoding]::UTF8.GetBytes((@{ model = $Model; messages = @(@{ role = 'user'; content = $content }) } | ConvertTo-Json -Depth 5))
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $r = Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:$Port/v1/chat/completions" -Method Post -Headers @{ Authorization = "Bearer $key" } -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 300
  $j = [Text.Encoding]::UTF8.GetString($r.RawContentStream.ToArray()) | ConvertFrom-Json
  "status $($r.StatusCode) in $([int]$sw.Elapsed.TotalSeconds)s, bridge prompt bytes $($r.Headers['X-Agy-Prompt-Bytes'])"
  "answer:`n$($j.choices[0].message.content)"
} catch {
  "ERR after $([int]$sw.Elapsed.TotalSeconds)s: $($_.Exception.Message)"
  $resp = $_.Exception.Response
  if ($resp) { $rd = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8); "body: " + $rd.ReadToEnd() }
} finally { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
