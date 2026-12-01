import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { Api } from '../../core/api';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { rupiah } from '../../core/format';
import { Auth } from '../../core/auth';
import { Klinik } from '../../core/klinik';
import { Kunjungan } from '../../core/model';
import { DaftarPasien, InfoPasien, Kosong, PageHeader } from '../../shared/ui';
import { KoreksiKasir } from './koreksi';
import { ShiftBar } from './shift-bar';
import { ResepKasir } from './resep-kasir';
import { RincianTagihan, TagihanLayanan } from '../../shared/tagihan-layanan';

@Component({
  selector: 'app-form-bayar',
  imports: [FormsModule, InfoPasien, ResepKasir, TagihanLayanan],
  template: `
    <div>
      <app-info-pasien [k]="k()" />
      <fieldset class="contents" [disabled]="lihat()" [class.mode-lihat]="lihat()">
      <table class="table table-sm">
        <thead><tr><th>Rincian</th><th class="text-right">Jumlah</th></tr></thead>
        <tbody>
          @for (b of baris(); track b.nama) { <tr><td>{{ b.nama }}</td><td class="text-right tabular-nums">{{ rupiah(b.jumlah) }}</td></tr> }
          @if (promo(); as pr) {
            @if (pr.diskon > 0) { <tr class="text-success font-semibold"><td>Promo: {{ pr.promo }}</td><td class="text-right tabular-nums">-{{ rupiah(pr.diskon) }}</td></tr> }
          }
        </tbody>
        <tfoot>
          <tr><td class="text-base-content">Total tagihan</td><td class="text-right tabular-nums text-base-content">{{ rupiah(total()) }}</td></tr>
          @if (bpjs()) { <tr><td class="text-base-content">Ditanggung BPJS Kesehatan</td><td class="text-right tabular-nums text-base-content">-{{ rupiah(total()) }}</td></tr> }
        </tfoot>
      </table>
      <!-- Multi-penjamin: tagihan per penjamin; item tidak ditanggung bisa dipindah ke tagihan pribadi (alasan wajib) -->
      <div class="mt-3"><app-tagihan-layanan konteks="RJ" [refId]="k().id" judul="Tagihan per penjamin" [versi]="versiTagihan()"
        [bolehPindah]="!lihat()" (berubah)="tagihanRj.set($event)" /></div>
      <!-- Stok obat resep & substitusi obat setara sebelum resep diteruskan ke farmasi -->
      <app-resep-kasir [kunjunganId]="k().id" [lihat]="lihat()" (siap)="resepSiap.set($event); versiTagihan.set(versiTagihan() + 1)" />
      <div class="flex flex-wrap items-end justify-between gap-4 mt-5 pt-4 border-t border-base-300">
        <div><p class="text-sm text-base-content/70">Harus dibayar pasien</p><p class="text-3xl font-extrabold text-primary tabular-nums">{{ rupiah(harusDibayar()) }}</p></div>
        <div class="flex flex-wrap items-end gap-2">
          @if (harusDibayar() > 0) {
            <label class="block w-44">
              <span class="block text-sm font-semibold mb-1.5">Metode</span>
              <select class="select w-full" name="metode" [ngModel]="metode()" (ngModelChange)="metode.set($event)">
                @for (m of daftarMetode; track m) { <option [value]="m">{{ m }}</option> }
              </select>
            </label>
          }
          <button type="button" class="btn btn-primary" [disabled]="menyimpan() || !resepSiap()" (click)="bayar()">{{ harusDibayar() > 0 ? 'Terima pembayaran' : 'Selesaikan tagihan' }}</button>
        </div>
      </div>
      </fieldset>
    </div>
  `,
})
export class FormBayar {
  /** Kepala klinik membuka halaman ini hanya untuk memantau: isian dan tombol dinonaktifkan. */
  protected readonly lihat = computed(() => this.auth.hanyaLihat('Kasir'));
  private readonly auth = inject(Auth);
  readonly k = input.required<Kunjungan>();
  private readonly klinik = inject(Klinik);
  private readonly router = inject(Router);

  protected readonly rupiah = rupiah;
  protected readonly daftarMetode = ['Tunai', 'Transfer', 'QRIS (simulasi)'];
  protected readonly metode = signal('Tunai');

  /** Tagihan terbentuk dari tarif poli, tindakan, pemeriksaan lab, dan obat (sama dengan hitungan server). */
  protected readonly baris = computed(() => {
    const k = this.k();
    return [
      { nama: `Konsultasi ${this.klinik.namaPoli(k.poliId)}`, jumlah: this.klinik.poli().find((p) => p.id === k.poliId)?.tarif ?? 0 },
      ...(k.tindakan ?? []).map((t) => ({ nama: t.jumlah > 1 ? `${t.nama} x ${t.jumlah}` : t.nama, jumlah: t.harga * t.jumlah })),
      ...k.labOrders.map((l) => ({ nama: l.nama, jumlah: l.harga })),
      ...k.resep.map((r) => ({ nama: `${r.nama} x ${r.jumlah}`, jumlah: r.harga * r.jumlah })),
      // Tindakan yang dicatat petugas langsung (perawat/dokter, kontrol pasca operasi) + BHP yang dipakai.
      ...this.tindakanManual().map((t) => ({ nama: `${t.namaTindakan}${t.jumlah > 1 ? ' x ' + t.jumlah : ''}${t.bhp.length ? ' + BHP' : ''}`, jumlah: t.subtotal })),
    ];
  });
  protected readonly tindakanManual = signal<{ namaTindakan: string; jumlah: number; subtotal: number; bhp: unknown[]; sumber: string; status: string }[]>([]);
  private readonly muatTindakan = effect(() => {
    const id = this.k().id;
    this.api.get<{ namaTindakan: string; jumlah: number; subtotal: number; bhp: unknown[]; sumber: string; status: string }[]>(`/tindakan?konteks=RJ&refId=${id}`)
      .then((d) => this.tindakanManual.set(d.filter((t) => t.sumber === 'MANUAL' && t.status === 'AKTIF'))).catch(() => this.tindakanManual.set([]));
  });
  /** Promo obat dari pusat (pasien non-BPJS), dihitung server. Angka final dihitung ulang server saat bayar. */
  protected readonly promo = signal<{ diskon: number; promo: string | null } | null>(null);
  private readonly api = inject(Api);
  protected readonly total = computed(() => this.baris().reduce((a, b) => a + b.jumlah, 0) - (this.bpjs() ? 0 : this.promo()?.diskon ?? 0));
  private readonly muatPromo = effect(() => {
    const k = this.k();
    if (k.penjamin === 'BPJS Kesehatan' || !k.resep.length) { this.promo.set(null); return; }
    this.api.get<{ diskon: number; promo: string | null }>(`/pelayanan/${k.id}/promo`).then((p) => this.promo.set(p)).catch(() => this.promo.set(null));
  });
  protected readonly bpjs = computed(() => this.k().penjamin === 'BPJS Kesehatan');

  protected readonly menyimpan = signal(false);
  /** Semua obat resep stoknya cukup (setelah substitusi bila perlu). Server juga menolak pembayaran bila stok kurang. */
  protected readonly resepSiap = signal(true);
  protected readonly tagihanRj = signal<RincianTagihan | null>(null);
  protected readonly versiTagihan = signal(0);
  /** BPJS/asuransi: pasien hanya membayar item pribadi; Umum: seluruh tagihan (setelah promo). */
  protected readonly harusDibayar = computed(() => {
    const t = this.tagihanRj();
    return this.penjaminMenanggung() ? t?.totalPasien ?? 0 : this.total();
  });
  protected readonly penjaminMenanggung = computed(() => ['BPJS Kesehatan', 'Asuransi Swasta'].includes(this.k().penjamin));

  /**
   * Catat pembayaran di server. Server menghitung ulang tagihan dari tarif poli dan master obat/lab.
   * Tanpa resep kunjungan langsung selesai; dengan resep tetap BILLING sampai farmasi menyerahkan obat.
   */
  protected async bayar() {
    const k = this.k();
    this.menyimpan.set(true);
    // Kunjungan selesai dibayar → slip penilaian kepuasan (QR + link), bisa juga langsung diisi di tablet kasir.
    if (await this.klinik.bayar(k.id, k.tiket, this.harusDibayar() > 0 ? this.metode() : k.penjamin)) this.router.navigate(['/staff/cetak/penilaian', 'RJ', k.id]);
    this.menyimpan.set(false);
  }
}

@Component({
  selector: 'app-kasir',
  imports: [PageHeader, DaftarPasien, Kosong, FormBayar, KoreksiKasir, ShiftBar],
  template: `
    <app-page-header judul="Kasir" sub="Tagihan terbentuk otomatis dari layanan, laboratorium, dan obat." />
    <!-- Shift kasir: dipakai juga untuk pembayaran IGD & rawat inap. -->
    <app-shift-bar />
    <div class="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-4 items-start">
      <app-daftar-pasien judul="Tagihan terbuka" [daftar]="daftar()" [pilihId]="terpilih()[0]?.id" (pilih)="pilih.set($event)" kosong="Tagihan muncul setelah dokter selesai memeriksa." />
      <section class="bg-base-100 border border-base-300 rounded-box p-5">
        @for (k of terpilih(); track k.id) { <app-form-bayar [k]="k" /> } @empty { <app-kosong judul="Tidak ada tagihan terbuka" /> }
      </section>
    </div>
    <app-koreksi-kasir />
  `,
})
export class Kasir {
  private readonly klinik = inject(Klinik);
  protected readonly pilih = signal<number | null>(null);
  protected readonly daftar = computed(() => this.klinik.kunjungan().filter((k) => k.status === 'BILLING' && !k.dibayar));
  protected readonly terpilih = computed(() => {
    const k = this.daftar().find((x) => x.id === this.pilih()) ?? this.daftar()[0];
    return k ? [k] : [];
  });
}
