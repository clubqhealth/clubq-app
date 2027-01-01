-- ClubQ schema 7 (1 Jan 2027, already run): is_coach() and my_client_id() must be SECURITY DEFINER.
-- schema4.sql recreated them without it, so a client's own credits and bookings were invisible on the client side.
create or replace function public.is_coach() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from coaches where lower(email) = lower(auth.jwt() ->> 'email'));
$$;
create or replace function public.my_client_id() returns uuid language sql stable security definer set search_path = public as $$
  select id from clients where email is not null and lower(email) = lower(auth.jwt() ->> 'email') limit 1;
$$;
