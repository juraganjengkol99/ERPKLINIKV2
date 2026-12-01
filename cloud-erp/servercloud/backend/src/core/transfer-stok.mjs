// Dokumen transfer stok pusat → cabang (repo.state.stockTransfers).
//
// Status: Dikirim → Diterima | Diterima Sebagian (dikonfirmasi cabang) | Dibatalkan (oleh pusat sebelum diterima).
// Saat dikirim, stok Gudang Pusat berkurang dan stok lokasi cabang (pembukuan pusat) bertambah sejumlah yang dikirim.
// Saat cabang mengonfirmasi jumlah yang benar-benar diterima, selisihnya dikoreksi di lokasi cabang.
// Stok fisik cabang sendiri baru bertambah di server cabang setelah konfirmasi (per batch, tercatat di kartu stok).

const nomorBaru = (repo) => {
  const hari = repo.todayDate().replace(/-/g, '').slice(2);
  const urut = repo.state.stockTransfers.filter((t) => String(t.number).includes(hari)).length + 1;
  return `TRF-${hari}-${String(urut).padStart(3, '0')}`;
};

/**
 * Buat dokumen transfer. items: [{ itemCode, itemName?, batchNo, expiredDate, qty }].
 * sudahDipindah = true bila stok pusat sudah disesuaikan oleh pemanggil (alur lama permintaan stok / mutasi).
 */
export function buatTransfer(repo, { outlet, items, note = '', user = null, reqId = null, sudahDipindah = false }) {
  const bersih = [];
  for (const it of items || []) {
    const master = repo.state.inventoryItems.find((i) => i.code === it.itemCode);
    const qty = Math.round(Number(it.qty || 0));
    if (!master) throw new Error(`Obat ${it.itemCode} tidak ada di master pusat.`);
    if (qty <= 0) throw new Error(`Jumlah ${master.name} harus lebih dari 0.`);
    const batch = String(it.batchNo || '').trim();
    const exp = /^\d{4}-\d{2}-\d{2}$/.test(String(it.expiredDate || '')) ? it.expiredDate : null;
    if (!batch) throw new Error(`Isi nomor batch ${master.name}.`);
    if (!exp) throw new Error(`Isi tanggal kedaluwarsa ${master.name} (YYYY-MM-DD).`);
    bersih.push({ itemCode: master.code, itemName: master.name, unit: master.unit || '', batchNo: batch, expiredDate: exp, qty });
  }
  if (!bersih.length) throw new Error('Dokumen transfer minimal berisi satu obat.');

  const doc = {
    id: `TRFD-${Date.now()}-${Math.floor(Math.random() * 900 + 100)}`,
    number: nomorBaru(repo),
    createdAt: repo.nowIsoMinute(),
    createdBy: user?.name || user?.email || 'Sistem',
    outletId: outlet.outletId,
    outletName: outlet.name,
    reqId,
    items: bersih,
    note: String(note || '').slice(0, 300),
    status: 'Dikirim',
    receivedAt: null, receivedBy: null, receivedItems: null, receiveNote: null
  };
  if (!sudahDipindah)
    for (const it of bersih) {
      repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName, location: 'Gudang Pusat', batchNo: it.batchNo, expiredDate: it.expiredDate, deltaQty: -it.qty, refType: 'Transfer Keluar', refNo: doc.number });
      repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName, location: outlet.name, batchNo: it.batchNo, expiredDate: it.expiredDate, deltaQty: it.qty, refType: 'Transfer Masuk (dikirim)', refNo: doc.number });
    }
  repo.state.stockTransfers.unshift(doc);
  repo.bumpMasterVersion('transfer', { outlets: [outlet.outletId] });
  repo.appendSyncLog({ direction: 'CLOUD -> LOKAL', outlet: outlet.name, entityType: 'TransferStok', summary: `Transfer ${doc.number} (${bersih.length} obat) dikirim ke ${outlet.name}`, status: 'Menunggu konfirmasi cabang' });
  return doc;
}

/** Konfirmasi penerimaan dari cabang (lewat antrean kiriman). Idempoten: dokumen yang sudah dikonfirmasi tidak diubah lagi. */
export function konfirmasiTransfer(repo, outlet, payload) {
  const doc = repo.state.stockTransfers.find((t) => t.id === payload?.transferId);
  if (!doc || doc.outletId !== outlet.outletId) return { ok: false, alasan: 'Dokumen transfer tidak ditemukan untuk cabang ini.' };
  if (doc.status !== 'Dikirim') return { ok: true, sudah: true };

  const diterima = [];
  let lengkap = true;
  for (const it of doc.items) {
    const k = (payload.items || []).find((x) => x.itemCode === it.itemCode && x.batchNo === it.batchNo);
    const qty = Math.max(0, Math.min(it.qty, Math.round(Number(k?.qtyReceived ?? 0))));
    if (qty !== it.qty) lengkap = false;
    diterima.push({ itemCode: it.itemCode, batchNo: it.batchNo, qtySent: it.qty, qtyReceived: qty, note: String(k?.note || '').slice(0, 200) });
    // Pembukuan pusat: lokasi cabang dikoreksi sejumlah yang tidak sampai.
    if (qty !== it.qty)
      repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName, location: outlet.name, batchNo: it.batchNo, expiredDate: it.expiredDate, deltaQty: qty - it.qty, refType: 'Koreksi Penerimaan Cabang', refNo: doc.number });
  }
  doc.status = lengkap ? 'Diterima' : 'Diterima Sebagian';
  doc.receivedAt = String(payload.receivedAt || repo.nowIsoMinute()).slice(0, 19);
  doc.receivedBy = String(payload.receivedBy || '').slice(0, 150);
  doc.receivedItems = diterima;
  doc.receiveNote = String(payload.note || '').slice(0, 300);

  if (doc.reqId) {
    const req = repo.state.stockRequests.find((r) => r.reqId === doc.reqId);
    if (req) req.status = lengkap ? 'Diterima Cabang' : 'Diterima Sebagian';
  }
  repo.bumpMasterVersion('transfer', { outlets: [outlet.outletId] });
  repo.pushNotification({
    severity: lengkap ? 'info' : 'warn',
    title: `Transfer ${doc.number} ${lengkap ? 'diterima' : 'diterima sebagian'} ${outlet.name}`,
    message: lengkap ? 'Semua obat diterima sesuai dokumen.' : `Ada selisih penerimaan. Catatan: ${doc.receiveNote || '-'}`,
    targetRoute: '/inventory/mutasi-antar-outlet'
  });
  repo.appendAudit({ email: `server-${outlet.outletId}`, role: 'Server Cabang' }, 'Inventory', 'CONFIRM_TRANSFER',
    `${outlet.name} mengonfirmasi ${doc.number}: ${doc.status} (oleh ${doc.receivedBy || '-'})`);
  return { ok: true };
}
