# Menjalankan ERP Klinik Multi-Cabang untuk demo:
#   - Portal pusat SimFaskes (landing utama, halaman klinik dan apotek): http://localhost:4200
#     Data setiap cabang diambil dari server lokal cabang itu.
#   - Server lokal SimFaskes per outlet (petugas): Klinik Utama 5181, Klinik Pratama 5182, Apotek 5183,
#     masing-masing dengan database sendiri.
#   - Panel manajemen (owner, HR, keuangan, akunting, ...) di aplikasi SimFaskes: http://localhost:4200/dashboard/ringkasan-seluruh-outlet
#     Data dan aturannya dari sistem ERP repo ERPKLINIKV1 (server cloud, API port 5180).
#
# Pakai:  .\jalankan-erp.ps1                (build lalu jalankan semuanya)
#         .\jalankan-erp.ps1 -TanpaBuild    (langsung jalankan hasil build sebelumnya)
# Syarat: Laragon (MariaDB) sudah menyala; repo ERPKLINIKV1 ada di folder $ErpFolder.
#
# Token sinkron cabang (dibuat Super Admin di ERP: Manajemen Outlet > Daftar Outlet > Token sinkron / Ganti token)
# diisi di file token-sinkron.json (di folder ini, TIDAK ikut git). Cabang yang tokennya kosong jalan tanpa token.

param(
    [string]$ErpFolder = "",
    [switch]$TanpaBuild,
    [int]$PortPortal = 4200
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot
$run = Join-Path $root ".erp-run"
$api = Join-Path $run "api"
$web = Join-Path $root "frontend-angular\dist\frontend-angular\browser"

$mariadb = Get-ChildItem "C:\laragon\bin\mysql\mariadb-*\bin\mariadb.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $mariadb) { throw "MariaDB Laragon tidak ditemukan. Nyalakan Laragon dulu." }
& $mariadb.FullName -uroot -e "CREATE DATABASE IF NOT EXISTS erpklinik_cloud CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
if ($LASTEXITCODE -ne 0) { throw "MariaDB belum menyala. Nyalakan Laragon dulu." }

$dipakai = @($PortPortal, 5180, 5181, 5182, 5183) | Where-Object { Get-NetTCPConnection -LocalPort $_ -State Listen -ErrorAction SilentlyContinue }
if ($dipakai) {
    throw "Port $($dipakai -join ', ') sedang dipakai. Tutup dulu jendela server ERP sebelumnya, dan matikan web SimFaskes lama (npm run start) yang memakai port 4200."
}

# Repo gabungan ERPKLINIKV2: cloud ERP ada di folder ..\cloud-erp; selain itu repo terpisah C:\laragon\www\ERPKLINIKV1.
if (-not $ErpFolder) {
    $gabungan = Join-Path (Split-Path $PSScriptRoot -Parent) "cloud-erp"
    $ErpFolder = if (Test-Path (Join-Path $gabungan "servercloud\backend\sync-hub.mjs")) { $gabungan } else { "C:\laragon\www\ERPKLINIKV1" }
}
if (-not (Test-Path (Join-Path $ErpFolder "servercloud\backend\sync-hub.mjs"))) {
    throw "Repo ERP tidak ditemukan di $ErpFolder. Clone: git clone https://github.com/juraganjengkol99/ERPKLINIKV1.git $ErpFolder"
}

if (-not $TanpaBuild) {
    Write-Host "1/3 Build web SimFaskes..." -ForegroundColor Cyan
    Push-Location (Join-Path $root "frontend-angular")
    npx ng build --configuration development
    if ($LASTEXITCODE -ne 0) { Pop-Location; throw "Build web gagal." }
    Pop-Location

    Write-Host "2/3 Build API SimFaskes..." -ForegroundColor Cyan
    dotnet build (Join-Path $root "backend\SimFaskes.Api") -c Release -o $api --nologo -v q
    if ($LASTEXITCODE -ne 0) { throw "Build API gagal." }
    Copy-Item (Join-Path $root "backend\SimFaskes.Api\appsettings*.json") $api -Force

    Write-Host "3/3 Pasang paket cloud ERP (sekali saja)..." -ForegroundColor Cyan
    $cloudBe = Join-Path $ErpFolder "servercloud\backend"
    if (-not (Test-Path (Join-Path $cloudBe "node_modules\mysql2")) -or -not (Test-Path (Join-Path $cloudBe "node_modules\ws"))) {
        Push-Location $cloudBe
        if (-not (Test-Path "package.json")) { npm init -y | Out-Null }
        npm install mysql2 ws@8 --no-audit --no-fund
        Pop-Location
    }
}

function Jalankan($judul, $folder, $perintah) {
    $isi = "`$host.UI.RawUI.WindowTitle = '$judul'; Set-Location '$folder'; $perintah"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", $isi | Out-Null
}

Write-Host "Menyalakan server cloud ERP..." -ForegroundColor Green
Jalankan "Cloud ERP API :5180" (Join-Path $ErpFolder "servercloud\backend") "node sync-hub.mjs"

$outlet = @(
    @{ Judul = "Klinik Utama :5181"; Port = 5181; Db = "erp_klinikutama"; Kode = "KLINIK01"; Erp = "klinikutama"; Nama = "Klinik Utama" },
    @{ Judul = "Klinik Pratama :5182"; Port = 5182; Db = "erp_klinikpratama"; Kode = "KLINIK02"; Erp = "klinikpratama"; Nama = "Klinik Pratama" },
    @{ Judul = "Apotek :5183"; Port = 5183; Db = "erp_apotek"; Kode = "APOTEK01"; Erp = "apotek"; Nama = "Apotek" }
)
# Token sinkron per cabang dari file lokal (kunci = id outlet di ERP: klinikutama, klinikpratama, apotek).
$fileToken = Join-Path $root "token-sinkron.json"
$token = @{}
if (Test-Path $fileToken) {
    $isiToken = Get-Content $fileToken -Raw | ConvertFrom-Json
    foreach ($p in $isiToken.PSObject.Properties) { $token[$p.Name] = [string]$p.Value }
}
foreach ($o in $outlet) {
    Write-Host "Menyalakan server lokal $($o.Nama)..." -ForegroundColor Green
    $t = $token[$o.Erp]
    if ($t -and $t -notmatch '^[A-Za-z0-9_-]+$') { throw "Token $($o.Erp) di token-sinkron.json tidak valid (salin ulang dari ERP)." }
    if ($t) { Write-Host "  memakai token sinkron" -ForegroundColor DarkGray } else { Write-Host "  tanpa token sinkron (isi token-sinkron.json)" -ForegroundColor DarkYellow }
    $env_ = "`$env:ASPNETCORE_ENVIRONMENT='Development'; " +
        "`$env:ConnectionStrings__Default='Server=127.0.0.1;Port=3306;Database=$($o.Db);User=root;Password=;'; " +
        "`$env:Outlet__Kode='$($o.Kode)'; `$env:Outlet__ErpId='$($o.Erp)'; `$env:Outlet__ErpNama='$($o.Nama)'; " +
        "`$env:Outlet__CloudUrl='http://localhost:5180/api'; `$env:Outlet__PortalUrl='http://localhost:$PortPortal'; `$env:Outlet__WebRoot='$web'; " +
        "`$env:Outlet__SyncToken='$t'; "
    Jalankan $o.Judul $api ($env_ + "dotnet SimFaskes.Api.dll --urls http://localhost:$($o.Port)")
}

Write-Host "Menyalakan portal pusat (landing utama)..." -ForegroundColor Green
$portal = "`$env:ASPNETCORE_ENVIRONMENT='Development'; `$env:Outlet__Portal='true'; " +
    "`$env:Outlet__Tujuan__KLINIK01='http://localhost:5181'; `$env:Outlet__Tujuan__KLINIK02='http://localhost:5182'; " +
    "`$env:Outlet__Tujuan__APOTEK01='http://localhost:5183'; `$env:Outlet__CloudWeb='http://localhost:4280'; " +
    "`$env:Outlet__WebRoot='$web'; "
Jalankan "Portal pusat :$PortPortal" $api ($portal + "dotnet SimFaskes.Api.dll --urls http://localhost:$PortPortal")

Write-Host ""
Write-Host "Semua server dinyalakan di jendela masing-masing (tunggu sekitar 30 detik):" -ForegroundColor Yellow
Write-Host "  Landing utama (pasien) : http://localhost:$PortPortal"
Write-Host "  Petugas Klinik Utama   : http://localhost:5181/staff/login"
Write-Host "  Petugas Klinik Pratama : http://localhost:5182/staff/login"
Write-Host "  Petugas Apotek         : http://localhost:5183/staff/login"
Write-Host "  Owner / manajemen      : http://localhost:$PortPortal/dashboard/ringkasan-seluruh-outlet"
Write-Host "Untuk mematikan, tutup jendela-jendela tersebut."
