
const express = require("express");
const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const { randomUUID } = require("crypto");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: "/ws",
  maxPayload: 16384
});

const PORT = process.env.PORT || 10000;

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
