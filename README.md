# ERPKLINIK V2

Gabungan dua bagian sistem klinik multi-cabang:

| Folder | Isi |
|---|---|
| `simfaskes/` | Server lokal tiap cabang (.NET + MariaDB): klinik (pendaftaran, pemeriksaan, IGD, rawat inap, kasir, farmasi, lab) dan apotek; landing pasien; UI manajemen ERP (Angular). |
| `cloud-erp/` | Server cloud ERP pusat (Node.js): master data, HR & payroll, keuangan, inventory & purchasing, marketing, sinkronisasi realtime dengan cabang. |

## Menjalankan (Windows + Laragon)

1. Salin `simfaskes/backend/SimFaskes.Api/appsettings.Development.example.json` menjadi `appsettings.Development.json` lalu isi kunci JWT & password akun uji.
2. (Opsional) isi `simfaskes/token-sinkron.json` dengan token sinkron tiap cabang dari ERP (menu Outlet → Token sinkron).
3. Dari folder `simfaskes/`: `.\jalankan-erp.ps1` — otomatis memakai `../cloud-erp` sebagai server cloud.

Data cloud (`cloud-erp/servercloud/backend/Data/cloud_state.json`) tidak disertakan; dibuat dari data contoh saat server cloud pertama kali menyala.
