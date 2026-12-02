import { buatTransfer } from '../core/transfer-stok.mjs';
import { cariOutlet } from '../core/sync-auth.mjs';
import { STATUS_PO, STATUS_PR, buatPo, putuskanPo, terimaBarang, isKeuanganUser, isOwnerUser, batasApprovalOwner, dokumenPo, tarifPpnPersen, isianPo, terapkanIsianPo, buatPoDraft, ajukanPo, hargaBeliDefault } from '../core/pengadaan.mjs';

/** Catat permintaan stok cabang (idempoten per reqId). Dipakai antrean sinkron cabang dan input manual gudang pusat. */
export function catatPermintaanStok(repo, outlet, { reqId, itemCode, qty, note, requestedBy }) {
  if (!reqId) return { galat: 'reqId wajib.' };
  const ada = repo.state.stockRequests.find((r) => r.reqId === reqId);
  if (ada) return { req: ada, sudah: true };
  const item = repo.state.inventoryItems.find((i) => i.code === itemCode);
  if (!item) return { galat: `Obat ${itemCode} tidak ada di master pusat.` };
  const jumlah = Math.round(Number(qty || 0));
  if (jumlah <= 0) return { galat: 'Jumlah harus lebih dari 0.' };
  const req = {
    reqId: String(reqId).slice(0, 40), date: repo.nowIsoMinute(), outletId: outlet.outletId, outletName: outlet.name,
    itemCode: item.code, itemName: item.name, qty: jumlah, note: String(note || '').slice(0, 300), requestedBy: String(requestedBy || '').slice(0, 150),
    status: 'Menunggu Approval Pusat'
  };
  repo.state.stockRequests.unshift(req);
  repo.appendSyncLog({ id: req.reqId, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'PermintaanStok', summary: `Permintaan ${req.itemName} (${req.qty}) ke Gudang Pusat`, status: 'Tersinkron' });
  repo.pushNotification({ severity: 'warn', title: `Permintaan stok dari ${outlet.name}`, message: `${req.itemName} sebanyak ${req.qty} menunggu persetujuan Gudang Pusat.`, targetRoute: '/inventory/mutasi-antar-outlet' });
  repo.bumpMasterVersion('transfer', { outlets: [outlet.outletId] });
  return { req };
}

export function registerSupplyChainRoutes(router, repo) {
  // Inventory: Master KFA
  router.get('/api/inventory', () => repo.state.inventoryItems, { module: 'IN', action: 'view' });

  router.post('/api/inventory', ({ body, user }) => {
    const hna = Number(body.hnaPrice || 2000);
    const created = {
      code: body.code || `KFA-${Math.floor(10000 + Math.random() * 90000)}`,
      name: body.name || 'Obat Baru KFA',
      category: body.category || 'Umum',
      dosageForm: body.dosageForm || 'Tablet',
      centralStock: Number(body.centralStock || 0),
      minStock: Number(body.minStock || 200),
      unit: body.unit || 'Tablet',
      price: body.price || repo.formatRp(hna),
      hnaPrice: hna,
      hetPrice: Number(body.hetPrice || Math.round(hna * 1.25)),
      expiredDate: body.expiredDate || '2028-12-31',
      isNarcotic: Boolean(body.isNarcotic),
      status: 'Aktif'
    };
    repo.state.inventoryItems.unshift(created);
    if (created.centralStock > 0) {
      repo.adjustBatchStock({
        kfaCode: created.code,
        itemName: created.name,
        location: 'Gudang Pusat',
        batchNo: body.batchNo || `INIT-${created.code.slice(-4)}`,
        expiredDate: created.expiredDate,
        deltaQty: created.centralStock,
        refType: 'Stok Awal',
        refNo: created.code
      });
    }
    repo.bumpMasterVersion();
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: 'Semua Outlet',
      entityType: 'MasterBarangKFA',
      summary: `Master KFA ${created.name} (${created.code})`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'Inventory', 'CREATE_KFA', `Menambah master KFA ${created.code} - ${created.name}`);
    repo.save();
    return created;
  }, { module: 'IN', action: 'create' });

  router.put('/api/inventory/:code', ({ params, body, user }) => {
    const item = repo.state.inventoryItems.find((i) => i.code === params.code);
    if (!item) return { status: 404, body: { error: 'Item KFA tidak ditemukan' } };
    Object.assign(item, {
      name: body.name ?? item.name,
      category: body.category ?? item.category,
      dosageForm: body.dosageForm ?? item.dosageForm,
      minStock: body.minStock !== undefined ? Number(body.minStock) : item.minStock,
      unit: body.unit ?? item.unit,
      price: body.price ?? item.price,
      hnaPrice: body.hnaPrice !== undefined ? Number(body.hnaPrice) : item.hnaPrice,
      hetPrice: body.hetPrice !== undefined ? Number(body.hetPrice) : item.hetPrice,
      expiredDate: body.expiredDate ?? item.expiredDate,
      isNarcotic: body.isNarcotic !== undefined ? Boolean(body.isNarcotic) : item.isNarcotic,
      status: body.status ?? item.status
    });
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Inventory', 'UPDATE_KFA', `Mengubah master KFA ${item.code}`);
    repo.save();
    return item;
  }, { module: 'IN', action: 'edit' });

  // Stok Konsolidasi Lintas Lokasi
  router.get('/api/inventory/consolidated', () => {
    const locations = ['Gudang Pusat', ...repo.state.outlets.filter((o) => o.status !== 'Arsip').map((o) => o.name)];
    const matrix = repo.state.inventoryItems.map((item) => {
      const byLocation = {};
      let total = 0;
      for (const loc of locations) {
        const qty = repo.state.inventoryBatches
          .filter((b) => b.code === item.code && b.location === loc && b.status === 'Tersedia')
          .reduce((s, b) => s + Number(b.qty || 0), 0);
        byLocation[loc] = qty;
        total += qty;
      }
      const valuationRp = total * Number(item.hnaPrice || 1500);
      return {
        ...item,
        byLocation,
        totalStock: total,
        valuationRp,
        isLowStock: (byLocation['Gudang Pusat'] || 0) < Number(item.minStock || 200)
      };
    });
    return { locations, items: matrix };
  }, { module: 'IN', action: 'view' });

  // Stock Requests & Mutasi Antar Outlet (FEFO)
  router.get('/api/stock-requests', () => repo.state.stockRequests, { module: 'IN', action: 'view' });

  // Permintaan stok dari cabang masuk lewat antrean sinkron (POST /api/sync/push, jenis "Permintaan Stok", wajib token cabang).
  // Endpoint ini hanya untuk petugas gudang pusat yang mencatat permintaan atas nama cabang (wajib login + izin Inventory).
  router.post('/api/stock-requests', ({ body, user }) => {
    const outlet = cariOutlet(repo, body.outletId, body.outletName);
    if (!outlet) return { status: 400, body: { message: 'Pilih cabang peminta.' } };
    const hasil = catatPermintaanStok(repo, outlet, { reqId: `REQ-${Date.now().toString().slice(-6)}`, itemCode: body.itemCode, qty: body.qty, note: body.note, requestedBy: user?.name });
    if (hasil.galat) return { status: 400, body: { message: hasil.galat } };
    repo.appendAudit(user, 'Inventory', 'CREATE_STOCK_REQ', `Mencatat permintaan stok ${hasil.req.reqId} untuk ${outlet.name}`);
    repo.save();
    return hasil.req;
  }, { module: 'IN', action: 'create' });

  const stokGudang = (code) => repo.state.inventoryBatches
    .filter((b) => b.code === code && b.location === 'Gudang Pusat' && b.status === 'Tersedia').reduce((s, b) => s + Number(b.qty || 0), 0);

  router.get('/api/stock-requests/detail', () => repo.state.stockRequests.map((r) => ({ ...r, stokGudang: stokGudang(r.itemCode) })), { module: 'IN', action: 'view' });

  router.post('/api/stock-requests/:reqId/reject', ({ params, body, user }) => {
    const r = repo.state.stockRequests.find((x) => x.reqId === params.reqId);
    if (!r) return { status: 404, body: { message: 'Permintaan tidak ditemukan' } };
    if (!['Menunggu Approval Pusat', 'Menunggu Pembelian'].includes(r.status)) return { status: 409, body: { message: `Permintaan sudah "${r.status}".` } };
    if (!String(body.reason || '').trim()) return { status: 400, body: { message: 'Tulis alasan penolakan untuk cabang.' } };
    r.status = 'Ditolak'; r.note = String(body.reason).slice(0, 300); r.decidedBy = user?.name; r.decidedAt = repo.nowIsoMinute();
    repo.bumpMasterVersion('transfer', { outlets: [r.outletId] });
    repo.appendAudit(user, 'Inventory', 'REJECT_STOCK_REQ', `Menolak permintaan ${r.reqId} dari ${r.outletName}: ${r.note}`);
    repo.save();
    return r;
  }, { module: 'IN', action: 'approve' });

  // Stok gudang tidak cukup: buat PR dari permintaan cabang (masuk alur pembelian). Setelah barang diterima gudang, permintaan disetujui & dikirim.
  router.post('/api/stock-requests/:reqId/buat-pr', ({ params, body, user }) => {
    const r = repo.state.stockRequests.find((x) => x.reqId === params.reqId);
    if (!r) return { status: 404, body: { message: 'Permintaan tidak ditemukan' } };
    if (r.status !== 'Menunggu Approval Pusat') return { status: 409, body: { message: `Permintaan sudah "${r.status}".` } };
    try {
      const pr = buatPr({ itemCode: r.itemCode, qty: Number(body.qty || Math.max(r.qty - stokGudang(r.itemCode), 1)), user, reqId: r.reqId,
        reason: `Permintaan stok ${r.outletName} (${r.reqId}): stok gudang tidak cukup` });
      r.status = 'Menunggu Pembelian'; r.prId = pr.id;
      repo.bumpMasterVersion('transfer', { outlets: [r.outletId] });
      repo.save();
      return { request: r, pr };
    } catch (e) { return { status: 400, body: { message: e.message } }; }
  }, { module: 'IN', action: 'create' });

  router.post('/api/stock-requests/approve', ({ body, user }) => {
    const reqObj = repo.state.stockRequests.find((r) => r.reqId === body.reqId);
    if (!reqObj) return { status: 404, body: { message: 'Permintaan stok tidak ditemukan' } };
    if (reqObj.status === 'Dikirim ke Cabang') return { success: true, request: reqObj };
    if (!['Menunggu Approval Pusat', 'Menunggu Pembelian'].includes(reqObj.status)) return { status: 409, body: { message: `Permintaan sudah "${reqObj.status}".` } };
    if (stokGudang(reqObj.itemCode) < Number(reqObj.qty))
      return { status: 409, body: { message: `Stok Gudang Pusat tidak cukup (${stokGudang(reqObj.itemCode)} dari ${reqObj.qty}). Buat PR dulu.` } };

    // FEFO pick earliest expiring batch at Gudang Pusat
    const candidateBatches = repo.state.inventoryBatches
      .filter((b) => b.code === reqObj.itemCode && b.location === 'Gudang Pusat' && b.status === 'Tersedia' && b.qty > 0)
      .sort((a, b) => a.expiredDate.localeCompare(b.expiredDate));
    const chosenBatch = candidateBatches[0];
    const batchNo = body.batchNo || chosenBatch?.batchNo || `TRF-${Date.now().toString().slice(-4)}`;
    const expDate = chosenBatch?.expiredDate || '2028-01-01';

    repo.adjustBatchStock({
      kfaCode: reqObj.itemCode,
      itemName: reqObj.itemName,
      location: 'Gudang Pusat',
      batchNo,
      expiredDate: expDate,
      deltaQty: -Number(reqObj.qty),
      refType: 'Mutasi Keluar',
      refNo: reqObj.reqId
    });
    repo.adjustBatchStock({
      kfaCode: reqObj.itemCode,
      itemName: reqObj.itemName,
      location: reqObj.outletName,
      batchNo,
      expiredDate: expDate,
      deltaQty: Number(reqObj.qty),
      refType: 'Mutasi Masuk',
      refNo: reqObj.reqId
    });

    reqObj.status = 'Dikirim ke Cabang';
    // Dokumen transfer untuk dikonfirmasi cabang (stok pusat sudah dipindah di atas).
    const outletTujuan = cariOutlet(repo, reqObj.outletId, reqObj.outletName);
    if (outletTujuan)
      buatTransfer(repo, { outlet: outletTujuan, reqId: reqObj.reqId, user, sudahDipindah: true,
        items: [{ itemCode: reqObj.itemCode, batchNo, expiredDate: expDate, qty: reqObj.qty }] });
    repo.state.approvedTransfers.push({
      transferId: `TRF-${Date.now().toString().slice(-4)}`,
      reqId: reqObj.reqId,
      outletId: reqObj.outletId,
      outletName: reqObj.outletName,
      itemCode: reqObj.itemCode,
      itemName: reqObj.itemName,
      batchNo,
      qty: reqObj.qty,
      approvedAt: repo.nowTime()
    });
    repo.state.stockMutations.unshift({
      id: `MUT-${Date.now().toString().slice(-4)}`,
      date: repo.nowIsoMinute(),
      fromLocation: 'Gudang Pusat',
      toLocation: reqObj.outletName,
      itemCode: reqObj.itemCode,
      itemName: reqObj.itemName,
      batchNo,
      qty: reqObj.qty,
      status: 'Dikirim ke Cabang'
    });

    repo.bumpMasterVersion();
    repo.appendSyncLog({
      id: `TRF-${Date.now().toString().slice(-4)}`,
      direction: 'CLOUD -> LOKAL',
      outlet: reqObj.outletName,
      entityType: 'MutasiStokPusat',
      summary: `Distribusi ${reqObj.itemName} (${reqObj.qty} unit, Batch ${batchNo}) ke ${reqObj.outletName}`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'Inventory', 'APPROVE_STOCK_REQ', `Menyetujui pengiriman ${reqObj.reqId} (${reqObj.qty} unit) ke ${reqObj.outletName}`);
    repo.save();
    return { success: true, request: reqObj };
  }, { module: 'IN', action: 'approve' });

  // Dokumen transfer stok pusat → cabang (multi obat, per batch). Cabang mengonfirmasi jumlah yang diterima.
  // Retur obat dari cabang (lokasi "Retur Cabang", karantina) untuk diperiksa gudang.
  router.get('/api/inventory/retur-cabang', () => repo.state.returCabang || [], { module: 'IN', action: 'view' });

  router.get('/api/inventory/transfers', ({ query }) => {
    const outlet = query.get('outletId');
    return repo.state.stockTransfers.filter((t) => !outlet || t.outletId === outlet);
  }, { module: 'IN', action: 'view' });

  router.post('/api/inventory/transfers', ({ body, user }) => {
    const outlet = cariOutlet(repo, body.outletId, body.outletName);
    if (!outlet || outlet.status === 'Arsip') return { status: 400, body: { message: 'Pilih cabang tujuan yang aktif.' } };
    try {
      const doc = buatTransfer(repo, { outlet, items: body.items, note: body.note, user });
      repo.appendAudit(user, 'Inventory', 'CREATE_TRANSFER', `Transfer ${doc.number} ke ${outlet.name} (${doc.items.length} obat)`);
      repo.save();
      return doc;
    } catch (e) {
      return { status: 400, body: { message: e.message } };
    }
  }, { module: 'IN', action: 'create' });

  router.post('/api/inventory/transfers/:id/cancel', ({ params, body, user }) => {
    const doc = repo.state.stockTransfers.find((t) => t.id === params.id);
    if (!doc) return { status: 404, body: { message: 'Dokumen transfer tidak ditemukan' } };
    if (doc.status !== 'Dikirim') return { status: 409, body: { message: `Transfer sudah ${doc.status}, tidak bisa dibatalkan.` } };
    for (const it of doc.items) {
      repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName, location: doc.outletName, batchNo: it.batchNo, expiredDate: it.expiredDate, deltaQty: -it.qty, refType: 'Batal Transfer', refNo: doc.number });
      repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName, location: 'Gudang Pusat', batchNo: it.batchNo, expiredDate: it.expiredDate, deltaQty: it.qty, refType: 'Batal Transfer', refNo: doc.number });
    }
    doc.status = 'Dibatalkan';
    doc.receiveNote = String(body.reason || 'Dibatalkan pusat').slice(0, 300);
    repo.bumpMasterVersion('transfer', { outlets: [doc.outletId] });
    repo.appendAudit(user, 'Inventory', 'CANCEL_TRANSFER', `Membatalkan transfer ${doc.number}`);
    repo.save();
    return doc;
  }, { module: 'IN', action: 'edit' });

  router.get('/api/inventory/mutations', () => ({
    requests: repo.state.stockRequests,
    mutations: repo.state.stockMutations
  }), { module: 'IN', action: 'view' });

  router.post('/api/inventory/mutations', ({ body, user }) => {
    const item = repo.state.inventoryItems.find((i) => i.code === body.itemCode);
    const qty = Number(body.qty || 0);
    if (!item || qty <= 0) return { status: 400, body: { message: 'Pilih item KFA dan qty > 0' } };
    const fromLoc = body.fromLocation || 'Gudang Pusat';
    const toLoc = body.toLocation || 'Klinik Utama';
    if (fromLoc === toLoc) return { status: 400, body: { message: 'Lokasi asal dan tujuan tidak boleh sama' } };

    const candidate = repo.state.inventoryBatches
      .filter((b) => b.code === item.code && b.location === fromLoc && b.status === 'Tersedia' && b.qty > 0)
      .sort((a, b) => a.expiredDate.localeCompare(b.expiredDate))[0];
    const batchNo = body.batchNo || candidate?.batchNo || `MUT-${Date.now().toString().slice(-4)}`;
    const expDate = candidate?.expiredDate || item.expiredDate || '2028-12-31';

    const mut = {
      id: `MUT-${Date.now().toString().slice(-4)}`,
      date: repo.nowIsoMinute(),
      fromLocation: fromLoc,
      toLocation: toLoc,
      itemCode: item.code,
      itemName: item.name,
      batchNo,
      qty,
      status: 'Dikirim'
    };
    repo.adjustBatchStock({ kfaCode: item.code, itemName: item.name, location: fromLoc, batchNo, expiredDate: expDate, deltaQty: -qty, refType: 'Mutasi Keluar', refNo: mut.id });
    repo.adjustBatchStock({ kfaCode: item.code, itemName: item.name, location: toLoc, batchNo, expiredDate: expDate, deltaQty: qty, refType: 'Mutasi Masuk', refNo: mut.id });
    repo.state.stockMutations.unshift(mut);
    // Mutasi ke lokasi cabang = dokumen transfer yang harus dikonfirmasi server cabang.
    const outletTujuan = cariOutlet(repo, null, toLoc);
    if (outletTujuan) buatTransfer(repo, { outlet: outletTujuan, user, sudahDipindah: true, items: [{ itemCode: item.code, batchNo, expiredDate: expDate, qty }] });
    else repo.bumpMasterVersion('obat');
    repo.appendAudit(user, 'Inventory', 'CREATE_MUTATION', `Mutasi ${item.name} (${qty}) dari ${fromLoc} ke ${toLoc}`);
    repo.save();
    return mut;
  }, { module: 'IN', action: 'create' });

  // Stok Opname
  router.get('/api/inventory/opnames', () => repo.state.stockOpnames, { module: 'IN', action: 'view' });

  router.post('/api/inventory/opnames', ({ body, user }) => {
    const item = repo.state.inventoryItems.find((i) => i.code === body.code);
    if (!item) return { status: 400, body: { message: 'Item KFA tidak ditemukan' } };
    const location = body.location || 'Gudang Pusat';
    const sysQty = repo.state.inventoryBatches
      .filter((b) => b.code === item.code && b.location === location && b.status === 'Tersedia')
      .reduce((s, b) => s + Number(b.qty || 0), 0);
    const physQty = Number(body.physicalQty ?? sysQty);
    const opn = {
      id: `OPN-${Date.now().toString().slice(-4)}`,
      date: repo.todayDate(),
      location,
      code: item.code,
      name: item.name,
      systemQty: sysQty,
      physicalQty: physQty,
      difference: physQty - sysQty,
      reason: body.reason || 'Penyesuaian hasil cek fisik',
      status: 'Menunggu Approval'
    };
    repo.state.stockOpnames.unshift(opn);
    repo.appendAudit(user, 'Inventory', 'CREATE_OPNAME', `Input stok opname ${item.name} di ${location} (selisih ${opn.difference})`);
    repo.save();
    return opn;
  }, { module: 'IN', action: 'create' });

  router.post('/api/inventory/opnames/:id/approve', ({ params, user }) => {
    const opn = repo.state.stockOpnames.find((o) => o.id === params.id);
    if (!opn) return { status: 404, body: { message: 'Data opname tidak ditemukan' } };
    if (opn.status === 'Disetujui') return opn;
    if (opn.difference !== 0) {
      repo.adjustBatchStock({
        kfaCode: opn.code,
        itemName: opn.name,
        location: opn.location,
        deltaQty: opn.difference,
        refType: 'Stok Opname',
        refNo: opn.id
      });
    }
    opn.status = 'Disetujui';
    repo.appendAudit(user, 'Inventory', 'APPROVE_OPNAME', `Menyetujui penyesuaian stok opname ${opn.id}`);
    repo.save();
    return opn;
  }, { module: 'IN', action: 'approve' });

  // Batch & Expired + Gudang Pusat + Kartu Stok
  router.get('/api/inventory/batches', () => repo.state.inventoryBatches, { module: 'IN', action: 'view' });

  router.post('/api/inventory/batches/:id/quarantine', ({ params, user }) => {
    const b = repo.state.inventoryBatches.find((x) => x.id === params.id);
    if (!b) return { status: 404, body: { message: 'Batch tidak ditemukan' } };
    b.status = b.status === 'Tersedia' ? 'Karantina' : 'Dimusnahkan';
    repo.adjustBatchStock({
      kfaCode: b.code,
      itemName: b.name,
      location: b.location,
      batchNo: b.batchNo,
      deltaQty: 0,
      refType: b.status,
      refNo: b.id
    });
    repo.appendAudit(user, 'Inventory', 'QUARANTINE_BATCH', `Batch ${b.batchNo} (${b.name}) -> ${b.status}`);
    repo.save();
    return b;
  }, { module: 'IN', action: 'edit' });

  router.get('/api/inventory/warehouse', () => ({
    centralBatches: repo.state.inventoryBatches.filter((b) => b.location === 'Gudang Pusat'),
    coldChainSensors: [
      { unit: 'Chiller Utama Gudang Pusat', tempC: 4.2, targetRange: '2.0°C – 8.0°C', humidity: '54%', status: 'Normal' },
      { unit: 'Ruang Penyimpanan Suhu Terkendali', tempC: 21.8, targetRange: '15.0°C – 25.0°C', humidity: '49%', status: 'Normal' }
    ],
    movements: repo.state.stockCardMovements.slice(0, 50)
  }), { module: 'IN', action: 'view' });

  router.get('/api/inventory/stock-card/:code', ({ params }) =>
    repo.state.stockCardMovements.filter((m) => m.code === params.code), { module: 'IN', action: 'view' }
  );

  // Purchasing: Suppliers, PR, PO, GRN, Returns
  router.get('/api/purchasing/suppliers', () => repo.state.suppliers, { module: 'PU', action: 'view' });

  router.post('/api/purchasing/suppliers', ({ body, user }) => {
    const sup = {
      id: `SUP-${Date.now().toString().slice(-3)}`,
      name: body.name || 'Supplier Farmasi Baru',
      npwp: body.npwp || '-',
      pbfLicense: body.pbfLicense || '-',
      pic: body.pic || '-',
      phone: body.phone || '-',
      email: body.email || '-',
      address: String(body.address || '').trim().slice(0, 300) || null,
      paymentTerms: body.paymentTerms || 'TOP 30',
      status: 'Aktif'
    };
    repo.state.suppliers.unshift(sup);
    repo.appendAudit(user, 'Purchasing', 'CREATE_SUPPLIER', `Menambah supplier ${sup.name}`);
    repo.save();
    return sup;
  }, { module: 'PU', action: 'create' });

  // ---- PR: dibuat GUDANG (izin Inventory), diproses Purchasing menjadi PO ----
  router.get('/api/purchasing/prs', () => repo.state.purchaseRequests, { module: 'PU', action: 'view' });
  router.get('/api/inventory/prs', () => repo.state.purchaseRequests, { module: 'IN', action: 'view' });

  function buatPr({ itemCode, qty, reason, user, reqId = null }) {
    const item = repo.state.inventoryItems.find((i) => i.code === itemCode);
    if (!item) throw new Error('Pilih barang dari master obat.');
    const jumlah = Math.round(Number(qty || 0));
    if (jumlah <= 0) throw new Error('Jumlah harus lebih dari 0.');
    const pr = {
      id: `PR-${Date.now().toString().slice(-6)}`, date: repo.todayDate(), requestedBy: user?.name || 'Gudang Pusat', requestedByEmail: user?.email || null,
      itemCode: item.code, itemName: item.name, qty: jumlah, reason: String(reason || 'Penambahan stok Gudang Pusat').slice(0, 300),
      status: STATUS_PR.MENUNGGU, reqId
    };
    repo.state.purchaseRequests.unshift(pr);
    repo.pushNotification({ severity: 'info', title: `PR baru ${pr.id} dari Gudang`, message: `${pr.itemName} sebanyak ${pr.qty}`, targetRoute: '/purchasing/permintaan-pembelian' });
    repo.appendAudit(user, 'Inventory', 'CREATE_PR', `Membuat PR ${pr.id} (${pr.itemName} ${pr.qty})${reqId ? ` untuk permintaan ${reqId}` : ''}`);
    return pr;
  }

  router.post('/api/purchasing/prs', ({ body, user }) => {
    try { const pr = buatPr({ itemCode: body.itemCode, qty: body.qty, reason: body.reason, user }); repo.save(); return pr; }
    catch (e) { return { status: 400, body: { message: e.message } }; }
  }, { module: 'IN', action: 'create' });

  router.post('/api/purchasing/prs/:id/convert-po', ({ params, body, user }) => {
    const pr = repo.state.purchaseRequests.find((r) => r.id === params.id);
    if (!pr) return { status: 404, body: { message: 'PR tidak ditemukan' } };
    if (pr.status !== STATUS_PR.MENUNGGU) return { status: 409, body: { message: `PR sudah "${pr.status}".` } };
    const sup = repo.state.suppliers.find((s) => s.id === body.supplierId);
    if (!sup) return { status: 400, body: { message: 'Pilih supplier.' } };
    const item = repo.state.inventoryItems.find((i) => i.code === pr.itemCode);
    try {
      const po = buatPo(repo, { supplier: sup, user, prId: pr.id, includePpn: body.includePpn,
        lines: [{ code: pr.itemCode, name: pr.itemName, qty: Number(body.qty || pr.qty), priceRp: Number(body.priceRp || item?.hnaPrice || 0) }] });
      pr.status = STATUS_PR.JADI_PO;
      pr.poNumber = po.poNumber;
      pr.poStatus = po.status;
      repo.appendAudit(user, 'Purchasing', 'CONVERT_PR_TO_PO', `Konversi ${pr.id} menjadi ${po.poNumber} (menunggu approval Keuangan)`);
      repo.save();
      return po;
    } catch (e) { return { status: 400, body: { message: e.message } }; }
  }, { module: 'PU', action: 'create' });

  router.post('/api/purchasing/prs/:id/reject', ({ params, body, user }) => {
    const pr = repo.state.purchaseRequests.find((r) => r.id === params.id);
    if (!pr) return { status: 404, body: { message: 'PR tidak ditemukan' } };
    if (pr.status !== STATUS_PR.MENUNGGU) return { status: 409, body: { message: `PR sudah "${pr.status}".` } };
    if (!String(body.reason || '').trim()) return { status: 400, body: { message: 'Tulis alasan penolakan.' } };
    pr.status = STATUS_PR.DITOLAK; pr.rejectReason = String(body.reason).slice(0, 300);
    repo.appendAudit(user, 'Purchasing', 'REJECT_PR', `Menolak ${pr.id}: ${pr.rejectReason}`);
    repo.save();
    return pr;
  }, { module: 'PU', action: 'edit' });

  // ---- PO: dibuat Purchasing, disetujui Keuangan (+ Owner di atas batas), dikirim Purchasing ----
  router.get('/api/purchasing/pos', () => repo.state.purchaseOrders, { module: 'PU', action: 'view' });

  // Data dokumen cetak/PDF PO (Purchasing; juga Keuangan yang menyetujui). Hanya membaca.
  router.get('/api/purchasing/pos/:poNumber/dokumen', ({ params }) => {
    const po = repo.state.purchaseOrders.find((p) => p.poNumber === params.poNumber);
    if (!po) return { status: 404, body: { message: 'PO tidak ditemukan' } };
    return dokumenPo(repo, po);
  }, { anyOf: [['PU', 'view'], ['KE', 'view']] });

  // Tarif PPN untuk perkiraan total di form PO.
  router.get('/api/purchasing/ppn', () => ({ ppnPersen: tarifPpnPersen(repo) }), { module: 'PU', action: 'view' });

  // Referensi editor dokumen PO: identitas perusahaan, tarif PPN, tujuan, supplier, katalog obat + harga beli default, PR yang menunggu.
  router.get('/api/purchasing/po-referensi', () => {
    const g = repo.state.generalSettings || {};
    return {
      perusahaan: { nama: g.groupName || 'Perusahaan', alamat: g.hqAddress || null, telepon: g.hqPhone || null, email: g.companyEmail || null, website: g.companyWebsite || null, npwp: g.npwpGroup || null },
      ppnPersen: tarifPpnPersen(repo),
      tujuan: [
        { nama: 'Gudang Pusat', alamat: g.hqAddress || null, telepon: g.hqPhone || null },
        ...(repo.state.outlets || []).filter((o) => o.status !== 'Diarsipkan').map((o) => ({ nama: o.name, alamat: o.address || null, telepon: o.phone || null })),
      ],
      suppliers: repo.state.suppliers.filter((s) => s.status !== 'Nonaktif').map((s) => ({ id: s.id, nama: s.name, alamat: s.address || null, telepon: s.phone && s.phone !== '-' ? s.phone : null, email: s.email && s.email !== '-' ? s.email : null, syaratPembayaran: s.paymentTerms || null })),
      katalog: repo.state.inventoryItems.map((i) => { const h = hargaBeliDefault(repo, i.code); return { code: i.code, nama: i.name, kategori: i.category || null, satuan: i.unit || null, hargaRp: h.hargaRp, sumberHarga: h.sumber }; }),
      prs: repo.state.purchaseRequests.filter((p) => p.status === STATUS_PR.MENUNGGU).map((p) => ({ id: p.id, itemCode: p.itemCode, itemName: p.itemName, qty: p.qty })),
    };
  }, { module: 'PU', action: 'view' });

  router.post('/api/purchasing/pos', ({ body, user }) => {
    // Editor dokumen PO (multi item): body.ajukan false = Simpan Draft, true = langsung Ajukan Approval.
    if (body.ajukan !== undefined) {
      try {
        const po = buatPoDraft(repo, isianPo(repo, body), user);
        if (body.ajukan) ajukanPo(repo, po);
        repo.appendAudit(user, 'Purchasing', 'CREATE_PO', `Membuat PO ${po.poNumber} ke ${po.supplier} (${po.status})`);
        repo.save();
        return po;
      } catch (e) { return { status: 400, body: { message: e.message } }; }
    }
    const sup = repo.state.suppliers.find((s) => s.id === body.supplierId);
    if (!sup) return { status: 400, body: { message: 'Pilih supplier.' } };
    try {
      const po = buatPo(repo, { supplier: sup, lines: body.lines, target: body.target || 'Gudang Pusat', includePpn: body.includePpn, user });
      repo.appendAudit(user, 'Purchasing', 'CREATE_PO', `Membuat PO ${po.poNumber} ke ${po.supplier} (menunggu approval Keuangan)`);
      repo.save();
      return po;
    } catch (e) { return { status: 400, body: { message: e.message } }; }
  }, { module: 'PU', action: 'create' });

  // Ubah PO berstatus Draft dari editor dokumen; ajukan = true → Menunggu Approval Keuangan.
  router.put('/api/purchasing/pos/:poNumber', ({ params, body, user }) => {
    const po = repo.state.purchaseOrders.find((p) => p.poNumber === params.poNumber);
    if (!po) return { status: 404, body: { message: 'PO tidak ditemukan' } };
    if (po.status !== STATUS_PO.DRAFT) return { status: 409, body: { message: `PO berstatus "${po.status}" tidak bisa diubah lagi.` } };
    try {
      terapkanIsianPo(repo, po, isianPo(repo, body, po));
      if (body.ajukan) ajukanPo(repo, po);
      repo.appendAudit(user, 'Purchasing', body.ajukan ? 'SUBMIT_PO' : 'UPDATE_PO', `${body.ajukan ? 'Mengajukan' : 'Mengubah draft'} PO ${po.poNumber}`);
      repo.save();
      return po;
    } catch (e) { return { status: 400, body: { message: e.message } }; }
  }, { module: 'PU', action: 'edit' });

  // Keuangan: daftar PO yang menunggu keputusan.
  router.get('/api/finance/po-approval', () => ({
    batasOwnerRp: batasApprovalOwner(repo),
    menunggu: repo.state.purchaseOrders.filter((p) => [STATUS_PO.MENUNGGU_KEUANGAN, STATUS_PO.MENUNGGU_OWNER].includes(p.status)),
    riwayat: repo.state.purchaseOrders.filter((p) => (p.approvals || []).length).slice(0, 50)
  }), { module: 'KE', action: 'view' });

  router.post('/api/purchasing/pos/:poNumber/approve', ({ params, body, user }) => {
    const po = repo.state.purchaseOrders.find((p) => p.poNumber === params.poNumber);
    if (!po) return { status: 404, body: { message: 'PO tidak ditemukan' } };
    const galat = putuskanPo(repo, po, user, { keputusan: body.keputusan, catatan: body.catatan });
    if (galat) return galat;
    repo.save();
    return po;
  }, { module: 'KE', action: 'approve' });

  router.post('/api/purchasing/pos/:poNumber/send', ({ params, user }) => {
    const po = repo.state.purchaseOrders.find((p) => p.poNumber === params.poNumber);
    if (!po) return { status: 404, body: { message: 'PO tidak ditemukan' } };
    if (po.status !== STATUS_PO.DISETUJUI) return { status: 409, body: { message: `Hanya PO yang sudah disetujui yang bisa dikirim (status sekarang: ${po.status}).` } };
    po.status = STATUS_PO.DIKIRIM;
    po.sentAt = repo.nowIsoMinute();
    repo.appendAudit(user, 'Purchasing', 'SEND_PO', `PO ${po.poNumber} dikirim ke ${po.supplier}`);
    repo.save();
    return po;
  }, { module: 'PU', action: 'edit' });

  // ---- Terima barang (GRN): oleh GUDANG, hanya PO yang disetujui ----
  router.get('/api/purchasing/receipts', () => repo.state.goodsReceipts, { module: 'PU', action: 'view' });
  router.get('/api/inventory/receipts', () => repo.state.goodsReceipts, { module: 'IN', action: 'view' });
  router.get('/api/inventory/po-siap-terima', () => repo.state.purchaseOrders.filter((p) =>
    [STATUS_PO.DISETUJUI, STATUS_PO.DIKIRIM, STATUS_PO.SEBAGIAN].includes(p.status)), { module: 'IN', action: 'view' });

  router.post('/api/purchasing/receipts', ({ body, user }) => {
    const po = repo.state.purchaseOrders.find((p) => p.poNumber === body.poNumber);
    if (!po) return { status: 404, body: { message: 'PO tidak ditemukan' } };
    const { galat, grn } = terimaBarang(repo, po, user, { invoiceNo: body.invoiceNo, dueDate: body.dueDate, items: body.items });
    if (galat) return galat;
    // Barang untuk permintaan stok cabang yang menunggu pembelian: beri tahu gudang bahwa sekarang bisa dikirim.
    const pr = po.prId && repo.state.purchaseRequests.find((x) => x.id === po.prId);
    if (pr?.reqId) repo.pushNotification({ severity: 'info', title: `Barang untuk permintaan ${pr.reqId} sudah datang`, message: 'Setujui & kirim ke cabang dari menu Permintaan Stok Cabang.', targetRoute: '/inventory/mutasi-antar-outlet' });
    repo.save();
    return grn;
  }, { module: 'IN', action: 'create' });

  router.get('/api/purchasing/returns', () => repo.state.purchaseReturns, { module: 'PU', action: 'view' });

  router.post('/api/purchasing/returns', ({ body, user }) => {
    const qty = Number(body.qty || 10);
    const ret = {
      id: `RET-PO-${Date.now().toString().slice(-4)}`,
      date: repo.todayDate(),
      supplier: body.supplier || 'PT Kimia Farma Trading',
      grnNo: body.grnNo || '-',
      itemCode: body.itemCode || 'KFA-93001',
      itemName: body.itemName || 'Amoxicillin 500mg Kaplet',
      batchNo: body.batchNo || '-',
      qty,
      reason: body.reason || 'Kemasan rusak',
      resolution: body.resolution || 'Potong Hutang (Credit Note)',
      status: 'Dikirim ke Supplier'
    };
    repo.adjustBatchStock({
      kfaCode: ret.itemCode,
      itemName: ret.itemName,
      location: 'Gudang Pusat',
      batchNo: ret.batchNo !== '-' ? ret.batchNo : undefined,
      deltaQty: -qty,
      refType: 'Retur Pembelian',
      refNo: ret.id
    });
    repo.state.purchaseReturns.unshift(ret);
    repo.appendAudit(user, 'Purchasing', 'CREATE_PURCHASE_RETURN', `Retur pembelian ${ret.id} (${ret.qty} unit)`);
    repo.save();
    return ret;
  }, { module: 'PU', action: 'create' });
}
