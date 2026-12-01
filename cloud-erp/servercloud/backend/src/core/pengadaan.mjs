// Alur pengadaan barang dengan pemisahan tugas (tiap orang hanya memegang satu kunci):
//
//   1. Gudang (Manajer Inventory)  : membuat PR (permintaan pembelian): barang apa, berapa, alasannya. Tidak memilih supplier/harga.
//   2. Purchasing                   : memproses PR menjadi PO (pilih supplier & harga). PO berstatus "Menunggu Approval Keuangan".
//   3. Keuangan                     : menyetujui / menolak PO. Nilai PO di atas batas (pengaturan batasApprovalOwnerRp, default Rp10 juta)
//                                     wajib disetujui Owner juga. Pembuat PO tidak boleh menyetujui PO-nya sendiri.
//   4. Purchasing                   : mengirim PO yang sudah disetujui ke supplier.
//   5. Gudang                       : menerima barang (GRN): jumlah per baris (boleh bertahap), batch, kedaluwarsa, no. faktur.
//                                     Hanya untuk PO yang sudah disetujui; tidak boleh melebihi jumlah yang dipesan.
//   6. Keuangan                     : membayar hutang supplier. Hutang dicatat sebesar barang yang BENAR-BENAR diterima
//                                     (jumlah diterima × harga PO), bukan total PO.
//
// Super Admin sengaja TIDAK bisa menyetujui PO atau membayar: ia mengelola sistem, bukan uang.

export const STATUS_PO = {
  MENUNGGU_KEUANGAN: 'Menunggu Approval Keuangan',
  MENUNGGU_OWNER: 'Menunggu Approval Owner',
  DISETUJUI: 'Disetujui',
  DIKIRIM: 'Dikirim ke Supplier',
  SEBAGIAN: 'Diterima Sebagian',
  DITERIMA: 'Diterima Lengkap',
  DITOLAK: 'Ditolak'
};
export const STATUS_PR = { MENUNGGU: 'Menunggu Proses Purchasing', JADI_PO: 'Sudah Jadi PO', DITOLAK: 'Ditolak Purchasing' };
export const PPN = 0.11;

export const isOwnerUser = (u) => /owner|direktur/i.test(String(u?.role || ''));
export const isKeuanganUser = (u) => /keuangan|akunting/i.test(String(u?.role || ''));
export const batasApprovalOwner = (repo) => Number(repo.state.generalSettings?.batasApprovalOwnerRp ?? 10_000_000);
const namaUser = (u) => u?.name || u?.email || 'Sistem';
const tolak = (pesan, status = 403) => ({ status, body: { message: pesan, error: pesan } });

/** Nilai barang termasuk PPN bila PO memakai PPN. */
export const nilaiDenganPpn = (po, subtotal) => Math.round(subtotal * (po.includePpn === false ? 1 : 1 + PPN));

/** Buat PO berstatus menunggu approval Keuangan. lines: [{ code, name, qty, priceRp }]. */
export function buatPo(repo, { supplier, lines, target = 'Gudang Pusat', includePpn = true, user, prId = null }) {
  const bersih = (lines || []).map((l) => {
    const item = repo.state.inventoryItems.find((i) => i.code === l.code);
    return { code: l.code, name: item?.name || l.name || l.code, qty: Math.round(Number(l.qty || 0)), priceRp: Number(l.priceRp || 0), receivedQty: 0 };
  });
  if (!bersih.length || bersih.some((l) => !l.code || l.qty <= 0 || l.priceRp <= 0)) throw new Error('Isi barang, jumlah, dan harga satuan (lebih dari 0) untuk setiap baris PO.');
  const subtotal = bersih.reduce((s, l) => s + l.qty * l.priceRp, 0);
  const po = {
    poNumber: `PO-${repo.todayDate().slice(0, 4)}-${Date.now().toString().slice(-5)}`,
    orderDate: repo.todayDate(),
    supplierId: supplier.id,
    supplier: supplier.name,
    items: bersih.map((l) => `${l.name} (${l.qty})`).join(', '),
    includePpn: includePpn !== false,
    totalRp: 0,
    total: '',
    target,
    status: STATUS_PO.MENUNGGU_KEUANGAN,
    prId,
    createdBy: user?.email || null,
    createdByName: namaUser(user),
    approvals: [],
    lines: bersih
  };
  po.totalRp = nilaiDenganPpn(po, subtotal);
  po.total = repo.formatRp(po.totalRp);
  po.butuhOwner = po.totalRp > batasApprovalOwner(repo);
  repo.state.purchaseOrders.unshift(po);
  repo.pushNotification({
    severity: 'warn',
    title: `PO ${po.poNumber} menunggu approval Keuangan`,
    message: `${po.supplier} · ${repo.formatRp(po.totalRp)}${po.butuhOwner ? ' (perlu juga approval Owner)' : ''}`,
    targetRoute: '/keuangan/approval-po'
  });
  return po;
}

/** Keputusan approval PO (Keuangan, lalu Owner bila di atas batas). */
export function putuskanPo(repo, po, user, { keputusan, catatan }) {
  const setuju = keputusan === 'setuju';
  if (!setuju && keputusan !== 'tolak') return tolak('Keputusan harus "setuju" atau "tolak".', 400);
  if (!setuju && !String(catatan || '').trim()) return tolak('Tulis alasan penolakan.', 400);
  if (po.createdBy && po.createdBy === user?.email) return tolak('Pembuat PO tidak boleh menyetujui PO-nya sendiri.');
  let tahap;
  if (po.status === STATUS_PO.MENUNGGU_KEUANGAN) {
    if (!isKeuanganUser(user) && !isOwnerUser(user)) return tolak('Approval PO tahap pertama oleh Keuangan (atau Owner).');
    tahap = 'Keuangan';
  } else if (po.status === STATUS_PO.MENUNGGU_OWNER) {
    if (!isOwnerUser(user)) return tolak(`PO di atas ${repo.formatRp(batasApprovalOwner(repo))} wajib disetujui Owner.`);
    if ((po.approvals || []).some((a) => a.email === user.email)) return tolak('Approval kedua harus orang yang berbeda.');
    tahap = 'Owner';
  } else {
    return tolak(`PO berstatus "${po.status}" tidak sedang menunggu approval.`, 409);
  }
  po.approvals = [...(po.approvals || []), { tahap, email: user.email, oleh: namaUser(user), peran: user.role, keputusan, catatan: String(catatan || '').slice(0, 300), waktu: repo.nowIsoMinute() }];
  if (!setuju) po.status = STATUS_PO.DITOLAK;
  else if (tahap === 'Keuangan' && po.totalRp > batasApprovalOwner(repo) && !isOwnerUser(user)) po.status = STATUS_PO.MENUNGGU_OWNER;
  else po.status = STATUS_PO.DISETUJUI;
  if (po.status === STATUS_PO.MENUNGGU_OWNER)
    repo.pushNotification({ severity: 'warn', title: `PO ${po.poNumber} menunggu approval Owner`, message: `${po.supplier} · ${repo.formatRp(po.totalRp)}`, targetRoute: '/keuangan/approval-po' });
  if (po.prId) {
    const pr = repo.state.purchaseRequests.find((p) => p.id === po.prId);
    if (pr) pr.poStatus = po.status;
  }
  repo.appendAudit(user, 'Purchasing', setuju ? 'APPROVE_PO' : 'REJECT_PO', `${tahap}: PO ${po.poNumber} ${setuju ? 'disetujui' : 'ditolak'}${catatan ? ` (${catatan})` : ''}`);
  return null;
}

/** Penerimaan barang (GRN) oleh gudang. items: [{ code, qty, batchNo, expiredDate }]. */
export function terimaBarang(repo, po, user, { invoiceNo, dueDate, items }) {
  if (![STATUS_PO.DISETUJUI, STATUS_PO.DIKIRIM, STATUS_PO.SEBAGIAN].includes(po.status))
    return { galat: tolak(`PO berstatus "${po.status}": barang hanya bisa diterima untuk PO yang sudah disetujui.`, 409) };
  if (po.createdBy && po.createdBy === user?.email) return { galat: tolak('Pembuat PO tidak boleh menerima barangnya sendiri.') };
  const masuk = (items || []).filter((i) => Number(i.qty) > 0);
  if (!masuk.length) return { galat: tolak('Isi jumlah diterima minimal satu barang.', 400) };
  for (const it of masuk) {
    const l = po.lines.find((x) => x.code === it.code);
    if (!l) return { galat: tolak(`Barang ${it.code} tidak ada di PO ini.`, 400) };
    const sisa = l.qty - (l.receivedQty || 0);
    if (Number(it.qty) > sisa) return { galat: tolak(`${l.name}: diterima ${it.qty} melebihi sisa pesanan (${sisa}).`, 400) };
    if (!String(it.batchNo || '').trim()) return { galat: tolak(`Isi nomor batch ${l.name}.`, 400) };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(it.expiredDate || ''))) return { galat: tolak(`Isi tanggal kedaluwarsa ${l.name} (YYYY-MM-DD).`, 400) };
  }
  if (!String(invoiceNo || '').trim()) return { galat: tolak('Isi nomor faktur / surat jalan supplier.', 400) };

  const grnNo = `GRN-${Date.now().toString().slice(-6)}`;
  let subtotal = 0;
  const diterima = masuk.map((it) => {
    const l = po.lines.find((x) => x.code === it.code);
    const qty = Math.round(Number(it.qty));
    l.receivedQty = (l.receivedQty || 0) + qty;
    subtotal += qty * l.priceRp;
    repo.adjustBatchStock({ kfaCode: l.code, itemName: l.name, location: po.target || 'Gudang Pusat', batchNo: String(it.batchNo).trim(), expiredDate: it.expiredDate, deltaQty: qty, refType: 'GRN Pembelian', refNo: grnNo });
    return { code: l.code, name: l.name, qty, priceRp: l.priceRp, batchNo: String(it.batchNo).trim(), expiredDate: it.expiredDate };
  });
  const totalRp = nilaiDenganPpn(po, subtotal);
  po.status = po.lines.every((l) => (l.receivedQty || 0) >= l.qty) ? STATUS_PO.DITERIMA : STATUS_PO.SEBAGIAN;
  const grn = {
    grnNo, poNumber: po.poNumber, supplier: po.supplier, invoiceNo: String(invoiceNo).trim(), receivedDate: repo.todayDate(),
    dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(dueDate || '')) ? dueDate : repo.todayDate(),
    totalRp, items: diterima, status: 'Selesai', receivedBy: namaUser(user), receivedByEmail: user?.email || null
  };
  repo.state.goodsReceipts.unshift(grn);
  // Hutang = nilai barang yang diterima di GRN ini (pencocokan PO ↔ GRN ↔ faktur).
  repo.state.supplierPayables.unshift({
    id: `AP-${Date.now().toString().slice(-6)}`, invoiceNo: grn.invoiceNo, supplier: grn.supplier, grnNo, poNumber: po.poNumber,
    poTotalRp: po.totalRp, dueDate: grn.dueDate, totalRp, paidRp: 0, agingBucket: '0-30 Hari', status: 'Belum Lunas'
  });
  if (totalRp > 0)
    repo.postJournal({
      outlet: po.target || 'Gudang Pusat', source: 'Purchasing GRN', codePrefix: 'JRN-GRN',
      description: `Penerimaan Barang ${grnNo} (${po.supplier} · ${grn.invoiceNo})`,
      lines: [{ accountCode: '1301', debit: totalRp, credit: 0 }, { accountCode: '2101', debit: 0, credit: totalRp }]
    });
  repo.appendAudit(user, 'Inventory', 'CREATE_GRN', `Menerima barang ${grnNo} untuk ${po.poNumber} (${repo.formatRp(totalRp)})`);
  return { grn };
}

/** Rapikan data lama ke status baru (dipanggil sekali saat server menyala). */
export function migrasiPengadaan(state) {
  for (const po of state.purchaseOrders || []) {
    if (po.status === 'Menunggu Approval') po.status = STATUS_PO.MENUNGGU_KEUANGAN;
    else if (po.status === 'Dikirim') po.status = STATUS_PO.DIKIRIM;
    else if (po.status === 'Diterima (Selesai)') po.status = STATUS_PO.DITERIMA;
    po.approvals ??= [];
    for (const l of po.lines || []) l.receivedQty ??= po.status === STATUS_PO.DITERIMA ? l.qty : 0;
  }
  for (const pr of state.purchaseRequests || []) if (pr.status === 'Menunggu Approval') pr.status = STATUS_PR.MENUNGGU;
  state.generalSettings ??= {};
  state.generalSettings.batasApprovalOwnerRp ??= 10_000_000;
}
