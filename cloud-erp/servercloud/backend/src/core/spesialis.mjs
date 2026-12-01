// Spesialis dokter yang dipakai jaringan klinik: hanya tiga, sesuai poli yang ada (Umum, Gigi, KIA).
// Disimpan di data pegawai HR (kolom specialty) dan dikirim ke cabang sebagai spesialisasi master dokter.
export const SPESIALIS = ['Umum', 'Gigi', 'KIA'];

/** Pegawai ini dokter (jabatan berisi "dokter"/"dr"/"drg", atau nama bergelar dr./drg.). */
export const pegawaiDokter = (e) => /dokter|\bdrg?\b/i.test(String(e?.position || '')) || /^drg?\.?\s/i.test(String(e?.name || ''));

/** Petakan teks bebas lama (jabatan/profesi/gelar) ke salah satu dari tiga spesialis. Yang tidak cocok → Umum. */
export function normalSpesialis(teks) {
  const s = String(teks || '');
  const persis = SPESIALIS.find((x) => x.toLowerCase() === s.trim().toLowerCase());
  if (persis) return persis;
  if (/gigi|\bdrg\b/i.test(s)) return 'Gigi';
  if (/\bkia\b|anak|kandungan|obgyn|obgin|sp\.?\s?og|sp\.?\s?a\b|bidan|ibu\s*(dan|&)\s*anak/i.test(s)) return 'KIA';
  return 'Umum';
}
