# Publica output de diseño del repo de AGENTES a un PR, SIN tocar la copia viva.
#
#   uso (Daly, publicar un mockup nuevo):
#     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish-design-output.ps1 `
#       -Paths design/acme/ACM-72-empty-state `
#       -Branch daly/acm-72-empty-state `
#       -Title "Daly: mockup ACM-72 (empty state)" `
#       -Body "Refs ACM-72`nMockup de Daly." -AgentName Daly
#
#   uso (Cody, archivar un mockup implementado -> implemented/):
#     ... -Paths design/acme/implemented/ACM-12-empty-state `
#         -RemovePaths design/acme/ACM-12-empty-state `
#         -Branch cody/archive-acm-12-empty-state `
#         -Title "Cody: archivar mockup ACM-12 (implementado)" -AgentName Cody
#
# POR QUÉ ESTE SCRIPT: Daly escribe sus mockups en `design/` de la COPIA VIVA del server (su
# cwd) y nadie los commitea ahí: si el owner trabaja en otra máquina, los mockups no llegan a
# Git (no se abren desde su PC, no se revisan en PR y si falla el disco se pierden). Igual el archivado de Cody a
# implemented/. Este helper lleva ESOS paths a un PR sin commitear la copia viva (que trae el
# trabajo sin commitear de otros): arma un `git worktree` desechable sobre `origin/<base>`, copia ahí SOLO los
# paths de `design/` indicados, commitea, pushea una rama y abre el PR. NUNCA toca el working
# tree, el HEAD ni el índice de la copia viva. Mismo modelo de confianza que el clon limpio de
# Alfred (run-alfred.ps1): el output del agente llega a Git sin arrastrar el WIP de nadie.
#
# HARD STOPS:
# - Solo publica paths bajo `design/` del repo de AGENTES (rechaza cualquier otro).
# - Nunca pushea a <base> directo: siempre a la rama -Branch, para review en PR (mergea el owner).
# - Si algo falla (fetch/worktree/push/gh), limpia el worktree y sale con error claro: el agente
#   reporta "no pude autopublicar" en Linear. Nunca pierde datos: la copia viva queda intacta.
param(
  [Parameter(Mandatory = $true)][string[]]$Paths,        # repo-relative, bajo design/ (lo que se publica tal como está en la copia viva)
  [string[]]$RemovePaths = @(),                          # repo-relative, bajo design/ (se borran en el PR; para moves/archivado)
  [Parameter(Mandatory = $true)][string]$Branch,         # rama del PR (p.ej. daly/<issue>-<slug>)
  [Parameter(Mandatory = $true)][string]$Title,          # título del commit y del PR
  [string]$Body = '',                                    # body del commit y del PR (pon 'Refs <ISSUE>')
  [string]$AgentName = 'Daly',                           # para la identidad del commit: "<AgentName> (agent team)"
  [string]$Base = ''                                     # rama base; default env AGENTS_BASE_BRANCH > ALFRED_BASE_BRANCH > 'main'
)
$ErrorActionPreference = 'Stop'

# Raíz del repo de agentes VIVO (este script vive en scripts\).
$root = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path (Join-Path $root '.git'))) {
  Write-Error "No encuentro el .git del repo de agentes en '$root'. Corre este script desde scripts\ del repo de agentes."
  exit 1
}
if (-not (Test-Path (Join-Path $root '.claude-plugin\marketplace.json'))) {
  Write-Error "'$root' no parece el repo de agentes (falta .claude-plugin\marketplace.json). Abortado por seguridad."
  exit 1
}

# Scope guard: SOLO paths bajo design/. Normalizamos a forward slashes (lo que usa git).
function Normalize-RepoPath([string]$p) {
  $n = ($p -replace '\\', '/').Trim().TrimEnd('/')
  if ($n.StartsWith('./')) { $n = $n.Substring(2) }
  return $n
}
$allInputs = @($Paths) + @($RemovePaths)
foreach ($p in $allInputs) {
  $n = Normalize-RepoPath $p
  if ($n -notmatch '^design/.+') {
    Write-Error "Path fuera de scope: '$p'. Este helper solo publica carpetas bajo design/."
    exit 1
  }
  if ($n -match '(^|/)\.\.(/|$)') {
    Write-Error "Path con '..' no permitido: '$p'."
    exit 1
  }
}
$paths = @($Paths | ForEach-Object { Normalize-RepoPath $_ })
$removePaths = @($RemovePaths | ForEach-Object { Normalize-RepoPath $_ })

# Los paths a publicar tienen que existir en la copia viva (es lo que Daly/Cody acaban de escribir).
foreach ($p in $paths) {
  $fsPath = Join-Path $root ($p -replace '/', '\')
  if (-not (Test-Path $fsPath)) {
    Write-Error "El path a publicar no existe en la copia viva: '$p' ($fsPath)."
    exit 1
  }
}

$base = if ($Base) { $Base } elseif ($env:AGENTS_BASE_BRANCH) { $env:AGENTS_BASE_BRANCH } elseif ($env:ALFRED_BASE_BRANCH) { $env:ALFRED_BASE_BRANCH } else { 'main' }

# Identidad del commit (repo de AGENTES; no dispara Vercel, así que no aplica el bloqueo de
# preview de Cody). Se setea SOLO en el proceso de este script — no se filtra al padre.
$env:GIT_AUTHOR_NAME = "$AgentName (agent team)"
$env:GIT_AUTHOR_EMAIL = 'noreply@anthropic.com'
$env:GIT_COMMITTER_NAME = $env:GIT_AUTHOR_NAME
$env:GIT_COMMITTER_EMAIL = $env:GIT_AUTHOR_EMAIL

# git escribe mensajes informativos a stderr; bajo $ErrorActionPreference='Stop' se vuelven
# error terminante. Bajamos a 'Continue' y gateamos por $LASTEXITCODE (igual que run-alfred.ps1).
$eap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'

# Bajo SYSTEM (n8n-local) el repo lo owns el user real → git aborta con "dubious ownership".
# Lo marcamos safe.directory (forward slashes, idempotente), igual que el clon de Alfred.
$safeDir = ($root -replace '\\', '/')
if (((git config --global --get-all safe.directory 2>$null) -contains $safeDir) -ne $true) {
  git config --global --add safe.directory $safeDir 2>$null | Out-Null
}

# HARD STOP: -Branch NUNCA puede apuntar a la rama base ni a la rama
# default del repo. Si lo hiciera, el worktree arrancaría EN esa rama (ls-remote la encuentra,
# startPoint = origin/<base>) y el `git push -u origin <Branch>` empujaría el output DIRECTO a la
# rama protegida, salteando la revisión en PR — y no se deshace aunque gh falle después. Por eso
# rechazamos ANTES de crear el worktree o pushear, sin tocar nada. Cubrimos las formas completas
# (refs/heads/<x>, origin/<x>) y la rama default del repo por si no es la base configurada.
function Normalize-BranchName([string]$b) {
  $n = $b.Trim()
  $n = $n -replace '^refs/heads/', ''
  $n = $n -replace '^origin/', ''
  return $n.Trim()
}
$branchNorm = Normalize-BranchName $Branch
if ([string]::IsNullOrWhiteSpace($branchNorm)) {
  Write-Error "-Branch vacío tras normalizar ('$Branch'). Pasa una rama de trabajo (p.ej. daly/<issue>-<slug>), no la base."
  exit 1
}
# Rama default del repo (puede no ser 'main'): la resolvemos read-only de origin, best-effort.
$defaultBranch = $null
$symref = (git -C $root ls-remote --symref origin HEAD 2>$null)
if ($LASTEXITCODE -eq 0 -and $symref) {
  foreach ($line in @($symref)) {
    if ($line -match 'ref:\s+refs/heads/(\S+)\s+HEAD') { $defaultBranch = $Matches[1]; break }
  }
}
$forbidden = @((Normalize-BranchName $base))
if ($defaultBranch) { $forbidden += (Normalize-BranchName $defaultBranch) }
foreach ($f in $forbidden) {
  # Comparación case-insensitive: la copia viva corre en Windows (FS case-insensitive), donde un
  # push a 'Main' puede actualizar 'main'.
  if ($f -and ($branchNorm -ieq $f)) {
    Write-Error "-Branch '$Branch' apunta a la rama base/default ('$f'). Este helper NUNCA pushea a la base directo (saltearía la revisión en PR): pasa una rama de trabajo (p.ej. daly/<issue>-<slug>). Abortado sin tocar nada."
    exit 1
  }
}

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("agents-design-wt-" + [guid]::NewGuid().ToString('N'))
$prUrl = $null        # URL de un PR REAL (creado o encontrado abierto para la rama)
$compareUrl = $null   # link de compare (NO es un PR): solo guía para abrirlo a mano
$noChanges = $false
try {
  git -C $root fetch origin $base 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git fetch origin $base falló (exit $LASTEXITCODE). ¿Hay auth de GitHub (GH_TOKEN) y existe la rama base?" }

  # Si la rama -Branch YA existe en origin (p.ej. Daly re-publica una revisión del mismo mockup
  # antes de que se mergee el PR), arrancamos el worktree DESDE esa rama remota y commiteamos encima:
  # así el push -u (sin force) fast-forwardea y la revisión llega al PR. Si no existe, arrancamos
  # desde origin/<base> (mockup nuevo o corrida previa que falló antes de pushear).
  $startPoint = "origin/$base"
  $branchExistedRemote = $false
  $remoteHeads = (git -C $root ls-remote --heads origin $Branch 2>$null)
  if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($remoteHeads)) {
    git -C $root fetch origin $Branch 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git fetch origin $Branch falló (exit $LASTEXITCODE)." }
    $startPoint = "origin/$Branch"
    $branchExistedRemote = $true
  }

  # Worktree desechable: una copia de trabajo aparte, NO toca la copia viva. -B apunta la rama
  # local a $startPoint (la rama remota si existe, si no origin/<base>) -> push siempre ff, sin force.
  git -C $root worktree add -B $Branch $tmp $startPoint 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git worktree add falló (exit $LASTEXITCODE)." }

  # Borrados primero (moves/archivado): solo si existen en el worktree.
  foreach ($p in $removePaths) {
    $inWt = Join-Path $tmp ($p -replace '/', '\')
    if (Test-Path $inWt) {
      git -C $tmp rm -r --quiet -- $p 2>&1 | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "git rm de '$p' falló (exit $LASTEXITCODE)." }
    }
  }

  # Copiar cada path de la copia viva al worktree (sobrescribe) y stagear SOLO ese path.
  foreach ($p in $paths) {
    $src = Join-Path $root ($p -replace '/', '\')
    $dst = Join-Path $tmp ($p -replace '/', '\')
    $dstParent = Split-Path $dst -Parent
    # -ErrorAction Stop en las ops de archivos: con $ErrorActionPreference='Continue' (para git)
    # una Copy-Item/Remove-Item/New-Item que falla NO cortaría, y commitearíamos/pushearíamos la
    # carpeta a medias (peor en el archivado: el git rm del origen ya quedó staged). Stop fuerza
    # el error terminante -> salta al finally (limpia el worktree) y aborta sin tocar la copia viva.
    if (-not (Test-Path $dstParent)) { New-Item -ItemType Directory -Force -Path $dstParent -ErrorAction Stop | Out-Null }
    if (Test-Path $dst) { Remove-Item -Recurse -Force $dst -ErrorAction Stop }
    Copy-Item -Recurse -Force -Path $src -Destination $dst -ErrorAction Stop
    git -C $tmp add -- $p 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git add de '$p' falló (exit $LASTEXITCODE)." }
  }

  # Slug del repo de AGENTES (owner/repo), resuelto del remote de la COPIA VIVA. gh hereda el repo
  # del cwd del que la llama: cuando Cody corre este helper desde el repo del PRODUCTO (su cwd),
  # sin --repo gh intentaría abrir el PR de archivado ALLÁ y terminaría en un link de compare. Se
  # lo pasamos explícito para que el PR siempre caiga en el repo de agentes.
  $originUrl = (git -C $root config --get remote.origin.url 2>$null)
  $slug = (($originUrl -replace '^git@github\.com:', '') -replace '^https?://github\.com/', '' -replace '\.git$', '').Trim()

  $porcelain = (git -C $tmp status --porcelain 2>$null) -join ''
  $openPr = $false
  if ([string]::IsNullOrWhiteSpace($porcelain)) {
    # No hay nada nuevo para commitear respecto del start-point del worktree.
    if ($branchExistedRemote) {
      # La rama -Branch ya existía en origin: típicamente una corrida previa que pusheó la rama
      # pero NO logró abrir el PR. El contenido está en la RAMA, no (necesariamente) en <base>, así
      # que NO es "ya está en la base": falta abrir/resolver el PR. Solo es no-op si la rama no
      # aporta nada por encima de <base> (lo comprobamos contra la base, no lo asumimos).
      $ahead = (git -C $tmp rev-list --count "origin/$base..HEAD" 2>$null)
      if ($LASTEXITCODE -eq 0 -and $ahead -match '^\d+$' -and [int]$ahead -gt 0) {
        $openPr = $true
      } else {
        $noChanges = $true
      }
    } else {
      # Arrancamos desde origin/<base> y nada cambió: el contenido ya está en <base>. No es error.
      $noChanges = $true
    }
  } else {
    $commitArgs = @('commit', '-m', $Title)
    if ($Body) { $commitArgs += @('-m', $Body) }
    git -C $tmp @commitArgs 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git commit falló (exit $LASTEXITCODE)." }

    git -C $tmp push -u origin $Branch 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "git push de '$Branch' falló (exit $LASTEXITCODE). ¿Hay GH_TOKEN con permiso de push?" }
    $openPr = $true
  }

  if ($openPr) {
    # PR contra el repo de AGENTES (--repo explícito). gh imprime la URL en stdout. Si el PR ya
    # existe (p.ej. reintento tras pushear sin abrir PR) o gh falla, resolvemos la URL del PR
    # existente del mensaje de gh y, como último recurso, caemos al link de compare.
    $prBody = if ($Body) { $Body } else { $Title }
    if ($slug) {
      $ghArgs = @('pr', 'create', '--repo', $slug, '--base', $base, '--head', $Branch, '--title', $Title, '--body', $prBody)
    } else {
      $ghArgs = @('pr', 'create', '--base', $base, '--head', $Branch, '--title', $Title, '--body', $prBody)
    }
    $ghOut = gh @ghArgs 2>&1
    if ($LASTEXITCODE -eq 0) {
      $prUrl = ($ghOut | Where-Object { $_ -match 'https?://' } | Select-Object -Last 1)
      if ($prUrl) { $prUrl = $prUrl.Trim() }
    }
    if (-not $prUrl) {
      # gh suele fallar porque el PR YA existe; su mensaje trae la URL del PR. La resolvemos.
      $existing = ($ghOut | Where-Object { $_ -match 'https?://\S*/pull/\d+' } | Select-Object -Last 1)
      if ($existing -and $existing -match '(https?://\S*/pull/\d+)') { $prUrl = $Matches[1] }
    }
    if (-not $prUrl) {
      # gh create pudo fallar por auth/permisos/caída de la API (no solo "ya existe"). Buscamos
      # EXPLÍCITAMENTE un PR abierto para la rama (más robusto que raspar el mensaje de gh).
      if ($slug) {
        $listOut = gh pr list --repo $slug --head $Branch --state open --json url --jq '.[0].url' 2>$null
      } else {
        $listOut = gh pr list --head $Branch --state open --json url --jq '.[0].url' 2>$null
      }
      if ($LASTEXITCODE -eq 0) {
        $cand = ($listOut | Where-Object { $_ -match 'https?://\S*/pull/\d+' } | Select-Object -Last 1)
        if ($cand) { $prUrl = $cand.Trim() }
      }
    }
    if (-not $prUrl) {
      # No hay PR (ni creado ni abierto previo). Guardamos el link de compare APARTE de $prUrl: es
      # solo una guía para abrir el PR a mano, NO un PR. $prUrl queda vacío -> el script sale != 0.
      if ($slug) { $compareUrl = "https://github.com/$slug/compare/$base...${Branch}?expand=1" }
      Write-Warning "gh no devolvió un PR para '$Branch' (¿auth/permisos o caída de la API?). Salida: $($ghOut -join ' ')"
    }
  }
}
finally {
  # Siempre limpiar el worktree (también si algo falló): no dejamos copias colgadas.
  if (Test-Path $tmp) {
    git -C $root worktree remove --force $tmp 2>&1 | Out-Null
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  }
  git -C $root worktree prune 2>&1 | Out-Null
  $ErrorActionPreference = $eap
}

if ($noChanges) {
  Write-Output "NO-CHANGES: el contenido de esos paths ya está en origin/$base. No abrí PR."
  exit 0
}
if (-not $prUrl) {
  # Pusheamos la rama pero NO hay un PR real (gh falló por auth/permisos/API y no hay uno abierto).
  # NO anunciamos un PR falso: salimos != 0 para que el agente reporte "no pude autopublicar".
  $err = "Pusheé la rama '$Branch' pero no pude crear el PR ni encontrar uno abierto. Revisa auth/permisos de gh."
  if ($compareUrl) { $err += " Abre el PR a mano: $compareUrl" }
  Write-Error $err
  exit 1
}
Write-Output "PR: $prUrl"
exit 0
