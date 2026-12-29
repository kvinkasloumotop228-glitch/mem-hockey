
const express = require("express");
const http = require("http");
const path = require("path");
const { WebSocketServer, WebSocket } = require("ws");
const {
  randomUUID,
  randomBytes,
  randomInt,
  createHash
} = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }

  next();
});

app.use(express.json({ limit: "10kb" }));

// Раздача файлов игры, включая фото в папке assets
app.use(express.static(__dirname));

const server = http.createServer(app);

const wss = new WebSocketServer({
  server,
  path: "/ws",
  maxPayload: 16384
});

const PORT = process.env.PORT || 10000;

if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
  console.error("Не заданы настройки Supabase");
  process.exit(1);
}

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

const MODES = {
  "1v1": 2,
  "2v2": 4,
  "3v3": 6
};

const queues = {
  "1v1": [],
  "2v2": [],
  "3v3": []
};

const rooms = new Map();
const playerRooms = new Map();
const onlineBans = new Map();
const ONLINE_BAN_MS = 20 * 60 * 1000;

const ADMIN_NICKNAMES = new Set(["Admin", ...String(process.env.ADMIN_NICKNAMES || process.env.ADMIN_NICKNAME || "").split(",")].map(name => nicknameKey(name)).filter(Boolean));
const BAN_DURATIONS = { "10m": 10*60*1000, "1h": 60*60*1000, "1d": 24*60*60*1000, "7d": 7*24*60*60*1000 };
const BAN_REASONS = ["Оскорбления","Спам","Читерство","Помехи игре","Обход правил","Другое"];
async function getActiveBan(name) {
  const key = nicknameKey(name);
  const { data, error } = await supabase.from("hockey_bans").select("*").eq("nickname_key", key).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  if (new Date(data.banned_until).getTime() <= Date.now()) {
    await supabase.from("hockey_bans").delete().eq("nickname_key", key);
    return null;
  }
  return data;
}
function adminPlayers() {
  return [...wss.clients].filter(p => p.player && p.readyState === WebSocket.OPEN).map(p => ({
    nickname:p.player.nickname, inMatch:playerRooms.has(p), queued:Object.values(queues).some(q=>q.includes(p))
  }));
}
function refreshAdminLists() {
  const payload={type:"admin_players",players:adminPlayers()};
  for(const p of wss.clients) if(p.isAdmin) send(p,payload);
}
function adminDetach(target, reasonType="admin_kicked") {
  removeFromQueues(target);
  const roomId=playerRooms.get(target);
  if(roomId) {
    playerRooms.delete(target);
    const room=rooms.get(roomId);
    if(room&&!room.finished) {
      const idx=room.players.indexOf(target);
      if(idx>=0&&!room.disconnected.has(idx)) {
        room.disconnected.add(idx);
        const connected=room.players.map((player,index)=>({player,index})).filter(({player,index})=>!room.disconnected.has(index)&&player.readyState===WebSocket.OPEN);
        for(const {player} of connected) send(player,{type:"player_left",playerIndex:idx,nickname:target.player?.nickname||"Игрок",adminAction:true});
        if(room.hostIndex===idx&&connected.length) {
          room.hostIndex=connected[0].index;
          for(const {player} of connected) send(player,{type:"host_changed",hostIndex:room.hostIndex});
        }
        if(!connected.length){room.finished=true;rooms.delete(roomId)}
      }
    }
  }
  send(target,{type:reasonType,message:reasonType==="admin_banned"?"Администратор выдал бан.":"Администратор исключил тебя из матча."});
  refreshAdminLists();
}
async function handleAdminAction(ws, action) {
  if(!ws.isAdmin) return send(ws,{type:"admin_action_result",ok:false,message:"Нет прав администратора"});
  if(!action||typeof action!=="object") return;
  if(action.action==="list") { refreshAdminLists(); return; }
  if(action.action==="ban") {
    const nickname=normalizeName(action.nickname), key=nicknameKey(nickname), duration=BAN_DURATIONS[action.duration], reason=String(action.reason||"");
    const comment=String(action.comment||"").slice(0,300);
    if(nickname.length<2||!duration||!BAN_REASONS.includes(reason)) return send(ws,{type:"admin_action_result",ok:false,message:"Проверь ник, срок и причину бана."});
    const until=new Date(Date.now()+duration).toISOString();
    const {error}=await supabase.from("hockey_bans").upsert({nickname_key:key,nickname,reason,comment,banned_until:until,banned_by:ws.player.nickname},{onConflict:"nickname_key"});
    if(error) throw error;
    for(const target of wss.clients) if(target.player&&nicknameKey(target.player.nickname)===key) adminDetach(target,"admin_banned");
    send(ws,{type:"admin_action_result",ok:true,message:"Бан выдан до "+new Date(until).toLocaleString("ru-RU")});
    return;
  }
  if(action.action==="kick") {
    const key=nicknameKey(action.nickname);
    const target=[...wss.clients].find(p=>p.player&&nicknameKey(p.player.nickname)===key);
    if(!target) return send(ws,{type:"admin_action_result",ok:false,message:"Игрок не в сети."});
    if(target===ws) return send(ws,{type:"admin_action_result",ok:false,message:"Нельзя исключить самого себя."});
    adminDetach(target);
    send(ws,{type:"admin_action_result",ok:true,message:"Игрок исключён."});
    return;
  }
  if(["force_win","force_loss","time","speed","puck"].includes(action.action)) {
    const roomId=playerRooms.get(ws), room=roomId&&rooms.get(roomId);
    if(!room) return send(ws,{type:"admin_action_result",ok:false,message:"Для этой команды администратор должен находиться в онлайн-матче."});
    if(action.action==="time" && (!Number.isFinite(action.seconds)||action.seconds < -600||action.seconds>600)) return;
    if(action.action==="speed" && (!Number.isFinite(action.multiplier)||action.multiplier<0.25||action.multiplier>3)) return;
    if(action.action==="puck" && !["x","y","vx","vy"].every(k=>Number.isFinite(action[k]))) return;
    const command={...action,by:ws.player.nickname,adminPlayerIndex:room.players.indexOf(ws)};
    for(let i=0;i<room.players.length;i++) if(!room.disconnected.has(i)) send(room.players[i],{type:"admin_command",command});
    send(ws,{type:"admin_action_result",ok:true,message:"Команда отправлена в матч."});
    return;
  }
  send(ws,{type:"admin_action_result",ok:false,message:"Неизвестная команда."});
}


async function penalizeLeaver(player) {
  if (!player?.nickname) return;
  const key = nicknameKey(player.nickname);
  onlineBans.set(key, Date.now() + ONLINE_BAN_MS);
  try {
    const { data, error } = await supabase.from("hockey_players")
      .select("elo, games, losses").eq("nickname_key", key).maybeSingle();
    if (error || !data) throw error || new Error("player not found");
    const { error: updateError } = await supabase.from("hockey_players")
      .update({ elo: Math.max(0, Number(data.elo || 1000) - 100), games: Number(data.games || 0) + 1, losses: Number(data.losses || 0) + 1 })
      .eq("nickname_key", key);
    if (updateError) throw updateError;
    try { await recordPlayerActivity(player.nickname, 0, -100); } catch (activityError) { console.error("Forfeit Elo history error:", activityError); }
  } catch (error) {
    console.error("Forfeit penalty error:", error);
  }
}

function normalizeName(name) {
  return String(name || "").trim().slice(0, 16);
}

function nicknameKey(name) {
  return normalizeName(name).toLowerCase();
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function recordPlayerActivity(nickname, seconds = 0, eloDelta = 0) {
  const { error } = await supabase.from('hockey_player_activity').insert({
    nickname_key: nicknameKey(nickname), nickname: normalizeName(nickname),
    seconds: Math.max(0, Math.min(30, Math.floor(Number(seconds) || 0))),
    elo_delta: Math.max(-100, Math.min(100, Math.trunc(Number(eloDelta) || 0)))
  });
  if (error) throw error;
}
function publicPlayer(player) {
  return {
    nickname: player.nickname,
    country: player.country || "",
    elo: player.elo,
    games: player.games,
    wins: player.wins,
    losses: player.losses,
    coins: Number(player.coins || 0),
    adventRainbow: !!player.advent_rainbow,
    adventRedBlack: !!player.advent_red_black,
    customNickOwned: !!player.custom_nick_owned,
    customNickColor: player.custom_nick_color || ''
  };
}

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "hockey.html"));
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Регистрация нового игрока
app.post("/api/register", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname);
    const country = String(req.body?.country || "").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) return res.status(400).json({ error: "Сначала выбери страну." });

    if (ADMIN_NICKNAMES.has(nicknameKey(nickname))) return res.status(403).json({ error: "Этот ник зарезервирован." });
    if (!/^[\p{L}\p{N}_ -]{2,16}$/u.test(nickname)) {
      return res.status(400).json({
        error: "Ник должен содержать от 2 до 16 букв, цифр или символов _ -"
      });
    }

    const token = randomBytes(32).toString("hex");

    const { data, error } = await supabase
      .from("hockey_players")
      .insert({
        nickname,
        nickname_key: nicknameKey(nickname),
        auth_token_hash: hashToken(token),
        country,
        elo: 1000,
        games: 0,
        wins: 0,
        losses: 0,
        coins: 0
      })
      .select("nickname, country, elo, games, wins, losses, coins, advent_rainbow, advent_red_black, custom_nick_owned, custom_nick_color")
      .single();

    if (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          error: "Этот ник уже занят"
        });
      }

      console.error("Registration error:", error);

      return res.status(500).json({
        error: "Не удалось создать игрока"
      });
    }

    return res.json({
      ok: true,
      token,
      player: publicPlayer(data)
    });
  } catch (error) {
    console.error("Registration error:", error);
    return res.status(500).json({
      error: "Ошибка регистрации"
    });
  }
});

// Вход существующего игрока
app.post("/api/login", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname);
    const token = String(req.body?.token || "");

    if (!nickname || !/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(400).json({
        error: "Неверные данные для входа"
      });
    }

    const { data, error } = await supabase
      .from("hockey_players")
      .select("nickname, nickname_key, auth_token_hash, country, elo, games, wins, losses, coins, advent_rainbow, advent_red_black")
      .eq("nickname_key", nicknameKey(nickname))
      .maybeSingle();

    if (error) {
      console.error("Login error:", error);
      return res.status(500).json({
        error: "Ошибка входа"
      });
    }

    if (
      !data ||
      !data.auth_token_hash ||
      data.auth_token_hash !== hashToken(token)
    ) {
      return res.status(401).json({
        error: "Ник или ключ игрока неверный"
      });
    }

    return res.json({
      ok: true,
      player: publicPlayer(data)
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({
      error: "Ошибка входа"
    });
  }
});

// Сохранение выбранной страны в профиле игрока.
app.post("/api/country", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname);
    const token = String(req.body?.token || "");
    const country = String(req.body?.country || "").trim().toUpperCase();
    if (!/^[a-f0-9]{64}$/i.test(token) || !/^[A-Z]{2}$/.test(country)) return res.status(400).json({ error: "Выбери страну для профиля." });
    const { data: player, error: findError } = await supabase.from("hockey_players").select("auth_token_hash").eq("nickname_key", nicknameKey(nickname)).maybeSingle();
    if (findError) throw findError;
    if (!player || player.auth_token_hash !== hashToken(token)) return res.status(401).json({ error: "Не удалось подтвердить аккаунт" });
    const { data, error } = await supabase.from("hockey_players").update({ country }).eq("nickname_key", nicknameKey(nickname)).select("nickname, country, elo, games, wins, losses, coins, advent_rainbow, advent_red_black, custom_nick_owned, custom_nick_color").single();
    if (error) throw error;
    return res.json({ ok: true, player: publicPlayer(data) });
  } catch (error) {
    console.error("Country update error:", error);
    return res.status(500).json({ error: "Не удалось сохранить страну" });
  }
});

// Сохранение серверного баланса монет. Запрос привязан к токену аккаунта.
app.post("/api/economy", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname);
    const token = String(req.body?.token || "");
    const coins = Number(req.body?.coins);
    if (!/^[a-f0-9]{64}$/i.test(token) || !Number.isSafeInteger(coins) || coins < 0 || coins > 1000000000) {
      return res.status(400).json({ error: "Неверные данные баланса" });
    }
    const { data: player, error: findError } = await supabase
      .from("hockey_players")
      .select("nickname_key, auth_token_hash")
      .eq("nickname_key", nicknameKey(nickname))
      .maybeSingle();
    if (findError) throw findError;
    if (!player || player.auth_token_hash !== hashToken(token)) {
      return res.status(401).json({ error: "Не удалось подтвердить аккаунт" });
    }
    const { data: updated, error: updateError } = await supabase
      .from("hockey_players")
      .update({ coins })
      .eq("nickname_key", nicknameKey(nickname))
      .select("coins")
      .single();
    if (updateError) throw updateError;
    return res.json({ ok: true, coins: Number(updated.coins || 0) });
  } catch (error) {
    console.error("Economy save error:", error);
    return res.status(500).json({ error: "Не удалось сохранить монеты" });
  }
});

// Покупка создания собственного скина за кристаллы.
// Покупка RGB-ника за кристаллы. Баланс и флаг обновляются на сервере.
app.post('/api/crystals/promo-purchase',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const offers={
   rgb:{title:'Переливающийся RGB-ник',crystals:50,instant:true},
   admin:{title:'Админ панель',crystals:200,instant:false},
   customNick:{title:'Свой цвет ника',crystals:75,instant:true}
  };
  const offer=offers[String(req.body?.promo||'')];
  if(!offer)return res.status(400).json({error:'Неизвестная акция.'});
  if(req.body?.promo==='customNick'&&player.custom_nick_owned)return res.status(409).json({error:'У тебя уже куплена возможность менять цвет ника.'});
  const update={crystals:Math.max(0,Number(player.crystals||0)-offer.crystals)};
  if(offer.instant&&req.body?.promo==='rgb')update.advent_rainbow=true;
  if(req.body?.promo==='customNick')update.custom_nick_owned=true;
  const {data,error}=await supabase.from('hockey_players').update(update)
   .eq('nickname_key',player.nickname_key).gte('crystals',offer.crystals)
   .select('crystals').maybeSingle();
  if(error)throw error;
  if(!data)return res.status(409).json({error:'Недостаточно кристаллов. Обнови баланс и попробуй снова.'});
  if(!offer.instant){
   const {error:orderError}=await supabase.from('hockey_promo_orders').insert({
    nickname_key:player.nickname_key,nickname:player.nickname,
    promo_key:String(req.body.promo),promo_title:offer.title,
    crystals_spent:offer.crystals,status:'pending'
   });
   if(orderError){
    await supabase.from('hockey_players').update({crystals:Number(data.crystals||0)+offer.crystals}).eq('nickname_key',player.nickname_key);
    throw orderError;
   }
  }
  return res.json({ok:true,crystals:Number(data.crystals||0),promo:String(req.body.promo),instant:offer.instant,customNickOwned:req.body?.promo==='customNick'?true:!!player.custom_nick_owned});
 }catch(error){console.error('Promo purchase error:',error);return res.status(500).json({error:'Не удалось оформить покупку. Попробуй позже.'});}
});



// Случайные одноразовые промокоды: создание доступно только Admin.
app.post('/api/promocodes/generate',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  if(!ADMIN_NICKNAMES.has(player.nickname_key))return res.status(403).json({error:'Недостаточно прав.'});
  const count=Math.max(1,Math.min(25,Number(req.body?.count)||10));
  const codes=[];
  for(let i=0;i<count;i++){
   const code='MEM-'+randomBytes(6).toString('hex').toUpperCase();
   const promoKeys=['rgb','admin','customNick'];
   const row={code,reward_coins:randomInt(3000,10001),reward_crystals:randomInt(100,1001),promo_key:promoKeys[randomInt(0,promoKeys.length)],created_by:player.nickname_key};
   const {error}=await supabase.from('hockey_promo_codes').insert(row);
   if(error)throw error;
   codes.push(code);
  }
  return res.json({ok:true,codes});
 }catch(error){console.error('Promo code generation error:',error);return res.status(500).json({error:'Не удалось создать промокоды. Проверь SQL-настройку.'});}
});

// Активация одноразового промокода с атомарной выдачей случайной награды.
app.post('/api/promocodes/redeem',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const code=String(req.body?.code||'').trim().toUpperCase();
  if(!/^MEM-[A-F0-9]{12}$/.test(code))return res.status(400).json({error:'Неверный формат промокода.'});
  const {data,error}=await supabase.rpc('redeem_hockey_promo_code',{p_nickname_key:player.nickname_key,p_code:code});
  if(error)throw error;
  const result=Array.isArray(data)?data[0]:data;
  if(!result?.ok)return res.status(409).json({error:result?.message||'Промокод уже использован или не существует.'});
  return res.json({ok:true,reward_coins:Number(result.reward_coins),reward_crystals:Number(result.reward_crystals),coins:Number(result.coins),crystals:Number(result.crystals),promo_key:result.promo_key});
 }catch(error){console.error('Promo code redeem error:',error);return res.status(500).json({error:'Не удалось активировать промокод. Проверь SQL-настройку.'});}
});

// Сохранение произвольного цвета ника для аккаунта с купленной услугой.
app.post('/api/profile/nickname-color',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  if(!player.custom_nick_owned)return res.status(403).json({error:'Сначала купи акцию «Свой цвет ника» за 75 кристаллов.'});
  const color=String(req.body?.color||'').trim();
  if(!/^#[0-9a-fA-F]{6}$/.test(color))return res.status(400).json({error:'Выбери корректный цвет.'});
  const {data,error}=await supabase.from('hockey_players').update({custom_nick_color:color}).eq('nickname_key',player.nickname_key).select('custom_nick_color').single();
  if(error)throw error;
  return res.json({ok:true,color:data.custom_nick_color});
 }catch(error){console.error('Nickname color update error:',error);return res.status(500).json({error:'Не удалось сохранить цвет ника.'});}
});

// Покупка музыкального трека за кристаллы с постоянным сохранением на аккаунте.
app.post('/api/crystals/music-purchase',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const trackId=String(req.body?.trackId||'');
  const tracks={'diskoteka-novyj-god':{title:'Новый год к нам мчится',crystals:25}};
  const track=tracks[trackId];
  if(!track)return res.status(400).json({error:'Неизвестный трек.'});
  const owned=Array.isArray(player.owned_music)?player.owned_music:[];
  if(owned.includes(trackId))return res.status(409).json({error:'Этот трек уже куплен.'});
  if(Number(player.crystals||0)<track.crystals)return res.status(409).json({error:'Недостаточно кристаллов: нужно 25 💎.'});
  const {data,error}=await supabase.rpc('purchase_hockey_music',{p_nickname_key:player.nickname_key,p_track_id:trackId});
  if(error)throw error;
  const purchased=Array.isArray(data)?data[0]:data;
  if(!purchased)return res.status(409).json({error:'Недостаточно кристаллов или покупка уже совершена. Обнови игру.'});
  return res.json({ok:true,crystals:Number(purchased.crystals||0),ownedMusic:Array.isArray(purchased.owned_music)?purchased.owned_music:[]});
 }catch(error){console.error('Music crystal purchase error:',error);return res.status(500).json({error:'Не удалось купить трек. Проверь SQL-настройку.'});}
});

app.post('/api/crystals/custom-skin',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const balance=Number(player.crystals||0);
  if(balance<100)return res.status(400).json({error:'Недостаточно кристаллов: нужно 100 💎'});
  const {data,error}=await supabase.from('hockey_players').update({crystals:balance-100}).eq('nickname_key',player.nickname_key).gte('crystals',100).select('crystals').maybeSingle();
  if(error)throw error;
  if(!data)return res.status(409).json({error:'Баланс изменился. Обнови игру и попробуй снова.'});
  return res.json({ok:true,crystals:Number(data.crystals||0)});
 }catch(error){console.error('Custom skin crystal purchase error:',error);return res.status(500).json({error:'Не удалось купить создание скина'})}
});


// Ежедневные и еженедельные подарки: награда начисляется только через атомарную SQL-функцию.
app.post('/api/gifts/state',async(req,res)=>{try{const p=await verifyAdventAccount(req,res);if(!p)return;const {data,error}=await supabase.from('hockey_gift_claims').select('reward_type,claim_date,reward_day,reward_coins,reward_crystals').eq('nickname_key',p.nickname_key).gte('claim_date',new Date(Date.now()-8*86400000).toISOString().slice(0,10));if(error)throw error;const claims={daily:[],weekly:[]};for(const x of data||[]){if(claims[x.reward_type])claims[x.reward_type].push(x)}return res.json({ok:true,claims,coins:Number(p.coins||0),crystals:Number(p.crystals||0)})}catch(e){console.error('Gift state error:',e);return res.status(500).json({error:'Не удалось загрузить подарки. Проверь SQL-настройку.'})}});
app.post('/api/gifts/claim',async(req,res)=>{try{const p=await verifyAdventAccount(req,res);if(!p)return;const type=String(req.body?.type||'');if(!['daily','weekly'].includes(type))return res.status(400).json({error:'Неизвестный тип подарка.'});const {data,error}=await supabase.rpc('claim_hockey_gift',{p_nickname_key:p.nickname_key,p_reward_type:type});if(error)throw error;const row=Array.isArray(data)?data[0]:data;if(!row||!row.ok)return res.status(409).json({error:row?.message||'Подарок за сегодня уже получен.'});return res.json({ok:true,reward_day:Number(row.reward_day),reward_coins:Number(row.reward_coins),reward_crystals:Number(row.reward_crystals),coins:Number(row.coins),crystals:Number(row.crystals)})}catch(e){console.error('Gift claim error:',e);return res.status(500).json({error:'Не удалось выдать подарок. Проверь SQL-настройку.'})}});

// Новогодний адвент: состояние, ежедневная награда и открытие подарков.
async function verifyAdventAccount(req,res){
 const nickname=normalizeName(req.body?.nickname),token=String(req.body?.token||'');
 if(!/^[a-f0-9]{64}$/i.test(token)) {res.status(400).json({error:'Неверный ключ аккаунта'});return null;}
 const {data:player,error}=await supabase.from('hockey_players').select('nickname_key,auth_token_hash,coins,crystals,owned_music,custom_nick_owned,custom_nick_color').eq('nickname_key',nicknameKey(nickname)).maybeSingle();
 if(error) throw error;
 if(!player||player.auth_token_hash!==hashToken(token)){res.status(401).json({error:'Не удалось подтвердить аккаунт'});return null;}
 return player;
}
app.post('/api/advent/state',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const {data,error}=await supabase.from('hockey_advent').select('day_count,last_claim_date,gifts_available,opened_count,rainbow_unlocked').eq('nickname_key',player.nickname_key).maybeSingle();
  if(error)throw error;
  return res.json({ok:true,state:{day_count:Number(data?.day_count||0),last_claim_date:data?.last_claim_date||null,gifts_available:Number(data?.gifts_available||0),opened_count:Number(data?.opened_count||0),rainbow_unlocked:!!data?.rainbow_unlocked,coins:Number(player.coins||0),crystals:Number(player.crystals||0),owned_music:Array.isArray(player.owned_music)?player.owned_music:[]}});
 }catch(error){console.error('Advent state error:',error);return res.status(500).json({error:'Не удалось загрузить адвент. Проверь SQL-настройку.'});}
});
app.post('/api/advent/claim',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const {data,error}=await supabase.rpc('claim_hockey_advent_day',{p_nickname_key:player.nickname_key});
  if(error)throw error;
  return res.status(data?.ok?200:409).json(data);
 }catch(error){console.error('Advent claim error:',error);return res.status(500).json({error:'Не удалось выдать награду. Проверь SQL-настройку адвента.'});}
});
app.post('/api/advent/open',async(req,res)=>{
 try{
  const player=await verifyAdventAccount(req,res);if(!player)return;
  const {data,error}=await supabase.rpc('open_hockey_advent_gift',{p_nickname_key:player.nickname_key});
  if(error)throw error;
  return res.status(data?.ok?200:409).json(data);
 }catch(error){console.error('Advent gift error:',error);return res.status(500).json({error:'Не удалось открыть подарок. Проверь SQL-настройку адвента.'});}
});

// Обновление Elo только за онлайн-матчи. Запрос защищён токеном аккаунта.
app.post("/api/online-result", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname);
    const token = String(req.body?.token || "");
    const delta = Number(req.body?.delta);
    if (!/^[a-f0-9]{64}$/i.test(token) || ![-100, 0, 100].includes(delta)) {
      return res.status(400).json({ error: "Неверные данные результата" });
    }
    const { data: player, error: findError } = await supabase
      .from("hockey_players")
      .select("nickname, nickname_key, auth_token_hash, country, elo, games, wins, losses, coins, advent_rainbow, advent_red_black")
      .eq("nickname_key", nicknameKey(nickname))
      .maybeSingle();
    if (findError) throw findError;
    if (!player || player.auth_token_hash !== hashToken(token)) {
      return res.status(401).json({ error: "Не удалось подтвердить аккаунт" });
    }
    const next = {
      elo: Math.max(0, Number(player.elo || 1000) + delta),
      games: Number(player.games || 0) + 1,
      wins: Number(player.wins || 0) + (delta > 0 ? 1 : 0),
      losses: Number(player.losses || 0) + (delta < 0 ? 1 : 0)
    };
    const { data: updated, error: updateError } = await supabase
      .from("hockey_players")
      .update(next)
      .eq("nickname_key", nicknameKey(nickname))
      .select("nickname, country, elo, games, wins, losses, coins, advent_rainbow, advent_red_black, custom_nick_owned, custom_nick_color")
      .single();
    if (updateError) throw updateError;
    try { await recordPlayerActivity(nickname, 0, delta); } catch (activityError) { console.error("Elo activity history error:", activityError); }
    return res.json({ ok: true, player: publicPlayer(updated) });
  } catch (error) {
    console.error("Online result error:", error);
    return res.status(500).json({ error: "Не удалось сохранить онлайн-результат" });
  }
});

// Учёт игрового времени, привязанный к подтверждённому аккаунту.
app.post("/api/played-time", async (req, res) => {
  try {
    const nickname = normalizeName(req.body?.nickname), token = String(req.body?.token || ""), seconds = Number(req.body?.seconds);
    if (!/^[a-f0-9]{64}$/i.test(token) || !Number.isInteger(seconds) || seconds < 1 || seconds > 20) return res.status(400).json({ error: "Неверные данные игрового времени" });
    const { data: player, error } = await supabase.from("hockey_players").select("auth_token_hash").eq("nickname_key", nicknameKey(nickname)).maybeSingle();
    if (error) throw error;
    if (!player || player.auth_token_hash !== hashToken(token)) return res.status(401).json({ error: "Не удалось подтвердить аккаунт" });
    await recordPlayerActivity(nickname, seconds, 0);
    return res.json({ ok: true });
  } catch (error) { console.error("Played time error:", error); return res.status(500).json({ error: "Не удалось сохранить игровое время" }); }
});

// Короткий кэш не даёт повторным переключениям периода нагружать базу.
const topCache = new Map();
app.get("/api/top", async (req, res) => {
  try {
    const kind = req.query.kind === "time" ? "time" : "elo";
    const period = ["day", "week", "all"].includes(req.query.period) ? req.query.period : "day";
    const cacheKey = kind + ":" + period;
    const cached = topCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 10000) return res.json(cached.data);

    let players;
    if (kind === "elo" && period === "all") {
      const { data, error } = await supabase.from("hockey_players")
        .select("nickname,elo").order("elo", { ascending: false }).limit(100);
      if (error) throw error;
      players = (data || []).map(player => ({ nickname: player.nickname, value: Number(player.elo || 1000) }));
    } else {
      const { data, error } = await supabase.rpc("hockey_top_activity", {
        p_kind: kind, p_period: period, p_limit: 100
      });
      if (error) throw error;
      players = (data || []).map(player => ({ nickname: player.nickname, value: Number(player.value || 0) }));
    }
    const result = { players };
    topCache.set(cacheKey, { at: Date.now(), data: result });
    return res.json(result);
  } catch (error) {
    console.error("Top leaderboard error:", error);
    return res.status(500).json({ error: "Не удалось загрузить общий топ" });
  }
});
// Общий рейтинг
app.get("/api/leaderboard", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("hockey_players")
      .select("nickname, elo, games, wins, losses")
      .order("elo", { ascending: false })
      .order("wins", { ascending: false })
      .limit(100);

    if (error) {
      console.error("Leaderboard error:", error);
      return res.status(500).json({
        error: "Не удалось загрузить рейтинг"
      });
    }

    return res.json({
      players: data || []
    });
  } catch (error) {
    console.error("Leaderboard error:", error);
    return res.status(500).json({
      error: "Ошибка рейтинга"
    });
  }
});

// Проверка аккаунта для WebSocket
async function authenticateSocket(ws, nickname, token) {
  if (ws.player) {
    send(ws, {
      type: "error",
      message: "Аккаунт уже подтверждён"
    });
    return;
  }

  nickname = normalizeName(nickname);
  token = String(token || "");

  if (!nickname || !/^[a-f0-9]{64}$/i.test(token)) {
    send(ws, {
      type: "error",
      message: "Неверные данные аккаунта"
    });
    return;
  }

  const { data, error } = await supabase
    .from("hockey_players")
    .select("nickname, nickname_key, auth_token_hash, elo, games, wins, losses, advent_rainbow, advent_red_black, custom_nick_owned, custom_nick_color")
    .eq("nickname_key", nicknameKey(nickname))
    .maybeSingle();

  if (error) {
    console.error("WebSocket auth error:", error);
    send(ws, {
      type: "error",
      message: "Ошибка проверки аккаунта"
    });
    return;
  }

  if (
    !data ||
    !data.auth_token_hash ||
    data.auth_token_hash !== hashToken(token)
  ) {
    send(ws, {
      type: "error",
      message: "Не удалось подтвердить аккаунт"
    });
    return;
  }

  ws.player = publicPlayer(data);
  ws.isAdmin = ADMIN_NICKNAMES.has(nicknameKey(data.nickname));

  send(ws, { type: "authenticated", player: ws.player, isAdmin: ws.isAdmin });
  if (ws.isAdmin) refreshAdminLists();
}

function removeFromQueues(ws) {
  for (const mode of Object.keys(queues)) {
    queues[mode] = queues[mode].filter(player => player !== ws);
  }
}

function leaveRoom(ws) {
  const roomId = playerRooms.get(ws);
  if (!roomId) return;
  playerRooms.delete(ws);
  const room = rooms.get(roomId);
  if (!room || room.finished) return;
  const leaverIndex = room.players.indexOf(ws);
  if (leaverIndex < 0 || room.disconnected.has(leaverIndex)) return;

  room.disconnected.add(leaverIndex);
  penalizeLeaver(ws.player);
  const teamSize = MODES[room.mode] / 2;
  const losingTeam = leaverIndex < teamSize ? "blue" : "red";
  const remainingOnTeam = room.players.some((player, index) =>
    (index < teamSize ? "blue" : "red") === losingTeam &&
    !room.disconnected.has(index) && player.readyState === WebSocket.OPEN
  );
  const connected = room.players
    .map((player, index) => ({ player, index }))
    .filter(({ player, index }) => !room.disconnected.has(index) && player.readyState === WebSocket.OPEN);

  if (!remainingOnTeam) {
    room.finished = true;
    const result = { type: "forfeit", winnerTeam: losingTeam === "blue" ? "red" : "blue", losingTeam, leaver: ws.player?.nickname || "Игрок", penaltyMinutes: 20 };
    for (const { player } of connected) {
      playerRooms.delete(player);
      send(player, result);
    }
    rooms.delete(roomId);
    return;
  }

  for (const { player } of connected) {
    send(player, { type: "player_left", playerIndex: leaverIndex, nickname: ws.player?.nickname || "Игрок", penaltyMinutes: 20 });
  }

  if (room.hostIndex === leaverIndex && connected.length) {
    room.hostIndex = connected[0].index;
    for (const { player } of connected) send(player, { type: "host_changed", hostIndex: room.hostIndex });
  }
}

function removePlayer(ws) {
  removeFromQueues(ws);
  leaveRoom(ws);
  refreshAdminLists();
}

async function joinQueue(ws, mode) {
  if (!ws.player) {
    send(ws, {
      type: "error",
      message: "Сначала войди в свой аккаунт"
    });
    return;
  }

  if (!MODES[mode]) {
    send(ws, {
      type: "error",
      message: "Неизвестный режим игры"
    });
    return;
  }

  if (playerRooms.has(ws)) {
    send(ws, { type: "error", message: "Сначала заверши текущий онлайн-матч." });
    return;
  }

  let activeBan; try { activeBan = await getActiveBan(ws.player.nickname); } catch(error) { console.error("Ban lookup error:",error); send(ws,{type:"error",message:"Не удалось проверить бан. Попробуй позже."}); return; }
  if(activeBan) { send(ws,{type:"error",message:`Бан до ${new Date(activeBan.banned_until).toLocaleString("ru-RU")}. Причина: ${activeBan.reason}${activeBan.comment ? ". "+activeBan.comment : ""}`}); return; }
  const banUntil = onlineBans.get(nicknameKey(ws.player.nickname)) || 0;
  if (banUntil > Date.now()) {
    const minutes = Math.ceil((banUntil - Date.now()) / 60000);
    send(ws, { type: "error", message: `За выход из матча онлайн заблокирован ещё на ${minutes} мин.` });
    return;
  }
  onlineBans.delete(nicknameKey(ws.player.nickname));

  removePlayer(ws);

  const queue = queues[mode];

  if (!queue.includes(ws)) {
    queue.push(ws);
  }

  send(ws, {
    type: "searching",
    mode
  });
  refreshAdminLists();

  const needed = MODES[mode];

  if (queue.length < needed) return;

  const players = queue
    .splice(0, needed)
    .filter(player =>
      player.readyState === WebSocket.OPEN &&
      player.player
    );

  if (players.length < needed) return;

  const roomId = randomUUID();

  const room = {
    id: roomId,
    mode,
    players,
    hostIndex: 0,
    disconnected: new Set(),
    finished: false
  };

  rooms.set(roomId, room);

  players.forEach((player, index) => {
    playerRooms.set(player, roomId);

    send(player, {
      type: "matched",
      roomId,
      mode,
      playerIndex: index,
      playersCount: players.length,
      nickname: player.player.nickname,
      opponents: players
        .filter(other => other !== player)
        .map(other => other.player.nickname),
      roster: players.map(other => publicPlayer(other.player)),
      team: index < needed / 2 ? "blue" : "red"
    });
  });
  refreshAdminLists();
}

wss.on("connection", ws => {
  ws.isAlive = true;
  ws.lastMessage = 0;
  ws.player = null;
  ws.isAdmin = false;

  send(ws, {
    type: "connected"
  });

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", async raw => {
    if (Date.now() - ws.lastMessage < 5) return;

    ws.lastMessage = Date.now();

    let data;

    try {
      data = JSON.parse(raw.toString());
    } catch {
      send(ws, {
        type: "error",
        message: "Некорректное сообщение"
      });
      return;
    }

    if (!data || typeof data.type !== "string") return;

    try {
      // Авторизация
      if (data.type === "auth") {
        await authenticateSocket(ws, data.nickname, data.token);
        return;
      }

      // Все остальные игровые команды требуют авторизации
      if (!ws.player) {
        send(ws, {
          type: "error",
          message: "Сначала войди в свой аккаунт"
        });
        return;
      }

      if (data.type === "admin_action") { await handleAdminAction(ws, data.action); return; }

      // Поиск соперника
      if (data.type === "join") {
        await joinQueue(ws, data.mode);
        return;
      }

      // Выход из поиска или матча
      if (data.type === "leave") {
        removePlayer(ws);

        send(ws, {
          type: "left_queue"
        });
        return;
      }

      // Передача игровых данных соперникам
      if (data.type === "game") {
        const roomId = playerRooms.get(ws);
        const room = roomId && rooms.get(roomId);

        if (!room) return;

        const senderIndex = room.players.indexOf(ws);
        const teamSize = MODES[room.mode] / 2;
        const payload = data.payload;
        if (senderIndex < 0 || room.disconnected.has(senderIndex) || !payload || typeof payload !== "object" || Array.isArray(payload)) return;
        if (senderIndex !== room.hostIndex) {
          if (payload.kind !== "input" || typeof payload.shoot !== "boolean") return;
          const ax = Number(payload.ax), ay = Number(payload.ay);
          if (!Number.isFinite(ax) || !Number.isFinite(ay) || Math.abs(ax) > 1.01 || Math.abs(ay) > 1.01) return;
        } else {
          const point = p => p && ["x","y","vx","vy"].every(k => Number.isFinite(k));
          if (payload.kind !== "snapshot" || !Array.isArray(payload.players) ||
              payload.players.length !== teamSize * 2 || !payload.players.every(point) ||
              !point(payload.puck) || !Number.isFinite(payload.scoreP) ||
              !Number.isFinite(payload.scoreAI) || typeof payload.running !== "boolean" ||
              typeof payload.ended !== "boolean") return;
        }

        const message = JSON.stringify({
          type: "game",
          playerIndex: room.players.indexOf(ws),
          nickname: ws.player.nickname,
          payload
        });

        for (let i = 0; i < room.players.length; i++) {
          const player = room.players[i];
          if (player !== ws && !room.disconnected.has(i) && player.readyState === WebSocket.OPEN) player.send(message);
        }

        if (senderIndex === room.hostIndex && payload.kind === "snapshot" && payload.ended) {
          room.finished = true;
          for (const player of room.players) playerRooms.delete(player);
          rooms.delete(roomId);
        }

        return;
      }

      send(ws, {
        type: "error",
        message: "Неизвестная команда"
      });

    } catch (error) {
      console.error("WebSocket message error:", error);

      send(ws, {
        type: "error",
        message: "Ошибка обработки сообщения"
      });
    }
  });

  ws.on("close", () => {
    removePlayer(ws);
  });

  ws.on("error", error => {
    console.error("WebSocket error:", error);
    removePlayer(ws);
  });
});

// Проверка соединений
const heartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }

    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

wss.on("close", () => {
  clearInterval(heartbeat);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(
    "MEM-HOCKEY server started on port " + PORT
  );
});
