import crypto from 'node:crypto';

// Autentikasi server cabang (outlet) ke cloud: token acak per cabang yang dibuat Super Admin.
// Cloud hanya menyimpan hash SHA-256 token; token asli ditampilkan sekali saat dibuat lalu diisi di pengaturan server cabang
// (Outlet:SyncToken). Dipakai untuk WebSocket /ws/sync dan endpoint /api/sync/* (header X-Outlet-Token).
//
// Masa transisi: cabang yang BELUM diberi token tetap diterima tanpa token (perilaku lama), supaya server cabang yang
// sudah jalan tidak langsung putus. Begitu Super Admin membuat token, token wajib dan tanpa token ditolak 401.

export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

export const buatTokenSinkron = () => `sync_${crypto.randomBytes(24).toString('base64url')}`;

export const tokenDari = (req) => String(req?.headers?.['x-outlet-token'] || '').trim();

function samaAman(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function cariOutlet(repo, outletId, outletName) {
  const id = String(outletId || '').toLowerCase(), nama = String(outletName || '').toLowerCase();
  return repo.state.outlets.find((o) => (id && o.outletId.toLowerCase() === id) || (nama && o.name.toLowerCase() === nama)) || null;
}

/**
 * Periksa cabang yang memanggil. Hasil: { outlet, error }. error berisi jawaban HTTP bila ditolak.
 * Outlet yang tidak dikenal mengembalikan outlet = null tanpa error (pemanggil memutuskan).
 */
export function periksaCabang(repo, { outletId, outletName, token }) {
  const outlet = cariOutlet(repo, outletId, outletName);
  if (!outlet) return { outlet: null, error: null };
  if (outlet.status === 'Arsip') return { outlet, error: { status: 403, body: { message: 'Cabang ini sudah diarsipkan di pusat.' } } };
  if (outlet.syncTokenHash && !(token && samaAman(hashToken(token), outlet.syncTokenHash)))
    return { outlet, error: { status: 401, body: { message: 'Token sinkron cabang tidak valid. Minta token baru ke Super Admin pusat.' } } };
  return { outlet, error: null };
}
