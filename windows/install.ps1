# Установка на ноутбук с Windows программы, которая забирает домашние задания
# из МЭШ и отправляет их на сайт kymorozov.github.io/raspisanie.
#
# Запуск из папки проекта:
#   powershell -ExecutionPolicy Bypass -File windows\install.ps1
#
# Повторный запуск — обновить программу (вход в МЭШ заново не спрашивается).
#   -Login      — заново войти на school.mos.ru (если вход пропал)
#   -Uninstall  — удалить программу и её профиль браузера
param([switch]$Login, [switch]$Uninstall)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# Не в AppData: у приложений из Microsoft Store (в т.ч. Claude) AppData подменяется,
# и Планировщик не увидел бы программу.
$App  = Join-Path $env:USERPROFILE '.raspisanie'
$Task = 'raspisanie-mesh'
$Src  = Split-Path -Parent $PSScriptRoot
$Log  = Join-Path $App 'mesh.log'
function Say($t) { Write-Host ''; Write-Host $t -ForegroundColor Cyan }

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $Task -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $App -ErrorAction SilentlyContinue
  Say 'Программа удалена.'
  return
}

# --- 1. Node.js (нужен 22 или новее) ---------------------------------------
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Нет Node.js. Установите: winget install OpenJS.NodeJS.LTS — и запустите ещё раз.' }
$major = [int]((& $node -v).TrimStart('v').Split('.')[0])
if ($major -lt 22) { throw "Node.js $major слишком старый, нужен 22+: winget upgrade OpenJS.NodeJS.LTS" }
Write-Host "Node.js: $(& $node -v)"

# --- 2. Программа --------------------------------------------------------------
New-Item -ItemType Directory -Force $App | Out-Null
Copy-Item (Join-Path $Src 'scripts\mesh-sync.mjs') $App -Force
Copy-Item (Join-Path $Src 'windows\mesh-win.mjs')  $App -Force
Write-Host "Программа: $App"

# --- 3. Браузер для входа в МЭШ (отдельный профиль) -------------------------
$cfgPath = Join-Path $App 'config.json'
$cfg = if (Test-Path $cfgPath) { Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { [pscustomobject]@{} }
$browser = $cfg.browser
if (-not $browser -or -not (Test-Path $browser)) {
  $browser = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $browser) { throw 'Не нашёл ни Chrome, ни Edge' }
  $cfg | Add-Member -NotePropertyName browser -NotePropertyValue $browser -Force
  [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
}
Write-Host "Браузер: $browser"

$profileDir = Join-Path $App 'browser'
if ($Login -or -not (Test-Path (Join-Path $profileDir 'Local State'))) {
  Say 'Вход в МЭШ'
  Write-Host 'Сейчас откроется отдельное окно браузера (это профиль программы, не ваш обычный).'
  Write-Host '  1) войдите на school.mos.ru через mos.ru;'
  Write-Host '  2) дождитесь, пока откроется дневник;'
  Write-Host '  3) закройте это окно браузера — установка продолжится сама.'
  $bargs = @("--user-data-dir=`"$profileDir`"", '--no-first-run', '--no-default-browser-check',
            '--disable-background-mode', '--disable-features=msEdgeStartupBoost', 'https://school.mos.ru/')
  Start-Process -FilePath $browser -ArgumentList $bargs -Wait
}

# --- 4. Автозапуск: 7:40, 13:10, 17:10, 19:10, при входе в Windows и после сна --
$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" `
  -Argument "--headless `"$node`" `"$App\mesh-win.mjs`""
$triggers = @('07:40', '13:10', '17:10', '19:10' | ForEach-Object { New-ScheduledTaskTrigger -Daily -At $_ })
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$logon.Delay = 'PT2M'
# И через минуту после каждого пробуждения ноутбука (событие Power-Troubleshooter, код 1)
$evClass = Get-CimClass -ClassName MSFT_TaskEventTrigger -Namespace Root/Microsoft/Windows/TaskScheduler
$wake = New-CimInstance -CimClass $evClass -ClientOnly
$wake.Enabled = $true
$wake.Delay = 'PT1M'
$wake.Subscription = '<QueryList><Query Id="0" Path="System"><Select Path="System">*[System[Provider[@Name=''Microsoft-Windows-Power-Troubleshooter''] and EventID=1]]</Select></Query></QueryList>'
$triggers += $wake
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$desc = 'Домашние задания из МЭШ -> сайт kymorozov.github.io/raspisanie. Журнал: ' + $Log
try {
  Register-ScheduledTask -TaskName $Task -Action $action -Trigger ($triggers + $logon) -Settings $settings `
    -Principal $principal -Description $desc -Force | Out-Null
} catch {
  Write-Host 'Запуск при входе в Windows не разрешён без прав администратора — оставляю только расписание.'
  Register-ScheduledTask -TaskName $Task -Action $action -Trigger $triggers -Settings $settings `
    -Principal $principal -Description $desc -Force | Out-Null
}
Write-Host "Задание Планировщика: $Task"

# --- 5. Первый запуск -----------------------------------------------------------
Say 'Первый запуск…'
New-Item -ItemType File -Force (Join-Path $App 'force-browser') | Out-Null
$before = if (Test-Path $Log) { (Get-Content $Log -Encoding UTF8).Count } else { 0 }
Start-ScheduledTask -TaskName $Task
$new = @()
for ($i = 0; $i -lt 75; $i++) {
  Start-Sleep -Seconds 2
  if (Test-Path $Log) { $new = @(Get-Content $Log -Encoding UTF8 | Select-Object -Skip $before) }
  if ($new -match 'Отправлено на сайт|Изменений нет|Сбой|Нет ключа') { break }
}
Write-Host '────────────────────────────────'
$new | ForEach-Object { Write-Host $_ }
Write-Host '────────────────────────────────'
if ($new -match 'Отправлено на сайт: заданий|Изменений нет') {
  Say 'Всё работает. Задания обновляются в 7:40, 13:10, 17:10 и 19:10, пока ноутбук включён; пропущенный запуск — как только он проснётся.'
} else {
  Say 'Что-то пошло не так — пришлите в чат строки выше (в них нет ни токенов, ни имён).'
}
Write-Host "Журнал: $Log"
