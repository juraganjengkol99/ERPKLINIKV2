import { WebSocketServer } from 'ws';
import { periksaCabang, tokenDari } from './sync-auth.mjs';

// Notifikasi realtime cloud → cabang lewat WebSocket (library "ws").
//
// Server cabang biasanya di balik NAT, jadi CABANG yang membuka koneksi keluar ke  ws(s)://<cloud>/ws/sync?outletId=...
// dengan header X-Outlet-Token. Cloud tidak pernah menembak ke cabang. Pesan yang dikirim hanya pemberitahuan
// ("ada perubahan data X, versi N"); datanya tetap ditarik cabang lewat GET /api/sync/pull?sejakVersi=..., jadi
// aturan akses dan format data sama dengan polling. Kalau WebSocket putus, cabang tetap polling berkala.
//
// Pesan cloud → cabang:
//   { type: 'hello',  masterVersion, topics }                 saat tersambung (cabang langsung mengejar yang terlewat)
//   { type: 'change', masterVersion, topics, outlets? }       setiap repo.bumpMasterVersion(...)
// Pesan cabang → cloud:
//   { type: 'status', pendingCount }                          jumlah antrean kiriman yang belum terkirim

export function pasangRealtime(server, repo) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  /** outletId -> Set<WebSocket> */
  const koneksi = new Map();

  const kirim = (ws, pesan) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(pesan)); };

  function tandai(outlet, online) {
    outlet.realtimeConnected = online;
    outlet.realtimeSince = online ? repo.nowIsoMinute() : outlet.realtimeSince;
    if (online) {
      outlet.isOnline = true;
      outlet.connectionLabel = 'Online';
      outlet.connectionStatus = 'ok';
      outlet.lastSync = 'Baru saja';
    }
    const node = (repo.state.edgeNodes || []).find((n) => n.outletId === outlet.outletId);
    if (node) {
      node.realtime = online ? 'Tersambung' : 'Terputus';
      if (online) { node.status = 'Online'; node.lastHeartbeat = 'Baru saja'; }
    }
    repo.save(false);
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname !== '/ws/sync') { socket.destroy(); return; }
    const { outlet, error } = periksaCabang(repo, {
      outletId: url.searchParams.get('outletId'), outletName: url.searchParams.get('outletName'), token: tokenDari(req)
    });
    if (!outlet || error) {
      const kode = !outlet ? '404 Not Found' : error.status === 403 ? '403 Forbidden' : '401 Unauthorized';
      socket.write(`HTTP/1.1 ${kode}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => terima(ws, outlet));
  });

  function terima(ws, outlet) {
    ws.hidup = true;
    ws.outletId = outlet.outletId;
    if (!koneksi.has(outlet.outletId)) koneksi.set(outlet.outletId, new Set());
    koneksi.get(outlet.outletId).add(ws);
    tandai(outlet, true);
    console.log(`[Realtime] ${outlet.name} tersambung (${jumlahTerhubung()} koneksi)`);
    kirim(ws, { type: 'hello', masterVersion: repo.state.masterVersion, topics: repo.state.topicVersions || {} });

    ws.on('pong', () => { ws.hidup = true; });
    ws.on('message', (data) => {
      try {
        const m = JSON.parse(String(data));
        if (m?.type === 'status') outlet.pendingSyncCount = Math.max(0, Number(m.pendingCount || 0));
      } catch { /* pesan tidak dikenal diabaikan */ }
    });
    ws.on('close', () => {
      const set = koneksi.get(outlet.outletId);
      set?.delete(ws);
      if (!set?.size) { koneksi.delete(outlet.outletId); tandai(outlet, false); }
      console.log(`[Realtime] ${outlet.name} terputus`);
    });
    ws.on('error', () => { /* ditangani oleh close */ });
  }

  // Detak: koneksi yang tidak menjawab ping dalam 25 detik dianggap mati (mis. internet cabang putus tanpa menutup koneksi).
  const detak = setInterval(() => {
    for (const set of koneksi.values())
      for (const ws of set) {
        if (!ws.hidup) { ws.terminate(); continue; }
        ws.hidup = false;
        try { ws.ping(); } catch { /* akan ditutup */ }
      }
  }, 25_000);
  detak.unref();

  repo.onChange((info) => {
    const pesan = { type: 'change', masterVersion: info.masterVersion, topics: info.topics, outlets: info.outlets || null };
    for (const set of koneksi.values()) for (const ws of set) kirim(ws, pesan);
  });

  function jumlahTerhubung() { let n = 0; for (const s of koneksi.values()) n += s.size; return n; }
  return { jumlahTerhubung, terhubung: (outletId) => koneksi.has(outletId) };
}
