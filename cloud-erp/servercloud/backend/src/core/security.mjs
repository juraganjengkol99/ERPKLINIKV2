import crypto from 'node:crypto';

const DEFAULT_TOKEN_SECRET = process.env.ERP_JWT_SECRET || 'erpklinik-cloud-vps-hmac-2026-secret-key';
const ENC_KEY = crypto.createHash('sha256').update(DEFAULT_TOKEN_SECRET + ':aes-bridging').digest();

export function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPassword(plain, stored) {
  if (!stored) return false;
  if (!stored.startsWith('scrypt:')) {
    return String(plain) === String(stored);
  }
  const [, salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(String(plain), salt, 32);
  const expected = Buffer.from(hash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
  return Buffer.from(input, 'base64url').toString('utf8');
}

export function signJwt(payload, expiresInSeconds = 86400) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = base64UrlEncode(JSON.stringify({ ...payload, iat: now, exp: now + expiresInSeconds }));
  const sig = crypto.createHmac('sha256', DEFAULT_TOKEN_SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifyJwt(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', DEFAULT_TOKEN_SECRET).update(`${header}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(body));
    if (parsed.exp && parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function encryptSecret(plain) {
  if (!plain || isMaskedValue(plain)) return '';
  if (String(plain).startsWith('enc:')) return plain;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(stored) {
  if (!stored) return '';
  if (!String(stored).startsWith('enc:')) return String(stored);
  try {
    const [, ivHex, tagHex, dataHex] = String(stored).split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

export function isMaskedValue(val) {
  if (!val) return true;
  const s = String(val).trim();
  return s === '' || /^[•*]+/.test(s);
}

export function maskSecretSummary(stored) {
  const plain = decryptSecret(stored);
  if (!plain || isMaskedValue(plain)) {
    return { hasSecret: false, masked: '' };
  }
  const tail = plain.length >= 4 ? plain.slice(-4) : plain;
  return { hasSecret: true, masked: `••••${tail}` };
}

export function generateTotpSecret() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.randomBytes(20);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function base32ToBuffer(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) continue;
    bits += idx.toString(2).padStart(5, '0');
  }
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function computeTotpCode(secret, stepOffset = 0) {
  const key = base32ToBuffer(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secret, code) {
  const clean = String(code || '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  for (const offset of [-1, 0, 1]) {
    if (computeTotpCode(secret, offset) === clean) return true;
  }
  return false;
}

export function mapUserRoleToCloudRole(roleName = '') {
  if (isSuperAdminRole(roleName)) return 'Super Admin';
  if (roleName.includes('Owner') || roleName.includes('Direktur')) return 'Owner / Direktur';
  if (roleName.includes('HR')) return 'Manajer HR & SDM';
  // Kasir dan Apoteker memakai matriks izinnya sendiri (hanya lihat), bukan hak manajer.
  if (roleName.includes('Keuangan') || roleName.includes('Akunting')) return 'Manajer Keuangan & Akunting';
  if (roleName.includes('Purchasing') || roleName.includes('Logistik')) return 'Manajer Purchasing & Logistik';
  return roleName || 'Owner / Direktur';
}

// ---- Super Admin: SATU akun di seluruh sistem (level pusat) ----
// Mengawasi semua cabang (klinik & apotek), menambah/mengubah/menonaktifkan cabang, membuat akun Admin cabang,
// mereset password siapa pun (termasuk Admin cabang, lewat sinkron), dan mengelola tarif pusat.
export const isSuperAdminRole = (role = '') => /super\s*admin/i.test(String(role));
export const isAdminCabangRole = (role = '') => /admin\s*(outlet|cabang|klinik|apotek)/i.test(String(role));
export const isSuperAdmin = (user) => Boolean(user && isSuperAdminRole(user.role));

// Aksi yang hanya boleh dilakukan Super Admin (dicek di sync-hub sebelum handler dijalankan).
export const ROUTE_KHUSUS_SUPER_ADMIN = [
  ['POST', '/api/outlets'], ['PUT', '/api/outlets/:id'], ['PATCH', '/api/outlets/:id/service-type'],
  ['POST', '/api/outlets/:id/archive'], ['POST', '/api/outlets/:id/restore'], ['DELETE', '/api/outlets/:id'],
  ['PUT', '/api/outlets/:id/settings'], ['POST', '/api/settings/tariffs'], ['PUT', '/api/settings/tariffs/:id'],
  ['POST', '/api/users/:id/reset-password-cabang'], ['POST', '/api/outlets/:id/sync-token'],
  // Matriks izin per role hanya diubah Super Admin (HR tidak boleh menaikkan hak aksesnya sendiri).
  ['PUT', '/api/hr/roles/:role']
];

/** Hash password format ASP.NET Identity v3 (dipakai server cabang .NET): 0x01 | PRF | iterasi | panjang salt | salt | subkey. */
export function hashIdentityV3(plain) {
  const salt = crypto.randomBytes(16);
  const iter = 100000;
  const subkey = crypto.pbkdf2Sync(String(plain), salt, iter, 32, 'sha256');
  const header = Buffer.alloc(13);
  header.writeUInt8(0x01, 0);
  header.writeUInt32BE(1, 1); // 1 = HMACSHA256
  header.writeUInt32BE(iter, 5);
  header.writeUInt32BE(salt.length, 9);
  return Buffer.concat([header, salt, subkey]).toString('base64');
}

/** Password sementara 9 karakter (3 huruf besar, 3 kecil, 3 angka; tanpa O/0/I/l/1), sama dengan aturan server cabang. */
export function passwordSementara() {
  const kumpulan = ['ABCDEFGHJKMNPQRSTUVWXYZ', 'abcdefghjkmnpqrstuvwxyz', '23456789'];
  const isi = kumpulan.flatMap((k) => Array.from({ length: 3 }, () => k[crypto.randomInt(k.length)]));
  for (let i = isi.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [isi[i], isi[j]] = [isi[j], isi[i]]; }
  return isi.join('');
}

export function checkPermission(state, user, moduleCode, action = 'view') {
  if (!user) return false;
  if (isSuperAdmin(user)) return true; // Super Admin mengawasi semua modul dan cabang
  const roleName = mapUserRoleToCloudRole(user.role);
  if (roleName === 'Owner / Direktur') return true;
  const roleDef = (state.rolePermissions || []).find(
    (r) => r.role.toLowerCase() === roleName.toLowerCase() || r.role.toLowerCase() === String(user.role).toLowerCase()
  );
  // Role yang tidak terdaftar di Role & Permission tidak mendapat akses apa pun (dulu: akses penuh).
  if (!roleDef || !roleDef.matrix) return false;
  const modPerm = roleDef.matrix[moduleCode];
  if (!modPerm) return false;
  return Boolean(modPerm[action]);
}

export function sanitizeOutletForClient(outlet) {
  const ssMask = maskSecretSummary(outlet.satuSehatClientSecret);
  const bpjsSecMask = maskSecretSummary(outlet.bpjsSecretKey);
  const bpjsUsrMask = maskSecretSummary(outlet.bpjsUserKey);
  const copy = { ...outlet };
  delete copy.satuSehatClientSecret;
  delete copy.bpjsSecretKey;
  delete copy.bpjsUserKey;
  const hasSyncToken = Boolean(copy.syncTokenHash);
  delete copy.syncTokenHash;
  return {
    hasSyncToken,
    ...copy,
    hasSatuSehatSecret: ssMask.hasSecret,
    satuSehatClientSecretMasked: ssMask.masked,
    hasBpjsSecret: bpjsSecMask.hasSecret,
    bpjsSecretKeyMasked: bpjsSecMask.masked,
    hasBpjsUserKey: bpjsUsrMask.hasSecret,
    bpjsUserKeyMasked: bpjsUsrMask.masked
  };
}

export function sanitizeUserForClient(user) {
  const copy = { ...user };
  delete copy.passwordHash;
  delete copy.password;
  delete copy.twoFaSecret;
  delete copy.cabangPasswordReset; // hash reset hanya dikirim ke server cabang lewat /sync/pull
  return copy;
}
