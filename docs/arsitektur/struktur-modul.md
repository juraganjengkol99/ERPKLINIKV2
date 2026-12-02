# Struktur modul ERP Klinik

`simfaskes` adalah aplikasi operasional outlet. `cloud-erp` adalah ERP V1 pusat yang menjadi sumber master dan manajemen. Keduanya dipertahankan karena mempunyai peran berbeda.

## Backend outlet

`Modules/Shared` berisi kemampuan lintas domain: autentikasi, audit, pembayaran, invoice, dan stok. `Modules/Outlet` menangani identitas serta sinkronisasi cabang. `Modules/Klinik` menangani pendaftaran, antrean, pelayanan, IGD, rawat inap, rekam medis, rujukan, master data, laporan, dan penilaian. `Modules/Apotek` untuk operasi apotek. `Modules/Integrasi` untuk SatuSehat dan simulasi. Entity, context, migration, serta seed berada di `Infrastructure/Persistence`.

Controller, service, dan model baru harus ditempatkan pada modul pemiliknya. Jangan membuat folder teknis global baru kecuali fungsinya benar-benar lintas modul.

## Frontend outlet

`core` berisi singleton aplikasi seperti auth, API, dan konteks outlet. `shared` berisi komponen/pipa yang dipakai ulang. `features` berisi layar berdasarkan fitur. `erp` adalah integrasi panel ERP V1 dan tetap dipertahankan terpisah dari fitur operasional outlet.

Untuk perluasan klinik atau apotek, buat fitur baru di bawah `features` dan modul backend pasangannya; gunakan kontrak di `contracts` bila API dipakai kedua aplikasi.
