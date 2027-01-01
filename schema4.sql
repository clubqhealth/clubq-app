-- ClubQ Training: booking, credits and foods. Run once in the Supabase SQL editor (after schema.sql, schema2.sql, schema3.sql).

create or replace function is_coach() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from coaches where lower(email) = lower(auth.jwt() ->> 'email'));
$$;
create or replace function my_client_id() returns uuid language sql stable security definer set search_path = public as $$
  select id from clients where lower(email) = lower(auth.jwt() ->> 'email') limit 1;
$$;

-- Fixed bookable times per coach per weekday (1 = Monday .. 7 = Sunday).
create table if not exists slots (
  id uuid primary key default gen_random_uuid(),
  coach_email text not null,
  weekday int not null check (weekday between 1 and 7),
  time time not null,
  minutes int not null default 60,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (coach_email, weekday, time)
);
-- Dates or single times a coach is not available.
create table if not exists blocks (
  id uuid primary key default gen_random_uuid(),
  coach_email text not null,
  date date not null,
  time time,
  note text,
  created_at timestamptz not null default now()
);
create table if not exists bookings (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  coach_email text not null,
  date date not null,
  time time not null,
  minutes int not null default 60,
  status text not null default 'booked' check (status in ('booked','cancelled','late_cancel','no_show','done')),
  by_client boolean not null default false,
  note text,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz
);
create unique index if not exists bookings_one_per_slot on bookings (coach_email, date, time) where status = 'booked';
create index if not exists bookings_client_idx on bookings (client_id, date);

-- Every credit movement. Balance = sum(amount).
create table if not exists credits (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references clients(id) on delete cascade,
  amount int not null,
  reason text not null default 'pack',
  booking_id uuid,
  note text,
  by_email text,
  created_at timestamptz not null default now()
);
create index if not exists credits_client_idx on credits (client_id);

-- Foods a client has used or made (client_id null = shared with everyone).
create table if not exists foods (
  id uuid primary key default gen_random_uuid(),
  client_id uuid references clients(id) on delete cascade,
  name text not null,
  brand text,
  serving text,
  serving_g numeric,
  kcal numeric,
  pro numeric,
  per text not null default 'serving',
  barcode text,
  source text not null default 'custom',
  uses int not null default 1,
  last_used date,
  created_at timestamptz not null default now()
);
create index if not exists foods_client_idx on foods (client_id, last_used desc);

alter table slots enable row level security;
alter table blocks enable row level security;
alter table bookings enable row level security;
alter table credits enable row level security;
alter table foods enable row level security;

drop policy if exists slots_read on slots;   create policy slots_read on slots for select using (auth.role() = 'authenticated');
drop policy if exists slots_write on slots;  create policy slots_write on slots for all using (is_coach()) with check (is_coach());
drop policy if exists blocks_read on blocks;  create policy blocks_read on blocks for select using (auth.role() = 'authenticated');
drop policy if exists blocks_write on blocks; create policy blocks_write on blocks for all using (is_coach()) with check (is_coach());
drop policy if exists bookings_read on bookings;  create policy bookings_read on bookings for select using (is_coach() or client_id = my_client_id());
drop policy if exists bookings_coach on bookings; create policy bookings_coach on bookings for all using (is_coach()) with check (is_coach());
drop policy if exists credits_read on credits;  create policy credits_read on credits for select using (is_coach() or client_id = my_client_id());
drop policy if exists credits_coach on credits; create policy credits_coach on credits for all using (is_coach()) with check (is_coach());
drop policy if exists foods_read on foods;  create policy foods_read on foods for select using (auth.role() = 'authenticated' and (client_id is null or client_id = my_client_id() or is_coach()));
drop policy if exists foods_write on foods; create policy foods_write on foods for all using (client_id = my_client_id() or is_coach()) with check (client_id = my_client_id() or is_coach());

-- Booking is done through these two functions so a slot can never be taken twice and a credit never spent twice.
create or replace function book_slot(p_client uuid, p_coach text, p_date date, p_time time)
returns bookings language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(auth.jwt() ->> 'email');
  v_client clients%rowtype;
  v_slot slots%rowtype;
  v_wd int := extract(isodow from p_date);
  v_balance int;
  v_booking bookings%rowtype;
  v_allowed jsonb;
begin
  select * into v_client from clients where id = p_client;
  if v_client.id is null then raise exception 'Client not found'; end if;
  if not (is_coach() or lower(coalesce(v_client.email,'')) = v_email) then raise exception 'Not allowed'; end if;
  v_allowed := v_client.targets -> 'booking' -> 'coaches';
  if jsonb_typeof(v_allowed) = 'array' and not (v_allowed ? p_coach) then raise exception 'You cannot book with this coach'; end if;
  if p_date < current_date or (p_date = current_date and p_time < (now() at time zone 'Europe/London')::time) then raise exception 'That time has passed'; end if;
  select * into v_slot from slots where coach_email = p_coach and weekday = v_wd and time = p_time and active limit 1;
  if v_slot.id is null then raise exception 'That time is not bookable'; end if;
  if exists (select 1 from blocks where coach_email = p_coach and date = p_date and (time is null or time = p_time)) then raise exception 'The coach is not available then'; end if;
  perform pg_advisory_xact_lock(hashtext(p_client::text));
  select coalesce(sum(amount),0) into v_balance from credits where client_id = p_client;
  if v_balance < 1 then raise exception 'No credits left. Ask your coach to add some.'; end if;
  insert into bookings (client_id, coach_email, date, time, minutes, status, by_client)
    values (p_client, p_coach, p_date, p_time, v_slot.minutes, 'booked', not is_coach())
    returning * into v_booking;
  insert into credits (client_id, amount, reason, booking_id, by_email) values (p_client, -1, 'booking', v_booking.id, v_email);
  return v_booking;
exception when unique_violation then
  raise exception 'That time has just been taken';
end $$;

create or replace function cancel_booking(p_id uuid, p_outcome text default 'cancel')
returns bookings language plpgsql security definer set search_path = public as $$
declare
  v_email text := lower(auth.jwt() ->> 'email');
  v_b bookings%rowtype;
  v_client clients%rowtype;
  v_hours int;
  v_late boolean;
  v_refund boolean;
begin
  select * into v_b from bookings where id = p_id for update;
  if v_b.id is null or v_b.status <> 'booked' then raise exception 'This booking cannot be changed'; end if;
  select * into v_client from clients where id = v_b.client_id;
  if not (is_coach() or lower(coalesce(v_client.email,'')) = v_email) then raise exception 'Not allowed'; end if;
  if not is_coach() and p_outcome <> 'cancel' then raise exception 'Not allowed'; end if;
  v_hours := coalesce((v_client.targets -> 'booking' ->> 'cancelHours')::int, 24);
  v_late := (v_b.date + v_b.time) < (now() at time zone 'Europe/London') + make_interval(hours => v_hours);
  v_refund := case p_outcome when 'refund' then true when 'no_show' then false else not v_late end;
  update bookings set status = case when p_outcome = 'no_show' then 'no_show' when v_refund then 'cancelled' else 'late_cancel' end, cancelled_at = now() where id = p_id returning * into v_b;
  if v_refund then insert into credits (client_id, amount, reason, booking_id, by_email) values (v_b.client_id, 1, 'refund', v_b.id, v_email); end if;
  return v_b;
end $$;

grant execute on function book_slot(uuid, text, date, time) to authenticated;
grant execute on function cancel_booking(uuid, text) to authenticated;

do $$ begin alter publication supabase_realtime add table slots; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table blocks; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table bookings; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table credits; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table foods; exception when duplicate_object then null; end $$;

select 'booking and food tables ready' as status;
