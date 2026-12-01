// Jasa medis (fee) tindakan dari server cabang → payroll pusat.
// Alur yang disepakati: fee langsung masuk kolom jasa medis payroll periode bulan tindakan (tanpa verifikasi terpisah);
// laporan payroll dilihat Keuangan, HR menerbitkan slip gaji. Koreksi (tindakan dibatalkan di cabang) mengurangi fee.
// Bila payroll periode itu sudah difinalisasi, nilai (atau koreksinya) masuk payroll periode berjalan yang belum difinalisasi.

const FINAL = 'Dibayar / Diposting';
const kunciNama = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Periode bulan menurut jam lokal server (WIB), sama dengan cabang. toISOString() memakai UTC: lewat tengah malam tanggal 1 masih bulan lalu.
const periodeSekarang = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const periodeBerikut = (p) => {
  const [y, m] = p.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

/** Baris payroll staf di periode itu (dibuat bila belum ada). Periode yang sudah final dilewati ke periode berikutnya yang masih terbuka. */
function barisPayroll(repo, entry, periode) {
  repo.state.payrolls ??= [];
  let p = periode;
  // Periode lama yang sudah final tidak diubah: pindah ke periode berjalan (atau sesudahnya) yang belum final.
  for (let i = 0; i < 24; i++) {
    const row = repo.state.payrolls.find((r) => r.period === p && r.outlet === entry.outlet && kunciNama(r.staffName) === kunciNama(entry.staffName));
    if (row && row.status !== FINAL) return row;
    if (!row) {
      const urut = repo.state.payrolls.filter((r) => r.period === p).length + 1;
      const baru = {
        id: `PAY-${p.replace('-', '')}-${String(urut).padStart(2, '0')}-${Date.now().toString(36).slice(-3)}`, period: p, staffName: entry.staffName,
        staffEmail: entry.staffEmail || null, role: entry.role, outlet: entry.outlet, baseSalary: 0, medicalFee: 0, allowance: 0, taxPph21: 0, netPay: 0,
        status: 'Menunggu Finalisasi'
      };
      repo.state.payrolls.push(baru);
      return baru;
    }
    p = p < periodeSekarang() ? periodeSekarang() : periodeBerikut(p);
  }
  return null;
}

function tambahKePayroll(repo, entry, nilai, periode) {
  const row = barisPayroll(repo, entry, periode);
  if (!row) return null;
  row.medicalFee = Number(row.medicalFee || 0) + nilai;
  row.netPay = Number(row.baseSalary || 0) + Number(row.medicalFee) + Number(row.allowance || 0) - Number(row.taxPph21 || 0);
  return row.period;
}

/**
 * Terapkan kiriman "Jasa Medis" / "Jasa Medis Batal" dari cabang. data = { ref, status, period, performedAt, procedure, code, context,
 * episode, rule, reason, staff: [{ name, email, role, amountRp }] }. Idempoten per (outlet, ref).
 */
export function terapkanJasaMedis(repo, outlet, data, batal) {
  repo.state.medicalFeeEntries ??= [];
  if (!data?.ref) return { ok: false, alasan: 'ref kosong' };
  const milik = repo.state.medicalFeeEntries.filter((e) => e.outletId === outlet.outletId && e.ref === data.ref);
  if (!batal) {
    if (milik.length > 0) return { ok: true, ulang: true };
    const periode = /^\d{4}-\d{2}$/.test(String(data.period || '')) ? data.period : periodeSekarang();
    for (const s of Array.isArray(data.staff) ? data.staff : []) {
      const nilai = Math.round(Number(s.amountRp || 0));
      if (!s.name || nilai <= 0) continue;
      const entry = {
        id: `JM-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, ref: data.ref, outletId: outlet.outletId, outlet: outlet.name,
        period: periode, performedAt: data.performedAt || null, procedure: data.procedure || '-', code: data.code || null, context: data.context || '-',
        episode: data.episode || '-', rule: data.rule || null, staffName: String(s.name), staffEmail: s.email || null, role: s.role || '-', amountRp: nilai,
        status: 'Aktif', receivedAt: repo.nowIsoMinute(), payrollPeriod: null, cancelledAt: null, cancelReason: null, correctionPeriod: null
      };
      entry.payrollPeriod = tambahKePayroll(repo, entry, nilai, periode);
      repo.state.medicalFeeEntries.unshift(entry);
    }
    return { ok: true };
  }
  const aktif = milik.filter((e) => e.status === 'Aktif');
  for (const e of aktif) {
    e.status = 'Batal';
    e.cancelledAt = repo.nowIsoMinute();
    e.cancelReason = data.reason || null;
    // Dikurangi dari payroll tempat fee itu masuk; bila sudah final, koreksi negatif masuk periode berjalan.
    e.correctionPeriod = tambahKePayroll(repo, e, -e.amountRp, e.payrollPeriod || e.period);
  }
  return { ok: true, dibatalkan: aktif.length };
}

/** Rekap jasa medis satu periode (bulan tindakan) per petugas, untuk HR & Keuangan. */
export function rekapJasaMedis(repo, periode, outletId) {
  const p = /^\d{4}-\d{2}$/.test(String(periode || '')) ? periode : periodeSekarang();
  const entries = (repo.state.medicalFeeEntries || []).filter((e) => e.period === p && (!outletId || e.outletId === outletId));
  const per = new Map();
  for (const e of entries) {
    const k = `${e.outletId}|${kunciNama(e.staffName)}`;
    const r = per.get(k) || { staffName: e.staffName, staffEmail: e.staffEmail, role: e.role, outlet: e.outlet, count: 0, totalRp: 0, cancelledRp: 0 };
    if (e.status === 'Aktif') { r.count += 1; r.totalRp += e.amountRp; } else r.cancelledRp += e.amountRp;
    per.set(k, r);
  }
  const perStaff = [...per.values()].sort((a, b) => b.totalRp - a.totalRp);
  return { period: p, totalRp: perStaff.reduce((s, r) => s + r.totalRp, 0), perStaff, entries };
}
