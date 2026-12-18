@echo off
setlocal
set "BRIDGE=%~dp0server.mjs"
set "CFG=%USERPROFILE%\.config\repro\connection.json"
if exist "%CFG%" (
  for /f "usebackq delims=" %%R in (`powershell -NoProfile -NonInteractive -Command "$ErrorActionPreference='SilentlyContinue'; $item = Get-Item -LiteralPath $env:CFG; if ($item -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $c = Get-Content -LiteralPath $env:CFG -Raw | ConvertFrom-Json; $p = $c.winNode; if ($p -is [string] -and $p -match '^[A-Za-z]:\\[^\r\n\0""]+[\\/]resources[\\/]helpers[\\/]node\.exe$' -and (Test-Path -LiteralPath $p -PathType Leaf)) { $exe = Get-Item -LiteralPath $p; if ($exe -and -not ($exe.Attributes -band [IO.FileAttributes]::ReparsePoint)) { [Console]::Out.Write($p) } } }"`) do (
    "%%R" "%BRIDGE%"
    exit /b %errorlevel%
  )
)
where node >nul 2>&1
if %errorlevel%==0 (
  node "%BRIDGE%"
  exit /b %errorlevel%
)
echo Repro needs its Windows app or Node.js 24.2+ on PATH. Reconnect from Codex ^& MCP in Repro.>&2
exit /b 1
