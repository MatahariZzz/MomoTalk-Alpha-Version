-- Server MomoTalk: tabel, aturan akses (RLS), fungsi database, dan tempat foto.

-- ==================== TABEL ====================

-- Karakter buatan pengguna, atau karakter bawaan yang sudah diubah pengguna.
create table public.momotalk_characters (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 100),
  data jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 1000000),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table public.momotalk_messages (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id text not null check (char_length(id) between 1 and 100),
  character_id text not null check (char_length(character_id) between 1 and 100),
  role text not null check (role in ('user', 'assistant')),
  text text not null default '' check (char_length(text) <= 20000),
  time text not null default '' check (char_length(time) <= 50),
  ts bigint not null, -- waktu pesan dalam milidetik, dari browser
  image text check (octet_length(image) <= 1500000),
  sticker boolean not null default false,
  reply_to text check (char_length(reply_to) <= 20000),
  created_at timestamptz not null default now(),
  primary key (user_id, id)
);

create index momotalk_messages_chat_idx
  on public.momotalk_messages (user_id, character_id, ts);

-- Hitungan pemakaian AI, supaya kuota API key tidak dihabiskan orang lain.
create table public.momotalk_ai_usage (
  caller text not null,
  period_start timestamptz not null,
  used integer not null default 0,
  primary key (caller, period_start)
);

-- ==================== ATURAN AKSES ====================
-- Setiap pengguna hanya bisa melihat dan mengubah datanya sendiri.

alter table public.momotalk_characters enable row level security;
alter table public.momotalk_messages enable row level security;
alter table public.momotalk_ai_usage enable row level security;

revoke all on public.momotalk_characters, public.momotalk_messages, public.momotalk_ai_usage
  from public, anon, authenticated;
grant select, insert, update, delete on public.momotalk_characters to authenticated;
grant select, insert, delete on public.momotalk_messages to authenticated;
grant select, insert, update, delete on public.momotalk_ai_usage to service_role;

create policy "Pemilik mengelola karakternya"
  on public.momotalk_characters for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Pemilik membaca pesannya"
  on public.momotalk_messages for select to authenticated
  using ((select auth.uid()) = user_id);

create policy "Pemilik menambah pesannya"
  on public.momotalk_messages for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy "Pemilik menghapus pesannya"
  on public.momotalk_messages for delete to authenticated
  using ((select auth.uid()) = user_id);

-- momotalk_ai_usage sengaja tanpa policy: hanya Edge Function yang boleh memakainya.

-- ==================== FUNGSI UNTUK APLIKASI ====================
-- Semua memakai "security invoker", jadi aturan akses di atas tetap berlaku.

create function public.momotalk_auth_get_state()
returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'characters', coalesce((
      select jsonb_agg(c.data || jsonb_build_object('id', c.id) order by c.updated_at)
      from public.momotalk_characters c
      where c.user_id = (select auth.uid())
    ), '[]'::jsonb),
    'messages', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id,
        'characterId', m.character_id,
        'role', m.role,
        'text', m.text,
        'time', m.time,
        'ts', m.ts,
        'image', m.image,
        'sticker', m.sticker,
        'replyTo', m.reply_to,
        'createdAt', m.created_at
      ) order by m.ts, m.created_at)
      from public.momotalk_messages m
      where m.user_id = (select auth.uid())
    ), '[]'::jsonb)
  );
$$;

create function public.momotalk_auth_add_message(p_msg jsonb)
returns jsonb
language sql volatile security invoker set search_path = ''
as $$
  insert into public.momotalk_messages
    (id, character_id, role, text, time, ts, image, sticker, reply_to)
  values (
    p_msg->>'id',
    p_msg->>'characterId',
    p_msg->>'role',
    coalesce(p_msg->>'text', ''),
    coalesce(p_msg->>'time', ''),
    coalesce((p_msg->>'ts')::bigint, (extract(epoch from now()) * 1000)::bigint),
    p_msg->>'image',
    coalesce((p_msg->>'sticker')::boolean, false),
    p_msg->>'replyTo'
  )
  on conflict (user_id, id) do nothing; -- pesan yang sama boleh dikirim ulang
  select jsonb_build_object('ok', true);
$$;

create function public.momotalk_auth_clear_messages(p_char_id text)
returns jsonb
language sql volatile security invoker set search_path = ''
as $$
  delete from public.momotalk_messages
  where user_id = (select auth.uid()) and character_id = p_char_id;
  select jsonb_build_object('ok', true);
$$;

create function public.momotalk_auth_upsert_character(p_char jsonb)
returns jsonb
language sql volatile security invoker set search_path = ''
as $$
  insert into public.momotalk_characters (id, data)
  values (p_char->>'id', p_char)
  on conflict (user_id, id) do update
    set data = excluded.data, updated_at = now();
  select jsonb_build_object('ok', true);
$$;

-- Untuk karakter bawaan, ini hanya mengembalikan pengaturannya: pesannya tetap ada.
create function public.momotalk_auth_delete_character(p_char_id text)
returns jsonb
language sql volatile security invoker set search_path = ''
as $$
  delete from public.momotalk_messages m
  using public.momotalk_characters c
  where m.user_id = (select auth.uid())
    and m.character_id = p_char_id
    and c.user_id = m.user_id
    and c.id = p_char_id
    and coalesce((c.data->>'builtIn')::boolean, false) = false;
  delete from public.momotalk_characters
  where user_id = (select auth.uid()) and id = p_char_id;
  select jsonb_build_object('ok', true);
$$;

-- ==================== FUNGSI UNTUK EDGE FUNCTION ====================

-- Mencatat satu pemakaian AI. Hasilnya 'ok', 'caller_limit', atau 'daily_limit'.
create function public.momotalk_ai_take_quota(
  p_caller text, p_hourly_limit integer, p_daily_limit integer
)
returns text
language plpgsql volatile security invoker set search_path = ''
as $$
declare
  v_used integer;
begin
  delete from public.momotalk_ai_usage where period_start < now() - interval '2 days';

  insert into public.momotalk_ai_usage as u (caller, period_start, used)
  values (p_caller, date_trunc('hour', now()), 1)
  on conflict (caller, period_start) do update set used = u.used + 1
  returning used into v_used;
  if v_used > p_hourly_limit then
    return 'caller_limit';
  end if;

  insert into public.momotalk_ai_usage as u (caller, period_start, used)
  values ('semua', date_trunc('day', now()), 1)
  on conflict (caller, period_start) do update set used = u.used + 1
  returning used into v_used;
  if v_used > p_daily_limit then
    return 'daily_limit';
  end if;
  return 'ok';
end;
$$;

-- Secara bawaan fungsi baru bisa dipanggil siapa saja, jadi izinnya diatur di sini.
revoke execute on function
  public.momotalk_auth_get_state(),
  public.momotalk_auth_add_message(jsonb),
  public.momotalk_auth_clear_messages(text),
  public.momotalk_auth_upsert_character(jsonb),
  public.momotalk_auth_delete_character(text),
  public.momotalk_ai_take_quota(text, integer, integer)
  from public, anon, authenticated;

grant execute on function
  public.momotalk_auth_get_state(),
  public.momotalk_auth_add_message(jsonb),
  public.momotalk_auth_clear_messages(text),
  public.momotalk_auth_upsert_character(jsonb),
  public.momotalk_auth_delete_character(text)
  to authenticated;

grant execute on function public.momotalk_ai_take_quota(text, integer, integer) to service_role;

-- ==================== TEMPAT FOTO ====================
-- Foto bisa dilihat siapa saja yang punya tautannya. Hanya pemilik yang bisa mengunggah,
-- dan hanya ke foldernya sendiri (nama folder = id pengguna).

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('momotalk-media', 'momotalk-media', true, 5242880,
  array['image/webp', 'image/jpeg', 'image/png', 'image/gif']);

create policy "momotalk: pemilik melihat fotonya"
  on storage.objects for select to authenticated
  using (bucket_id = 'momotalk-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "momotalk: pemilik mengunggah foto"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'momotalk-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "momotalk: pemilik mengganti fotonya"
  on storage.objects for update to authenticated
  using (bucket_id = 'momotalk-media' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'momotalk-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
