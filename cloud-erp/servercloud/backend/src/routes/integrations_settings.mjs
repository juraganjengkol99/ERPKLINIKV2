import { sendDownload } from '../core/http.mjs';
import { sanitizeOutletForClient, sanitizeUserForClient } from '../core/security.mjs';
import { isMySqlConnected } from '../db/mysql.mjs';
import { periksaCabang, tokenDari } from '../core/sync-auth.mjs';
import { konfirmasiTransfer } from '../core/transfer-stok.mjs';
import { catatPermintaanStok } from './supplychain.mjs';
import { TOPIK_SINKRON } from '../store/repository.mjs';
import { terapkanJasaMedis } from '../core/jasa-medis.mjs';
import { normalSpesialis } from '../core/spesialis.mjs';

// Label penjamin seragam untuk laporan (server lokal SimFaskes mengirim "Umum", "BPJS Kesehatan", "Asuransi Swasta").
const PAYER_LABELS = ['BPJS Kesehatan', 'Umum / Mandiri', 'Asuransi Swasta'];
function normalizePayer(raw) {
  const p = String(raw || '').toLowerCase();
  if (!p) return null;
  if (p.includes('bpjs')) return 'BPJS Kesehatan';
  if (p.includes('asuransi')) return 'Asuransi Swasta';
  return 'Umum / Mandiri';
}

// Honor dokter: cocokkan nama dokter dari server lokal; dokter yang belum terdaftar di ERP dibuatkan baris baru.
// Tanpa nama dokter (kiriman lama), pakai cara lama: dokter pertama di outlet itu.
function findOrCreateDoctorFee(repo, outlet, doctorName) {
  const sameOutlet = (d) => d.outlet.toLowerCase() === outlet.name.toLowerCase();
  const name = String(doctorName || '').trim();
  if (!name) return repo.state.doctorFees.find(sameOutlet) || repo.state.doctorFees[0];
  const key = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  let doc = repo.state.doctorFees.find((d) => sameOutlet(d) && d.doctorName.toLowerCase().replace(/[^a-z0-9]/g, '') === key);
  if (!doc) {
    doc = { doctorName: name, outlet: outlet.name, strSip: '-', patientsCount: 0, visiteCount: 0, feeMillions: 0, status: 'Menunggu Verifikasi' };
    repo.state.doctorFees.push(doc);
  }
  return doc;
}

// Kunjungan per tanggal kunjungan: outlet.visitsByDate['2026-12-02'] = { visits, payer: { 'BPJS Kesehatan': n, ... } }.
// todayVisits / payerVisits (dibaca dashboard) adalah salinan isi tanggal hari ini.
function visitBucket(outlet, date) {
  outlet.visitsByDate = outlet.visitsByDate || {};
  return (outlet.visitsByDate[date] = outlet.visitsByDate[date] || { visits: 0, payer: {} });
}
function syncTodayFromBuckets(outlet, today) {
  const day = outlet.visitsByDate?.[today];
  outlet.todayVisits = day ? day.visits : 0;
  outlet.payerVisits = day ? { ...day.payer } : {};
}
/** Ganti hari (tanggal WIB): pendapatan hari ini mulai nol, kunjungan diambil dari tanggal hari ini. Mengembalikan tanggal hari ini. */
function rollOutletToday(repo, outlet) {
  const today = repo.todayDate();
  // Peralihan dari versi lama (tanpa visitsByDate): angka hari ini yang sudah ada dipindahkan ke tanggal hari ini.
  if (outlet.statsDate === today && !outlet.visitsByDate?.[today] && (outlet.todayVisits || Object.keys(outlet.payerVisits || {}).length)) {
    visitBucket(outlet, today);
    outlet.visitsByDate[today] = { visits: Number(outlet.todayVisits || 0), payer: { ...(outlet.payerVisits || {}) } };
  }
  if (outlet.statsDate !== today) {
    outlet.statsDate = today;
    outlet.todayRevenueMillions = 0;
    // Buang data kunjungan yang lebih tua dari 60 hari supaya berkas state tidak membengkak.
    const batas = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
    for (const d of Object.keys(outlet.visitsByDate || {})) if (d < batas) delete outlet.visitsByDate[d];
    syncTodayFromBuckets(outlet, today);
  }
  return today;
}

export function registerIntegrationsReportsSettingsRoutes(router, repo) {
  // Integrasi: SATUSEHAT & BPJS & Mapping Kode
  router.get('/api/integrations/health', () => {
    const active = repo.state.outlets.filter((o) => o.status !== 'Arsip');
    return {
      outlets: active.map(sanitizeOutletForClient),
      fhirSummary: {
        sent: repo.state.fhirLogs.filter((l) => l.status === 'Terkirim').length,
        failed: repo.state.fhirLogs.filter((l) => l.status !== 'Terkirim').length
      },
      bpjsSummary: {
        success: repo.state.bpjsLogs.filter((l) => l.status === 'Sukses').length,
        pending: repo.state.bpjsLogs.filter((l) => l.status !== 'Sukses').length
      }
    };
  }, { module: 'IT', action: 'view' });

  router.get('/api/integrations/satusehat/logs', () => repo.state.fhirLogs, { module: 'IT', action: 'view' });

  router.post('/api/integrations/satusehat/retry/:id', ({ params, user }) => {
    const log = repo.state.fhirLogs.find((l) => l.id === params.id);
    if (!log) return { status: 404, body: { message: 'Log FHIR tidak ditemukan' } };
    log.httpStatus = 200;
    log.status = 'Terkirim';
    log.responseMessage = `OK · Retry Sukses (FHIR ID: fhir-${Date.now().toString().slice(-5)})`;
    log.timestamp = repo.nowIsoMinute();
    repo.appendSyncLog({
      direction: 'CLOUD -> SATUSEHAT',
      outlet: log.outlet,
      entityType: `FHIR:${log.resourceType}`,
      summary: `Kirim ulang ${log.resourceType} (${log.patientLabel}) berhasil`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'Integrasi', 'RETRY_FHIR', `Kirim ulang FHIR ${log.id} (${log.resourceType})`);
    repo.save();
    return log;
  }, { module: 'IT', action: 'edit' });

  router.get('/api/integrations/mappings', () => repo.state.codeMappings, { module: 'IT', action: 'view' });

  router.post('/api/integrations/mappings', ({ body, user }) => {
    const mapItem = {
      id: `MAP-${Date.now().toString().slice(-4)}`,
      standard: body.standard || 'ICD-10',
      localCode: body.localCode || 'LOK-001',
      localName: body.localName || 'Kode Lokal',
      standardCode: body.standardCode || '',
      standardDisplay: body.standardDisplay || '',
      status: body.standardCode ? 'Terpetakan' : 'Belum Terpetakan'
    };
    repo.state.codeMappings.unshift(mapItem);
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Integrasi', 'CREATE_CODE_MAPPING', `Menambahkan mapping ${mapItem.standard}: ${mapItem.localCode}`);
    repo.save();
    return mapItem;
  }, { module: 'IT', action: 'create' });

  router.put('/api/integrations/mappings/:id', ({ params, body, user }) => {
    const m = repo.state.codeMappings.find((x) => x.id === params.id);
    if (!m) return { status: 404, body: { error: 'Mapping tidak ditemukan' } };
    m.standardCode = body.standardCode ?? m.standardCode;
    m.standardDisplay = body.standardDisplay ?? m.standardDisplay;
    m.status = m.standardCode ? 'Terpetakan' : 'Belum Terpetakan';
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Integrasi', 'UPDATE_CODE_MAPPING', `Update mapping ${m.localCode} -> ${m.standardCode}`);
    repo.save();
    return m;
  }, { module: 'IT', action: 'edit' });

  router.get('/api/integrations/bpjs/monitoring', () => ({
    claims: repo.state.bpjsClaims,
    logs: repo.state.bpjsLogs
  }), { module: 'IT', action: 'view' });

  router.post('/api/integrations/bpjs/retry/:id', ({ params, user }) => {
    const log = repo.state.bpjsLogs.find((l) => l.id === params.id);
    if (!log) return { status: 404, body: { error: 'Log BPJS tidak ditemukan' } };
    log.responseCode = '200';
    log.status = 'Sukses';
    log.message = 'Kirim ulang bridging BPJS berhasil (200 OK)';
    log.timestamp = repo.nowIsoMinute();
    repo.appendAudit(user, 'Integrasi', 'RETRY_BPJS', `Retry log bridging BPJS ${log.refNo}`);
    repo.save();
    return log;
  }, { module: 'IT', action: 'edit' });

  // Two-Way Sync Hub Endpoints (100% compatible with serverlocal!)
  router.get('/api/sync/hub-status', () => ({
    masterVersion: repo.state.masterVersion,
    mysqlConnected: isMySqlConnected(),
    nodes: repo.state.edgeNodes,
    outlets: repo.state.outlets.filter((o) => o.status !== 'Arsip').map(sanitizeOutletForClient),
    logs: repo.state.syncLogs.slice(0, 60)
  }), { module: 'IT', action: 'view' });

  router.post('/api/sync/broadcast-master', ({ user }) => {
    const ver = repo.bumpMasterVersion();
    for (const node of repo.state.edgeNodes) {
      if (node.status === 'Online') node.masterVersionAck = ver;
    }
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: 'Semua Outlet',
      entityType: 'MasterBroadcast',
      summary: `Broadcast paket master data & tarif terbaru (v${ver})`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'Integrasi', 'BROADCAST_MASTER', `Broadcast master data v${ver} ke seluruh cabang`);
    repo.save();
    return { success: true, masterVersion: ver };
  }, { module: 'IT', action: 'edit' });

  router.post('/api/sync/status', ({ body, req }) => {
    const { outlet, error } = periksaCabang(repo, { outletId: body.outletId, outletName: body.outletName, token: tokenDari(req) });
    if (error) return error;
    if (outlet) {
      outlet.isOnline = Boolean(body.isOnline);
      outlet.connectionLabel = outlet.isOnline ? 'Online' : 'Offline';
      outlet.connectionStatus = outlet.isOnline ? 'ok' : 'bad';
      outlet.pendingSyncCount = Number(body.pendingCount || 0);
      outlet.lastSync = outlet.isOnline ? 'Baru saja' : 'Terputus (Offline)';
      outlet.satuSehatLabel = outlet.pendingSyncCount > 0 ? `${outlet.pendingSyncCount} antre` : 'Terkirim';
      outlet.satuSehatStatus = outlet.pendingSyncCount > 0 ? 'warn' : 'ok';
      outlet.bpjsStatus = outlet.isOnline ? 'ok' : 'warn';
      outlet.bpjsLabel = outlet.isOnline
        ? outlet.type === 'Apotek' ? 'PRB aktif' : outlet.type === 'Klinik Pratama' ? 'P-Care aktif' : 'VClaim aktif'
        : outlet.type === 'Apotek' ? 'PRB tertunda' : outlet.type === 'Klinik Pratama' ? 'P-Care tertunda' : 'VClaim tertunda';

      const node = repo.state.edgeNodes.find((n) => n.outletId === outlet.outletId);
      if (node) {
        node.status = outlet.isOnline ? 'Online' : 'Offline';
        node.lastHeartbeat = outlet.isOnline ? 'Baru saja' : 'Terputus';
      }

      if (outlet.isOnline) {
        repo.state.users.forEach((u) => {
          if (u.outlet.toLowerCase() === outlet.name.toLowerCase() && u.syncStatus !== 'Tersinkron') {
            u.syncStatus = 'Tersinkron';
          }
        });
      }
      // Detak rutin dari server lokal: ganti hari juga terjadi walau belum ada transaksi baru.
      rollOutletToday(repo, outlet);
      repo.save();
    }
    return { success: true, masterVersion: repo.state.masterVersion, outlet: outlet ? sanitizeOutletForClient(outlet) : null };
  }, { public: true });

  router.post('/api/sync/push', ({ body, req }) => {
    const { outlet, error } = periksaCabang(repo, { outletId: body.outletId, outletName: body.outletName, token: tokenDari(req) });
    if (error) return error;
    const items = Array.isArray(body.items) ? body.items : [];
    if (outlet) {
      outlet.isOnline = true;
      outlet.connectionLabel = 'Online';
      outlet.connectionStatus = 'ok';
      outlet.lastSync = 'Baru saja';
      outlet.pendingSyncCount = 0;
      outlet.satuSehatLabel = 'Terkirim';
      outlet.satuSehatStatus = 'ok';
      outlet.bpjsStatus = 'ok';
      outlet.bpjsLabel = outlet.type === 'Apotek' ? 'PRB aktif' : outlet.type === 'Klinik Pratama' ? 'P-Care aktif' : 'VClaim aktif';

      const node = repo.state.edgeNodes.find((n) => n.outletId === outlet.outletId);
      if (node) {
        node.status = 'Online';
        node.lastHeartbeat = 'Baru saja';
        node.masterVersionAck = repo.state.masterVersion;
      }

      const today = rollOutletToday(repo, outlet);
      if (!Array.isArray(repo.state.processedSyncIds)) repo.state.processedSyncIds = [];
      const processed = new Set(repo.state.processedSyncIds);

      for (const item of items) {
        // Kiriman ulang (misalnya jawaban sebelumnya hilang di jaringan) tidak dihitung dua kali.
        if (item.id && processed.has(item.id)) continue;
        if (item.id) {
          processed.add(item.id);
          repo.state.processedSyncIds.push(item.id);
        }
        // Kiriman non-transaksi (audit log, SIPNAP, konfirmasi transfer, pemakaian promo): tidak dihitung kunjungan/pendapatan.
        if (prosesKirimanKhusus(outlet, item)) continue;

        const payer = normalizePayer(item.payer);
        // Kunjungan dihitung pada tanggal kunjungannya (booking hari lain masuk ke tanggal itu), bukan tanggal kirim.
        const visitDate = /^\d{4}-\d{2}-\d{2}$/.test(String(item.visitDate || '')) ? item.visitDate : today;
        if (['Pendaftaran', 'Kunjungan', 'Penjualan', 'Rawat Jalan', 'Rawat Inap'].includes(item.entityType)) {
          const day = visitBucket(outlet, visitDate);
          day.visits += 1;
          if (payer && item.entityType !== 'Penjualan') day.payer[payer] = (day.payer[payer] || 0) + 1;
        }
        // Koreksi dari server lokal: kunjungan batal / pasien tidak datang.
        if (item.entityType === 'Pembatalan') {
          const day = visitBucket(outlet, visitDate);
          day.visits = Math.max(0, day.visits - 1);
          if (payer && day.payer[payer]) day.payer[payer] -= 1;
        }
        // Kiriman yang menyertakan kolom doctorName = null artinya memang tanpa dokter (mis. admisi tanpa DPJP): honor tidak dicatat.
        // Kiriman lama tanpa kolom itu tetap memakai aturan lama (dokter pertama di outlet).
        const tanpaDokter = Object.prototype.hasOwnProperty.call(item, 'doctorName') && !item.doctorName;
        if (!tanpaDokter && ['Rawat Jalan', 'Pembayaran Rawat Jalan', 'Rawat Inap', 'Visite Dokter'].includes(item.entityType)) {
          const doc = findOrCreateDoctorFee(repo, outlet, item.doctorName);
          if (doc) {
            doc.patientsCount += 1;
            if (item.entityType === 'Visite Dokter') doc.visiteCount += 1;
            doc.feeMillions = Number((doc.feeMillions + 0.15).toFixed(2));
          }
        }
        const amt = Number(item.amountMillions || 0);
        if (amt > 0) {
          const amtRp = Math.round(amt * 1_000_000);
          outlet.todayRevenueMillions = Number((Number(outlet.todayRevenueMillions || 0) + amt).toFixed(2));
          repo.postJournal({
            outlet: outlet.name,
            source: 'Auto-Sync',
            description: item.summary,
            lines: [
              { accountCode: '1101', debit: amtRp, credit: 0 },
              { accountCode: outlet.type === 'Apotek' ? '4102' : '4101', debit: 0, credit: amtRp }
            ]
          });
        }
        // Nilai negatif = koreksi dari server lokal (mis. batal bayar yang disetujui kepala klinik):
        // pendapatan hari itu dikurangi dan dibuat jurnal pembalik (pendapatan di-debit, kas di-kredit).
        if (amt < 0) {
          const amtRp = Math.round(-amt * 1_000_000);
          outlet.todayRevenueMillions = Number(Math.max(0, Number(outlet.todayRevenueMillions || 0) + amt).toFixed(2));
          repo.postJournal({
            outlet: outlet.name,
            source: 'Auto-Sync',
            description: item.summary,
            lines: [
              { accountCode: outlet.type === 'Apotek' ? '4102' : '4101', debit: amtRp, credit: 0 },
              { accountCode: '1101', debit: 0, credit: amtRp }
            ]
          });
        }
        repo.appendSyncLog({
          id: item.id,
          direction: 'LOKAL -> CLOUD',
          outlet: outlet.name,
          entityType: item.entityType || 'Transaksi',
          summary: item.summary || 'Sinkronisasi data cabang',
          status: 'Tersinkron'
        });
      }

      if (repo.state.processedSyncIds.length > 5000) {
        repo.state.processedSyncIds = repo.state.processedSyncIds.slice(-5000);
      }
      syncTodayFromBuckets(outlet, today);
      repo.state.users.forEach((u) => {
        if (u.outlet.toLowerCase() === outlet.name.toLowerCase()) u.syncStatus = 'Tersinkron';
      });
      repo.save();
    }
    return {
      acceptedIds: items.map((i) => i.id),
      masterVersion: repo.state.masterVersion,
      outlet: outlet ? sanitizeOutletForClient(outlet) : null
    };
  }, { public: true });

  router.get('/api/sync/pull', ({ query, req }) => {
    const { outlet, error } = periksaCabang(repo, { outletId: query.get('outletId'), outletName: query.get('outletName'), token: tokenDari(req) });
    if (error) return error;
    if (!outlet) return { status: 404, body: { message: 'Cabang tidak dikenal di pusat. Periksa Outlet:ErpId / ErpNama.' } };
    const outletName = outlet.name;
    const outletId = outlet.outletId;
    // Tarik sebagian: cabang mengirim versi terakhir yang sudah ia terapkan; hanya jenis data yang berubah sesudahnya
    // yang dikirim (bagian lain bernilai null). Tanpa sejakVersi / versi tidak masuk akal = kirim semua.
    const sejak = Number(query.get('sejakVersi') || 0);
    const versiTopik = repo.state.topicVersions || {};
    const full = !(sejak > 0) || sejak > Number(repo.state.masterVersion || 0);
    const ikut = (t) => full || Number(versiTopik[t] ?? repo.state.masterVersion) > sejak;
    const outletUsers = outletName
      ? repo.state.users.filter(
          (u) =>
            u.outlet.toLowerCase() === outletName.toLowerCase() ||
            u.outlet === 'Semua' ||
            (u.allowedOutlets || []).some((ao) => ao.toLowerCase() === outletName.toLowerCase())
        )
      : repo.state.users;
    const approvedTransfers = repo.state.approvedTransfers.filter(
      (t) =>
        t.outletId.toLowerCase() === outletId.toLowerCase() ||
        t.outletName.toLowerCase() === outletName.toLowerCase()
    );
    const stockRequests = repo.state.stockRequests.filter(
      (r) =>
        r.outletId.toLowerCase() === outletId.toLowerCase() ||
        r.outletName.toLowerCase() === outletName.toLowerCase()
    );
    const template = outlet
      ? repo.state.outletTemplates.find((t) => t.outletType === outlet.type) ||
        repo.state.outletTemplates.find((t) => outlet.type && t.outletType.startsWith(outlet.type))
      : null;

    const outletType = outlet?.type || '';
    const serviceScope = outlet?.serviceScope ||
      (outletType.includes('Apotek')
        ? 'APOTEK'
        : outletType.includes('Rawat Jalan') && !outletType.includes('Rawat Inap')
        ? 'RJ_ONLY'
        : 'RI_RJ');

    return {
      masterVersion: repo.state.masterVersion,
      full,
      sections: TOPIK_SINKRON.filter(ikut),
      outletType,
      serviceScope,
      outlet: ikut('outlet') ? { ...sanitizeOutletForClient(outlet), serviceScope } : null,
      // Hash reset password dari Super Admin ikut dikirim hanya untuk akun outlet ini.
      outletUsers: ikut('akun') ? outletUsers.map((u) => ({ ...sanitizeUserForClient(u), cabangPasswordReset: u.cabangPasswordReset || null })) : null,
      inventory: ikut('obat') ? repo.state.inventoryItems : null,
      // Master dokter pusat: cabang tidak bisa menambah/mengubah data dokter, hanya mengatur jadwal praktiknya.
      doctors: ikut('dokter') ? masterDokter(repo.state) : null,
      approvedTransfers,
      stockRequests,
      templateModules: template?.modules || [],
      tariffs: ikut('tarif') ? repo.state.systemTariffs : null,
      promos: ikut('promo') ? promoUntuk(outlet) : null,
      // Dokumen transfer stok untuk cabang ini (90 hari terakhir); cabang menyimpan yang belum ada (idempoten per id).
      transfers: ikut('transfer') ? repo.state.stockTransfers.filter((t) => t.outletId === outlet.outletId).slice(0, 200) : null
    };
  }, { public: true });

  /** Promo yang berlaku untuk satu cabang (aktif, belum lewat periode). Bentuk dinormalkan untuk server cabang. */
  function promoUntuk(outlet) {
    const hariIni = repo.todayDate();
    return (repo.state.promosPackages || [])
      .filter((p) => p.status === 'Aktif' && String(p.validUntil || '9999-12-31') >= hariIni)
      .filter((p) => !Array.isArray(p.outlets) || !p.outlets.length || p.outlets.includes('Semua')
        || p.outlets.some((o) => String(o).toLowerCase() === outlet.name.toLowerCase()))
      .map((p) => ({
        id: p.id, code: p.code, name: p.name, type: p.type || '', description: p.description || '',
        appliesTo: p.appliesTo || (/paket|layanan|mcu/i.test(String(p.type)) ? 'Layanan' : 'Obat'),
        discountType: /nominal/i.test(String(p.discountType)) ? 'Nominal' : 'Persen',
        discountValue: Number(p.discountValue || 0), finalPriceRp: Number(p.finalPriceRp || 0),
        minPurchaseRp: Number(p.minPurchaseRp || 0), maxDiscountRp: Number(p.maxDiscountRp || 0),
        startDate: p.startDate || null, validUntil: p.validUntil || null,
        itemCodes: Array.isArray(p.itemCodes) ? p.itemCodes : [], categories: Array.isArray(p.categories) ? p.categories : []
      }));
  }

  /** Kiriman cabang yang bukan transaksi kasir. true = sudah ditangani di sini. */
  function prosesKirimanKhusus(outlet, item) {
    const data = item.payload && typeof item.payload === 'object' ? item.payload : null;
    switch (item.entityType) {
      case 'Audit Log':
        if (data) {
          repo.state.branchAuditLogs.unshift({ id: item.id, outletId: outlet.outletId, outletName: outlet.name, ...data });
          if (repo.state.branchAuditLogs.length > 10000) repo.state.branchAuditLogs.length = 10000;
        }
        return true;
      case 'Laporan SIPNAP': {
        if (!data?.bulan) return true;
        const lama = repo.state.sipnapReports.findIndex((r) => r.outletId === outlet.outletId && r.bulan === data.bulan);
        const laporan = { id: item.id, outletId: outlet.outletId, outletName: outlet.name, receivedAt: repo.nowIsoMinute(), ...data };
        if (lama >= 0) repo.state.sipnapReports[lama] = laporan; else repo.state.sipnapReports.unshift(laporan);
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'Laporan SIPNAP', summary: item.summary || `SIPNAP ${data.bulan}`, status: 'Tersinkron' });
        return true;
      }
      case 'Konfirmasi Transfer': {
        const hasil = konfirmasiTransfer(repo, outlet, data);
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'Konfirmasi Transfer', summary: item.summary || '', status: hasil.ok ? 'Tersinkron' : `Ditolak: ${hasil.alasan}` });
        return true;
      }
      case 'Permintaan Stok': {
        // Dari Farmasi/Apoteker cabang lewat antrean sinkron (token cabang). Idempoten per reqId.
        const hasil = catatPermintaanStok(repo, outlet, data || {});
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'Permintaan Stok', summary: item.summary || '', status: hasil.galat ? `Ditolak: ${hasil.galat}` : 'Tersinkron' });
        return true;
      }
      case 'Retur ke Pusat': {
        // Obat dikembalikan apotek cabang ke Gudang Pusat. Masuk ke lokasi "Retur Cabang" (karantina, tidak ikut stok jual gudang)
        // sampai diperiksa tim gudang; diteruskan ke PBF lewat retur pembelian bila perlu. Idempoten per returId.
        if (!data?.returId || repo.state.returCabang.some((r) => r.id === data.returId)) return true;
        const items = (Array.isArray(data.items) ? data.items : []).filter((i) => i.itemCode && Number(i.qty) > 0);
        for (const it of items)
          repo.adjustBatchStock({ kfaCode: it.itemCode, itemName: it.itemName || it.itemCode, location: 'Retur Cabang', batchNo: it.batchNo, expiredDate: it.expiredDate,
            deltaQty: Math.round(Number(it.qty)), refType: `Retur dari ${outlet.name}`, refNo: data.returId });
        repo.state.returCabang.unshift({ id: data.returId, outletId: outlet.outletId, outletName: outlet.name, receivedAt: repo.nowIsoMinute(),
          alasan: String(data.alasan || '').slice(0, 300), oleh: String(data.oleh || '').slice(0, 150), items, status: 'Diterima (karantina)' });
        repo.pushNotification({ severity: 'warn', title: `Retur obat dari ${outlet.name}`, message: `${items.length} batch dikembalikan: ${data.alasan || '-'}`, targetRoute: '/inventory/batch-expired' });
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'Retur ke Pusat', summary: item.summary || '', status: 'Tersinkron' });
        return true;
      }
      case 'Jasa Medis':
      case 'Jasa Medis Batal': {
        // Fee tindakan per petugas → langsung masuk jasa medis payroll (koreksi bila tindakan dibatalkan di cabang).
        const hasil = terapkanJasaMedis(repo, outlet, data, item.entityType === 'Jasa Medis Batal');
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: item.entityType, summary: item.summary || '', status: hasil.ok ? 'Tersinkron' : `Ditolak: ${hasil.alasan}` });
        return true;
      }
      case 'Rincian Pembayaran':
      case 'Rincian Pembayaran Batal': {
        // Split payment: rincian per baris pembayaran (metode, nominal, no. referensi) untuk rekonsiliasi Keuangan. Idempoten per (cabang, ref).
        repo.state.paymentLines ??= [];
        const batal = item.entityType === 'Rincian Pembayaran Batal';
        if (data?.ref) {
          if (batal) {
            for (const p of repo.state.paymentLines) if (p.ref === data.ref && p.outletId === outlet.outletId && p.status === 'Aktif') { p.status = 'Batal'; p.cancelledAt = repo.nowIsoMinute(); p.cancelReason = data.alasan || null; }
          } else if (!repo.state.paymentLines.some((p) => p.ref === data.ref && p.outletId === outlet.outletId && p.status === 'Aktif')) {
            for (const b of Array.isArray(data.baris) ? data.baris : []) {
              repo.state.paymentLines.unshift({
                id: `PL-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase(), ref: data.ref, outletId: outlet.outletId, outlet: outlet.name,
                nomor: data.nomor || '-', context: data.konteks || '-', paidAt: data.waktu || repo.nowIsoMinute(), method: b.metode, amountRp: Number(b.nominal || 0),
                receivedRp: Number(b.diterima || 0), changeRp: Number(b.kembalian || 0), reference: b.noReferensi || null, status: 'Aktif'
              });
            }
            if (repo.state.paymentLines.length > 50000) repo.state.paymentLines.length = 50000;
          }
        }
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: item.entityType, summary: item.summary || '', status: 'Tersinkron' });
        return true;
      }
      case 'Penilaian Pasien': {
        // Penilaian kepuasan pasien dari cabang → modul survei Marketing & CRM (komentar hanya terlihat di ERP). Idempoten per (cabang, ref).
        repo.state.satisfactionSurveys ??= [];
        if (data?.ref && !repo.state.satisfactionSurveys.some((x) => x.ref === data.ref && x.outletId === outlet.outletId)) {
          const rating = Math.max(1, Math.min(5, Number(data.rating) || 0));
          repo.state.satisfactionSurveys.unshift({
            id: `SRV-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.toUpperCase(), ref: data.ref, outletId: outlet.outletId,
            date: data.date || repo.todayDate(), outlet: outlet.name, poliDoctor: data.layanan || '-', patientName: data.patientName || '-',
            rating, nps: null, aspek: data.aspek || null, comment: data.comment || '', channel: data.kanal || 'LINK',
            followUpStatus: rating <= 3 ? 'Belum Ditindaklanjuti' : 'Tidak Perlu'
          });
        }
        repo.appendSyncLog({ id: item.id, direction: 'LOKAL -> CLOUD', outlet: outlet.name, entityType: 'Penilaian Pasien', summary: item.summary || '', status: 'Tersinkron' });
        return true;
      }
      case 'Pemakaian Promo': {
        const p = (repo.state.promosPackages || []).find((x) => x.id === data?.promoId);
        if (p) p.quotaUsed = Number(p.quotaUsed || 0) + 1;
        return true;
      }
      default:
        return false;
    }
  }

  // Laporan dari cabang yang dikirim lewat antrean kiriman.
  router.get('/api/reports/sipnap-cabang', () => repo.state.sipnapReports, { module: 'LP', action: 'view' });
  router.get('/api/settings/audit-cabang', ({ query }) => {
    const outlet = query.get('outletId');
    return repo.state.branchAuditLogs.filter((a) => !outlet || a.outletId === outlet).slice(0, 500);
  }, { module: 'PS', action: 'view' });

  /**
   * Master dokter dari data HR pusat: pegawai berjabatan dokter + kredensial (STR/SIP). Dicocokkan lewat nama
   * (tanpa gelar). Nonaktif bila pegawai nonaktif atau SIP kedaluwarsa (tidak boleh praktik).
   */
  function masterDokter(state) {
    const kunciNama = (n) => String(n || '').toLowerCase().split(',')[0].replace(/\b(dr|drg|dr\.|drg\.)\b\.?/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
    const dokter = (teks) => /dokter|\bdrg?\b/i.test(String(teks || ''));
    const kredensial = (state.medicalCredentials || []).filter((c) => dokter(c.profession));
    const hasil = new Map();
    for (const e of (state.employees || []).filter((e) => dokter(e.position) || /^drg?\.?\s/i.test(String(e.name || '')))) {
      const c = kredensial.find((k) => kunciNama(k.staffName) === kunciNama(e.name));
      hasil.set(kunciNama(e.name), {
        id: e.id, name: e.name, nik: e.nik || null, strNo: c?.strNo || null, sipNo: c?.sipNo || null,
        specialization: e.specialty || normalSpesialis(`${e.position || ''} ${e.name || ''} ${c?.profession || ''}`), outlet: e.outlet || c?.outlet || '', outlets: e.allowedOutlets || [],
        active: e.status !== 'Nonaktif' && (!c || c.status !== 'Expired')
      });
    }
    // Dokter yang baru tercatat di kredensial (belum ada data pegawai) tetap dikirim.
    for (const c of kredensial) {
      if (hasil.has(kunciNama(c.staffName))) continue;
      hasil.set(kunciNama(c.staffName), {
        id: c.id, name: c.staffName, nik: null, strNo: c.strNo || null, sipNo: c.sipNo || null, specialization: normalSpesialis(`${c.profession || ''} ${c.staffName || ''}`),
        outlet: c.outlet || '', outlets: [], active: c.status !== 'Expired'
      });
    }
    return [...hasil.values()];
  }

  // Laporan Konsolidasi
  router.get('/api/reports/executive', () => {
    const activeOutlets = repo.state.outlets.filter((o) => o.status !== 'Arsip');
    const totalRevenueMillions = Number(activeOutlets.reduce((s, o) => s + Number(o.todayRevenueMillions || 0), 0).toFixed(2));
    const totalVisits = activeOutlets.reduce((s, o) => s + Number(o.todayVisits || 0), 0);
    const totalStockValueRp = repo.state.inventoryItems.reduce((s, i) => s + Number(i.centralStock || 0) * Number(i.hnaPrice || 1500), 0);
    const compliantCreds = repo.state.medicalCredentials.filter((c) => c.status === 'Aktif').length;
    const totalCreds = repo.state.medicalCredentials.length;

    // Bauran penjamin dari data kunjungan yang dikirim server lokal (payerVisits per outlet).
    // Bila belum ada data terstruktur sama sekali, pakai perkiraan lama.
    const today = repo.todayDate();
    const payerCounts = Object.fromEntries(PAYER_LABELS.map((p) => [p, 0]));
    for (const o of activeOutlets) {
      if (o.statsDate !== today) continue;
      for (const [p, n] of Object.entries(o.payerVisits || {})) payerCounts[p] = (payerCounts[p] || 0) + Number(n || 0);
    }
    const payerTotal = Object.values(payerCounts).reduce((s, n) => s + n, 0);
    const payerMix = payerTotal > 0
      ? PAYER_LABELS.map((p) => ({ payer: p, sharePercent: Math.round((payerCounts[p] / payerTotal) * 100), visits: payerCounts[p] }))
      : [
          { payer: 'BPJS Kesehatan', sharePercent: 58, visits: Math.round(totalVisits * 0.58) },
          { payer: 'Umum / Mandiri', sharePercent: 31, visits: Math.round(totalVisits * 0.31) },
          { payer: 'Asuransi Swasta', sharePercent: 11, visits: Math.max(0, totalVisits - Math.round(totalVisits * 0.89)) }
        ];

    return {
      visitsRevenue: {
        totalVisits,
        totalRevenueMillions,
        payerMix,
        byOutlet: activeOutlets.map(sanitizeOutletForClient)
      },
      bpjsClaims: repo.state.bpjsClaims,
      scorecard: {
        totalStockValueRp,
        hrCompliancePercent: totalCreds > 0 ? Math.round((compliantCreds / totalCreds) * 100) : 100,
        totalDoctorFeesMillions: Number(repo.state.doctorFees.reduce((s, d) => s + Number(d.feeMillions || 0), 0).toFixed(2)),
        cashBalanceRp: repo.state.cashBankAccounts.reduce((s, a) => s + Number(a.balanceRp || 0), 0)
      },
      regulatory: {
        topDiseases: [
          { icd10: 'J06.9', name: 'Infeksi Saluran Pernapasan Akut (ISPA)', cases: 112, outlets: 'Klinik Utama & Pratama' },
          { icd10: 'I10', name: 'Hipertensi Esensial (Primer)', cases: 84, outlets: 'Semua Klinik & PRB Apotek' },
          { icd10: 'E11.9', name: 'Diabetes Mellitus Tipe 2 Tanpa Komplikasi', cases: 61, outlets: 'Klinik Utama & PRB Apotek' },
          { icd10: 'K29.7', name: 'Gastritis & Dispepsia', cases: 48, outlets: 'Klinik Pratama' }
        ],
        sipnapSummary: repo.state.inventoryItems
          .filter((i) => i.isNarcotic)
          .map((i) => ({ code: i.code, name: i.name, centralStock: i.centralStock, unit: i.unit, status: 'Tercatat SIPNAP' })),
        sirsRlSummary: [
          { code: 'RL 1.2', title: 'Indikator Pelayanan Rawat Inap (BOR / ALOS)', value: 'BOR 78% · ALOS 3,2 Hari (Klinik Utama)' },
          { code: 'RL 5.3', title: 'Daftar 10 Besar Penyakit Rawat Jalan', value: '412 Kunjungan Terkode ICD-10' },
          { code: 'KEMENKES-B3', title: 'Pelaporan Limbah Medis & Kalibrasi Alkes', value: `${repo.state.outletPermits.length} Izin Terpantau` }
        ]
      }
    };
  }, { module: 'LP', action: 'view' });

  // Pengaturan Sistem
  router.get('/api/settings/general', () => ({
    general: repo.state.generalSettings,
    tariffs: repo.state.systemTariffs
  }), { module: 'PS', action: 'view' });

  router.put('/api/settings/general', ({ body, user }) => {
    if (body.ppnPersen !== undefined) {
      const t = Number(body.ppnPersen);
      if (!Number.isFinite(t) || t < 0 || t > 100) return { status: 400, body: { message: 'Tarif PPN harus angka 0 sampai 100 (%).' } };
      body.ppnPersen = t;
    }
    for (const k of ['companyEmail', 'companyWebsite']) if (body[k] !== undefined) body[k] = String(body[k] || '').trim().slice(0, 150);
    Object.assign(repo.state.generalSettings, body);
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Pengaturan Sistem', 'UPDATE_GENERAL_SETTINGS', 'Memperbarui profil grup & referensi umum');
    repo.save();
    return repo.state.generalSettings;
  }, { module: 'PS', action: 'edit' });

  // Aturan jasa medis per tarif (tindakan): NOMINAL rupiah atau PERSEN dari tarif, dibagi per peran (porsi %, jumlah porsi bebas).
  const isiTarifLanjutan = (t, body) => {
    if (body.roomClass !== undefined) t.roomClass = String(body.roomClass || '').trim() || null;
    if (body.icd9 !== undefined) t.icd9 = String(body.icd9 || '').trim() || null;
    if (body.contexts !== undefined) {
      const k = (Array.isArray(body.contexts) ? body.contexts : []).filter((x) => ['RJ', 'IGD', 'RI'].includes(x));
      if (t.category === 'Tindakan' && k.length === 0) return 'Pilih minimal satu konteks layanan tindakan (rawat jalan, IGD, rawat inap).';
      t.contexts = [...new Set(k)];
    }
    if (body.feeType !== undefined) {
      const jenis = ['NOMINAL', 'PERSEN'].includes(body.feeType) ? body.feeType : null;
      const nilai = Number(body.feeValue || 0);
      if (jenis === 'PERSEN' && (nilai < 0 || nilai > 100)) return 'Persentase jasa medis 0 sampai 100.';
      if (jenis && nilai < 0) return 'Nilai jasa medis tidak boleh negatif.';
      const porsi = {};
      for (const [peran, v] of Object.entries(body.feeShares || {})) {
        const n = Number(v);
        if (!['Dokter', 'Perawat'].includes(peran)) return 'Peran porsi jasa medis hanya Dokter atau Perawat.';
        if (n > 0) porsi[peran] = n;
      }
      if (jenis && Object.keys(porsi).length === 0) return 'Isi porsi jasa medis minimal untuk satu peran (Dokter/Perawat).';
      t.feeType = jenis; t.feeValue = jenis ? nilai : 0; t.feeShares = jenis ? porsi : null;
    }
    return null;
  };

  router.post('/api/settings/tariffs', ({ body, user }) => {
    const t = {
      id: `TRF-${Date.now().toString().slice(-4)}`,
      code: body.code || `LAY-${Date.now().toString().slice(-4)}`,
      name: body.name || 'Layanan Medis Baru',
      category: body.category || 'Tindakan',
      basePriceRp: Number(body.basePriceRp || 100000),
      bpjsTariffRp: Number(body.bpjsTariffRp || 75000),
      applicableTo: body.applicableTo || 'Semua Klinik',
      status: 'Aktif'
    };
    if (repo.state.systemTariffs.some((x) => x.code === t.code)) return { status: 409, body: { error: `Kode tarif ${t.code} sudah dipakai` } };
    const galat = isiTarifLanjutan(t, body);
    if (galat) return { status: 400, body: { error: galat } };
    repo.state.systemTariffs.unshift(t);
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Pengaturan Sistem', 'CREATE_TARIFF', `Menambah tarif ${t.code} - ${t.name}`);
    repo.save();
    return t;
  }, { module: 'PS', action: 'create' });

  router.put('/api/settings/tariffs/:id', ({ params, body, user }) => {
    const t = repo.state.systemTariffs.find((x) => x.id === params.id);
    if (!t) return { status: 404, body: { error: 'Tarif tidak ditemukan' } };
    Object.assign(t, {
      name: body.name ?? t.name,
      category: body.category ?? t.category,
      basePriceRp: body.basePriceRp !== undefined ? Number(body.basePriceRp) : t.basePriceRp,
      bpjsTariffRp: body.bpjsTariffRp !== undefined ? Number(body.bpjsTariffRp) : t.bpjsTariffRp,
      applicableTo: body.applicableTo ?? t.applicableTo,
      status: body.status ?? t.status
    });
    const galat = isiTarifLanjutan(t, body);
    if (galat) return { status: 400, body: { error: galat } };
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'Pengaturan Sistem', 'UPDATE_TARIFF', `Memperbarui tarif ${t.code}`);
    repo.save();
    return t;
  }, { module: 'PS', action: 'edit' });

  router.get('/api/settings/security', () => ({
    policy: repo.state.securityPolicy,
    sessions: repo.state.activeSessions
  }), { module: 'PS', action: 'view' });

  router.put('/api/settings/security', ({ body, user }) => {
    Object.assign(repo.state.securityPolicy, body);
    repo.appendAudit(user, 'Pengaturan Sistem', 'UPDATE_SECURITY_POLICY', 'Memperbarui kebijakan keamanan sistem');
    repo.save();
    return repo.state.securityPolicy;
  }, { module: 'PS', action: 'edit' });

  router.get('/api/settings/audit-trail', ({ query }) => {
    const mod = query.get('module') || 'Semua';
    let list = repo.state.auditTrails;
    if (mod !== 'Semua') {
      list = list.filter((a) => a.module === mod);
    }
    return list;
  }, { module: 'PS', action: 'view' });

  router.get('/api/settings/backups', () => ({
    snapshots: repo.state.backupSnapshots,
    edgeNodes: repo.state.edgeNodes
  }), { module: 'PS', action: 'view' });

  router.post('/api/settings/backups', ({ user }) => {
    const id = `BKP-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12)}`;
    const jsonPayload = JSON.stringify(repo.state, null, 2);
    const sizeKb = Math.max(1, Math.round(Buffer.byteLength(jsonPayload) / 1024));
    const snap = {
      id,
      createdAt: new Date().toISOString().slice(0, 19).replace('T', ' '),
      type: 'Manual Cloud Backup',
      sizeKb,
      dbEngine: isMySqlConnected() ? 'MySQL + JSON Snapshot' : 'JSON Snapshot',
      status: 'Sukses'
    };
    repo.state.backupSnapshots.unshift(snap);
    repo.appendAudit(user, 'Pengaturan Sistem', 'CREATE_BACKUP', `Membuat snapshot backup ${id} (${sizeKb} KB)`);
    repo.save(false);
    return snap;
  }, { module: 'PS', action: 'create' });

  router.get('/api/settings/backups/:id/download', ({ params, res }) => {
    const content = JSON.stringify(repo.state, null, 2);
    sendDownload(res, content, 'application/json', `${params.id}.json`);
    return { __handled: true };
  }, { module: 'PS', action: 'export' });

  router.post('/api/settings/backups/:id/restore', ({ params, user }) => {
    repo.appendAudit(user, 'Pengaturan Sistem', 'RESTORE_BACKUP', `Simulasi verifikasi & pemulihan snapshot ${params.id}`);
    repo.save(false);
    return { success: true, message: `Integritas snapshot ${params.id} terverifikasi dan siap dipulihkan.` };
  }, { module: 'PS', action: 'approve' });

  router.get('/api/settings/edge-nodes', () => repo.state.edgeNodes, { module: 'PS', action: 'view' });

  router.post('/api/settings/edge-nodes/:id/command', ({ params, body, user }) => {
    const node = repo.state.edgeNodes.find((n) => n.outletId === params.id);
    if (!node) return { status: 404, body: { error: 'Node server lokal tidak ditemukan' } };
    const cmd = body.command || 'FORCE_SYNC';
    node.lastHeartbeat = 'Baru saja (Command Executed)';
    node.masterVersionAck = repo.state.masterVersion;
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: node.outletName,
      entityType: 'RemoteCommand',
      summary: `Eksekusi perintah remote ${cmd} ke server lokal ${node.outletName}`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'Pengaturan Sistem', 'EDGE_COMMAND', `Mengirim perintah ${cmd} ke ${node.outletName}`);
    repo.save();
    return { success: true, node };
  }, { module: 'PS', action: 'edit' });
}
