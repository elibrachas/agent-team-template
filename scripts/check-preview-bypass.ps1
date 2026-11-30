# Chequea que el Playwright de Qualy abra un preview de Vercel protegido, con el mismo entorno que
# una corrida real (.env.server + .env.<slug> + reglas de project.json) y el qa.mcp.json del proyecto.
#   uso:  powershell -ExecutionPolicy Bypass -NoProfile -File scripts\check-preview-bypass.ps1 -Project acme -Url https://<preview>.vercel.app/<ruta>
#         ...-SelfTest   (servers locales y un secreto falso: no necesita el secreto real ni red)
# Dice si el preview abrió en mobile y desktop, a qué hosts fue el header y si el secreto apareció en
# alguna salida (nunca lo imprime). Screenshots en .playwright-mcp\. Detalle: docs\vercel-preview-bypass.md.
param(
  [string]$Project = 'acme',
  [string]$Url = '',
  [switch]$SelfTest
)
$ErrorActionPreference = "Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)

if ($SelfTest) {
  & node scripts\playwright-vercel-bypass\init-page.test.mjs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  & node scripts\playwright-vercel-bypass\check.mjs selftest
  exit $LASTEXITCODE
}
if ([string]::IsNullOrWhiteSpace($Url)) { Write-Error "Pasa -Url con la URL del preview (o -SelfTest)."; exit 1 }

# Mismo loader de .env.server que los wrappers (en la máquina del owner puede no existir y se saltea).
if (Test-Path ".\.env.server") {
  Get-Content ".\.env.server" | ForEach-Object {
    $line = $_.Trim()
    if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
      $parts = $line.Split("=", 2)
      $value = $parts[1].Trim()
      if ($value.Length -ge 2 -and
          (($value.StartsWith('"') -and $value.EndsWith('"')) -or
           ($value.StartsWith("'") -and $value.EndsWith("'")))) {
        $value = $value.Substring(1, $value.Length - 2)
      }
      Set-Item -Path ("Env:" + $parts[0].Trim()) -Value $value
    }
  }
}
# Bajo SYSTEM (n8n) los browsers viven en el perfil del user real (ver run-qualy.ps1).
if ($env:CLAUDE_USERPROFILE) {
  $pwBrowsers = Join-Path $env:CLAUDE_USERPROFILE 'AppData\Local\ms-playwright'
  if (Test-Path $pwBrowsers) { $env:PLAYWRIGHT_BROWSERS_PATH = $pwBrowsers }
}

. "$PSScriptRoot\agents.ps1"
. "$PSScriptRoot\project.ps1"
$projectObj = Resolve-ProjectContext -Slug $Project
$mcpConfig = Resolve-AgentMcpConfig -Agent (Get-Agent -Name 'qualy') -Project $projectObj
"Proyecto: $($projectObj.slug) | MCP: $mcpConfig"
"Previews: $(Format-ProjectPreviewBypass)"
& node scripts\playwright-vercel-bypass\check.mjs preview $Url --mcp-config $mcpConfig
exit $LASTEXITCODE
