-- MEM-HOCKEY: secure 30-day New Year Advent calendar
alter table public.hockey_players add column if not exists advent_rainbow boolean not null default false;
alter table public.hockey_players add column if not exists crystals bigint not null default 0 check (crystals >= 0);
create table if not exists public.hockey_advent (
  nickname_key text primary key references public.hockey_players(nickname_key) on delete cascade,
  day_count integer not null default 0 check (day_count between 0 and 30),
  last_claim_date date,
  gifts_available integer not null default 0 check (gifts_available >= 0),
  opened_count integer not null default 0 check (opened_count between 0 and 30),
  rainbow_unlocked boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.hockey_advent add column if not exists opened_count integer not null default 0 check (opened_count between 0 and 30);
alter table public.hockey_advent enable row level security;
revoke all on public.hockey_advent from anon, authenticated;
grant select, insert, update, delete on public.hockey_advent to service_role;

create or replace function public.claim_hockey_advent_day(p_nickname_key text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare a public.hockey_advent; new_coins bigint; new_crystals bigint; today_utc date := (now() at time zone 'utc')::date;
begin
  insert into public.hockey_advent(nickname_key) values(p_nickname_key) on conflict(nickname_key) do nothing;
  select * into a from public.hockey_advent where nickname_key=p_nickname_key for update;
  if a.last_claim_date=today_utc then
    select coins,crystals into new_coins,new_crystals from public.hockey_players where nickname_key=p_nickname_key;
    return jsonb_build_object('ok',false,'error','Сегодня награда уже получена. Приходи завтра!','day_count',a.day_count,'gifts_available',a.gifts_available,'opened_count',a.opened_count,'rainbow_unlocked',a.rainbow_unlocked,'coins',coalesce(new_coins,0),'crystals',coalesce(new_crystals,0));
  end if;
  if a.day_count>=30 then
    select coins,crystals into new_coins,new_crystals from public.hockey_players where nickname_key=p_nickname_key;
    return jsonb_build_object('ok',false,'error','Все 30 дней уже пройдены!','day_count',a.day_count,'gifts_available',a.gifts_available,'opened_count',a.opened_count,'rainbow_unlocked',a.rainbow_unlocked,'coins',coalesce(new_coins,0),'crystals',coalesce(new_crystals,0));
  end if;
  update public.hockey_advent set day_count=day_count+1,last_claim_date=today_utc,gifts_available=gifts_available+1,
    rainbow_unlocked=(day_count+1>=30),updated_at=now()
    where nickname_key=p_nickname_key returning * into a;
  update public.hockey_players set coins=coalesce(coins,0)+100,advent_rainbow=a.rainbow_unlocked where nickname_key=p_nickname_key returning coins,crystals into new_coins,new_crystals;
  return jsonb_build_object('ok',true,'day_count',a.day_count,'gifts_available',a.gifts_available,'opened_count',a.opened_count,'rainbow_unlocked',a.rainbow_unlocked,'coins',coalesce(new_coins,0),'crystals',coalesce(new_crystals,0),'daily_coins',100);
end; $$;

create or replace function public.open_hockey_advent_gift(p_nickname_key text)
returns jsonb language plpgsql security definer set search_path=public as $$
declare a public.hockey_advent; roll numeric; rarity text; reward integer; reward_crystals integer := 0; new_coins bigint; new_crystals bigint;
begin
  select * into a from public.hockey_advent where nickname_key=p_nickname_key for update;
  if not found then
    select coins,crystals into new_coins,new_crystals from public.hockey_players where nickname_key=p_nickname_key;
    return jsonb_build_object('ok',false,'error','У тебя пока нет подарков. Сначала забери награду дня.','gifts_available',0,'coins',coalesce(new_coins,0));
  end if;
  if a.gifts_available<1 then
    select coins,crystals into new_coins,new_crystals from public.hockey_players where nickname_key=p_nickname_key;
    return jsonb_build_object('ok',false,'error','У тебя пока нет подарков. Сначала забери награду дня.','gifts_available',0,'coins',coalesce(new_coins,0));
  end if;
  roll=random();
  if roll<0.60 then rarity='Обычный'; reward=25;
  elsif roll<0.85 then rarity='Редкий'; reward=50;
  elsif roll<0.95 then rarity='Суперредкий'; reward=100;
  elsif roll<0.99 then rarity='Мифический'; reward=250; reward_crystals=50+floor(random()*51)::integer;
  else rarity='Легендарный'; reward=750; reward_crystals=50+floor(random()*51)::integer;
  end if;
  update public.hockey_advent set gifts_available=gifts_available-1,opened_count=opened_count+1,updated_at=now() where nickname_key=p_nickname_key returning * into a;
  update public.hockey_players set coins=coalesce(coins,0)+reward,crystals=coalesce(crystals,0)+reward_crystals where nickname_key=p_nickname_key returning coins,crystals into new_coins,new_crystals;
  return jsonb_build_object('ok',true,'rarity',rarity,'reward_coins',reward,'reward_crystals',reward_crystals,'gifts_available',a.gifts_available,'opened_count',a.opened_count,'day_count',a.day_count,'rainbow_unlocked',a.rainbow_unlocked,'coins',coalesce(new_coins,0),'crystals',coalesce(new_crystals,0));
end; $$;

revoke all on function public.claim_hockey_advent_day(text) from public, anon, authenticated;
revoke all on function public.open_hockey_advent_gift(text) from public, anon, authenticated;
grant execute on function public.claim_hockey_advent_day(text) to service_role;
grant execute on function public.open_hockey_advent_gift(text) to service_role;
