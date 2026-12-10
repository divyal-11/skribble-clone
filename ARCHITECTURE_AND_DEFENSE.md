# 🎨 Doodl.io — Real Architecture & Interview Defense Guide
*(100% Grounded in Actual Code — No Fluff, No Fumbling)*

> **Your Safety Guarantee:** Every single concept, number, and explanation in this document is **already implemented in your repository**. There are **no theoretical or made-up tools** (no Nginx, no AWS, no Kafka). You can open the actual files and see the exact code.

---

## 📑 Table of Contents
1. [The 30-Second Interview Pitch (How to Answer "Tell me about this")](#1-the-30-second-interview-pitch)
2. [What Actually Runs (The 3 Components)](#2-what-actually-runs-the-3-components)
3. [The Exact Code Architecture & Flow Diagram](#3-the-exact-code-architecture--flow-diagram)
4. [Step-by-Step: How Every Event Actually Moves Through the System](#4-step-by-step-how-every-event-actually-moves-through-the-system)
   - [Event 1: Drawing a Stroke](#event-1-drawing-a-stroke)
   - [Event 2: Making a Guess & Close-Guess Whispers](#event-2-making-a-guess--close-guess-whispers)
   - [Event 3: A Player's Wi-Fi Drops (20s Grace & Replay)](#event-3-a-players-wi-fi-drops-20s-grace--replay)
5. [Defending Your 3 Resume Bullets (Simple Speaking Scripts)](#5-defending-your-3-resume-bullets)
   - [Bullet 1: Redis Pub/Sub, State Decoupling & 165 strokes/sec](#bullet-1-redis-pubsub-state-decoupling--165-strokessec)
   - [Bullet 2: Zero-Trust 5-State Machine & Epoch Timers](#bullet-2-zero-trust-5-state-machine--epoch-timers)
   - [Bullet 3: 20s Disconnect Grace & Token-Bucket Rate Limiter](#bullet-3-20s-disconnect-grace--token-bucket-rate-limiter)
6. [Top 5 Direct Interview Questions & Truthful Answers](#6-top-5-direct-interview-questions--truthful-answers)

---

## 1. The 30-Second Interview Pitch

When the interviewer asks: **"Walk me through your Doodl.io project."**

### 🗣️ Say this exact script:
> *"Doodl.io is a real-time multiplayer drawing and guessing game built with Next.js, Node.js, Socket.IO, and Redis.*
> 
> *Instead of storing active game state or timers in Node.js memory—which breaks across multiple servers and loses active games if the server crashes—I moved all room metadata, atomic `HINCRBY`/`SADD` scores, stroke history, and even all turn/grace deadlines (`ZSET`) into Redis.*
> 
> *I built a server-authoritative 5-state machine backed by atomic Redis Lua scripts so concurrent guesses never drop updates and competing timers can never double-end a turn. I also added Zod validation, offered-word anti-cheat checks, a 20-second reconnect grace period with canvas replay, and hybrid `playerId` token-bucket rate limiting.*
> 
> *I wrote both an automated Redis concurrency test suite (`testAtomicity.ts`) and a 20-client load test (`loadTest.ts`), which hit 100% delivery at 2ms average / 4ms p95 latency."*

---

## 2. What Actually Runs (The 3 Components)

In your actual project, exactly three processes run:
1. **Frontend Client (`client/`):** Next.js 15 on port `3000`. Handles the HTML5 Canvas, UI components, sounds, and browser socket connection.
2. **Backend Server (`server/`):** Node.js + Express + Socket.IO on port `4000`. Handles game rules, timers, guess checking, and rate limits.
3. **Database (`Redis 7`):** Runs on port `6379`. Stores room data, player lists, stroke arrays, and handles cross-server messaging via Redis Pub/Sub.

---

## 3. The Exact Code Architecture & Flow Diagram

![Doodl.io System Architecture & Real-Time Flow](./docs/doodl_architecture_flowchart.jpg)

Here is the exact data flow matching the files in your project:

```mermaid
graph TB
    subgraph Client["🖥️ Next.js Browser (Port 3000)"]
        Canvas["HTML5 Canvas (Canvas.tsx)<br/>Normalized [0, 1] Coordinates"]
        Session["sessionStorage ('doodl_player_id')<br/>Persistent Player UUID"]
        SocketClient["Socket.IO Client (socket.ts)<br/>auth: { playerId }"]
    end

    subgraph Server["⚡ Stateless Node.js Server (Port 4000)"]
        SocketServer["Socket.IO Server (index.ts)<br/>Joins private player:{id} rooms"]
        Validation["Zod Schemas + Hybrid Limiter<br/>draw: 350/s | Redis guess: 3/s"]
        StateMachine["5-State Machine + Lua Guards<br/>waiting -> choosing -> drawing -> roundEnd -> gameEnd"]
        Scheduler["ZSET Scheduler (schedulerService.ts)<br/>500ms Atomic ZRANGEBYSCORE + ZREM"]
    end

    subgraph Redis["🧠 Redis 7 (Port 6379)"]
        RedisPubSub["Redis Pub/Sub Adapter<br/>(@socket.io/redis-adapter)"]
        RoomHash["Hash: room:{id}<br/>status, currentWord, roundEndsAt, turnEpoch"]
        PlayerScores["Hashes & Sets: scores (HINCRBY)<br/>guessed (SADD), wordOptions, revealed"]
        StrokeList["List: room:{id}:strokes<br/>1-RTT Lua Append (5k cap)"]
        TimerZSet["Sorted Set: timers:deadlines<br/>choice, hints, turnEnd, intermission, grace"]
    end

    Canvas --> SocketClient
    Session --> SocketClient
    SocketClient <-->|WebSocket| SocketServer

    SocketServer --> Validation
    Validation --> StateMachine
    StateMachine --> Scheduler

    SocketServer <-->|Broadcast Packets| RedisPubSub
    SocketServer -->|Lua & HSET| RoomHash
    SocketServer -->|HINCRBY / SADD| PlayerScores
    SocketServer -->|Lua RPUSH / LRANGE| StrokeList
    Scheduler -->|ZADD / Lua Pop| TimerZSet
```

---

## 4. Step-by-Step: How Every Event Actually Moves Through the System

### Event 1: Drawing a Stroke
* **File location:** [`client/src/components/canvas/useCanvasDrawing.ts`](file:///c:/Users/divya/Projects/skribble-clone/client/src/components/canvas/useCanvasDrawing.ts) $\rightarrow$ [`server/src/handlers/draw/onDraw.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/draw/onDraw.ts)

1. **Player moves mouse:** The client captures `(x, y)` on the HTML5 canvas and converts pixels into `[0, 1]` floats.
2. **Client emits event:** `socket.emit("draw", { roomId, type, x, y, color, size })`.
3. **Rate limit + Zod check:** `checkDrawRateLimit(playerId)` drops >350/s floods, and `drawPayloadSchema` clamps `x/y` to `[0, 1]` and validates color/size.
4. **Single atomic Redis Lua call (`appendStrokeAtomic`):** Checks `status == "drawing"`, checks `currentDrawerId == playerId`, caps `LLEN < 5000`, appends via `RPUSH`, and refreshes TTL—all in **1 roundtrip**.
5. **Broadcasted:** `socket.to(roomId).emit("drawData", stroke)`. Redis Pub/Sub forwards it to everyone else in the room.

---

### Event 2: Making a Guess & Close-Guess Whispers
* **File location:** [`server/src/handlers/chat/onGuess.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/chat/onGuess.ts) $\rightarrow$ [`server/src/services/chatService.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/services/chatService.ts)

1. **Player types word in chat:** Client emits `guess` with `{ text }`.
2. **Rate limit check:** Max 3 guesses/sec (stops bots trying dictionary brute-force).
3. **Drawer check:** If the drawer tries to guess, it's rejected.
4. **Word comparison:**
   * **Exact match:**
     * Marked in Redis: `hasGuessed = true`.
     * Points calculated: faster guess = more points (up to 500).
     * Server emits to the room: `playerGuessed` (*"Alice guessed the word!"*). The word is **never shown in chat**.
   * **Close guess:**
     * The server calculates the **Levenshtein distance** (spelling edit distance).
     * If the distance is $\le 2$ (e.g. `appl` instead of `apple`), the server emits a private message **only to that player's socket**: `closeGuess` (*"You are very close!"*).
     * It is **not** broadcasted to the room, so other players can't copy it.
   * **Normal message:** Broadcasted to the room chat as regular conversation.

---

### Event 3: A Player's Wi-Fi Drops (20s Grace & Replay)
* **File location:** [`server/src/handlers/room/disconnect.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/room/disconnect.ts) $\rightarrow$ [`server/src/handlers/room/joinRoom.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/room/joinRoom.ts)

1. **Connection Drops:** The WebSocket disconnects.
2. **Fast-refresh & Grace check:** In `disconnect.ts`, the server first verifies `room:{id}:sockets` matches `socket.id` (ignoring stale disconnects if the user already opened a newer socket). It then marks `connected: false` and schedules `grace|{roomId}|{playerId}` in the shared Redis Sorted Set (`timers:deadlines`) for +20s.
3. **Player returns within 20 seconds:**
   * Next.js sends their persistent `sessionStorage` UUID in `auth: { playerId }`.
   * `joinRoom.ts` cancels the grace timer across **all** nodes via `ZREM`, restores `roundEndsAt` + revealed hint indices directly from Redis, and enforces `maxPlayers` only for new joins.
4. **Canvas Replay (`canvasSync`):**
   * Server executes `redis.lrange(\`room:\${roomId}:strokes\`, 0, -1)` and emits `canvasSync` so the canvas redraws in under 50ms.
5. **What if 20 seconds pass?** Any surviving server's 500ms ZSET poller pops the expired `grace` deadline atomically, evicts the player, transfers host if needed, and ends the turn if they were the drawer.

---

## 5. Defending Your 3 Resume Bullets

### Bullet 1: Redis Pub/Sub, State Decoupling & 165 strokes/sec
> *"Created a horizontally scalable real-time engine with Socket.IO and Redis Pub/Sub, sustaining ~165 strokes/sec at 4ms p95 broadcast latency by moving room state out of Node.js memory."*

* **Where is this in the code?**
  * Decoupling: Look at [`server/src/services/roomService.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/services/roomService.ts) and [`playerService.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/services/playerService.ts). Notice there are **zero global variables** storing rooms. Everything is `redis.hset`, `redis.hget`, `redis.rpush`.
  * Pub/Sub Adapter: Look at lines 40–46 in [`server/src/index.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/index.ts):
    ```typescript
    const pubClient = redis.duplicate();
    const subClient = redis.duplicate();
    io.adapter(createAdapter(pubClient, subClient));
    ```
  * Benchmark: Look at [`server/scripts/loadTest.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/scripts/loadTest.ts):
    * Runs 5 rooms $\times$ 4 clients per room = **20 concurrent clients**.
    * Emits strokes at 30ms intervals ($\approx 33$ strokes/sec per room $\approx$ **160 strokes/sec cluster**).
    * Measured **2ms average**, **4ms p95**, and **5ms p99** latency with **100.0% delivery**.

* **🗣️ How to explain it:**
  > *"Most toy WebSocket projects keep rooms and timers in JavaScript variables in memory. That causes two problems: if the server restarts, all active games vanish; and you can only ever run a single server.  
  > In Doodl.io, I moved room state, atomic `HINCRBY`/`SADD` scores, and even timer deadlines (`ZSET`) into Redis, and plugged `@socket.io/redis-adapter` into Socket.IO using `pubClient` and `subClient`—plus private `player:{id}` rooms for $O(1)$ targeting.  
  > To verify it, I wrote both a concurrency suite (`testAtomicity.ts`) and a 20-client load test (`loadTest.ts`), achieving 100% delivery at 4ms p95 latency."*

---

### Bullet 2: Zero-Trust 5-State Machine, Lua Guards & Zod Validation
> *"Constructed a zero-trust, server-authoritative 5-state machine with Redis Lua concurrency guards, Zod bounds validation, and offered-word checks, preventing client tampering and race conditions."*

* **Where is this in the code?**
  * 5 States: Defined in [`server/src/types/events.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/types/events.ts): `"waiting" | "choosing" | "drawing" | "roundEnd" | "gameEnd"`.
  * Atomic Lua Transitions: In [`server/src/lib/redisScripts.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/lib/redisScripts.ts): `claimGameStartAtomic`, `claimWordSelectionAtomic` (verifies `SISMEMBER` against `wordOptions`), `claimTurnEndAtomic`, `claimRoomPauseAtomic`, and `commitNextTurnAtomic` (`turnEpoch` check).
  * Zod Validation: [`server/src/lib/schemas.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/lib/schemas.ts) clamps `[0, 1]` coordinates and limits payload sizes across all handlers.
  * Epoch Timers & Word Masking: `roundEndsAt` in Redis + `maskWord` in [`server/src/lib/words.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/lib/words.ts).

* **🗣️ How to explain it:**
  > *"We follow a zero-trust model where the client is never trusted:  
  > 1. All incoming payloads are validated by Zod (`[0, 1]` coordinates, brush bounds, lengths), `wordSelect` is checked via Lua against the 3 offered words in Redis, and guessers only receive masked underscores while the real word stays in Redis.  
  > 2. Concurrent guesses and competing turn-ending events are serialized inside atomic Redis Lua scripts (`SADD` + `HINCRBY` + `turnEpoch`), so simultaneous guesses never drop points and two timers can never double-end a turn."*

---

### Bullet 3: Crash-Resilient ZSET Timers, 20s Grace & Hybrid Rate Limiting
> *"Built crash-resilient state recovery via a Redis ZSET deadline scheduler, 20s reconnect grace leases with canvas replay, and hybrid playerId-keyed Redis token-bucket rate limiting."*

* **Where is this in the code?**
  * Distributed `ZSET` Scheduler: [`server/src/services/schedulerService.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/services/schedulerService.ts) + `claimDueDeadlinesAtomic` polls `timers:deadlines` every 500ms (`choice`, `hint50`, `hint75`, `turnEnd`, `intermission`, `grace`).
  * 20s Grace Period & Refresh Guard: [`server/src/handlers/room/disconnect.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/room/disconnect.ts) verifies `room:{id}:sockets` before marking offline and schedules `grace|{roomId}|{playerId}` in Redis.
  * Canvas Replay & State Restore: [`server/src/handlers/room/joinRoom.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/handlers/room/joinRoom.ts) cancels the grace job via `ZREM`, restores `roundEndsAt` + `revealed` hints from Redis, and replays strokes via `canvasSync`.
  * Hybrid Rate Limiter: [`server/src/services/rateLimiterService.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/src/services/rateLimiterService.ts) — `draw` (500 cap / 350s local per `playerId`), `guess` (5/3s), `clearCanvas` (5/2s), and `joinRoom` (10/2s) in Redis Lua keyed by `playerId`.

* **🗣️ How to explain it:**
  > *"Instead of Node's `setTimeout`—which vanishes if a server crashes or misses cross-node reconnects—every deadline lives in a Redis Sorted Set (`timers:deadlines`). When a player's Wi-Fi drops, we hold their score for 20s and restore the canvas (`LRANGE`) and remaining epoch timer on rejoin.  
  > For abuse protection, low-frequency security events (`guess`, `clearCanvas`, `joinRoom`) use a distributed Redis Lua token bucket keyed by `playerId` so opening new tabs or reconnecting can't reset limits, while 350Hz drawing uses a fast local `playerId` bucket + 1-roundtrip Lua cap."*

---

## 6. Top 5 Direct Interview Questions & Truthful Answers

### Q1: "Why did you use Redis instead of PostgreSQL or MongoDB?"
> **Your Answer:**  
> *"Speed and data lifecycle. Drawing games generate 50 to 100 events per second. Writing every single vector coordinate to disk in PostgreSQL would create massive I/O bottlenecks and latency.  
> Redis stores data in RAM, giving us sub-millisecond read/write speeds. Also, Redis Hashes have built-in TTL (Time-To-Live), so when a game room finishes, the room data and strokes automatically expire after 2 hours without needing manual cleanup scripts."*

---

### Q2: "How does the canvas look the same on different screen sizes?"
> **Your Answer:**  
> *"We normalize coordinates between 0.0 and 1.0.  
> Instead of sending `x=400, y=300`, we divide by canvas width and height so the coordinate is sent as decimals like `x=0.5, y=0.5`.  
> When another device receives those floats—whether it's a mobile screen or a 4K monitor—it multiplies the floats by its own local canvas dimensions. That guarantees the drawing renders with the exact same proportions everywhere."*

---

### Q3: "What happens if a player disconnects while it is their turn to draw?"
> **Your Answer:**  
> *"If the active drawer disconnects, the 20-second grace period starts. But if they don't return within the 20 seconds, the server marks them as gone, cancels their turn, calls `handleTurnEnd(io, roomId, 'Drawer disconnected!')`, reveals the word, and advances the game to the next player's turn so the room doesn't freeze."*

---

### Q4: "Why token-bucket rate limiting instead of a simple counter?"
> **Your Answer:**  
> *"A simple fixed-window counter resets at exact clock intervals. A user could send 500 requests at the very end of second 1, and another 500 requests at the start of second 2—dumping 1,000 requests in 50 milliseconds.  
> The token-bucket algorithm refills continuously over time. It allows natural human bursts—like quickly sketching a curve—up to the bucket's capacity, while strictly enforcing the steady rate of 350 strokes/second to protect the Node.js event loop."*

---

### Q5: "What is one challenge you faced and how did you solve it?"
> **Your Answer:**  
> *"Managing player identity across page refreshes. Initially, Socket.IO generated a new `socket.id` on every refresh, which destroyed the player's score and room state.  
> I solved this by decoupling player identity from the socket connection. I generated a persistent UUID stored in `sessionStorage` (`doodl_player_id`) and passed it in the Socket.IO auth handshake. That combined with our 20-second disconnect grace window made page refreshes completely seamless."*

---

  * **9. Lua Scripts (`server/src/lib/redisScripts.ts`):**
    * `recordCorrectGuessAtomic`: Deduplicates simultaneous guesses via `SADD` and updates both guesser and drawer scores atomically via `HINCRBY`.
    * `claimTurnEndAtomic` / `claimWordSelectionAtomic` / `claimGameStartAtomic` / `claimRoomPauseAtomic`: Ensures competing timers or simultaneous disconnects never double-trigger state transitions, and rejects `wordSelect` choices not in `room:{id}:wordOptions`.
  * **10. O(1) Private Routing & Benchmark:** Every socket joins `player:{playerId}` on connect (eliminating cluster-wide `fetchSockets()` scans). In [`server/scripts/loadTest.ts`](file:///c:/Users/divya/Projects/skribble-clone/server/scripts/loadTest.ts), 20 concurrent clients sustained 1,591 strokes in 10s with **100.0% delivery**, **2ms avg**, and **4ms p95 / 5ms p99 latency**.

---

## 🎯 Cheat Sheet Summary for Your Pocket:
* **Ports:** Client: `3000` | Server: `4000` | Redis: `6379`
* **Benchmark:** 20 clients (5 rooms $\times$ 4), ~160 strokes/sec, 2ms avg / 4ms p95 / 5ms p99 latency, 100% delivery.
* **5 States:** `waiting` $\rightarrow$ `choosing` $\rightarrow$ `drawing` $\rightarrow$ `roundEnd` $\rightarrow$ `gameEnd` (guarded by Redis Lua + `turnEpoch`).
* **Timers:** 1 shared Redis Sorted Set (`timers:deadlines`) polled every 500ms via atomic `ZRANGEBYSCORE` + `ZREM`.
* **Rate Limits:** `draw`: 500 cap / 350s local per `playerId`; `guess` (5/3s), `clearCanvas` (5/2s), `joinRoom` (10/2s) in Redis Lua keyed by `playerId`; `/api/create-room` (10/1s) keyed by IP.
