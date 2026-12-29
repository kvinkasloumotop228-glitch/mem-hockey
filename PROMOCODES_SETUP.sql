-- MEM-HOCKEY: общий набор промокодов с одной случайной наградой.
-- Вероятности: крупные монеты 20%, крупные кристаллы 3%, акция 2%,
-- скин 2%, музыка 2%, обычные монеты 51%, обычные кристаллы 20%.
alter table public.hockey_players
  add column if not exists owned_skins text[] not null default array['blue','fire']::text[];

create table if not exists public.hockey_promo_codes (
  code text primary key,
  reward_coins bigint not null default 0,
  reward_crystals bigint not null default 0,
  promo_key text,
  created_by text not null default 'system',
  created_at timestamptz not null default now(),
  used_by text,
  used_at timestamptz
);
alter table public.hockey_promo_codes add column if not exists reward_type text;
alter table public.hockey_promo_codes add column if not exists reward_skin_id text;
alter table public.hockey_promo_codes add column if not exists reward_music_id text;
alter table public.hockey_promo_codes alter column reward_coins set default 0;
alter table public.hockey_promo_codes alter column reward_crystals set default 0;
alter table public.hockey_promo_codes alter column promo_key drop not null;
alter table public.hockey_promo_codes drop constraint if exists hockey_promo_codes_reward_coins_check;
alter table public.hockey_promo_codes drop constraint if exists hockey_promo_codes_reward_crystals_check;
alter table public.hockey_promo_codes drop constraint if exists hockey_promo_codes_promo_key_check;

create table if not exists public.hockey_promo_redemptions (
  id bigint generated always as identity primary key,
  code text not null references public.hockey_promo_codes(code),
  nickname_key text not null,
  redeemed_at timestamptz not null default now(),
  unique(code,nickname_key)
);

-- Старые записи переводим в очередь для однократного назначения новой награды.
update public.hockey_promo_codes
set reward_type='coins', reward_coins=0, reward_crystals=0, promo_key=null,
    reward_skin_id=null, reward_music_id=null
where reward_type is null;

with codes(code) as (values
 ('MEM-664B79D426B6'),('MEM-523604086591'),('MEM-A6D1AF29E6E7'),('MEM-1F5322A6B500'),
 ('MEM-7873E09522F9'),('MEM-987B74999C17'),('MEM-C1EFA5F61BBB'),('MEM-BCE3AB080128'),
 ('MEM-7B5D59B49C8E'),('MEM-619492577769'),('MEM-753F13E26053'),('MEM-A0BD29A966DC'),
 ('MEM-CC5189A4458C'),('MEM-CFBF65CA4D02'),('MEM-9BCF497AE5DB'),('MEM-69166D1A94CE'),
 ('MEM-A684CAA71E49'),('MEM-E98AEC66BEF7'),('MEM-3935B5AAE0E0'),('MEM-6D47318C00AB'),
 ('MEM-12F2BCB28649'),
 ('MEM-978076356182'),
 ('MEM-6F1CE7851649'),
 ('MEM-90AE3EED67D5'),
 ('MEM-44DC48093C60'),
 ('MEM-F97854FFE98C'),
 ('MEM-F1AE5105D598'),
 ('MEM-EE55D18C1A54'),
 ('MEM-A3F268473165'),
 ('MEM-AC0AD01EEBB4'),
 ('MEM-5439BA732ED2'),
 ('MEM-607326F572C1'),
 ('MEM-73A5939AB989'),
 ('MEM-298E540E4376'),
 ('MEM-DE7087F0E178'),
 ('MEM-A4FAB89C343A'),
 ('MEM-273E52A88CDD'),
 ('MEM-6E502D4638BB'),
 ('MEM-BE35BDFC29B9'),
 ('MEM-E28FBC97BBBF')
)
insert into public.hockey_promo_codes(code,reward_type,created_by)
select code, 'coins', 'system' from codes
on conflict(code) do nothing;

-- Назначаем награды новым кодам; каждый код имеет только один тип награды.
update public.hockey_promo_codes
set reward_type = case
  when roll < 20 then 'coins'
  when roll < 23 then 'crystals'
  when roll < 25 then 'promo'
  when roll < 27 then 'skin'
  when roll < 29 then 'music'
  when roll < 80 then 'coins'
  else 'crystals' end,
  reward_coins = case when roll < 20 then floor(random()*7001+3000)::bigint
                      when roll >= 29 and roll < 80 then floor(random()*501+100)::bigint else 0 end,
  reward_crystals = case when roll >= 20 and roll < 23 then floor(random()*901+100)::bigint
                         when roll >= 80 then floor(random()*31+5)::bigint else 0 end,
  promo_key = case when roll >= 23 and roll < 25 then (array['rgb','admin','customNick'])[floor(random()*3+1)] else null end,
  reward_skin_id = case when roll >= 25 and roll < 27 then (array['doge','pepe','troll','cat','chad','sigma','gigachad','amongus','shrek','nyan','brainrot'])[floor(random()*11+1)] else null end,
  reward_music_id = case when roll >= 27 and roll < 29 then (array['8-milya','type-london','discipline-meme','nemiga-world','diskoteka-novyj-god'])[floor(random()*5+1)] else null end
from (select code, floor(random()*100)::int as roll from public.hockey_promo_codes where reward_type='coins' and reward_coins=0 and reward_crystals=0) x
where public.hockey_promo_codes.code=x.code
  and public.hockey_promo_codes.reward_skin_id is null
  and public.hockey_promo_codes.reward_music_id is null;

drop function if exists public.redeem_hockey_promo_code(text,text);
create function public.redeem_hockey_promo_code(p_nickname_key text,p_code text)
returns table(ok boolean,message text,reward_coins bigint,reward_crystals bigint,coins bigint,crystals bigint,promo_key text,reward_type text,reward_skin_id text,reward_music_id text)
language plpgsql security definer set search_path=public
as $$
declare
  v_code public.hockey_promo_codes%rowtype;
  v_coins bigint;
  v_crystals bigint;
begin
  select * into v_code from public.hockey_promo_codes
  where code=upper(trim(p_code)) for update;
  if not found then
    return query select false,'Промокод не существует.'::text,0::bigint,0::bigint,0::bigint,0::bigint,null::text,null::text,null::text,null::text;
    return;
  end if;
  if exists(select 1 from public.hockey_promo_redemptions r where r.code=v_code.code and r.nickname_key=p_nickname_key) then
    return query select false,'Ты уже активировал этот промокод.'::text,0::bigint,0::bigint,0::bigint,0::bigint,null::text,null::text,null::text,null::text;
    return;
  end if;
  update public.hockey_players p
  set coins=coalesce(p.coins,0)+v_code.reward_coins,
      crystals=coalesce(p.crystals,0)+v_code.reward_crystals,
      advent_rainbow=case when v_code.reward_type='promo' and v_code.promo_key='rgb' then true else p.advent_rainbow end,
      custom_nick_owned=case when v_code.reward_type='promo' and v_code.promo_key='customNick' then true else p.custom_nick_owned end,
      owned_skins=case when v_code.reward_type='skin' and v_code.reward_skin_id is not null then array(select distinct unnest(coalesce(p.owned_skins,array['blue','fire']::text[]) || array[v_code.reward_skin_id])) else coalesce(p.owned_skins,array['blue','fire']::text[]) end,
      owned_music=case when v_code.reward_type='music' and v_code.reward_music_id is not null then array(select distinct unnest(coalesce(p.owned_music,array['menu-song','game-song']::text[]) || array[v_code.reward_music_id])) else coalesce(p.owned_music,array['menu-song','game-song']::text[]) end
  where p.nickname_key=p_nickname_key returning p.coins,p.crystals into v_coins,v_crystals;
  if not found then raise exception 'Player not found'; end if;
  if v_code.reward_type='promo' and v_code.promo_key='admin' then
    insert into public.hockey_promo_orders(nickname_key,nickname,promo_key,promo_title,crystals_spent,status)
    select p.nickname_key,p.nickname,'admin','Админ панель',0,'pending' from public.hockey_players p where p.nickname_key=p_nickname_key;
  end if;
  insert into public.hockey_promo_redemptions(code,nickname_key) values(v_code.code,p_nickname_key);
  return query select true,'Промокод активирован!'::text,v_code.reward_coins,v_code.reward_crystals,v_coins,v_crystals,v_code.promo_key,v_code.reward_type,v_code.reward_skin_id,v_code.reward_music_id;
end;
$$;
revoke all on function public.redeem_hockey_promo_code(text,text) from public;
grant execute on function public.redeem_hockey_promo_code(text,text) to service_role;
