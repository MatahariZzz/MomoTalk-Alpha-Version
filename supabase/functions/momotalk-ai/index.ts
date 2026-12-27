// Balasan AI bawaan MomoTalk.
// Menerima { messages, accentLock, temperature } dari index.html dan mengembalikan { reply }.
//
// Pengaturan (Supabase > Edge Functions > Secrets):
//   AI_API_KEY      wajib, kunci dari Google AI Studio
//   AI_BASE_URL     opsional, alamat API lain yang formatnya sama dengan OpenAI
//   AI_MODEL        opsional, nama model
//   AI_DAILY_LIMIT  opsional, batas balasan per hari untuk semua pengguna

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const PUBLISHABLE_KEYS = Object.values(
  JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}') as Record<string, string>,
);
const SECRET_KEY = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}').default as string;

const AI_API_KEY = Deno.env.get('AI_API_KEY') ?? '';
const AI_BASE_URL = (Deno.env.get('AI_BASE_URL') ??
  'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
const AI_MODEL = Deno.env.get('AI_MODEL') ?? 'gemini-3.5-flash-lite';
const DAILY_LIMIT = Number(Deno.env.get('AI_DAILY_LIMIT') ?? 1000);
const GUEST_HOURLY_LIMIT = 50;
const USER_HOURLY_LIMIT = 150;

const MAX_BODY_BYTES = 8_000_000;
const MAX_MESSAGES = 40;
const MAX_SYSTEM_CHARS = 20_000;
const MAX_TEXT_CHARS = 20_000;
const MAX_IMAGE_CHARS = 7_000_000;
const MEDIA_PREFIX = `${SUPABASE_URL}/storage/v1/object/public/momotalk-media/`;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string | Part[] };

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Pengguna yang masuk dihitung per akun, tamu dihitung per alamat IP (disimpan sebagai hash).
async function identifyCaller(req: Request) {
  const apikey = req.headers.get('apikey') ?? '';
  if (!PUBLISHABLE_KEYS.includes(apikey)) throw new HttpError(401, 'Kunci aplikasi tidak valid.');

  const auth = req.headers.get('authorization');
  if (auth) {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey, Authorization: auth },
    });
    if (!res.ok) throw new HttpError(401, 'Sesi login sudah habis. Silakan masuk lagi.');
    const user = await res.json();
    return { id: `user:${user.id}`, hourlyLimit: USER_HOURLY_LIMIT };
  }
  const ip = req.headers.get('cf-connecting-ip') ??
    req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'tidak-diketahui';
  return { id: `guest:${await sha256(SECRET_KEY + ip)}`, hourlyLimit: GUEST_HOURLY_LIMIT };
}

async function takeQuota(caller: { id: string; hourlyLimit: number }) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/momotalk_ai_take_quota`, {
    method: 'POST',
    headers: { apikey: SECRET_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_caller: caller.id,
      p_hourly_limit: caller.hourlyLimit,
      p_daily_limit: DAILY_LIMIT,
    }),
  });
  if (!res.ok) {
    console.error('Gagal memeriksa kuota:', res.status, await res.text());
    throw new HttpError(500, 'Server sedang bermasalah.');
  }
  const result = await res.json();
  if (result === 'caller_limit') throw new HttpError(429, 'Terlalu banyak pesan. Coba lagi dalam 1 jam.');
  if (result !== 'ok') throw new HttpError(429, 'Kuota AI hari ini sudah habis. Coba lagi besok.');
}

// Hanya foto yang dikirim langsung atau foto di penyimpanan MomoTalk yang diterima.
async function toDataUrl(url: unknown): Promise<string | null> {
  if (typeof url !== 'string') return null;
  if (/^data:image\/(webp|jpeg|png|gif);base64,/.test(url)) {
    return url.length <= MAX_IMAGE_CHARS ? url : null;
  }
  if (!url.startsWith(MEDIA_PREFIX) || url.includes('..')) return null;
  const res = await fetch(url);
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.startsWith('image/')) return null;
  const bytes = new Uint8Array(await res.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return `data:${type};base64,${btoa(binary)}`;
}

async function buildMessages(body: Record<string, unknown>): Promise<ChatMessage[]> {
  const input = body.messages;
  if (!Array.isArray(input) || !input.length || input.length > MAX_MESSAGES) {
    throw new HttpError(400, 'Daftar pesan tidak valid.');
  }
  const accentLock = typeof body.accentLock === 'string' ? body.accentLock : '';
  const system: string[] = [];
  const chat: ChatMessage[] = [];

  for (const [i, m] of input.entries()) {
    const parts: unknown[] = Array.isArray(m?.content) ? m.content : [{ type: 'text', text: m?.content }];
    const text = parts
      .map((p) => (p as { text?: unknown })?.text)
      .filter((t): t is string => typeof t === 'string')
      .join('\n');

    if (m?.role === 'system') {
      system.push(text);
      continue;
    }
    if (m?.role !== 'user' && m?.role !== 'assistant') throw new HttpError(400, 'Peran pesan tidak valid.');
    if (text.length > MAX_TEXT_CHARS) throw new HttpError(400, 'Pesan terlalu panjang.');

    // Foto hanya dikirim untuk pesan terakhir. Foto lama cukup disebut dalam teksnya.
    const imagePart = parts.find((p) => (p as Part)?.type === 'image_url') as
      | { image_url?: { url?: unknown } }
      | undefined;
    const image = imagePart && i === input.length - 1 ? await toDataUrl(imagePart.image_url?.url) : null;
    chat.push({
      role: m.role,
      content: image
        ? [{ type: 'text', text: text || '[Mengirim foto]' }, { type: 'image_url', image_url: { url: image } }]
        : text || (imagePart ? '[Mengirim foto]' : '...'),
    });
  }

  // Pengingat gaya bicara ikut di akhir instruksi supaya karakternya tetap konsisten.
  const systemText = [...system, accentLock].filter(Boolean).join('\n\n');
  if (systemText.length > MAX_SYSTEM_CHARS) throw new HttpError(400, 'Instruksi karakter terlalu panjang.');
  if (!chat.length) throw new HttpError(400, 'Daftar pesan tidak valid.');
  return systemText ? [{ role: 'system', content: systemText }, ...chat] : chat;
}

async function askAI(messages: ChatMessage[], temperature: number) {
  const res = await fetch(`${AI_BASE_URL}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${AI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: AI_MODEL, messages, temperature, max_tokens: 2048 }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    console.error('AI gagal:', res.status, (await res.text()).slice(0, 1000));
    throw new HttpError(res.status === 429 ? 429 : 502, res.status === 429
      ? 'AI sedang ramai. Coba lagi sebentar lagi.'
      : 'AI sedang tidak bisa menjawab.');
  }
  const data = await res.json();
  const reply = data?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string' || !reply.trim()) throw new HttpError(502, 'AI memberi jawaban kosong.');
  return reply.trim();
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Gunakan metode POST.');
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) {
      throw new HttpError(413, 'Pesan terlalu besar.');
    }
    const caller = await identifyCaller(req);
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new HttpError(400, 'Isi permintaan tidak valid.');
    const messages = await buildMessages(body);
    if (!AI_API_KEY) throw new HttpError(503, 'AI belum diaktifkan: AI_API_KEY belum diisi.');
    await takeQuota(caller);

    const temperature = Math.min(Math.max(Number(body.temperature) || 0.74, 0), 1.5);
    return json(200, { reply: await askAI(messages, temperature) });
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, { error: err.message });
    console.error(err);
    return json(500, { error: 'Server sedang bermasalah.' });
  }
});
