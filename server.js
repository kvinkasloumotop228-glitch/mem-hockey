
const express = require("express");
const http = require("http");
const { WebSocketServer, WebSocket } = require("ws");
const { randomUUID } = require("crypto");

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

const PORT = process.env.PORT || 3000;

const modes = {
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
  res.send("MEM-HOCKEY online server is running!");
});

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function removePlayer(ws) {
  for (const mode of Object.keys(queues)) {
    queues[mode] = queues[mode].filter(p => p !== ws);
  }

  const roomId = playerRooms.get(ws);
  if (!roomId) return;

  const room = rooms.get(roomId);
  playerRooms.delete(ws);

  if (!room) return;

  room.players = room.players.filter(p => p !== ws);

  for (const player of room.players) {
    send(player, { type: "opponent_left" });
    playerRooms.delete(player);
  }

  rooms.delete(roomId);
}

function joinQueue(ws, mode) {
  if (!modes[mode]) {
    send(ws, { type: "error", message: "Unknown game mode" });
    return;
  }

  removePlayer(ws);

  const queue = queues[mode];
  queue.push(ws);

  send(ws, { type: "searching", mode });

  const needed = modes[mode];

  while (queue.length >= needed) {
    const players = queue.splice(0, needed);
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
        playersCount: needed
      });
    });
  }
}

wss.on("connection", (ws) => {
  ws.isAlive = true;

  // Allow the first client message immediately.
  ws.lastMessage = 0;

  send(ws, { type: "connected" });

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    if (raw.length > 16384) {
      ws.close(1009, "Message too large");
      return;
    }

    if (Date.now() - ws.lastMessage < 10) return;
    ws.lastMessage = Date.now();

    let data;

    try {
      data = JSON.parse(raw.toString());
    } catch {
      send(ws, { type: "error", message: "Invalid JSON" });
      return;
    }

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

      for (const player of room.players) {
        if (player !== ws) {
          send(player, {
            type: "game",
            payload: data.payload
          });
        }
      }
    }
  });

  ws.on("close", () => removePlayer(ws));
  ws.on("error", () => removePlayer(ws));
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) {
      ws.terminate();
      return;
    }

    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`MEM-HOCKEY server running on port ${PORT}`);
});

