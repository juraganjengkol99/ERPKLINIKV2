// Buat akun manajemen pusat (Super Admin + manajer tiap divisi) di Data/cloud_state.json.
// Jalankan SAAT SERVER CLOUD MATI (server menyimpan state di memori dan akan menimpa file):
//   node tools/buat-akun-manajemen.mjs
// Akun yang emailnya sudah ada dilewati. Password awal acak ditulis ke Data/AKUN_MANAJEMEN_AWAL.txt (jangan di-commit);
// segera ganti password setelah login pertama, lalu hapus file itu.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashPassword } from '../src/core/security.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const fileState = path.join(dir, '..', 'Data', 'cloud_state.json');
const fileAkun = path.join(dir, '..', 'Data', 'AKUN_MANAJEMEN_AWAL.txt');

const AKUN = [
  { name: 'Super Admin Pusat', email: 'superadmin@klinik.id', role: 'Super Admin' },
  { name: 'Manajer HR & SDM', email: 'hr@klinik.id', role: 'Manajer HR & SDM' },
  { name: 'Manajer Keuangan & Akunting', email: 'akunting@klinik.id', role: 'Manajer Keuangan & Akunting' },
  { name: 'Manajer Purchasing & Logistik', email: 'purchasing@klinik.id', role: 'Manajer Purchasing & Logistik' },
  { name: 'Manajer Inventory & Gudang', email: 'inventory@klinik.id', role: 'Manajer Inventory & Gudang' },
  { name: 'Manajer GA & Umum', email: 'ga@klinik.id', role: 'Manajer GA & Umum' },
  { name: 'Manajer Marketing & CRM', email: 'marketing@klinik.id', role: 'Manajer Marketing & CRM' },
  { name: 'Manajer IT & Integrasi', email: 'it@klinik.id', role: 'Manajer IT & Integrasi' },
];

const portDipakai = (port) => new Promise((ok) => {
  const s = net.connect({ port, host: '127.0.0.1' }, () => { s.destroy(); ok(true); });
  s.on('error', () => ok(false));
});
if (await portDipakai(Number(process.env.PORT || 5180))) {
  console.error('Server cloud masih menyala di port 5180. Matikan dulu, lalu jalankan ulang skrip ini.');
  process.exit(1);
}

/** 12 karakter: huruf besar, kecil, angka; tanpa karakter yang mirip (O/0, I/l/1). */
function passwordAwal() {
  const k = ['ABCDEFGHJKMNPQRSTUVWXYZ', 'abcdefghjkmnpqrstuvwxyz', '23456789'];
  const isi = k.flatMap((x) => Array.from({ length: 4 }, () => x[crypto.randomInt(x.length)]));
  for (let i = isi.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [isi[i], isi[j]] = [isi[j], isi[i]]; }
  return isi.join('');
}

const state = JSON.parse(fs.readFileSync(fileState, 'utf8'));
fs.copyFileSync(fileState, fileState.replace(/\.json$/, `.sebelum-akun-manajemen-${Date.now()}.json`));
const semuaOutlet = state.outlets.filter((o) => o.status !== 'Arsip').map((o) => o.name);
const sekarang = new Date().toISOString().slice(0, 16).replace('T', ' ');
const dibuat = [];

for (const a of AKUN) {
  if (state.users.some((u) => String(u.email).toLowerCase() === a.email)) { console.log(`lewati ${a.email} (sudah ada)`); continue; }
  if (/super\s*admin/i.test(a.role) && state.users.some((u) => u.status !== 'Nonaktif' && /super\s*admin/i.test(u.role))) {
    console.log('lewati Super Admin (sudah ada satu; sistem hanya boleh punya satu)'); continue;
  }
  if (!state.rolePermissions.some((r) => r.role.toLowerCase() === a.role.toLowerCase()))
    console.warn(`PERINGATAN: role "${a.role}" belum terdaftar di Role & Permission; nyalakan server sekali agar role bawaan ditambahkan.`);
  const pw = passwordAwal();
  state.users.push({
    id: `USR-M${crypto.randomInt(1000, 9999)}`, employeeId: null, name: a.name, role: a.role,
    outlet: semuaOutlet[0] ?? 'Klinik Utama', allowedOutlets: semuaOutlet, status: 'Aktif', syncStatus: 'Tersinkron',
    email: a.email, passwordHash: hashPassword(pw), nik: '-', strSip: '-', strExpiry: '-', ihsId: '-', twoFaEnabled: false,
  });
  state.auditTrails ??= [];
  state.auditTrails.unshift({
    id: `AUD-${Date.now().toString().slice(-5)}-${crypto.randomInt(10, 99)}`, timestamp: new Date().toISOString().slice(0, 19).replace('T', ' '),
    actorEmail: 'skrip-buat-akun-manajemen', actorRole: 'System', module: 'HR', action: 'CREATE_USER',
    summary: `Membuat user ${a.name} (${a.role})`, diff: null,
  });
  dibuat.push({ ...a, pw });
}

fs.writeFileSync(fileState, JSON.stringify(state, null, 2));
if (dibuat.length) {
  const baris = dibuat.map((a) => `${a.role.padEnd(32)} ${a.email.padEnd(24)} ${a.pw}`);
  fs.appendFileSync(fileAkun, `# Akun manajemen dibuat ${sekarang}. Ganti password setelah login pertama, lalu hapus file ini.\n${baris.join('\n')}\n\n`);
}
console.log(`${dibuat.length} akun dibuat${dibuat.length ? `; password awal ada di ${fileAkun}` : ''}.`);
