import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { Api, ApiError } from '../../core/api';
import { LabLayanan } from '../../shared/lab-layanan';
import { FormsModule } from '@angular/forms';
import { Auth } from '../../core/auth';
import { Klinik } from '../../core/klinik';
import { Kunjungan } from '../../core/model';
import { DaftarPasien, InfoPasien, Kosong, PageHeader } from '../../shared/ui';

@Component({
  selector: 'app-form-hasil',
  imports: [FormsModule, InfoPasien],
  template: `
    <div>
      <app-info-pasien [k]="k()" />
      <fieldset class="contents" [disabled]="lihat()" [class.mode-lihat]="lihat()">
      <div class="overflow-x-auto">
        <table class="table">
          <thead><tr><th>Pemeriksaan</th><th>Nilai rujukan</th><th class="min-w-44">Hasil</th></tr></thead>
          <tbody>
            @for (l of belum(); track l.id) {
              <tr>
                <td class="font-semibold whitespace-nowrap">{{ l.nama }}</td>
                <td class="whitespace-nowrap text-base-content/70">{{ l.rujukan }}</td>
                <td><input class="input input-sm w-full" [attr.aria-label]="'Hasil ' + l.nama" [name]="'hasil' + l.id" [(ngModel)]="hasil[l.id]" /></td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      <label class="flex items-start gap-2.5 text-sm mt-4 cursor-pointer">
        <input type="checkbox" class="checkbox checkbox-sm checkbox-primary mt-0.5" [checked]="setuju()" (change)="setuju.set($any($event.target).checked)" />
        Hasil sudah diperiksa dan sesuai dengan sampel pasien.
      </label>
      <button type="button" class="btn btn-primary mt-4" [disabled]="!lengkap() || !setuju()" (click)="validasi()">Validasi dan kirim ke dokter</button>
      </fieldset>
    </div>
  `,
})
export class FormHasil implements OnInit {
  /** Kepala klinik membuka halaman ini hanya untuk memantau: isian dan tombol dinonaktifkan. */
  protected readonly lihat = computed(() => this.auth.hanyaLihat('Laboratorium'));
  private readonly auth = inject(Auth);
  readonly k = input.required<Kunjungan>();
  private readonly klinik = inject(Klinik);

  protected readonly belum = computed(() => this.k().labOrders.filter((l) => !l.valid));
  protected hasil: Record<number, string> = {};
  protected readonly setuju = signal(false);

  ngOnInit() {
    this.hasil = Object.fromEntries(this.belum().map((l) => [l.id, l.hasil]));
  }

  protected lengkap() {
    return this.belum().every((l) => this.hasil[l.id]?.trim());
  }

  protected validasi() {
    const k = this.k();
    const labOrders = k.labOrders.map((l) => (l.valid ? l : { ...l, hasil: this.hasil[l.id], valid: true }));
    this.klinik.pindahStatus(k.id, 'IN_CONSULTATION', { labOrders }, `Hasil ${k.tiket} dikirim ke dokter.`);
  }
}

@Component({
  selector: 'app-laboratorium',
  imports: [PageHeader, DaftarPasien, Kosong, FormHasil, FormsModule],
  template: `
    <app-page-header judul="Laboratorium" sub="Input hasil pemeriksaan, lalu validasi sebelum dikirim ke dokter." />
    <div class="grid grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)] gap-4 items-start">
      <app-daftar-pasien judul="Order masuk" [daftar]="daftar()" [pilihId]="terpilih()[0]?.id" (pilih)="pilih.set($event)" kosong="Order muncul setelah dokter mengirim pasien." />
      <section class="bg-base-100 border border-base-300 rounded-box p-5">
        @for (k of terpilih(); track k.id) { <app-form-hasil [k]="k" /> } @empty { <app-kosong judul="Tidak ada order" /> }
      </section>
    </div>

    <!-- Order lab pasien IGD & rawat inap (masuk tagihan IGD / rawat inap) -->
    <section class="bg-base-100 border border-base-300 rounded-box mt-4 overflow-x-auto">
      <h2 class="font-extrabold px-4 pt-4">Order IGD & rawat inap <span class="badge badge-sm">{{ orderLayanan().length }}</span></h2>
      <table class="table table-sm">
        <thead><tr><th>Pasien</th><th>Pemeriksaan</th><th>Rujukan</th><th class="min-w-60">Hasil</th><th></th></tr></thead>
        <tbody>
          @for (l of orderLayanan(); track l.id) {
            <tr>
              <td><b>{{ l.namaPasien }}</b><span class="block text-xs">{{ l.konteks === 'IGD' ? 'IGD' : 'Rawat inap' }} {{ l.nomor }} · {{ l.dimintaOleh }}</span></td>
              <td>{{ l.nama }}@if (l.catatan) { <span class="block text-xs text-base-content/60">{{ l.catatan }}</span> }</td>
              <td class="text-xs">{{ l.rujukan }}</td>
              <td><input class="input input-sm w-full" [name]="'hasilLayanan' + l.id" [(ngModel)]="hasilLayanan[l.id]" [disabled]="lihat()" /></td>
              <td><button type="button" class="btn btn-sm btn-primary" [disabled]="lihat() || !hasilLayanan[l.id]?.trim()" (click)="simpanHasil(l)">Simpan</button></td>
            </tr>
          } @empty { <tr><td colspan="5" class="text-center text-base-content/60">Tidak ada order.</td></tr> }
        </tbody>
      </table>
      @if (galat()) { <p class="text-error text-sm px-4 pb-3">{{ galat() }}</p> }
    </section>
  `,
})
export class Laboratorium {
  private readonly klinik = inject(Klinik);
  private readonly api = inject(Api);
  private readonly auth = inject(Auth);
  protected readonly lihat = computed(() => this.auth.hanyaLihat('Laboratorium'));
  protected readonly orderLayanan = signal<LabLayanan[]>([]);
  protected readonly galat = signal('');
  protected hasilLayanan: Record<number, string> = {};

  constructor() {
    this.muatLayanan();
    const t = setInterval(() => this.muatLayanan(), 10000);
    inject(DestroyRef).onDestroy(() => clearInterval(t));
  }

  private async muatLayanan() {
    try { this.orderLayanan.set(await this.api.get<LabLayanan[]>('/lab-layanan/antrean')); } catch { /* biarkan */ }
  }

  protected async simpanHasil(l: LabLayanan) {
    this.galat.set('');
    try {
      await this.api.post(`/lab-layanan/${l.id}/hasil`, { hasil: this.hasilLayanan[l.id] });
      delete this.hasilLayanan[l.id];
      this.klinik.beriTahu(`Hasil ${l.nama} ${l.namaPasien} tersimpan.`);
      await this.muatLayanan();
    } catch (e) { this.galat.set(e instanceof ApiError ? e.message : 'Gagal menyimpan hasil.'); }
  }
  protected readonly pilih = signal<number | null>(null);
  protected readonly daftar = computed(() => this.klinik.kunjungan().filter((k) => k.status === 'SUPPORTING_SERVICE'));
  protected readonly terpilih = computed(() => {
    const k = this.daftar().find((x) => x.id === this.pilih()) ?? this.daftar()[0];
    return k ? [k] : [];
  });
}
