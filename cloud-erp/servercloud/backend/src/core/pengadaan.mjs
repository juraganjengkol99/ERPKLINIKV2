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
  // Draft: disimpan dari editor dokumen PO, belum diajukan (tidak masuk approval/penerimaan). "Ajukan Approval" → alur lama.
  DRAFT: 'Draft',
  MENUNGGU_KEUANGAN: 'Menunggu Approval Keuangan',
  MENUNGGU_OWNER: 'Menunggu Approval Owner',
  DISETUJUI: 'Disetujui',
  DIKIRIM: 'Dikirim ke Supplier',
  SEBAGIAN: 'Diterima Sebagian',
  DITERIMA: 'Diterima Lengkap',
  DITOLAK: 'Ditolak'
};
export const STATUS_PR = { MENUNGGU: 'Menunggu Proses Purchasing', JADI_PO: 'Sudah Jadi PO', DITOLAK: 'Ditolak Purchasing' };
/** Tarif PPN (%) dari Pengaturan Sistem → Profil Grup (generalSettings.ppnPersen). PO menyimpan tarifnya saat dibuat. */
export const tarifPpnPersen = (repo) => {
  const t = Number(repo.state.generalSettings?.ppnPersen);
  return Number.isFinite(t) && t >= 0 && t <= 100 ? t : 0;
};

export const isOwnerUser = (u) => /owner|direktur/i.test(String(u?.role || ''));
export const isKeuanganUser = (u) => /keuangan|akunting/i.test(String(u?.role || ''));
export const batasApprovalOwner = (repo) => Number(repo.state.generalSettings?.batasApprovalOwnerRp ?? 10_000_000);
const namaUser = (u) => u?.name || u?.email || 'Sistem';
const tolak = (pesan, status = 403) => ({ status, body: { message: pesan, error: pesan } });

/** Nilai barang termasuk PPN sesuai tarif yang tersimpan di PO (0 bila PO tanpa PPN). */
export const nilaiDenganPpn = (po, subtotal) => Math.round(subtotal * (1 + Number(po.ppnPersen || 0) / 100));

/**
 * Hutang untuk barang yang diterima: bagian dari total PO sebanding nilai barangnya
 * (diskon, PPN, dan ongkos kirim PO ikut terbagi). PO tanpa diskon/ongkir = nilai barang + PPN seperti sebelumnya.
 */
export function nilaiDiterima(po, subtotalDiterima) {
  const semua = (po.lines || []).reduce((s, l) => s + Number(l.qty || 0) * Number(l.priceRp || 0), 0);
  if (!(semua > 0) || !(Number(po.totalRp) > 0)) return nilaiDenganPpn(po, subtotalDiterima);
  return Math.round(Number(po.totalRp) * (subtotalDiterima / semua));
}

/** Hitung total PO: DPP = subtotal − diskon; PPN = DPP × tarif; total = DPP + PPN + ongkos kirim. */
export function hitungPo({ lines, discountRp = 0, ppnPersen = 0, shippingCostRp = 0 }) {
  const subtotalRp = (lines || []).reduce((s, l) => s + Math.round(Number(l.qty || 0)) * Number(l.priceRp || 0), 0);
  const dpp = subtotalRp - Number(discountRp || 0);
  const ppnRp = Math.round(dpp * Number(ppnPersen || 0) / 100);
  return { subtotalRp, ppnRp, totalRp: dpp + ppnRp + Number(shippingCostRp || 0) };
}

/**
 * Isian editor dokumen PO → data PO yang tervalidasi. Melempar Error berisi pesan untuk pengguna.
 * body: { supplierId, target, orderDate, prId, shippingMethod, paymentTerms, ppnPersen, discountRp, shippingCostRp, lines: [{ code, qty, priceRp }] }
 */
export function isianPo(repo, body, poLama = null) {
  const sup = repo.state.suppliers.find((s) => s.id === body.supplierId);
  if (!sup) throw new Error('Pilih supplier / PBF.');
  const target = String(body.target || '').trim();
  const tujuanSah = ['Gudang Pusat', ...(repo.state.outlets || []).filter((o) => o.status !== 'Diarsipkan').map((o) => o.name)];
  if (!target || !tujuanSah.includes(target)) throw new Error('Pilih tujuan pengiriman (Gudang Pusat atau cabang).');
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new Error('Isi minimal satu item.');
  if (body.lines.length > 100) throw new Error('Maksimal 100 item per PO.');
  const dipakai = new Set();
  const lines = body.lines.map((l, i) => {
    const code = String(l?.code || '').trim();
    const item = repo.state.inventoryItems.find((x) => x.code === code);
    if (!item) throw new Error(`Baris ${i + 1}: pilih obat/alkes dari master obat.`);
    if (dipakai.has(code)) throw new Error(`${item.name} dobel di PO ini. Gabungkan jumlahnya di satu baris.`);
    dipakai.add(code);
    const qty = Number(l.qty), priceRp = Number(l.priceRp);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`${item.name}: jumlah harus bilangan bulat lebih dari 0.`);
    if (!Number.isFinite(priceRp) || priceRp <= 0) throw new Error(`${item.name}: harga satuan harus lebih dari 0.`);
    const lama = poLama?.lines?.find((x) => x.code === code);
    return { code, name: item.name, qty, priceRp: Math.round(priceRp * 100) / 100, receivedQty: lama?.receivedQty || 0 };
  });
  const ppnPersen = body.ppnPersen === undefined || body.ppnPersen === null || body.ppnPersen === '' ? tarifPpnPersen(repo) : Number(body.ppnPersen);
  if (!Number.isFinite(ppnPersen) || ppnPersen < 0 || ppnPersen > 100) throw new Error('Tarif PPN harus 0 sampai 100 (%).');
  const discountRp = Math.round(Number(body.discountRp || 0));
  const shippingCostRp = Math.round(Number(body.shippingCostRp || 0));
  if (!Number.isFinite(discountRp) || discountRp < 0) throw new Error('Diskon tidak boleh negatif.');
  if (!Number.isFinite(shippingCostRp) || shippingCostRp < 0) throw new Error('Ongkos kirim tidak boleh negatif.');
  const { subtotalRp, totalRp } = hitungPo({ lines, discountRp, ppnPersen, shippingCostRp });
  if (discountRp > subtotalRp) throw new Error('Diskon tidak boleh melebihi subtotal.');
  const orderDate = /^\d{4}-\d{2}-\d{2}$/.test(String(body.orderDate || '')) ? body.orderDate : repo.todayDate();
  let prId = String(body.prId || '').trim() || null;
  if (prId) {
    const pr = repo.state.purchaseRequests.find((p) => p.id === prId);
    if (!pr) throw new Error(`PR ${prId} tidak ditemukan.`);
    const milikPoIni = poLama && pr.poNumber === poLama.poNumber;
    if (pr.status !== STATUS_PR.MENUNGGU && !milikPoIni) throw new Error(`PR ${prId} sudah "${pr.status}".`);
  }
  return {
    sup, target, lines, orderDate, prId, ppnPersen, discountRp, shippingCostRp, totalRp,
    shippingMethod: String(body.shippingMethod || '').trim().slice(0, 100) || null,
    paymentTerms: String(body.paymentTerms || '').trim().slice(0, 50) || sup.paymentTerms || null,
  };
}

/** Terapkan isian tervalidasi ke objek PO (baru atau draft). */
export function terapkanIsianPo(repo, po, isi) {
  Object.assign(po, {
    orderDate: isi.orderDate, supplierId: isi.sup.id, supplier: isi.sup.name, target: isi.target, prId: isi.prId,
    shippingMethod: isi.shippingMethod, paymentTerms: isi.paymentTerms, ppnPersen: isi.ppnPersen, includePpn: isi.ppnPersen > 0,
    discountRp: isi.discountRp, shippingCostRp: isi.shippingCostRp, lines: isi.lines,
    items: isi.lines.map((l) => `${l.name} (${l.qty})`).join(', '), totalRp: isi.totalRp, total: repo.formatRp(isi.totalRp),
  });
  po.butuhOwner = po.totalRp > batasApprovalOwner(repo);
  return po;
}

/** PO baru dari editor dokumen: status Draft (Simpan Draft). */
export function buatPoDraft(repo, isi, user) {
  const po = terapkanIsianPo(repo, {
    poNumber: `PO-${repo.todayDate().slice(0, 4)}-${Date.now().toString().slice(-5)}`,
    status: STATUS_PO.DRAFT, createdBy: user?.email || null, createdByName: namaUser(user), approvals: [],
  }, isi);
  repo.state.purchaseOrders.unshift(po);
  return po;
}

/** Ajukan approval: Draft → Menunggu Approval Keuangan (alur status lama); PR asal ditandai sudah jadi PO. */
export function ajukanPo(repo, po) {
  po.status = STATUS_PO.MENUNGGU_KEUANGAN;
  po.diajukanPada = repo.nowIsoMinute();
  if (po.prId) {
    const pr = repo.state.purchaseRequests.find((p) => p.id === po.prId);
    if (pr) { pr.status = STATUS_PR.JADI_PO; pr.poNumber = po.poNumber; pr.poStatus = po.status; }
  }
  repo.pushNotification({
    severity: 'warn',
    title: `PO ${po.poNumber} menunggu approval Keuangan`,
    message: `${po.supplier} · ${repo.formatRp(po.totalRp)}${po.butuhOwner ? ' (perlu juga approval Owner)' : ''}`,
    targetRoute: '/keuangan/approval-po'
  });
}

/** Harga beli default per item: harga PO terakhir yang sudah diajukan, kalau tidak ada harga HNA master. */
export function hargaBeliDefault(repo, code) {
  for (const po of repo.state.purchaseOrders) {
    if (po.status === STATUS_PO.DRAFT || po.status === STATUS_PO.DITOLAK) continue;
    const l = (po.lines || []).find((x) => x.code === code);
    if (l && Number(l.priceRp) > 0) return { hargaRp: Number(l.priceRp), sumber: `PO terakhir ${po.poNumber}` };
  }
  const item = repo.state.inventoryItems.find((i) => i.code === code);
  const hna = Number(item?.hnaPrice) || Number(String(item?.price || '').replace(/[^0-9]/g, '')) || 0;
  return { hargaRp: hna, sumber: hna ? 'Harga master' : 'Belum ada harga' };
}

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
    ppnPersen: includePpn !== false ? tarifPpnPersen(repo) : 0,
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
  const totalRp = nilaiDiterima(po, subtotal);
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
    // Tarif PPN per PO (dulu tertanam 11% di kode): PO lama diturunkan dari total yang tersimpan, supaya nilainya tidak berubah.
    if (po.ppnPersen === undefined) {
      const sub = (po.lines || []).reduce((s, l) => s + Number(l.qty || 0) * Number(l.priceRp || 0), 0);
      po.ppnPersen = po.includePpn === false || sub <= 0 ? 0 : Math.max(0, Math.round((Number(po.totalRp || 0) / sub - 1) * 10000) / 100);
    }
    for (const l of po.lines || []) l.receivedQty ??= po.status === STATUS_PO.DITERIMA ? l.qty : 0;
  }
  for (const pr of state.purchaseRequests || []) if (pr.status === 'Menunggu Approval') pr.status = STATUS_PR.MENUNGGU;
  state.generalSettings ??= {};
  state.generalSettings.batasApprovalOwnerRp ??= 10_000_000;
  state.generalSettings.ppnPersen ??= 11; // nilai awal sama dengan tarif yang dulu tertanam; bisa diubah di Pengaturan Sistem
}

const STATUS_SUDAH_DISETUJUI = [STATUS_PO.DISETUJUI, STATUS_PO.DIKIRIM, STATUS_PO.SEBAGIAN, STATUS_PO.DITERIMA];

/**
 * Data dokumen cetak/PDF Purchase Order, dirakit dari PO yang ada (tidak mengubah PO).
 * draft = true bila PO belum disetujui (watermark DRAFT). Total = total yang tersimpan di PO.
 */
export function dokumenPo(repo, po) {
  const g = repo.state.generalSettings || {};
  const sup = repo.state.suppliers.find((s) => s.id === po.supplierId) || repo.state.suppliers.find((s) => s.name === po.supplier) || { name: po.supplier };
  const outlet = (repo.state.outlets || []).find((o) => o.name === po.target);
  const isi = (v) => (v === undefined || v === null || String(v).trim() === '' || v === '-' ? null : String(v).trim());
  const subtotal = (po.lines || []).reduce((s, l) => s + Number(l.qty || 0) * Number(l.priceRp || 0), 0);
  const diskonRp = Number(po.discountRp || 0);
  const ongkirRp = Number(po.shippingCostRp || 0);
  const ppnPersen = Number(po.ppnPersen || 0);
  const totalRp = Number(po.totalRp || 0);
  const setuju = [...(po.approvals || [])].reverse().find((a) => a.keputusan === 'setuju');
  return {
    perusahaan: { nama: isi(g.groupName) || 'Perusahaan', alamat: isi(g.hqAddress), telepon: isi(g.hqPhone), email: isi(g.companyEmail), website: isi(g.companyWebsite), npwp: isi(g.npwpGroup) },
    po: {
      nomor: po.poNumber, tanggal: po.orderDate || null, noPr: po.prId || null, status: po.status,
      metodePengiriman: isi(po.shippingMethod), syaratPembayaran: isi(po.paymentTerms) || isi(sup.paymentTerms),
    },
    vendor: { nama: sup.name, alamat: isi(sup.address), telepon: isi(sup.phone), email: isi(sup.email), npwp: isi(sup.npwp) },
    kirimKe: outlet
      ? { nama: outlet.name, alamat: isi(outlet.address), telepon: isi(outlet.phone) }
      : { nama: po.target || 'Gudang Pusat', alamat: isi(g.hqAddress), telepon: isi(g.hqPhone) },
    baris: (po.lines || []).map((l) => {
      const item = repo.state.inventoryItems.find((i) => i.code === l.code);
      return { kode: l.code, nama: l.name, keterangan: [item?.category, item?.unit ? `Satuan: ${item.unit}` : null].filter(Boolean).join(' · ') || null,
        qty: Number(l.qty || 0), satuan: item?.unit || null, hargaRp: Number(l.priceRp || 0), totalRp: Number(l.qty || 0) * Number(l.priceRp || 0) };
    }),
    ringkasan: {
      subtotalRp: subtotal, diskonRp: diskonRp || null, ppnPersen,
      // PPN = sisa dari total tersimpan, supaya angka dokumen selalu sama dengan total PO.
      ppnRp: Math.max(0, totalRp - (subtotal - diskonRp) - ongkirRp), ongkirRp: ongkirRp || null, totalRp,
    },
    tandaTangan: {
      dibuat: { nama: po.createdByName || null, peran: 'Purchasing', tanggal: po.orderDate || null },
      disetujui: setuju ? { nama: setuju.oleh, peran: setuju.tahap === 'Owner' ? 'Owner' : 'Keuangan', tanggal: String(setuju.waktu || '').slice(0, 10) || null } : null,
    },
    draft: !STATUS_SUDAH_DISETUJUI.includes(po.status),
  };
}
