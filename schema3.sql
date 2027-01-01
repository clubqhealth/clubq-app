-- ClubQ Training: push notifications for meal reminders. Run once in the Supabase SQL editor.
create table if not exists push_subs (
  id uuid primary key default gen_random_uuid(),
  client_id uuid references clients(id) on delete cascade,
  email text not null,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  ua text,
  created_at timestamptz not null default now()
);
alter table push_subs enable row level security;
drop policy if exists push_subs_own on push_subs;
create policy push_subs_own on push_subs for all
  using (lower(email) = lower(auth.jwt() ->> 'email'))
  with check (lower(email) = lower(auth.jwt() ->> 'email'));

create table if not exists reminder_log (
  client_id uuid not null,
  date date not null,
  meal text not null,
  outcome text not null,
  sent_at timestamptz not null default now(),
  primary key (client_id, date, meal)
);
alter table reminder_log enable row level security;
select 'push tables ready' as status;
