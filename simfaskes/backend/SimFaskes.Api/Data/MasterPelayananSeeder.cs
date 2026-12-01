using Microsoft.EntityFrameworkCore;

namespace SimFaskes.Api.Data;

// Master obat farmasi klinik dan pemeriksaan lab CONTOH untuk setiap klinik (Development).
// Isinya sama dengan data yang dulu tertulis di kode browser. Harga dan stok harus diganti data asli klien.
// Aman dijalankan berulang: data yang sudah ada tidak dibuat ulang.
public static class MasterPelayananSeeder
{
    private static readonly (string Nama, string Satuan, decimal Harga, int Stok, string Batch, string Kedaluwarsa)[] Obat =
    [
        ("Paracetamol 500 mg", "tablet", 1000, 420, "PCM2611", "2027-08"),
        ("Amoxicillin 500 mg", "kapsul", 2500, 180, "AMX2609", "2027-03"),
        ("Antasida Doen", "tablet", 800, 260, "ANT2607", "2027-01"),
        ("Ibuprofen 400 mg", "tablet", 1500, 35, "IBU2605", "2026-12"),
        ("Cetirizine 10 mg", "tablet", 1800, 150, "CTZ2610", "2027-06"),
        ("Vitamin B Kompleks", "tablet", 600, 500, "VBC2612", "2028-01"),
    ];

    private static readonly (string Nama, decimal Harga, string Rujukan)[] Lab =
    [
        ("Darah Lengkap", 85000, "Hb 12-16 g/dL"),
        ("Gula Darah Sewaktu", 30000, "< 140 mg/dL"),
        ("Kolesterol Total", 45000, "< 200 mg/dL"),
        ("Urin Lengkap", 50000, "Normal"),
        ("Rontgen Thorax", 150000, "Kesan normal"),
    ];

    // Tindakan medis rawat jalan CONTOH (kode ICD-9-CM untuk klaim). Harga contoh, ganti dengan tarif asli klinik.
    private static readonly (string Kode, string Nama, decimal Harga)[] Tindakan =
    [
        ("93.94", "Nebulizer", 60000),
        ("99.29", "Injeksi obat", 25000),
        ("86.59", "Jahit luka (hecting) sampai 5 jahitan", 100000),
        ("93.57", "Perawatan luka / ganti balut", 50000),
        ("89.52", "Rekam jantung (EKG)", 75000),
        ("38.93", "Pemasangan infus", 75000),
        ("96.52", "Irigasi telinga (serumen)", 60000),
        ("23.2", "Tambal gigi", 150000),
        ("23.09", "Cabut gigi", 125000),
        ("96.54", "Pembersihan karang gigi (scaling)", 200000),
    ];

    // Kamar rawat inap CONTOH, hanya Klinik Utama (satu-satunya cabang dengan rawat inap).
    // Tarif VIP disamakan dengan Master Tarif ERP (KMR-VIP-01); kelas lain contoh, ganti dengan tarif asli klinik.
    private static readonly (string Kode, string Nama, string Kelas, decimal Tarif, int Bed)[] KamarContoh =
    [
        ("VIP-01", "Ruang Melati (VIP)", "VIP", 850_000, 1),
        ("VIP-02", "Ruang Mawar (VIP)", "VIP", 850_000, 1),
        ("K1-01", "Ruang Anggrek (Kelas 1)", "Kelas 1", 500_000, 2),
        ("K2-01", "Ruang Dahlia (Kelas 2)", "Kelas 2", 350_000, 4),
        ("K3-01", "Ruang Kenanga (Kelas 3)", "Kelas 3", 200_000, 6),
    ];

    /// <summary>Kamar rawat inap contoh untuk Klinik Utama. Aman dijalankan berulang.</summary>
    public static async Task SeedKamarAsync(AppDbContext db)
    {
        if (!Outlet.OutletAktif.Seed(DemoSeeder.KodeKlinikUtama)) return;
        var id = await db.Facility.Where(f => f.Kode == DemoSeeder.KodeKlinikUtama).Select(f => (int?)f.Id).FirstOrDefaultAsync();
        if (id is null || await db.Kamar.AnyAsync(k => k.FacilityId == id)) return;
        foreach (var k in KamarContoh)
            db.Kamar.Add(new Kamar { FacilityId = id.Value, Kode = k.Kode, Nama = k.Nama, Kelas = k.Kelas, TarifPerHari = k.Tarif, JumlahBed = k.Bed });
        await db.SaveChangesAsync();
    }

    public static async Task SeedAsync(AppDbContext db)
    {
        // Setiap fasilitas yang punya poli dianggap klinik.
        var klinik = (await db.Poli.Select(p => new { p.FacilityId, p.Facility!.Kode }).Distinct().ToListAsync())
            .Where(x => Outlet.OutletAktif.Seed(x.Kode)).Select(x => x.FacilityId).OrderBy(id => id).ToList();
        foreach (var id in klinik)
        {
            // Data contoh hanya diisi bila tabel cabang masih kosong. Setelah itu datanya milik admin cabang (lab, tindakan)
            // atau pusat (obat, lewat sinkron), jadi nama yang diubah/dinonaktifkan tidak dibuat ulang saat server menyala.
            var adaObat = await db.ObatKlinik.AnyAsync(o => o.FacilityId == id)
                ? Obat.Select(o => o.Nama).ToHashSet()
                : [];
            foreach (var o in Obat.Where(o => !adaObat.Contains(o.Nama)))
                db.ObatKlinik.Add(new ObatKlinik { FacilityId = id, Nama = o.Nama, Satuan = o.Satuan, Harga = o.Harga, Stok = o.Stok, Batch = o.Batch, Kedaluwarsa = o.Kedaluwarsa });
            var adaTindakan = await db.TindakanMedis.AnyAsync(t => t.FacilityId == id) ? Tindakan.Select(t => t.Nama).ToHashSet() : [];
            foreach (var t in Tindakan.Where(t => !adaTindakan.Contains(t.Nama)))
                db.TindakanMedis.Add(new TindakanMedis { FacilityId = id, Kode = t.Kode, Nama = t.Nama, Harga = t.Harga });
            var adaLab = await db.PemeriksaanLab.AnyAsync(l => l.FacilityId == id) ? Lab.Select(l => l.Nama).ToHashSet() : [];
            foreach (var l in Lab.Where(l => !adaLab.Contains(l.Nama)))
                db.PemeriksaanLab.Add(new PemeriksaanLab { FacilityId = id, Nama = l.Nama, Harga = l.Harga, Rujukan = l.Rujukan });
            await db.SaveChangesAsync();
        }
    }
}
