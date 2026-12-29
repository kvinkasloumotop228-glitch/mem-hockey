-- MEM-HOCKEY: общий набор промокодов.
-- Каждый код действует для всех игроков, но каждый игрок может активировать его один раз.
create table if not exists public.hockey_promo_codes (
  code text primary key,
  reward_coins bigint not null check (reward_coins between 3000 and 10000),
  reward_crystals bigint not null check (reward_crystals between 100 and 1000),
  promo_key text not null check (promo_key in ('rgb','admin','customNick')),
  created_by text not null default 'system',
  created_at timestamptz not null default now(),
  used_by text,
  used_at timestamptz
);

create table if not exists public.hockey_promo_redemptions (
  id bigint generated always as identity primary key,
  code text not null references public.hockey_promo_codes(code),
  nickname_key text not null,
  redeemed_at timestamptz not null default now(),
  unique(code,nickname_key)
);

-- Случайные награды назначаются базой и одинаковы для всех, кто активирует один и тот же код.
insert into public.hockey_promo_codes
  (code,reward_coins,reward_crystals,promo_key,created_by)
values
  ('MEM-664B79D426B6', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-523604086591', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-A6D1AF29E6E7', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-1F5322A6B500', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-7873E09522F9', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-987B74999C17', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-C1EFA5F61BBB', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-BCE3AB080128', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-7B5D59B49C8E', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-619492577769', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-753F13E26053', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-A0BD29A966DC', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-CC5189A4458C', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-CFBF65CA4D02', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-9BCF497AE5DB', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-69166D1A94CE', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-A684CAA71E49', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-E98AEC66BEF7', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-3935B5AAE0E0', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system'),
  ('MEM-6D47318C00AB', floor(random()*7001 + 3000)::bigint, floor(random()*901 + 100)::bigint, (array['rgb','admin','customNick'])[floor(random()*3 + 1)], 'system')
on conflict (code) do nothing;

create or replace function public.redeem_hockey_promo_code(
  p_nickname_key text,
  p_code text
)
returns table(
  ok boolean,
  message text,
  reward_coins bigint,
  reward_crystals bigint,
  coins bigint,
  crystals bigint,
  promo_key text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code public.hockey_promo_codes%rowtype;
  v_coins bigint;
  v_crystals bigint;
begin
  select * into v_code
  from public.hockey_promo_codes
  where code = upper(trim(p_code))
  for update;

  if not found then
    return query select false, 'Промокод не существует.'::text,
      0::bigint, 0::bigint, 0::bigint, 0::bigint, null::text;
    return;
  end if;

  if exists (
    select 1 from public.hockey_promo_redemptions r
    where r.code = v_code.code and r.nickname_key = p_nickname_key
  ) then
    return query select false, 'Ты уже активировал этот промокод.'::text,
      0::bigint, 0::bigint, 0::bigint, 0::bigint, null::text;
    return;
  end if;

  update public.hockey_players p
  set coins = coalesce(p.coins,0) + v_code.reward_coins,
      crystals = coalesce(p.crystals,0) + v_code.reward_crystals,
      advent_rainbow = case when v_code.promo_key = 'rgb' then true else p.advent_rainbow end,
      custom_nick_owned = case when v_code.promo_key = 'customNick' then true else p.custom_nick_owned end
  where p.nickname_key = p_nickname_key
  returning p.coins, p.crystals into v_coins, v_crystals;

  if not found then
    raise exception 'Player not found';
  end if;

  if v_code.promo_key = 'admin' then
    insert into public.hockey_promo_orders
      (nickname_key,nickname,promo_key,promo_title,crystals_spent,status)
    select p.nickname_key,p.nickname,'admin','Админ панель',0,'pending'
    from public.hockey_players p
    where p.nickname_key = p_nickname_key;
  end if;

  insert into public.hockey_promo_redemptions(code,nickname_key)
  values(v_code.code,p_nickname_key);

  return query select true, 'Промокод активирован!'::text,
    v_code.reward_coins, v_code.reward_crystals,
    v_coins, v_crystals, v_code.promo_key;
end;
$$;

revoke all on function public.redeem_hockey_promo_code(text,text) from public;
grant execute on function public.redeem_hockey_promo_code(text,text) to service_role;
