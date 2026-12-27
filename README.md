# MomoTalk (versi alpha)

MomoTalk adalah aplikasi web untuk mengobrol dengan karakter Blue Archive. Setiap karakter membalas dengan gaya bicaranya sendiri. Tampilannya tersedia dalam bahasa Indonesia dan Inggris.

> Aplikasi ini masih dalam pengembangan, jadi masih bisa ada bug.

**Alamat aplikasi:** https://mataharizzz.github.io/MomoTalk-Alpha-Version/

## Apa saja yang bisa dilakukan

- Mengobrol dengan 145 karakter, atau membuat karakter sendiri.
- Mengirim teks, foto, emoji, dan stiker.
- Memakai tanpa akun (mode tamu). Riwayat chat tamu hilang saat halaman dimuat ulang.
- Masuk dengan Google atau email supaya riwayat chat tersimpan di cloud.
- Memilih sumber balasan: AI bawaan, API key milik sendiri, atau mode demo offline.

Batas chat per karakter adalah 50 untuk tamu dan 150 untuk pengguna yang masuk. Setelah batas tercapai, tunggu 1 jam.

## Cara menjalankan di komputer

Tidak ada yang perlu di-build. Kamu hanya butuh browser dan Python 3.

1. Unduh kodenya:

   ```bash
   git clone https://github.com/MatahariZzz/MomoTalk-Alpha-Version.git
   cd MomoTalk-Alpha-Version
   ```

2. Jalankan server kecil bawaan Python:

   ```bash
   python -m http.server 8000
   ```

   Kalau perintah `python` tidak dikenali, coba `py` (Windows) atau `python3` (Mac dan Linux).

3. Buka http://localhost:8000 di browser.

Untuk berhenti, tekan `Ctrl+C` di terminal.

Catatan: aplikasi di komputermu tetap memakai server yang sama dengan aplikasi online. Pesan dari akun yang masuk akan tersimpan di database yang sebenarnya. Login Google mungkin tidak berfungsi di `localhost` jika alamat itu belum diizinkan di pengaturan Google dan Supabase.

## Isi repositori

| File | Isi |
| --- | --- |
| `index.html` | Seluruh aplikasi: tampilan (HTML dan CSS) dan logika (JavaScript) |
| `docs_/index.html` | Versi lama aplikasi, dari sebelum ada login akun |

## Bagian server

Server aplikasi ini memakai [Supabase](https://supabase.com). **Kodenya belum ada di repositori ini.** Daftar berikut diambil dari panggilan di `index.html`:

| Bagian | Nama | Kegunaan |
| --- | --- | --- |
| Edge Function | `momotalk-ai` | Membuat balasan AI bawaan |
| Fungsi database | `momotalk_auth_get_state` | Mengambil karakter dan pesan milik pengguna |
| Fungsi database | `momotalk_auth_add_message` | Menyimpan satu pesan |
| Fungsi database | `momotalk_auth_clear_messages` | Menghapus pesan dengan satu karakter |
| Fungsi database | `momotalk_auth_upsert_character` | Menambah atau mengubah karakter |
| Fungsi database | `momotalk_auth_delete_character` | Menghapus karakter |
| Storage bucket | `momotalk-media` | Menyimpan foto dari pengguna yang masuk |

## Keamanan kunci

- Jangan pernah menyimpan API key AI atau kunci `service_role` Supabase di repositori ini. Simpan di menu Secrets pada Supabase.
- Kunci `anon` Supabase di `index.html` memang dibuat untuk dipakai di browser. Kunci itu hanya aman jika aturan akses database (RLS) dan fungsi databasenya sudah benar.
