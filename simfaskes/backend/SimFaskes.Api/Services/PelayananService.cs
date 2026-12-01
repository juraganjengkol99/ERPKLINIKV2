using System.Text.Json.Nodes;
using Microsoft.EntityFrameworkCore;
using SimFaskes.Api.Data;

namespace SimFaskes.Api.Services;

// Logika detail pelayanan, pembayaran kasir, dan penyerahan obat farmasi.
// Harga SELALU dihitung di server dari tarif poli dan master obat/lab, bukan dari angka yang dikirim browser.
public class PelayananService(AppDbContext db, KunjunganService kunjungan, TindakanService tindakanLayanan)
{
    public const string PenjaminBpjs = "BPJS Kesehatan";
    public const int BatasUkuranDetail = 64 * 1024;

    /// <summary>Kunci yang hanya boleh diisi server (lewat pembayaran dan penyerahan obat).</summary>
    public static readonly string[] KunciServer = ["dibayar", "metode", "total", "obatDiserahkan", "catatanKasir"];

    public async Task<JsonObject> BacaDetailAsync(int kunjunganId)
    {
        var data = await db.KunjunganDetail.AsNoTracking().Where(d => d.KunjunganId == kunjunganId).Select(d => d.Data).FirstOrDefaultAsync();
        return data is null ? new JsonObject() : JsonNode.Parse(data)?.AsObject() ?? new JsonObject();
    }

    /// <summary>Gabungkan perubahan ke detail tersimpan (per kunci paling atas).</summary>
    public async Task SimpanDetailAsync(int kunjunganId, JsonObject perubahan, string userId, bool dariServer = false)
    {
        var detail = await BacaDetailAsync(kunjunganId);
        foreach (var (kunci, nilai) in perubahan)
        {
            if (!dariServer && KunciServer.Contains(kunci)) continue;
            detail[kunci] = nilai?.DeepClone();
        }
        var json = detail.ToJsonString();
        if (json.Length > BatasUkuranDetail) throw new AturanException(400, "Detail pelayanan terlalu besar.");

        var baris = await db.KunjunganDetail.FirstOrDefaultAsync(d => d.KunjunganId == kunjunganId);
        if (baris is null) db.KunjunganDetail.Add(new KunjunganDetail { KunjunganId = kunjunganId, Data = json, OlehUserId = userId });
        else { baris.Data = json; baris.DiubahPada = DateTime.Now; baris.OlehUserId = userId; }

        // Alergi dari triase disalin ke data pasien, supaya ikut tampil di kunjungan berikutnya, IGD, rawat inap, dan farmasi.
        if ((perubahan["vital"] as JsonObject)?["alergi"] is JsonValue nilaiAlergi && nilaiAlergi.TryGetValue<string>(out var teksAlergi)
            && Pasien.RapikanAlergi(teksAlergi) is { } alergi)
        {
            var pasien = await db.Kunjungan.Where(k => k.Id == kunjunganId).Select(k => k.Pasien).FirstOrDefaultAsync();
            if (pasien is not null) { db.Pasien.Attach(pasien); pasien.Alergi = alergi; }
        }
        await db.SaveChangesAsync();
    }

    /// <summary>
    /// Baca resep (obatId, jumlah), order lab (id), dan tindakan (id, jumlah) dari detail.
    /// Racikan (obatId negatif) dipecah menjadi obat penyusunnya, karena stok dan harga dihitung per obat.
    /// </summary>
    private static (List<(int ObatId, int Jumlah)> Resep, List<int> Lab, List<(int Id, int Jumlah)> Tindakan) BacaPesanan(JsonObject detail)
    {
        static int Angka(JsonNode? n) => n is JsonValue v && v.TryGetValue<int>(out var i) ? i : 0;
        var resep = new List<(int ObatId, int Jumlah)>();
        foreach (var r in detail["resep"] as JsonArray ?? [])
        {
            if (r?["racikan"]?["komponen"] is JsonArray komponen)
                resep.AddRange(komponen.Select(c => (Angka(c?["obatId"]), Angka(c?["jumlah"]))));
            else resep.Add((Angka(r?["obatId"]), Angka(r?["jumlah"])));
        }
        // Obat yang sama di resep biasa dan racikan dijumlahkan.
        resep = resep.Where(r => r.ObatId > 0 && r.Jumlah > 0).GroupBy(r => r.ObatId).Select(g => (g.Key, g.Sum(x => x.Jumlah))).ToList();
        var lab = (detail["labOrders"] as JsonArray ?? [])
            .Select(l => Angka(l?["id"])).Where(id => id > 0).ToList();
        var tindakan = (detail["tindakan"] as JsonArray ?? [])
            .Select(t => (Id: Angka(t?["id"]), Jumlah: Math.Max(1, Angka(t?["jumlah"])))).Where(t => t.Id > 0).ToList();
        return (resep, lab, tindakan);
    }

    /// <summary>Catat pembayaran di kasir. Bila tidak ada resep, kunjungan langsung selesai.</summary>
    public async Task<Pembayaran> BayarAsync(int facilityId, int kunjunganId, string? metode, string userId, IEnumerable<string> roles)
    {
        var k = await db.Kunjungan.Include(x => x.Poli).Include(x => x.Dokter).AsNoTracking()
            .FirstOrDefaultAsync(x => x.Id == kunjunganId && x.FacilityId == facilityId)
            ?? throw new AturanException(404, "Kunjungan tidak ditemukan.");
        if (k.Status != StatusKunjungan.Billing) throw new AturanException(409, "Kunjungan ini belum atau sudah tidak di kasir.");
        if (await db.Pembayaran.AnyAsync(p => p.KunjunganId == kunjunganId)) throw new AturanException(409, "Kunjungan ini sudah dibayar.");

        var detail = await BacaDetailAsync(kunjunganId);
        var (resep, lab, tindakan) = BacaPesanan(detail);
        var bpjs = k.Penjamin == PenjaminBpjs;

        var obat = await db.ObatKlinik.Where(o => o.FacilityId == facilityId && resep.Select(r => r.ObatId).Contains(o.Id)).ToDictionaryAsync(o => o.Id);
        var labMaster = await db.PemeriksaanLab.Where(l => l.FacilityId == facilityId && lab.Contains(l.Id)).ToDictionaryAsync(l => l.Id);
        if (resep.Any(r => !obat.ContainsKey(r.ObatId))) throw new AturanException(400, "Ada obat di resep yang tidak terdaftar di farmasi klinik ini.");
        // Resep baru diteruskan ke farmasi setelah dibayar: stok tiap obat (yang belum kedaluwarsa) harus cukup. Bila kurang, kasir
        // mengganti dengan obat setara (zat aktif, kekuatan, bentuk sama) atau mengembalikan resep ke dokter. Bayar ulang setelah obat
        // diserahkan (koreksi kasir) tidak dicek lagi.
        if (!(detail["obatDiserahkan"] is JsonValue sudahDiserahkan && sudahDiserahkan.TryGetValue<bool>(out var diserahkan) && diserahkan))
            foreach (var (obatId, jumlahResep) in resep)
            {
                var tersedia = await StokBatchService.BolehDijualAsync(db, facilityId, obatId, null, obat[obatId].Stok);
                if (tersedia < jumlahResep)
                    throw new AturanException(409, $"Stok {obat[obatId].Nama} tidak cukup (tersedia {tersedia}, resep {jumlahResep}). " +
                        "Ganti dengan obat setara atau kembalikan resep ke dokter.");
            }
        if (lab.Any(id => !labMaster.ContainsKey(id))) throw new AturanException(400, "Ada pemeriksaan lab yang tidak terdaftar di klinik ini.");
        var tindakanMaster = await db.TindakanMedis.Where(t => t.FacilityId == facilityId && tindakan.Select(x => x.Id).Contains(t.Id)).ToDictionaryAsync(t => t.Id);
        if (tindakan.Any(t => !tindakanMaster.ContainsKey(t.Id))) throw new AturanException(400, "Ada tindakan yang tidak terdaftar di klinik ini.");

        var item = new List<PembayaranItem> { new() { Jenis = JenisTagihan.Konsultasi, Nama = $"Konsultasi {k.Poli!.Nama}", Harga = k.Poli.Tarif, Jumlah = 1 } };
        item.AddRange(tindakan.Select(t => new PembayaranItem { Jenis = JenisTagihan.Tindakan, Nama = tindakanMaster[t.Id].Nama, Harga = tindakanMaster[t.Id].Harga, Jumlah = t.Jumlah }));
        item.AddRange(lab.Select(id => new PembayaranItem { Jenis = JenisTagihan.Lab, Nama = labMaster[id].Nama, Harga = labMaster[id].Harga, Jumlah = 1 }));
        item.AddRange(resep.Select(r => new PembayaranItem { Jenis = JenisTagihan.Obat, Nama = obat[r.ObatId].Nama, Harga = obat[r.ObatId].Harga, Jumlah = r.Jumlah }));
        // Tindakan yang dicatat petugas langsung (mis. perawat ganti balut, kontrol pasca operasi) + BHP yang dipakai, tarif snapshot.
        var tindakanManual = await db.TindakanPasien.AsNoTracking().Include(t => t.Bhp)
            .Where(t => t.FacilityId == facilityId && t.Konteks == "RJ" && t.RefId == kunjunganId && t.Sumber == "MANUAL" && t.Status == StatusTindakan.Aktif).ToListAsync();
        foreach (var t in tindakanManual)
        {
            item.Add(new PembayaranItem { Jenis = JenisTagihan.Tindakan, Nama = t.NamaTindakan, Harga = t.Tarif, Jumlah = t.Jumlah });
            item.AddRange(t.Bhp.Select(b => new PembayaranItem { Jenis = JenisTagihan.Tindakan, Nama = $"BHP {b.Nama}", Harga = b.Harga, Jumlah = b.Jumlah }));
        }
        decimal Jumlah(string jenis) => item.Where(i => i.Jenis == jenis).Sum(i => i.Harga * i.Jumlah);

        var bayar = new Pembayaran
        {
            KunjunganId = kunjunganId, FacilityId = facilityId, Tanggal = k.Tanggal, Penjamin = k.Penjamin,
            Konsultasi = Jumlah(JenisTagihan.Konsultasi), Lab = Jumlah(JenisTagihan.Lab), Obat = Jumlah(JenisTagihan.Obat),
            Tindakan = Jumlah(JenisTagihan.Tindakan), Item = item, OlehUserId = userId,
        };
        // Promo obat dari pusat: otomatis untuk pasien umum/asuransi (bukan BPJS), dihitung dari master obat di server.
        var promo = bpjs ? new HasilPromo(0, null, null) : PromoService.Hitung(await PromoService.BerlakuAsync(db, facilityId, DateOnly.FromDateTime(DateTime.Now)),
            resep.Select(r => new BarisPromo(obat[r.ObatId].KodePusat, obat[r.ObatId].KategoriPusat, obat[r.ObatId].Harga, r.Jumlah)).ToList());
        bayar.Diskon = promo.Diskon;
        bayar.Promo = promo.Keterangan;
        bayar.TotalLayanan = bayar.Konsultasi + bayar.Tindakan + bayar.Lab + bayar.Obat - bayar.Diskon;
        // Multi-penjamin: BPJS / asuransi swasta menanggung tagihan (pasien Rp0) kecuali item yang dipindah kasir ke tagihan pribadi.
        var rincian = await TagihanLayanan.RawatJalanAsync(db, k, await BarisRawatJalanAsync(facilityId, kunjunganId));
        bayar.DibayarPasien = KategoriPenjamin.Menanggung(k.Penjamin) ? rincian.TotalPasien : bayar.TotalLayanan;
        bayar.DitanggungPenjamin = bayar.TotalLayanan - bayar.DibayarPasien;
        var metodeBayar = bayar.DibayarPasien == 0 ? k.Penjamin
            : metode?.Trim() is { Length: > 0 and <= 50 } m ? m : throw new AturanException(400, "Pilih metode pembayaran.");
        // Uang pasien hanya boleh diterima di dalam shift kasir yang terbuka (tagihan Rp0 untuk pasien tidak memakai laci kas).
        var shift = await ShiftKasirService.TerbukaAsync(db, facilityId, userId);
        if (bayar.DibayarPasien > 0 && shift is null) throw new AturanException(409, "Buka shift kasir dulu (modal awal) sebelum menerima pembayaran.");
        bayar.MetodeBayar = metodeBayar;
        bayar.ShiftId = bayar.DibayarPasien > 0 ? shift?.Id : null;

        await using var tx = await db.Database.BeginTransactionAsync();
        db.Pembayaran.Add(bayar);
        // Kunjungan selesai dibayar: undangan penilaian kepuasan (link + QR di slip, atau diisi di tablet kasir).
        await PenilaianService.UndangAsync(db, facilityId, "RJ", kunjunganId, k.PasienId, $"{k.Poli!.Nama}{(k.Dokter is null ? "" : " · " + k.Dokter.Nama)}");
        // Tindakan pilihan dokter dicatat sebagai tindakan pasien (jasa medis dokter pemeriksa) saat dibayar.
        await tindakanLayanan.CatatDariRawatJalanAsync(facilityId, k, tindakan.Select(t => (tindakanMaster[t.Id], t.Jumlah)), userId, "Kasir");
        if (promo.Promo is { } dipakai)
            Outlet.Kiriman.CatatData(db, Outlet.Kiriman.PemakaianPromo, $"Promo {dipakai.Kode} di {k.NomorAntrean}",
                new { promoId = dipakai.KodePusat, transaksi = k.NomorAntrean, diskon = promo.Diskon });
        // Uang yang diterima kasir dikirim ke cloud ERP (cloud membuat jurnal pendapatan otomatis).
        Outlet.Kiriman.Catat(db, Outlet.Kiriman.PembayaranRawatJalan,
            $"Pembayaran {k.NomorAntrean} {k.Poli!.Nama} ({metodeBayar})", bayar.DibayarPasien,
            new(k.Penjamin, k.Poli.Nama, k.Dokter?.Nama, Tanggal: k.Tanggal));
        await db.SaveChangesAsync();
        await SimpanDetailAsync(kunjunganId, new JsonObject { ["dibayar"] = true, ["metode"] = metodeBayar, ["total"] = bayar.DibayarPasien }, userId, true);
        // Tanpa resep, atau obat sudah diserahkan sebelumnya (bayar ulang setelah koreksi): kunjungan langsung selesai.
        var obatSudahDiserahkan = detail["obatDiserahkan"] is JsonValue sudah && sudah.TryGetValue<bool>(out var ya) && ya;
        if (resep.Count == 0 || obatSudahDiserahkan) await kunjungan.PindahStatusAsync(facilityId, kunjunganId, StatusKunjungan.Completed, roles, userId);
        await tx.CommitAsync();
        return bayar;
    }

    /// <summary>
    /// Baris tagihan rawat jalan dengan kunci item (untuk pengelompokan per penjamin & pemindahan ke tagihan pribadi): konsultasi, tindakan
    /// pilihan dokter, tindakan yang dicatat petugas + BHP, lab, obat. Harga dari master (sama dengan hitungan pembayaran).
    /// </summary>
    public async Task<List<BarisTagihan>> BarisRawatJalanAsync(int facilityId, int kunjunganId)
    {
        var k = await db.Kunjungan.Include(x => x.Poli).AsNoTracking().FirstOrDefaultAsync(x => x.Id == kunjunganId && x.FacilityId == facilityId)
            ?? throw new AturanException(404, "Kunjungan tidak ditemukan.");
        var (resep, lab, tindakan) = BacaPesanan(await BacaDetailAsync(kunjunganId));
        var obat = await db.ObatKlinik.AsNoTracking().Where(o => resep.Select(r => r.ObatId).Contains(o.Id)).ToDictionaryAsync(o => o.Id);
        var labM = await db.PemeriksaanLab.AsNoTracking().Where(l => lab.Contains(l.Id)).ToDictionaryAsync(l => l.Id);
        var tndM = await db.TindakanMedis.AsNoTracking().Where(t => tindakan.Select(x => x.Id).Contains(t.Id)).ToDictionaryAsync(t => t.Id);
        var baris = new List<BarisTagihan> { new(JenisTagihan.Konsultasi, $"Konsultasi {k.Poli?.Nama}", null, 1, k.Poli?.Tarif ?? 0, k.Poli?.Tarif ?? 0, Kunci: "KONSULTASI") };
        baris.AddRange(tindakan.Where(t => tndM.ContainsKey(t.Id)).Select(t => new BarisTagihan(JenisTagihan.Tindakan, tndM[t.Id].Nama, "dokter pemeriksa", t.Jumlah,
            tndM[t.Id].Harga, tndM[t.Id].Harga * t.Jumlah, Kunci: $"TND:{t.Id}")));
        foreach (var t in await db.TindakanPasien.AsNoTracking().Include(t => t.Bhp)
                     .Where(t => t.FacilityId == facilityId && t.Konteks == "RJ" && t.RefId == kunjunganId && t.Sumber == "MANUAL" && t.Status == StatusTindakan.Aktif).ToListAsync())
        {
            baris.Add(new BarisTagihan(JenisTagihan.Tindakan, t.NamaTindakan, null, t.Jumlah, t.Tarif, t.Tarif * t.Jumlah, t.Waktu, Kunci: $"TINDAKAN:{t.Id}"));
            baris.AddRange(t.Bhp.Select(b => new BarisTagihan(JenisTagihan.Tindakan, $"BHP {b.Nama}", null, b.Jumlah, b.Harga, b.Harga * b.Jumlah, t.Waktu, Kunci: $"TBHP:{b.Id}")));
        }
        baris.AddRange(lab.Where(labM.ContainsKey).Select(id => new BarisTagihan(JenisTagihan.Lab, labM[id].Nama, null, 1, labM[id].Harga, labM[id].Harga, Kunci: $"LAB:{id}")));
        baris.AddRange(resep.Where(r => obat.ContainsKey(r.ObatId)).Select(r => new BarisTagihan(JenisTagihan.Obat, obat[r.ObatId].Nama, null, r.Jumlah,
            obat[r.ObatId].Harga, obat[r.ObatId].Harga * r.Jumlah, Kunci: $"OBAT:{r.ObatId}")));
        return baris;
    }

    /// <summary>Pratinjau promo obat untuk tagihan kunjungan (layar kasir), sebelum dibayar.</summary>
    public async Task<HasilPromo> PratinjauPromoAsync(int facilityId, int kunjunganId)
    {
        var k = await db.Kunjungan.AsNoTracking().FirstOrDefaultAsync(x => x.Id == kunjunganId && x.FacilityId == facilityId)
            ?? throw new AturanException(404, "Kunjungan tidak ditemukan.");
        if (k.Penjamin == PenjaminBpjs) return new HasilPromo(0, null, null);
        var (resep, _, _) = BacaPesanan(await BacaDetailAsync(kunjunganId));
        var ids = resep.Select(r => r.ObatId).ToList();
        var obat = await db.ObatKlinik.AsNoTracking().Where(o => o.FacilityId == facilityId && ids.Contains(o.Id)).ToDictionaryAsync(o => o.Id);
        return PromoService.Hitung(await PromoService.BerlakuAsync(db, facilityId, DateOnly.FromDateTime(DateTime.Now)),
            resep.Where(r => obat.ContainsKey(r.ObatId)).Select(r => new BarisPromo(obat[r.ObatId].KodePusat, obat[r.ObatId].KategoriPusat, obat[r.ObatId].Harga, r.Jumlah)).ToList());
    }

    /// <summary>Farmasi menyerahkan obat: stok dikurangi di server, lalu kunjungan selesai.</summary>
    public async Task SerahkanObatAsync(int facilityId, int kunjunganId, string userId, IEnumerable<string> roles)
    {
        var k = await db.Kunjungan.AsNoTracking().FirstOrDefaultAsync(x => x.Id == kunjunganId && x.FacilityId == facilityId)
            ?? throw new AturanException(404, "Kunjungan tidak ditemukan.");
        if (k.Status != StatusKunjungan.Billing) throw new AturanException(409, "Kunjungan ini tidak sedang menunggu obat.");
        if (!await db.Pembayaran.AnyAsync(p => p.KunjunganId == kunjunganId)) throw new AturanException(409, "Tagihan belum dibayar di kasir.");
        var detail = await BacaDetailAsync(kunjunganId);
        if (detail["obatDiserahkan"]?.GetValue<bool>() == true) throw new AturanException(409, "Obat sudah diserahkan.");
        var (resep, _, _) = BacaPesanan(detail);

        await using var tx = await db.Database.BeginTransactionAsync();
        foreach (var (obatId, jumlah) in resep)
        {
            // Obat dari batch yang sudah kedaluwarsa tidak boleh diserahkan ke pasien.
            var stokObat = await db.ObatKlinik.Where(o => o.Id == obatId && o.FacilityId == facilityId).Select(o => new { o.Nama, o.Stok }).FirstOrDefaultAsync();
            if (stokObat is not null && await StokBatchService.BolehDijualAsync(db, facilityId, obatId, null, stokObat.Stok) < jumlah)
                throw new AturanException(409, $"Stok {stokObat.Nama} yang belum kedaluwarsa tidak cukup. Pisahkan batch kedaluwarsa (retur ke pusat) dan minta stok baru.");
            // Syarat stok cukup dicek di database dalam satu perintah, aman walau dua petugas menekan bersamaan.
            var berubah = await db.ObatKlinik.Where(o => o.Id == obatId && o.FacilityId == facilityId && o.Stok >= jumlah)
                .ExecuteUpdateAsync(s => s.SetProperty(o => o.Stok, o => o.Stok - jumlah));
            if (berubah == 0)
            {
                var nama = await db.ObatKlinik.Where(o => o.Id == obatId).Select(o => o.Nama).FirstOrDefaultAsync() ?? "obat";
                throw new AturanException(409, $"Stok {nama} tidak cukup.");
            }
            // Riwayat mutasi stok (kartu stok): obat keluar karena resep.
            var sisa = await db.ObatKlinik.Where(o => o.Id == obatId).Select(o => o.Stok).FirstAsync();
            var batch = await StokBatchService.KurangiAsync(db, facilityId, obatId, null, jumlah, lewatiKedaluwarsa: true);
            db.MutasiStok.Add(new MutasiStok
            {
                FacilityId = facilityId, ObatKlinikId = obatId, Jenis = JenisMutasi.KeluarResep, Jumlah = -jumlah, StokSesudah = sisa, NoBatch = batch,
                Keterangan = $"Resep {k.NomorAntrean}", OlehUserId = userId,
            });
        }
        await db.SaveChangesAsync();
        await SimpanDetailAsync(kunjunganId, new JsonObject { ["obatDiserahkan"] = true }, userId, true);
        await kunjungan.PindahStatusAsync(facilityId, kunjunganId, StatusKunjungan.Completed, roles, userId);
        await tx.CommitAsync();
    }
}
