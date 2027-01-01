-- ClubQ schema 6 (1 Jan 2027): cache of food search and barcode results so Open Food Facts is hit once per query, not once per client.
create table if not exists food_cache (
  key text primary key,
  foods jsonb not null default '[]'::jsonb,
  source text not null default '',
  created_at timestamptz not null default now()
);
alter table food_cache enable row level security;
-- no policies: only the service role (the Edge Function) can read or write it
