# Atualiza o sistema com o ultimo deandevboot.zip da pasta Downloads.
# Mantem o banco de dados (deandevboot.db), a sessao do WhatsApp (.wwebjs_auth) e o node_modules.
$ErrorActionPreference = 'Stop'
$dest = $PSScriptRoot
$downloads = (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path
$zip = Get-ChildItem -Path $downloads -Filter 'deandevboot*.zip' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $zip) { Write-Host "Nao achei o deandevboot.zip na pasta Downloads ($downloads)." -ForegroundColor Red; exit 1 }
Write-Host "Usando: $($zip.FullName)  ($($zip.LastWriteTime))"

$tmp = Join-Path $env:TEMP 'deandevboot_update'
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive -Path $zip.FullName -DestinationPath $tmp -Force

$src = Join-Path $tmp 'deandevboot'
if (-not (Test-Path (Join-Path $src 'server.js'))) { Write-Host 'O zip nao tem a pasta deandevboot com o server.js.' -ForegroundColor Red; exit 1 }

Get-ChildItem -Path $src -Force | Where-Object { $_.Name -notlike 'atualizar.*' } | Copy-Item -Destination $dest -Recurse -Force
Remove-Item $tmp -Recurse -Force
Write-Host 'Arquivos atualizados. O banco de dados e a sessao do WhatsApp foram mantidos.' -ForegroundColor Green
Write-Host 'Instalando/atualizando bibliotecas (npm install)...'
Push-Location $dest
npm install
Pop-Location
Write-Host 'Pronto! Agora ligue com:  node server.js' -ForegroundColor Green
