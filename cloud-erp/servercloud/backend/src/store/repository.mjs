import fs from 'node:fs';
import path from 'node:path';
import { createDefaultState } from './seed.mjs';
import { hashPassword, encryptSecret, isMaskedValue } from '../core/security.mjs';
import { initMySqlSchema, syncStateToMySql } from '../db/mysql.mjs';
import { migrasiPengadaan } from '../core/pengadaan.mjs';
import { pegawaiDokter, normalSpesialis } from '../core/spesialis.mjs';

/** Jenis data master yang ditarik cabang dari pusat. */
export const TOPIK_SINKRON = ['akun', 'obat', 'dokter', 'tarif', 'promo', 'transfer', 'outlet'];

export class StoreRepository {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.backupDir = path.join(dataDir, 'backups');
    this.stateFile = path.join(dataDir, 'cloud_state.json');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.backupDir, { recursive: true });
    this.pendengar = [];
    this.state = this.loadAndMigrate();
  }

  loadAndMigrate() {
    const defaults = createDefaultState();
    let current = null;

    if (fs.existsSync(this.stateFile)) {
      try {
        current = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      } catch {
        current = null;
      }
    }

    if (!current || !Array.isArray(current.outlets)) {
      this.state = defaults;
      this.save(false);
      return defaults;
    }

    // Merge any missing top-level collections without overwriting existing runtime data
    for (const [key, val] of Object.entries(defaults)) {
      if (current[key] === undefined) {
        current[key] = structuredClone(val);
      }
    }

    // Tambahkan role bawaan yang belum ada (mis. Super Admin, Manajer Inventory/GA/Marketing/IT) tanpa mengubah role yang sudah diatur.
    for (const role of defaults.rolePermissions) {
      if (!current.rolePermissions.some((r) => r.role.toLowerCase() === role.role.toLowerCase())) current.rolePermissions.push(structuredClone(role));
    }

    // Sinkron realtime: versi per jenis data + koleksi baru (dokumen transfer stok, laporan & audit dari cabang).
    current.topicVersions ??= Object.fromEntries(TOPIK_SINKRON.map((t) => [t, Number(current.masterVersion || 1)]));
    current.stockTransfers ??= [];
    current.branchAuditLogs ??= [];
    current.sipnapReports ??= [];

    // Alur pengadaan baru (PR gudang → PO purchasing → approval keuangan/owner → GRN gudang → bayar keuangan).
    migrasiPengadaan(current);
    // Pemisahan tugas (sekali): Purchasing hanya MELIHAT Inventory; PR & terima barang dikerjakan Gudang (Manajer Inventory).
    current.migrasi ??= {};
    // Tarif jasa racik apotek (sekali): tambahkan bila belum ada tarif kategori Racik.
    if (!current.migrasi.tarifRacik) {
      current.systemTariffs ??= [];
      if (!current.systemTariffs.some((t) => /racik/i.test(String(t.category))))
        current.systemTariffs.push(structuredClone(defaults.systemTariffs.find((t) => t.code === 'RCK-01')));
      current.migrasi.tarifRacik = true;
    }
    current.returCabang ??= [];
    current.medicalFeeEntries ??= [];
    // Spesialis dokter disederhanakan jadi Umum / Gigi / KIA (sekali): diisi dari jabatan/nama lama pegawai dokter.
    if (!current.migrasi.spesialisTiga) {
      for (const e of current.employees || []) if (pegawaiDokter(e) && !e.specialty) e.specialty = normalSpesialis(`${e.position || ''} ${e.name || ''}`);
      current.migrasi.spesialisTiga = true;
    }
    // Tarif IGD, visite, kelas kamar, dan tindakan + aturan jasa medis (sekali): tambahkan yang belum ada; lengkapi kolom baru tarif lama.
    if (!current.migrasi.tarifLayananLanjutan) {
      current.systemTariffs ??= [];
      for (const d of defaults.systemTariffs) {
        const ada = current.systemTariffs.find((t) => t.code === d.code);
        if (!ada) { current.systemTariffs.push(structuredClone(d)); continue; }
        for (const k of ['roomClass', 'icd9', 'feeType', 'feeValue', 'feeShares']) if (ada[k] === undefined && d[k] !== undefined) ada[k] = structuredClone(d[k]);
      }
      current.migrasi.tarifLayananLanjutan = true;
    }
    // Konteks layanan tindakan (rawat jalan / IGD / rawat inap), sekali: dari seed bila kodenya ada, selain itu semua konteks.
    if (!current.migrasi.konteksTindakan) {
      for (const t of current.systemTariffs || []) {
        if (t.category !== 'Tindakan' || Array.isArray(t.contexts)) continue;
        t.contexts = structuredClone(defaults.systemTariffs.find((d) => d.code === t.code)?.contexts ?? ['RJ', 'IGD', 'RI']);
      }
      current.masterVersion = Number(current.masterVersion || 0) + 1;
      current.topicVersions = { ...(current.topicVersions || {}), tarif: current.masterVersion };
      current.migrasi.konteksTindakan = true;
    }
    // Kategori tarif non-medis "Administrasi" (dipilih kasir di invoice tagihan, selalu dibayar pasien): contoh awal, sekali.
    if (!current.migrasi.tarifAdministrasi) {
      current.systemTariffs ??= [];
      for (const t of [
        { id: 'TRF-ADM-01', code: 'ADM-UMUM-01', name: 'Biaya Administrasi', category: 'Administrasi', basePriceRp: 10000, bpjsTariffRp: 0, applicableTo: 'Semua Klinik', status: 'Aktif' },
        { id: 'TRF-ADM-02', code: 'ADM-MTR-01', name: 'Materai', category: 'Administrasi', basePriceRp: 10000, bpjsTariffRp: 0, applicableTo: 'Semua Klinik', status: 'Aktif' },
      ]) if (!current.systemTariffs.some((x) => x.code === t.code)) current.systemTariffs.push(t);
      current.masterVersion = Number(current.masterVersion || 0) + 1;
      current.topicVersions = { ...(current.topicVersions || {}), tarif: current.masterVersion };
      current.migrasi.tarifAdministrasi = true;
    }
    // Tambah alternatif merek Amoxicillin kaplet untuk substitusi kasir di outlet.
    // Kode pusat berbeda, tetapi zat aktif/kekuatan/bentuk sama; outlet memvalidasi kesetaraannya.
    if (!current.migrasi.obatSetaraAmoxicillinKaplet) {
      current.inventoryItems ??= [];
      const alternatif = { code: 'KFA-93006', name: 'Amoxicillin Merek B 500mg Kaplet', category: 'Antibiotik', dosageForm: 'Kaplet', activeIngredient: 'Amoxicillin', strength: '500 mg', stokAwalOutlet: 200, centralStock: 3200, minStock: 600, unit: 'Tablet', price: 'Rp 1.300', hnaPrice: 1000, hetPrice: 1600, expiredDate: '2028-07-01', isNarcotic: false, status: 'Aktif' };
      if (!current.inventoryItems.some((x) => x.code === alternatif.code)) current.inventoryItems.push(alternatif);
      current.masterVersion = Number(current.masterVersion || 0) + 1;
      current.topicVersions = { ...(current.topicVersions || {}), obat: current.masterVersion };
      current.migrasi.obatSetaraAmoxicillinKaplet = true;
    }
    // Versi awal alternatif mungkin sudah tersimpan sebelum stok awal outlet ditambahkan.
    // Lengkapi sekali dan beri tahu cabang untuk menarik ulang master obat.
    if (!current.migrasi.stokAwalObatSetaraAmoxicillin) {
      const alternatif = (current.inventoryItems || []).find((x) => x.code === 'KFA-93006');
      if (alternatif) {
        alternatif.activeIngredient = 'Amoxicillin';
        alternatif.strength = '500 mg';
        alternatif.dosageForm = 'Kaplet';
        alternatif.stokAwalOutlet = 200;
        current.masterVersion = Number(current.masterVersion || 0) + 1;
        current.topicVersions = { ...(current.topicVersions || {}), obat: current.masterVersion };
      }
      current.migrasi.stokAwalObatSetaraAmoxicillin = true;
    }
    if (!current.migrasi.purchasingPisahGudang) {
      const pu = (current.rolePermissions || []).find((r) => r.role === 'Manajer Purchasing & Logistik');
      if (pu?.matrix?.IN) {
        pu.matrix.IN = { view: true, create: false, edit: false, delete: false, approve: false, export: true };
        pu.modules = 'Dashboard, Purchasing (proses PR → PO, kirim PO), Inventory (lihat), GA';
      }
      current.migrasi.purchasingPisahGudang = true;
    }

    // Ensure all 5 outletTemplates (Rawat Inap & Jalan + Rawat Jalan variants) are present
    const hasAll5Templates = defaults.outletTemplates.every((dt) =>
      (current.outletTemplates || []).some((ct) => ct.outletType === dt.outletType)
    );
    if (!hasAll5Templates) {
      current.outletTemplates = structuredClone(defaults.outletTemplates);
    }

    // Ensure outlets have status, licenses, settings & clean secret values
    for (const outlet of current.outlets) {
      if (!outlet.status) outlet.status = 'Aktif';
      for (const secretField of ['satuSehatClientSecret', 'bpjsSecretKey', 'bpjsUserKey']) {
        if (isMaskedValue(outlet[secretField])) {
          const defOutlet = defaults.outlets.find((d) => d.outletId === outlet.outletId);
          outlet[secretField] = defOutlet ? defOutlet[secretField] : '';
        } else if (outlet[secretField] && !String(outlet[secretField]).startsWith('enc:')) {
          outlet[secretField] = encryptSecret(outlet[secretField]);
        }
      }
      if (!current.licenses.some((l) => l.outletId === outlet.outletId)) {
        current.licenses.push({
          licenseId: `LIC-${outlet.outletId.slice(0, 6).toUpperCase()}`,
          outletId: outlet.outletId,
          outletName: outlet.name,
          activationCode: outlet.activationCode || 'KLN-NEW-A9',
          tier: outlet.type === 'Apotek' ? 'Apotek POS' : 'Standard',
          maxUsers: 25,
          validUntil: '2027-12-31',
          deviceFingerprint: 'MENUNGGU-PAIRING',
          status: 'Menunggu Aktivasi'
        });
      }
      if (!current.outletSettings[outlet.outletId]) {
        current.outletSettings[outlet.outletId] = {
          operatingHours: '08:00 - 20:00',
          syncIntervalSec: 20,
          autoSync: true,
          localServerUrl: 'http://localhost:5185',
          coaPrefix: '104',
          receiptFooter: `Terima kasih telah berkunjung ke ${outlet.name}.`,
          activePolis: ['Poli Umum']
        };
      }
    }

    // Ensure owner exists & all users have passwordHash & allowedOutlets
    if (!current.users.some((u) => u.email === 'owner@klinik.id')) {
      current.users.unshift(defaults.users[0]);
    }
    for (const u of current.users) {
      if (!u.passwordHash) {
        u.passwordHash = hashPassword(u.password || '123456');
        delete u.password;
      }
      if (!Array.isArray(u.allowedOutlets)) {
        u.allowedOutlets = u.outlet === 'Semua' ? current.outlets.map((o) => o.name) : [u.outlet];
      }
    }

    // Ensure chartOfAccounts has numeric balanceAmount
    for (const acc of current.chartOfAccounts) {
      if (acc.balanceAmount === undefined) {
        const numeric = Number(String(acc.balance || '0').replace(/[^\d]/g, '')) || 0;
        acc.balanceAmount = numeric;
      }
    }

    // Ensure journalEntries have lines & amountRp
    for (const j of current.journalEntries) {
      if (j.amountRp === undefined) {
        j.amountRp = Number(String(j.amount || '0').replace(/[^\d]/g, '')) || 0;
      }
      if (!j.source) j.source = 'Auto-Sync';
      if (!Array.isArray(j.lines)) {
        const dCode = String(j.accountDebit || '1101').split(' ')[0];
        const cCode = String(j.accountCredit || '4101').split(' ')[0];
        j.lines = [
          { accountCode: dCode, accountName: j.accountDebit || '1101 - Kas & Bank', debit: j.amountRp, credit: 0 },
          { accountCode: cCode, accountName: j.accountCredit || '4101 - Pendapatan', debit: 0, credit: j.amountRp }
        ];
      }
    }

    this.state = current;
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    return this.state;
  }

  async initDatabase() {
    const ok = await initMySqlSchema();
    if (ok) {
      await syncStateToMySql(this.state);
    }
  }

  save(syncMysql = true) {
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    if (syncMysql) {
      syncStateToMySql(this.state).catch(() => {});
    }
  }

  nowTime() {
    return new Date().toTimeString().slice(0, 8);
  }

  // Tanggal & jam menurut zona waktu klinik (default WIB), bukan UTC. Tanpa ini, transaksi jam 00.00–07.00 WIB
  // tercatat di tanggal kemarin, dan jam jurnal mundur 7 jam. Zona bisa diganti lewat variabel ERP_TIMEZONE.
  localParts() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: process.env.ERP_TIMEZONE || 'Asia/Jakarta',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(new Date());
    return Object.fromEntries(parts.map((p) => [p.type, p.value]));
  }

  nowIsoMinute() {
    const p = this.localParts();
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  }

  todayDate() {
    const p = this.localParts();
    return `${p.year}-${p.month}-${p.day}`;
  }

  formatRp(val) {
    return `Rp ${Math.round(Number(val || 0)).toLocaleString('id-ID')}`;
  }

  /**
   * Naikkan versi data master dan beri tahu cabang (WebSocket). topik = jenis data yang berubah
   * ('akun', 'obat', 'dokter', 'tarif', 'promo', 'transfer', 'outlet'); default 'semua' supaya pemanggil lama tetap benar.
   * Cabang menarik hanya bagian yang versinya lebih baru dari versi terakhir yang sudah ia terapkan.
   */
  bumpMasterVersion(topik = 'semua', info = {}) {
    this.state.masterVersion = Number(this.state.masterVersion || 1) + 1;
    const versi = this.state.masterVersion;
    this.state.topicVersions ??= {};
    const daftar = topik === 'semua' ? TOPIK_SINKRON : [].concat(topik);
    for (const t of daftar) this.state.topicVersions[t] = versi;
    // Diberitahukan setelah handler selesai mengubah state (handler berjalan sinkron), jadi tarikan cabang melihat data final.
    setImmediate(() => {
      for (const f of this.pendengar) {
        try { f({ masterVersion: versi, topics: daftar, ...info }); } catch (e) { console.error('[Realtime] gagal memberi tahu', e); }
      }
    });
    return versi;
  }

  /** Daftarkan fungsi yang dipanggil setiap data master berubah (dipakai server WebSocket). */
  onChange(fungsi) { this.pendengar.push(fungsi); }

  appendSyncLog({ id, direction, outlet, entityType, summary, status }) {
    this.state.syncLogs.unshift({
      id: id || `SYN-${Date.now().toString().slice(-4)}-${Math.floor(Math.random() * 90 + 10)}`,
      timestamp: this.nowTime(),
      direction,
      outlet,
      entityType,
      summary,
      status
    });
    if (this.state.syncLogs.length > 250) {
      this.state.syncLogs = this.state.syncLogs.slice(0, 250);
    }
  }

  appendAudit(actor, moduleName, action, summary, diff = null) {
    this.state.auditTrails.unshift({
      id: `AUD-${Date.now().toString().slice(-5)}-${Math.floor(Math.random() * 90 + 10)}`,
      timestamp: new Date().toISOString().slice(0, 19).replace('T', ' '),
      actorEmail: actor?.email || 'system@klinik.id',
      actorRole: actor?.role || 'System',
      module: moduleName,
      action,
      summary,
      diff
    });
    if (this.state.auditTrails.length > 300) {
      this.state.auditTrails = this.state.auditTrails.slice(0, 300);
    }
  }

  pushNotification({ severity = 'info', title, message, targetRoute = '/dashboard/notifikasi' }) {
    this.state.notifications.unshift({
      id: `NTF-${Date.now().toString().slice(-5)}`,
      severity,
      title,
      message,
      targetRoute,
      isRead: false,
      createdAt: this.nowIsoMinute()
    });
    if (this.state.notifications.length > 100) {
      this.state.notifications = this.state.notifications.slice(0, 100);
    }
  }

  postJournal({ outlet = 'Pusat (Cloud VPS)', source = 'Manual', description, lines, codePrefix = 'JRN' }) {
    const cleanLines = (lines || []).map((l) => ({
      accountCode: String(l.accountCode),
      accountName: l.accountName || this.getCoaName(l.accountCode),
      debit: Number(l.debit || 0),
      credit: Number(l.credit || 0)
    }));
    const totalDebit = cleanLines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = cleanLines.reduce((s, l) => s + l.credit, 0);
    if (cleanLines.length < 2 || Math.abs(totalDebit - totalCredit) > 0.01 || totalDebit <= 0) {
      throw new Error(`Jurnal tidak balance (Debit: ${totalDebit}, Kredit: ${totalCredit})`);
    }

    const firstDebit = cleanLines.find((l) => l.debit > 0) || cleanLines[0];
    const firstCredit = cleanLines.find((l) => l.credit > 0) || cleanLines[1];
    const entry = {
      code: `${codePrefix}-${Date.now().toString().slice(-5)}`,
      date: this.nowIsoMinute(),
      outlet,
      source,
      accountDebit: `${firstDebit.accountCode} - ${firstDebit.accountName}`,
      accountCredit: `${firstCredit.accountCode} - ${firstCredit.accountName}`,
      description,
      amountRp: totalDebit,
      amount: this.formatRp(totalDebit),
      status: source === 'Auto-Sync' ? 'Tersinkron Otomatis' : 'Diposting',
      lines: cleanLines
    };

    for (const line of cleanLines) {
      const acc = this.state.chartOfAccounts.find((a) => a.code === line.accountCode);
      if (acc) {
        const delta = acc.normalBalance === 'Debit' ? line.debit - line.credit : line.credit - line.debit;
        acc.balanceAmount = Number(acc.balanceAmount || 0) + delta;
        acc.balance = this.formatRp(acc.balanceAmount);
      }
    }

    this.state.journalEntries.unshift(entry);
    return entry;
  }

  getCoaName(code) {
    const acc = this.state.chartOfAccounts.find((a) => a.code === String(code));
    return acc ? acc.name : `Akun ${code}`;
  }

  adjustBatchStock({ kfaCode, itemName, location, batchNo, expiredDate, deltaQty, refType, refNo, rack = 'RAK-A1' }) {
    let batch = this.state.inventoryBatches.find(
      (b) => b.code === kfaCode && b.location.toLowerCase() === location.toLowerCase() && (!batchNo || b.batchNo === batchNo)
    );
    if (!batch && deltaQty > 0) {
      batch = {
        id: `B-${Date.now().toString().slice(-5)}`,
        code: kfaCode,
        name: itemName,
        location,
        batchNo: batchNo || `BCH-${Date.now().toString().slice(-4)}`,
        expiredDate: expiredDate || '2028-12-31',
        qty: 0,
        rack,
        status: 'Tersedia'
      };
      this.state.inventoryBatches.unshift(batch);
    }
    if (batch) {
      batch.qty = Math.max(0, Number(batch.qty || 0) + Number(deltaQty));
    }

    // Recompute centralStock on master_kfa_items from all Gudang Pusat available batches
    const master = this.state.inventoryItems.find((i) => i.code === kfaCode);
    if (master && location === 'Gudang Pusat') {
      const centralBatches = this.state.inventoryBatches.filter(
        (b) => b.code === kfaCode && b.location === 'Gudang Pusat' && b.status === 'Tersedia'
      );
      master.centralStock = centralBatches.reduce((sum, b) => sum + Number(b.qty || 0), 0);
    }

    this.state.stockCardMovements.unshift({
      id: `SCM-${Date.now().toString().slice(-5)}`,
      date: this.nowIsoMinute(),
      code: kfaCode,
      name: itemName || master?.name || kfaCode,
      location,
      batchNo: batch?.batchNo || batchNo || '-',
      refType,
      refNo,
      qtyIn: deltaQty > 0 ? deltaQty : 0,
      qtyOut: deltaQty < 0 ? Math.abs(deltaQty) : 0,
      balanceAfter: batch ? batch.qty : 0
    });
  }
}
