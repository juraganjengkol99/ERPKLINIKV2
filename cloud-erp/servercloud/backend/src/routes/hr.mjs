import {
  hashPassword, sanitizeUserForClient, isSuperAdmin, isSuperAdminRole, isAdminCabangRole, hashIdentityV3, passwordSementara
} from '../core/security.mjs';
import { rekapJasaMedis } from '../core/jasa-medis.mjs';
import { SPESIALIS } from '../core/spesialis.mjs';

/**
 * Aturan peran pusat: Super Admin hanya SATU di seluruh sistem (dibuat Owner, atau Super Admin itu sendiri);
 * Admin cabang ("Admin Outlet") satu per cabang dan hanya dibuat/diubah Super Admin. Mengembalikan pesan galat atau null.
 */
// ---- Aturan akun (pemisahan tugas) ----
// HR       : membuat & mengubah akun STAF CABANG saja (dokter, perawat, kasir, farmasi, pendaftaran, laboratorium, apotek),
//            dan menonaktifkan akun pegawai yang keluar. Tidak memegang password, tidak memberi peran lain, tidak mengubah izin.
// Super Admin: semua akun kecuali Owner; reset password akun pusat; peran sensitif (Kepala Klinik, Admin cabang, manajer).
// Owner    : satu-satunya yang boleh mengatur akun Owner dan me-reset password Super Admin.
// Tidak ada yang boleh mengubah peran akunnya sendiri; Owner aktif terakhir tidak bisa dihapus/diturunkan/dinonaktifkan.
const KATA_PERAN_STAF = ['dokter', 'perawat', 'bidan', 'apoteker', 'farmasi', 'ttk', 'kasir', 'pendaftaran', 'registrasi', 'laboratorium', 'analis', 'apotek'];
const bagianPeran = (role) => String(role || '').split(/,|\/|\+|&|\bdan\b/i).map((x) => x.trim()).filter(Boolean);
export const isPeranStaf = (role) => {
  const bagian = bagianPeran(role);
  return bagian.length > 0 && bagian.every((p) => !/kepala|admin|manajer|owner|direktur|super/i.test(p)
    && KATA_PERAN_STAF.some((k) => new RegExp(`\\b${k}`, 'i').test(p)));
};
const isOwnerRole = (role) => /owner|direktur/i.test(String(role || ''));
const isOwner = (user) => Boolean(user && isOwnerRole(user.role));
const pengelolaPusat = (user) => isSuperAdmin(user) || isOwner(user);
const tolak = (pesan, status = 403) => ({ status, body: { error: pesan, message: pesan } });

/** Periksa pembuatan / perubahan akun. target = akun lama (null saat membuat). Mengembalikan jawaban galat atau null. */
function periksaAkun(repo, user, target, perubahan) {
  if (!user) return tolak('Silakan login.', 401);
  const peranBaru = perubahan.role ?? target?.role ?? '';
  const peranBerubah = target ? peranBaru !== target.role : true;
  const statusBaru = perubahan.status ?? target?.status ?? 'Aktif';
  if (target && target.id === user.id && peranBerubah) return tolak('Tidak bisa mengubah peran akun sendiri.');
  if (target && target.id === user.id && statusBaru === 'Nonaktif') return tolak('Tidak bisa menonaktifkan akun sendiri.');
  // Owner
  if ((target && isOwnerRole(target.role)) || isOwnerRole(peranBaru)) {
    if (!isOwner(user)) return tolak('Akun Owner hanya bisa diatur oleh Owner.');
    if (target && isOwnerRole(target.role) && (!isOwnerRole(peranBaru) || statusBaru === 'Nonaktif')
      && !repo.state.users.some((u) => u.id !== target.id && u.status !== 'Nonaktif' && isOwnerRole(u.role)))
      return tolak('Ini Owner aktif terakhir: tidak bisa diturunkan atau dinonaktifkan.', 409);
  }
  // HR (bukan Super Admin/Owner): hanya akun staf cabang; akun lain hanya boleh dinonaktifkan (pegawai keluar).
  if (!pengelolaPusat(user)) {
    const hanyaNonaktifkan = target && !peranBerubah && statusBaru === 'Nonaktif'
      && Object.keys(perubahan).every((k) => ['status'].includes(k) || perubahan[k] === undefined || perubahan[k] === target[k]);
    if (target && !isPeranStaf(target.role) && !hanyaNonaktifkan)
      return tolak('Akun ini bukan akun staf cabang: diatur Super Admin. HR hanya boleh menonaktifkannya bila pegawai keluar.');
    if (!hanyaNonaktifkan && !isPeranStaf(peranBaru))
      return tolak('HR hanya boleh memberi peran staf cabang (Dokter, Perawat, Kasir, Apoteker/Farmasi, Pendaftaran, Laboratorium). Kepala Klinik, Admin cabang, dan manajer diatur Super Admin.');
  }
  return periksaPeranPusat(repo, user, peranBaru, perubahan.outlet ?? target?.outlet, target?.id ?? null, target?.role ?? null);
}

function periksaPeranPusat(repo, user, peranBaru, outletBaru, idDiri, peranLama) {
  const aktif = (u) => u.status !== 'Nonaktif' && u.id !== idDiri;
  if (isSuperAdminRole(peranBaru) || isSuperAdminRole(peranLama)) {
    const bolehAtur = user && (isSuperAdmin(user) || /owner|direktur/i.test(String(user.role)));
    if (!bolehAtur) return { status: 403, body: { error: 'Akun Super Admin hanya bisa diatur Owner atau Super Admin.' } };
    if (isSuperAdminRole(peranBaru) && repo.state.users.some((u) => aktif(u) && isSuperAdminRole(u.role)))
      return { status: 409, body: { error: 'Super Admin sudah ada. Sistem hanya boleh punya satu Super Admin.' } };
  }
  if (isAdminCabangRole(peranBaru) || isAdminCabangRole(peranLama)) {
    if (!isSuperAdmin(user)) return { status: 403, body: { error: 'Akun Admin cabang hanya bisa dibuat/diubah Super Admin.' } };
    if (isAdminCabangRole(peranBaru) && repo.state.users.some((u) => aktif(u) && isAdminCabangRole(u.role) && String(u.outlet).toLowerCase() === String(outletBaru).toLowerCase()))
      return { status: 409, body: { error: `Cabang ${outletBaru} sudah punya Admin. Satu cabang hanya boleh punya satu Admin.` } };
  }
  return null;
}

export function registerHrRoutes(router, repo) {
  // Users (also supports edge branch creation when unauthenticated with restricted safe roles)
  router.get('/api/users', () => repo.state.users.map(sanitizeUserForClient), { module: 'HR', action: 'view' });

  // Buat akun (wajib login + izin HR create). HR: hanya staf cabang. Akun staf TIDAK diberi password di pusat:
  // password awal dibuat Admin cabang di server cabang (Reset password) saat pegawai datang, jadi HR tidak pernah tahu.
  // Akun pusat (dibuat Super Admin/Owner) mendapat password sementara acak yang ditampilkan sekali.
  router.post('/api/users', ({ body, user }) => {
    const targetOutlet = body.outlet || 'Klinik Utama';
    const requestedRole = String(body.role || '').trim();
    if (!requestedRole) return tolak('Pilih peran akun.', 400);
    const galatPeran = periksaAkun(repo, user, null, { role: requestedRole, outlet: targetOutlet });
    if (galatPeran) return galatPeran;
    const email = String(body.email || '').trim().toLowerCase();
    if (!email) return tolak('Isi email / username akun.', 400);
    if (repo.state.users.some((u) => String(u.email).toLowerCase() === email)) return tolak('Email sudah dipakai akun lain.', 409);
    const akunStaf = isPeranStaf(requestedRole);
    const sementara = akunStaf ? null : passwordSementara();

    const outletObj = repo.state.outlets.find((o) => o.name.toLowerCase() === targetOutlet.toLowerCase());
    const isOnline = outletObj ? outletObj.isOnline : true;
    const allowedOutlets = Array.isArray(body.allowedOutlets) && body.allowedOutlets.length > 0
      ? body.allowedOutlets
      : body.multiOutlet === 'Ya'
      ? repo.state.outlets.filter((o) => o.status !== 'Arsip').map((o) => o.name)
      : [targetOutlet];

    const newUser = {
      id: `USR-${Date.now().toString().slice(-4)}`,
      employeeId: body.employeeId || null,
      name: body.name || 'Dewi Anggraini',
      role: requestedRole,
      outlet: targetOutlet,
      allowedOutlets,
      status: 'Aktif',
      syncStatus: isOnline ? 'Tersinkron' : 'Menunggu (offline)',
      email,
      passwordHash: sementara ? hashPassword(sementara) : null,
      nik: body.nik || '3275010101900001',
      strSip: body.strSip || '-',
      strExpiry: body.strExpiry || '2029-12-31',
      ihsId: requestedRole === 'Dokter' || requestedRole === 'Apoteker' ? `IHS-PRAC-${Math.floor(10000 + Math.random() * 89999)}` : '-',
      twoFaEnabled: false
    };

    repo.state.users.push(newUser);
    repo.bumpMasterVersion();
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: targetOutlet,
      entityType: 'UserOutlet',
      summary: `User ${newUser.name} (${newUser.role})`,
      status: isOnline ? 'Tersinkron' : 'Menunggu (Offline)'
    });
    repo.appendAudit(user, 'HR', 'CREATE_USER', `Membuat user ${newUser.name} (${newUser.role})`);
    repo.save();
    return { ...sanitizeUserForClient(newUser), passwordSementara: sementara,
      catatan: akunStaf ? 'Password awal dibuat Admin cabang di server cabang (menu Akun Pegawai → Reset password) saat pegawai datang.' : 'Berikan password sementara langsung ke pemilik akun.' };
  }, { module: 'HR', action: 'create' });

  router.put('/api/users/:id', ({ params, body, user }) => {
    const idx = repo.state.users.findIndex((u) => u.id === params.id);
    if (idx === -1) return { status: 404, body: { error: 'User tidak ditemukan' } };

    const prev = repo.state.users[idx];
    const targetOutlet = body.outlet || prev.outlet;
    const perubahan = Object.fromEntries(['name', 'role', 'outlet', 'status', 'email', 'nik', 'strSip', 'allowedOutlets', 'multiOutlet']
      .filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
    const galatPeran = periksaAkun(repo, user, prev, perubahan);
    if (galatPeran) return galatPeran;
    const outletObj = repo.state.outlets.find((o) => o.name.toLowerCase() === targetOutlet.toLowerCase());
    const isOnline = outletObj ? outletObj.isOnline : true;

    const allowedOutlets = Array.isArray(body.allowedOutlets)
      ? body.allowedOutlets
      : body.multiOutlet === 'Ya'
      ? repo.state.outlets.filter((o) => o.status !== 'Arsip').map((o) => o.name)
      : body.outlet
      ? [targetOutlet]
      : prev.allowedOutlets;

    repo.state.users[idx] = {
      ...prev,
      name: body.name ?? prev.name,
      role: body.role ?? prev.role,
      outlet: targetOutlet,
      allowedOutlets,
      status: body.status ?? prev.status,
      email: body.email ?? prev.email,
      nik: body.nik ?? prev.nik,
      strSip: body.strSip ?? prev.strSip,
      syncStatus: isOnline ? 'Tersinkron' : 'Menunggu (offline)'
    };

    repo.bumpMasterVersion();
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: targetOutlet,
      entityType: 'UpdateUser',
      summary: `Update User ${repo.state.users[idx].name} (${repo.state.users[idx].status})`,
      status: isOnline ? 'Tersinkron' : 'Menunggu (Offline)'
    });
    repo.appendAudit(user, 'HR', 'UPDATE_USER', `Mengubah user ${repo.state.users[idx].name}`);
    repo.save();
    return sanitizeUserForClient(repo.state.users[idx]);
  }, { module: 'HR', action: 'edit' });

  // Reset password akun PUSAT (login ERP). Hanya Super Admin (akun pusat) dan Owner (termasuk akun Super Admin & Owner).
  // HR tidak memegang password siapa pun. Password staf di server cabang direset Admin cabang di cabang.
  router.post('/api/users/:id/reset-password', ({ params, user }) => {
    const target = repo.state.users.find((u) => u.id === params.id);
    if (!target) return { status: 404, body: { error: 'User tidak ditemukan' } };
    if (target.id === user?.id) return tolak('Untuk akun sendiri pakai Ganti password.', 400);
    if ((isOwnerRole(target.role) || isSuperAdminRole(target.role)) && !isOwner(user))
      return tolak('Password Owner dan Super Admin hanya bisa direset Owner.');
    if (!pengelolaPusat(user))
      return tolak('Reset password akun pusat hanya oleh Super Admin. Password staf cabang direset Admin cabang di server cabang.');
    const sementara = passwordSementara();
    target.passwordHash = hashPassword(sementara);
    repo.appendAudit(user, 'HR', 'RESET_PASSWORD', `Reset password untuk akun ${target.email}`);
    repo.save();
    return { success: true, name: target.name, passwordSementara: sementara, message: `Password sementara ${target.name} ditampilkan sekali.` };
  }, { module: 'HR', action: 'edit' });

  // Reset password akun di SERVER CABANG (password cabang tidak disimpan di pusat). Hanya Super Admin.
  // Pusat membuat password sementara, mengirim HASH-nya ke cabang lewat /sync/pull, dan menampilkan password sekali ke Super Admin.
  // Cabang menerapkannya pada sinkron berikutnya (otomatis ±15 detik) dan akun wajib ganti password saat login.
  router.post('/api/users/:id/reset-password-cabang', ({ params, user }) => {
    const target = repo.state.users.find((u) => u.id === params.id);
    if (!target) return { status: 404, body: { error: 'User tidak ditemukan' } };
    if (isSuperAdminRole(target.role)) return { status: 400, body: { error: 'Super Admin tidak login di server cabang. Pakai reset password pusat.' } };
    const sementara = passwordSementara();
    target.cabangPasswordReset = { id: `RST-${Date.now()}`, hash: hashIdentityV3(sementara), by: user?.name || user?.email || 'Super Admin', at: new Date().toISOString() };
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'HR', 'RESET_PASSWORD_CABANG', `Reset password di server cabang untuk ${target.name} (${target.role}, ${target.outlet})`);
    repo.save();
    return { success: true, name: target.name, outlet: target.outlet, passwordSementara: sementara,
      message: `Password sementara untuk ${target.name} berlaku di server ${target.outlet} setelah sinkron berikutnya. Wajib diganti saat login.` };
  }, { module: 'HR', action: 'edit' });

  router.delete('/api/users/:id', ({ params, user }) => {
    const idx = repo.state.users.findIndex((u) => u.id === params.id);
    if (idx === -1) return { status: 404, body: { error: 'User tidak ditemukan' } };
    const target = repo.state.users[idx];
    if (target.id === user?.id) return tolak('Tidak bisa menghapus akun sendiri.', 400);
    if (isOwnerRole(target.role) || target.email === 'owner@klinik.id') return tolak('Akun Owner tidak dapat dihapus. Nonaktifkan oleh Owner bila perlu.');
    if (isSuperAdminRole(target.role) && !isOwner(user)) return tolak('Akun Super Admin hanya bisa dihapus Owner.');
    if (!pengelolaPusat(user) && !isPeranStaf(target.role)) return tolak('HR hanya bisa menghapus akun staf cabang. Akun lain cukup dinonaktifkan.');
    const removed = repo.state.users.splice(idx, 1)[0];
    repo.bumpMasterVersion();
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: removed.outlet,
      entityType: 'HapusUser',
      summary: `Hapus User ${removed.name}`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'HR', 'DELETE_USER', `Menghapus user ${removed.name}`);
    repo.save();
    return { success: true, deletedId: params.id };
  }, { module: 'HR', action: 'delete' });

  // Employees
  router.get('/api/hr/employees', () => repo.state.employees, { module: 'HR', action: 'view' });

  // Spesialis dokter hanya Umum / Gigi / KIA (kosong untuk pegawai non-dokter).
  const spesialisValid = (v) => v === undefined || v === null || v === '' || SPESIALIS.includes(v);

  router.post('/api/hr/employees', ({ body, user }) => {
    if (!spesialisValid(body.specialty)) return { status: 400, body: { error: `Spesialis dokter hanya ${SPESIALIS.join(', ')}` } };
    const emp = {
      id: `EMP-${Date.now().toString().slice(-4)}`,
      nip: body.nip || `2026${Math.floor(1000 + Math.random() * 8999)}`,
      name: body.name || 'Pegawai Baru',
      nik: body.nik || '',
      department: body.department || 'Medis & Poliklinik',
      position: body.position || 'Staf Operasional',
      specialty: body.specialty || null,
      employmentStatus: body.employmentStatus || 'Tetap',
      outlet: body.outlet || 'Klinik Utama',
      joinDate: body.joinDate || repo.todayDate(),
      phone: body.phone || '',
      bankAccount: body.bankAccount || '',
      baseSalary: Number(body.baseSalary || 4500000),
      status: 'Aktif'
    };
    repo.state.employees.unshift(emp);
    repo.appendAudit(user, 'HR', 'CREATE_EMPLOYEE', `Menambahkan data karyawan ${emp.name} (${emp.nip})`);
    repo.bumpMasterVersion(); // master dokter cabang ikut berubah
    repo.save();
    return emp;
  }, { module: 'HR', action: 'create' });

  router.put('/api/hr/employees/:id', ({ params, body, user }) => {
    const emp = repo.state.employees.find((e) => e.id === params.id);
    if (!emp) return { status: 404, body: { error: 'Karyawan tidak ditemukan' } };
    if (!spesialisValid(body.specialty)) return { status: 400, body: { error: `Spesialis dokter hanya ${SPESIALIS.join(', ')}` } };
    Object.assign(emp, {
      specialty: body.specialty !== undefined ? body.specialty || null : emp.specialty ?? null,
      name: body.name ?? emp.name,
      nik: body.nik ?? emp.nik,
      department: body.department ?? emp.department,
      position: body.position ?? emp.position,
      employmentStatus: body.employmentStatus ?? emp.employmentStatus,
      outlet: body.outlet ?? emp.outlet,
      phone: body.phone ?? emp.phone,
      bankAccount: body.bankAccount ?? emp.bankAccount,
      baseSalary: body.baseSalary !== undefined ? Number(body.baseSalary) : emp.baseSalary,
      status: body.status ?? emp.status
    });
    repo.appendAudit(user, 'HR', 'UPDATE_EMPLOYEE', `Memperbarui data karyawan ${emp.name}`);
    repo.bumpMasterVersion(); // master dokter cabang ikut berubah
    repo.save();
    return emp;
  }, { module: 'HR', action: 'edit' });

  // Roles & Permissions
  router.get('/api/hr/roles', () => repo.state.rolePermissions, { module: 'HR', action: 'view' });

  router.put('/api/hr/roles/:role', ({ params, body, user }) => {
    const target = repo.state.rolePermissions.find((r) => r.role.toLowerCase() === params.role.toLowerCase());
    if (!target) return { status: 404, body: { error: 'Role tidak ditemukan' } };
    if (body.matrix) target.matrix = body.matrix;
    if (body.modules) target.modules = body.modules;
    if (body.scope) target.scope = body.scope;
    repo.bumpMasterVersion();
    repo.appendSyncLog({
      direction: 'CLOUD -> LOKAL',
      outlet: 'Semua Outlet',
      entityType: 'RolePermission',
      summary: `Update hak akses RBAC role ${target.role}`,
      status: 'Tersinkron'
    });
    repo.appendAudit(user, 'HR', 'UPDATE_RBAC', `Mengubah matriks izin role ${target.role}`);
    repo.save();
    return target;
  }, { module: 'HR', action: 'edit' });

  // Schedules, Attendance, Leaves
  router.get('/api/hr/schedules', () => ({
    schedules: repo.state.schedules,
    attendance: repo.state.attendanceLogs,
    leaves: repo.state.leaveRequests
  }), { module: 'HR', action: 'view' });

  router.post('/api/hr/schedules', ({ body, user }) => {
    const item = {
      id: `SCH-${Date.now().toString().slice(-4)}`,
      staffName: body.staffName || 'Dr. Andi Wijaya',
      role: body.role || 'Dokter',
      outlet: body.outlet || 'Klinik Utama',
      poli: body.poli || 'Poli Umum',
      day: body.day || 'Senin - Jumat',
      shift: body.shift || '08:00 - 14:00',
      quota: Number(body.quota || 30),
      status: 'Aktif'
    };
    repo.state.schedules.unshift(item);
    repo.bumpMasterVersion();
    repo.appendAudit(user, 'HR', 'CREATE_SCHEDULE', `Menambahkan jadwal ${item.staffName} (${item.outlet})`);
    repo.save();
    return item;
  }, { module: 'HR', action: 'create' });

  router.put('/api/hr/leaves/:id', ({ params, body, user }) => {
    const lv = repo.state.leaveRequests.find((l) => l.id === params.id);
    if (!lv) return { status: 404, body: { error: 'Pengajuan cuti tidak ditemukan' } };
    lv.status = body.status || 'Disetujui';
    repo.appendAudit(user, 'HR', 'APPROVE_LEAVE', `Status cuti ${lv.staffName} diubah menjadi ${lv.status}`);
    repo.save();
    return lv;
  }, { module: 'HR', action: 'approve' });

  // Medical Credentials (STR/SIP/IHS)
  router.get('/api/hr/credentials', () => repo.state.medicalCredentials, { module: 'HR', action: 'view' });

  router.post('/api/hr/credentials', ({ body, user }) => {
    const cred = {
      id: `CRD-${Date.now().toString().slice(-4)}`,
      staffName: body.staffName || 'Tenaga Medis Baru',
      profession: body.profession || 'Dokter Umum',
      outlet: body.outlet || 'Klinik Utama',
      strNo: body.strNo || '',
      sipNo: body.sipNo || '',
      expiryDate: body.expiryDate || '2029-12-31',
      ihsId: body.ihsId || `IHS-PRAC-${Math.floor(10000 + Math.random() * 89999)}`,
      skpPoints: Number(body.skpPoints || 30),
      status: body.status || 'Aktif'
    };
    repo.state.medicalCredentials.unshift(cred);
    repo.appendAudit(user, 'HR', 'CREATE_CREDENTIAL', `Menambahkan STR/SIP ${cred.staffName}`);
    repo.bumpMasterVersion(); // master dokter cabang ikut berubah
    repo.save();
    return cred;
  }, { module: 'HR', action: 'create' });

  router.put('/api/hr/credentials/:id', ({ params, body, user }) => {
    const cred = repo.state.medicalCredentials.find((c) => c.id === params.id);
    if (!cred) return { status: 404, body: { error: 'Data STR/SIP tidak ditemukan' } };
    Object.assign(cred, {
      strNo: body.strNo ?? cred.strNo,
      sipNo: body.sipNo ?? cred.sipNo,
      expiryDate: body.expiryDate ?? cred.expiryDate,
      ihsId: body.ihsId ?? cred.ihsId,
      skpPoints: body.skpPoints !== undefined ? Number(body.skpPoints) : cred.skpPoints,
      status: body.status ?? cred.status
    });
    repo.appendAudit(user, 'HR', 'UPDATE_CREDENTIAL', `Memperbarui STR/SIP ${cred.staffName}`);
    repo.bumpMasterVersion(); // master dokter cabang ikut berubah
    repo.save();
    return cred;
  }, { module: 'HR', action: 'edit' });

  // Payroll & Doctor Fees
  // Laporan payroll dilihat HR (menerbitkan slip gaji) dan Keuangan (pembayaran). Jasa medis tindakan dari cabang langsung masuk medicalFee.
  router.get('/api/hr/payroll', () => ({
    doctorFees: repo.state.doctorFees,
    feeRules: repo.state.doctorFeeRules,
    payrolls: repo.state.payrolls
  }), { anyOf: [['HR', 'view'], ['KE', 'view']] });

  // GET /api/hr/jasa-medis?period=2026-11&outletId=...  -> rekap jasa medis per petugas + rincian per tindakan
  router.get('/api/hr/jasa-medis', ({ query }) => rekapJasaMedis(repo, query.get('period'), query.get('outletId') || null),
    { anyOf: [['HR', 'view'], ['KE', 'view']] });

  // GET /api/hr/payroll/:id/slip  -> data slip gaji (komponen gaji + rincian jasa medis periode itu)
  router.get('/api/hr/payroll/:id/slip', ({ params }) => {
    const p = (repo.state.payrolls || []).find((x) => x.id === params.id);
    if (!p) return { status: 404, body: { error: 'Data payroll tidak ditemukan' } };
    const kunci = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    // Fee yang masuk payroll periode ini (+) dan koreksi tindakan yang dibatalkan yang dibebankan ke periode ini (−).
    const jasaMedis = [];
    for (const e of repo.state.medicalFeeEntries || []) {
      if (e.outlet !== p.outlet || kunci(e.staffName) !== kunci(p.staffName)) continue;
      if (e.payrollPeriod === p.period) jasaMedis.push({ ...e, nilaiDiSlip: e.amountRp, keterangan: 'Jasa medis' });
      if (e.correctionPeriod === p.period) jasaMedis.push({ ...e, nilaiDiSlip: -e.amountRp, keterangan: `Koreksi: tindakan dibatalkan${e.cancelReason ? ` (${e.cancelReason})` : ''}` });
    }
    return { payroll: p, jasaMedis, diterbitkanPada: repo.nowIsoMinute() };
  }, { module: 'HR', action: 'view' });

  router.put('/api/hr/fee-rules/:id', ({ params, body, user }) => {
    const rule = repo.state.doctorFeeRules.find((r) => r.id === params.id);
    if (!rule) return { status: 404, body: { error: 'Aturan jasa medis tidak ditemukan' } };
    Object.assign(rule, {
      sharePercent: body.sharePercent !== undefined ? Number(body.sharePercent) : rule.sharePercent,
      fixedPerVisit: body.fixedPerVisit !== undefined ? Number(body.fixedPerVisit) : rule.fixedPerVisit,
      visiteRate: body.visiteRate !== undefined ? Number(body.visiteRate) : rule.visiteRate
    });
    repo.appendAudit(user, 'HR', 'UPDATE_FEE_RULE', `Mengubah skema jasa medis ${rule.serviceCategory}`);
    repo.save();
    return rule;
  }, { module: 'HR', action: 'edit' });

  router.post('/api/hr/payroll/finalize', ({ body, user }) => {
    const period = body.period || '2026-11';
    const pending = repo.state.payrolls.filter((p) => p.period === period && p.status !== 'Dibayar / Diposting');
    if (pending.length === 0) {
      return { status: 400, body: { message: `Seluruh slip gaji periode ${period} sudah difinalisasi` } };
    }
    const totalGross = pending.reduce((s, p) => s + Number(p.baseSalary) + Number(p.medicalFee) + Number(p.allowance), 0);
    const totalTax = pending.reduce((s, p) => s + Number(p.taxPph21), 0);
    const totalNet = pending.reduce((s, p) => s + Number(p.netPay), 0);

    for (const p of pending) {
      p.status = 'Dibayar / Diposting';
    }

    const journal = repo.postJournal({
      outlet: 'Pusat (Cloud VPS)',
      source: 'Payroll & Jasa Medis',
      description: `Finalisasi Payroll & Jasa Medis Periode ${period} (${pending.length} SDM)`,
      codePrefix: 'JRN-PAY',
      lines: [
        { accountCode: '5101', accountName: 'Beban HPP Obat & Jasa Medis Dokter', debit: totalGross, credit: 0 },
        { accountCode: '2201', accountName: 'Hutang Pajak (PPN / PPh 21 / PPh 23)', debit: 0, credit: totalTax },
        { accountCode: '1101', accountName: 'Kas & Bank Operasional Cabang', debit: 0, credit: totalNet }
      ]
    });

    const hqAcc = repo.state.cashBankAccounts.find((a) => a.id === 'ACC-HQ-BCA');
    if (hqAcc) hqAcc.balanceRp = Math.max(0, hqAcc.balanceRp - totalNet);

    repo.appendAudit(user, 'HR', 'FINALIZE_PAYROLL', `Finalisasi payroll ${period} senilai ${repo.formatRp(totalGross)}`);
    repo.save();
    return { success: true, finalizedCount: pending.length, totalGross, journal };
  }, { module: 'HR', action: 'approve' });

  // Recruitment & Performance
  router.get('/api/hr/recruitment', () => ({
    requisitions: repo.state.jobRequisitions,
    applicants: repo.state.applicants,
    performance: repo.state.performanceReviews
  }), { module: 'HR', action: 'view' });

  router.post('/api/hr/recruitment/requisitions', ({ body, user }) => {
    const req = {
      id: `JOB-${Date.now().toString().slice(-3)}`,
      title: body.title || 'Posisi Baru',
      outlet: body.outlet || 'Klinik Utama',
      headcount: Number(body.headcount || 1),
      urgency: body.urgency || 'Sedang',
      applicantsCount: 0,
      status: 'Terbuka'
    };
    repo.state.jobRequisitions.unshift(req);
    repo.appendAudit(user, 'HR', 'CREATE_JOB_REQ', `Membuka lowongan ${req.title} di ${req.outlet}`);
    repo.save();
    return req;
  }, { module: 'HR', action: 'create' });

  router.put('/api/hr/recruitment/applicants/:id', ({ params, body, user }) => {
    const apl = repo.state.applicants.find((a) => a.id === params.id);
    if (!apl) return { status: 404, body: { error: 'Pelamar tidak ditemukan' } };
    apl.stage = body.stage || apl.stage;
    if (apl.stage === 'Diterima' && !repo.state.employees.some((e) => e.name === apl.name)) {
      repo.state.employees.unshift({
        id: `EMP-${Date.now().toString().slice(-4)}`,
        nip: `2026${Math.floor(1000 + Math.random() * 8999)}`,
        name: apl.name,
        nik: '',
        department: 'Operasional Klinik',
        position: 'Karyawan Baru (Rekrutmen)',
        employmentStatus: 'Kontrak',
        outlet: apl.outlet,
        joinDate: repo.todayDate(),
        phone: apl.phone,
        bankAccount: '-',
        baseSalary: 4500000,
        status: 'Aktif'
      });
    }
    repo.appendAudit(user, 'HR', 'UPDATE_APPLICANT', `Tahap pelamar ${apl.name} -> ${apl.stage}`);
    repo.save();
    return apl;
  }, { module: 'HR', action: 'edit' });

  router.post('/api/hr/performance', ({ body, user }) => {
    const rev = {
      id: `KPI-${Date.now().toString().slice(-3)}`,
      period: body.period || 'Q4 2026',
      staffName: body.staffName || 'Rina Putri',
      outlet: body.outlet || 'Klinik Pratama',
      kpiScore: Number(body.kpiScore || 85),
      attendanceScore: Number(body.attendanceScore || 90),
      patientFeedback: Number(body.patientFeedback || 4.7),
      status: 'Selesai'
    };
    repo.state.performanceReviews.unshift(rev);
    repo.appendAudit(user, 'HR', 'CREATE_KPI', `Input penilaian KPI ${rev.staffName} (${rev.kpiScore})`);
    repo.save();
    return rev;
  }, { module: 'HR', action: 'create' });
}
