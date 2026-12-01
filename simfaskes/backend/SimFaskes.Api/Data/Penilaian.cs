using System.Text.Json.Serialization;

namespace SimFaskes.Api.Data;

/// <summary>
/// Penilaian kepuasan pasien untuk satu kunjungan selesai (rawat jalan, IGD, rawat inap). Undangan (token unik) dibuat saat kunjungan
/// dibayar/pelunasan; 1 kunjungan = 1 penilaian; token hangus setelah diisi atau lewat 7 hari. Disinkron ke modul survei Marketing di ERP.
/// </summary>
public class PenilaianKunjungan
{
    public int Id { get; set; }
    public int FacilityId { get; set; }
    /// <summary>Token acak untuk link/QR (tidak bisa ditebak, bukan id).</summary>
    public string Token { get; set; } = "";
    /// <summary>RJ, IGD, RI.</summary>
    public string Konteks { get; set; } = "";
    public int RefId { get; set; }
    public int PasienId { get; set; }
    [JsonIgnore] public Pasien? Pasien { get; set; }
    /// <summary>Layanan untuk ditampilkan ke pasien & Marketing, mis. "Poli Umum · dr. Rania" / "Rawat inap · Ruang Melati".</summary>
    public string Layanan { get; set; } = "";
    public DateTime DibuatPada { get; set; } = DateTime.Now;
    public DateTime KedaluwarsaPada { get; set; }
    public DateTime? DiisiPada { get; set; }
    /// <summary>Rating 1–5 (bintang). Puas = 4–5.</summary>
    public int? Rating { get; set; }
    public int? NilaiPelayanan { get; set; }
    public int? NilaiKebersihan { get; set; }
    public int? NilaiWaktuTunggu { get; set; }
    public int? NilaiDokter { get; set; }
    public string? Komentar { get; set; }
    /// <summary>LINK (dari ponsel pasien) atau TABLET (diisi di tablet kasir).</summary>
    public string? Kanal { get; set; }
}
