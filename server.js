
const express = require("express");
const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const {
  randomUUID,
  randomBytes,
  createHash
} = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(express.json({ limit: "10kb" }));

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
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
  throw new Error("Не заданы SUPABASE_URL или SUPABASE_SECRET_KEY в Render");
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

function normalizeName(name) {
  return String(name || "").trim().slice(0, 16);
}

function nicknameKey(name) {
  return normalizeName(name).toLowerCase();
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function publicPlayer(player) {
  return {
    nickname: player.nickname,
    elo: player.elo,
    games: player.games,
    wins: player.wins,
    losses: player.losses
  };
}

app.get("/", (req, res) => {
  res.json({
    status: "online",
    game: "MEM-HOCKEY",
    rooms: rooms.size
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Регистрация нового игрока
app.post("/api/register", async (req, res) => {
  try {
    const nickname = normalizeName(req.body.nickname);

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
        elo: 1000,
        games: 0,
        wins: 0,
        losses: 0
      })
      .select("nickname, elo, games, wins, losses")
      .single();

    if (error) {
      if (error.code === "23505") {
        return res.status(409).json({
          error: "Этот ник уже занят"
        });
      }

      console.error("Supabase registration error:", error);
      return res.status(500).json({
        error: "Не удалось создать игрока"
      });
    }

    res.json({
      ok: true,
      token,
      player: publicPlayer(data)
    });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(500).json({ error: "Ошибка регистрации" });
  }
});

// Вход существующего игрока по нику и сохранённому ключу
app.post("/api/login", async (req, res) => {
  try {
    const nickname = normalizeName(req.body.nickname);
    const token = String(req.body.token || "");

    if (!nickname || !/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(400).json({
        error: "Неверные данные для входа"
      });
    }

    const { data, error } = await supabase
      .from("hockey_players")
      .select("nickname, nickname_key, auth_token_hash, elo, games, wins, losses")
      .eq("nickname_key", nicknameKey(nickname))
      .maybeSingle();

    if (error) {
      console.error("Supabase login error:", error);
      return res.status(500).json({ error: "Ошибка входа" });
    }

    if (!data || !data.auth_token_hash ||
        data.auth_token_hash !== hashToken(token)) {
      return res.status(401).json({
        error: "Ник или ключ игрока неверный"
      });
    }

    res.json({
      ok: true,
      player: publicPlayer(data)
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Ошибка входа" });
  }
});

// Общий рейтинг игроков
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

    res.json({ players: data || [] });
  } catch (error) {
    console.error("Leaderboard error:", error);
    res.status(500).json({ error: "Ошибка рейтинга" });
  }
});

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function removeFromQueues(ws) {
  for (const mode of Object.keys(queues)) {
    queues[mode] = queues[mode].filter(p => p !== ws);
  }
}

function leaveRoom(ws) {
  const roomId = playerRooms.get(ws);
  if (!roomId) return;

  playerRooms.delete(ws);

  const room = rooms.get(roomId);
  if (!room) return;

  room.players = room.players.filter(p => p !== ws);

  for (const player of room.players) {
    playerRooms.delete(player);
    send(player, { type: "opponent_left" });
  }

  rooms.delete(roomId);
}

function removePlayer(ws) {
  removeFromQueues(ws);
  leaveRoom(ws);
}

function joinQueue(ws, mode) {
  if (!MODES[mode]) {
    send(ws, {
      type: "error",
      message: "Неизвестный режим игры"
    });
    return;
  }

  removePlayer(ws);

  const queue = queues[mode];

  if (!queue.includes(ws)) {
    queue.push(ws);
  }

  send(ws, {
    type: "searching",
    mode
  });

  const needed = MODES[mode];

  if (queue.length < needed) return;

  const players = queue.splice(0, needed)
    .filter(p => p.readyState === WebSocket.OPEN);

  if (players.length < needed) return;

  const roomId = randomUUID();

  const room = {
    id: roomId,
    mode,
    players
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
      team: index < needed / 2 ? "blue" : "red"
    });
  });
}

wss.on("connection", ws => {
  ws.isAlive = true;
  ws.lastMessage = 0;

  send(ws, { type: "connected" });

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", raw => {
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

    if (data.type === "join") {
      joinQueue(ws, data.mode);
      return;
    }

    if (data.type === "leave") {
      removePlayer(ws);
      send(ws, { type: "left_queue" });
      return;
    }

    if (data.type === "game") {
      const roomId = playerRooms.get(ws);
      const room = roomId && rooms.get(roomId);

      if (!room) return;

      const message = JSON.stringify({
        type: "game",
        playerIndex: room.players.indexOf(ws),
        payload: data.payload
      });

      for (const player of room.players) {
        if (
          player !== ws &&
          player.readyState === WebSocket.OPEN
        ) {
          player.send(message);
        }
      }
    }
  });

  ws.on("close", () => removePlayer(ws));
  ws.on("error", () => removePlayer(ws));
});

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

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, "0.0.0.0", () => {
  console.log("MEM-HOCKEY server started on port " + PORT);
});
