# 🎨 doodl.io — Real-Time Multiplayer Drawing & Guessing Platform

[![TypeScript](https://img.shields.io/badge/TypeScript-5.0+-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-15+-000000?logo=next.js&logoColor=white)](https://nextjs.org/)
[![Socket.IO](https://img.shields.io/badge/Socket.IO-4.8+-010101?logo=socket.io&logoColor=white)](https://socket.io/)
[![Redis](https://img.shields.io/badge/Redis-7.0+-DC382D?logo=redis&logoColor=white)](https://redis.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A high-fidelity, real-time multiplayer drawing and guessing platform inspired by Skribbl.io. Built with a **stateless compute tier** on Node.js and Socket.IO, **server-authoritative game state** in Redis 7, and a reactive, zero-dependency **Next.js** frontend.

Engineered from the ground up for low-latency vector stroke streaming, resilience against network handoffs, horizontal cluster scaling via Redis Pub/Sub, and anti-cheat information asymmetry.

---

## 📸 Visual Walkthrough & Screenshots

### 1. Landing & Room Setup
![Landing & Room Customizer](./docs/screenshots/01_landing_page.png)
* **Interactive Player Identity**: Animated cartoon avatars with live randomization, language selector, and tab-isolated UUID sessions.
* **Instant Join & Code Validation**: One-click room creation or direct 6-character room code joining with automatic capitalization.

### 2. Interactive 3-Column Room Lobby (Multi-Team Mode)
![Room Lobby](./docs/screenshots/02_room_lobby.png)
* **Live Roster & Team Badges**: Host automatically assigned to Blue Team in team mode, live player roster with team color badges (Red/Blue/Green/Yellow).
* **Dynamic Team Invite Links**: Dedicated copy-paste invite links generated specifically for the selected team count (e.g. Red & Blue for 2 Teams). The generic invite button is cleanly hidden in Team Mode.
* **Host Match Configuration**: Granular controls for draw time (15s–240s), rounds (1–10), game mode (Normal vs. 2–4 Teams), word count, progressive hints, and custom comma-separated wordpacks.

### 3. Word Selection & Anti-Cheat Overlay
![Word Selection State](./docs/screenshots/03_word_selection.png)
* **Secret Word Choices**: Active drawer selects from 3 difficulty options with character count indicators and countdown timer.
* **Anti-Cheat Information Asymmetry**: While the active drawer selects a secret word, guessers receive a masked canvas overlay with synchronized countdowns; the secret word is never transmitted over the network to non-drawers.

### 4. Real-Time 3-Column Active Gameplay
![Active Gameplay](./docs/screenshots/04_active_gameplay.png)
* **Pure White Vector Canvas**: High-contrast drawing sheet supporting normalized float coordinates (`[0, 1]`) with sub-50ms stroke replication.
* **Masked Word Spacing**: Server-authoritative word masking preserving word spaces and punctuation (e.g. `_ _ _ _ _`).
* **Levenshtein Near-Miss Detection**: Real-time guess box on the right displaying private typo whispers (*"applle" is very close!*) without leaking words in public chat.
* **Live Team Scoreboard**: Live team point headers (`Red 0 pts | Blue 0 pts`) and drawer pencil indicators.

### 5. Turn-End Scorecard & Word Reveal
![Turn-End Scorecard](./docs/screenshots/05_turn_end_scorecard.png)
* **Word Reveal & Reason**: Displays the revealed secret word and reason (*"Everyone guessed the word!"* or *"Time's up!"*).
* **Guesser Feedback Coloring**: Highlights players who guessed the word in emerald green (`+475 pts`) and non-guessers in rose red (`+0 pts`).

### 6. Solo Podium (Top 3 Pedestals + Remaining Rankings)
![Solo Podium](./docs/screenshots/06_solo_podium.png)
* **Top 3 3D Pedestals**: Gold (#1 with crown and trophy), Silver (#2), and Bronze (#3) pedestals with avatars and point totals.
* **Remaining Players Table**: Players ranking #4 and below are cleanly displayed with scores in the ranked roster beneath the podium.
* **Match Actions**: Instant *Play Again* and *Leave Room* options.

### 7. Cooperative Team Podium
![Team Podium](./docs/screenshots/07_team_podium.png)
* **Winning Team Crown**: Crowning banner (*"Blue Team Wins the Race!"*) with total aggregated squad scores.
* **Team Roster Breakdown**: Player contributions broken down by team with individual point values.

---

## 🚀 Key Highlights & Architecture

```
                      [ Next.js Client Sockets ]
                      (sessionStorage UUID Auth)
                                 │
                 ┌───────────────┴───────────────┐
                 ▼                               ▼
       [ Node.js Instance 1 ]          [ Node.js Instance 2 ]
       (Zod Validation + ZSET Poller)  (Zod Validation + ZSET Poller)
                 │                               │
                 └───────────────┬───────────────┘
                                 │
                   [@socket.io/redis-adapter]
                                 ▼
                     [ Redis 7 Cluster / Store ]
   ┌──────────────────┬──────────────────┬──────────────────┬──────────────────┐
   ▼                  ▼                  ▼                  ▼                  ▼
[room:{id}]    [scores / guessed]  [strokes (5k cap)]  [timers:deadlines]  [Pub/Sub]
(State & Epoch) (HINCRBY / SADD)   (1-RTT Lua Append)   (ZSET Scheduler)   (O(1) Fanout)
```

### 1. Parametric Normalized Vector Canvas (`[0, 1]`)
- **Device-Agnostic Resolution**: Mouse and pointer inputs are converted to normalized unit floats between `0.0` and `1.0` before transmission. Drawings scale seamlessly across phones, tablets, and 4K displays with zero clipping or coordinate drift.
- **Microsecond GPU Rasterization**: Instead of streaming heavy 50KB+ bitmap buffers, strokes are compact JSON vector primitives (~80 bytes), cutting network bandwidth by **over 99%**.

### 2. Bounded Event-Sourced Stroke Log (1-RTT Lua)
- Every validated stroke passes through a single atomic Redis Lua script (`appendStrokeAtomic`) that verifies `"drawing"` state, checks drawer ownership, caps history at **5,000 strokes per turn**, appends to `room:{roomId}:strokes`, and refreshes the 2-hour TTL in **one roundtrip**.
- Late joiners or page-refreshing players receive the entire drawing history in a single `canvasSync` packet for instantaneous canvas hydration.
- The stroke log is automatically purged via `clearRoomStrokes` upon turn completion or room pause.

### 3. Zero-Trust Anti-Cheat, Zod Validation & Atomic Lua Concurrency
- **Zero-Trust Word Masking & Choice Enforcement**: Offered word choices are stored in `room:{id}:wordOptions`; `wordSelect` is atomically verified via Lua (`SISMEMBER`) so drawers cannot inject arbitrary words, and the secret word stays on the server until turn end.
- **Zod Runtime Validation & Room Cap**: All inbound socket payloads are validated with Zod (clamping canvas coordinates to `[0, 1]`, bounding brush sizes, hex colors, and chat/settings limits), and `maxPlayers` is atomically enforced for new joins (`joinPlayerAtomic`).
- **Atomic Scoring & Turn Transitions**: Concurrent correct guesses are deduplicated via Redis `SADD` (`room:{id}:guessed`) and scored via `HINCRBY` (`room:{id}:scores`, `turnDeltas`) inside `recordCorrectGuessAtomic`, eliminating lost-update races. Turn ends (`claimTurnEndAtomic`), game starts, and room pauses are guarded by Lua `turnEpoch` checks so competing timers or disconnects cannot double-end a turn.
- **Space & Hyphen Preserving Word Masking & Hints**: Blanks preserve punctuation and spaces (e.g. `_ _ _ _ _`, `_ _ _   _ _ _`), while progressive hints at 50% and 75% elapsed turn time persist revealed indices in Redis (`room:{id}:revealed`) across reconnects.
- **Levenshtein Near-Miss Detection**: Catches typos within an edit distance of $\le 1$ (or $\le 2$ for longer words) and privately notifies the guesser (*"You are close!"*) without revealing the answer in room chat.
- **Speed-Weighted Scoring & Drawer Bonus**: Guessers earn points proportional to speed:
  $$\text{Points} = 100 + \left(\frac{t_{\text{remaining}}}{t_{\text{total}}}\right) \times 400$$
  The active drawer receives a **25% bonus** for each player who successfully guesses their drawing.
- **Turn-End Scorecard**: Intermission screen provides instant feedback with revealed words, highlighting guessers in **emerald green** with points earned and non-guessers in **rose red**.

### 4. Crash-Resilient Distributed Timers & 20s Disconnect Lease
- **Redis Sorted Set (`ZSET`) Scheduler**: All turn deadlines, 15s word-choice timeouts, 50%/75% progressive hints, 5s intermissions, and 20s disconnect leases live in a shared Redis Sorted Set (`timers:deadlines`) polled with an atomic `ZRANGEBYSCORE` + `ZREM` Lua script—surviving server restarts and working across multiple nodes.
- **Cross-Node Reconnect & Fast-Refresh Guard**: Returning players cancel their 20s grace deadline across any node via `ZREM`, restore `roundEndsAt` + revealed hint indices directly from Redis, and guard against stale socket `disconnect` races via `room:{id}:sockets`.
- **O(1) Private Player Routing**: Each socket joins `player:{playerId}` on connect, replacing cluster-wide `fetchSockets()` discovery scans with direct targeted emits.
- **Deterministic Host Election**: If the room host leaves or their 20s lease expires, host status migrates seamlessly to the next connected player.

### 5. Configurable Multi-Team Mode (2–4 Teams)
* **Cooperative Squad Matches**: Enables 2, 3, or 4 distinct teams (**Red**, **Blue**, **Green**, **Yellow**), expanding doodl.io from free-for-all into collaborative squad matches.
* **Host Blue Team Auto-Assignment**: When the host enables Team Mode, they are automatically placed in the Blue Team. If the room switches back to Normal mode, team assignments are cleared cleanly.
* **Dynamic Team Invite Links**: Dedicated copy-paste invite links (`?room=XYZ&team=red`, `?room=XYZ&team=blue`) are generated specifically for the selected team count (e.g. Red & Blue for 2 Teams). The generic invite button is cleanly hidden in Team Mode.
* **Lobby Team Cycling**: Players can cycle their team assignment with a single click on their lobby badge. The host can configure the active team count (2, 3, or 4 teams).
* **Deterministic Server Auto-Balancing**: When `startGame` is triggered in Team Mode, the server calculates current team sizes and distributes all unassigned players across the smallest teams to ensure balanced rosters:
  ```ts
  const activeTeams: TeamId[] = (["red", "blue", "green", "yellow"] as TeamId[]).slice(0, teamCount);
  // Iteratively assign unassigned players to the team with the minimum member count
  ```
* **CQRS Read Projection Scoring**: Prevents distributed race conditions by maintaining player score as the single source of truth in Redis (`player.score`). Team scores are projected on-demand via `getTeamScores()` and broadcast via `teamScoresUpdate` upon every correct guess.

### 6. Resilient Game Loop & Disconnected Player Skip
* **Disconnected Drawer Skip**: If a drawer disconnects during the turn order, the server-authoritative state machine validates `player.connected` at turn-transition time and seamlessly advances to the next online drawer without stalling the room.
* **Automatic Room Pause**: If the active connected player count drops below 2 mid-game, the match automatically pauses (`roomPaused` event) and safely transitions back to `waiting` state in the lobby, preventing unplayable headless matches.
* **Epoch-Based Server Timers**: Turn timers and intermission delays are anchored to server timestamps (`roundEndsAt`), making game pacing immune to client-side clock lag or background tab throttling.

### 7. Dual-Mode Podium Engine (Solo & Team)
* **Solo Podium with Top 3 & Remaining Table**:
  * **Top 3 3D Pedestals**: Gold (#1 with crown and trophy), Silver (#2), and Bronze (#3) pedestals with avatars and point totals.
  * **Remaining Rankings Table**: Players ranking #4 and below are cleanly displayed with scores in the ranked roster beneath the podium.
* **Cooperative Team Podium**: Prominently crowns the **Winning Squad** with total combined points, team color styling, and individual contributor breakdowns.
* **Seamless In-Game Layout**: The podium screen integrates directly into the 3-column in-game view, allowing players to celebrate in live chat and the host to trigger *Play Again* for instant rematching.

### 8. Hybrid Token-Bucket Rate Limiting & Operability
- **Per-`playerId` Distributed & Local Limits**:
  - `guess`: `5` burst / `3` refill per sec (Redis Lua token bucket keyed by `playerId` so reconnects/extra tabs cannot reset brute-force limits)
  - `clearCanvas`: `5` burst / `2` refill per sec (Redis Lua token bucket)
  - `joinRoom`: `10` burst / `2` refill per sec (Redis Lua token bucket)
  - `/api/create-room`: `10` burst / `1` refill per sec (Redis Lua IP limit)
  - `draw`: `500` burst / `350` refill per sec (fast local token bucket per `playerId` to protect the event loop without adding Redis latency on 350Hz brush streams)
- **Production Lifecycle**: `/health` executes a timed `redis.ping()` readiness check (returning `503` if degraded), CORS is configurable via `CLIENT_URL`, and `SIGINT`/`SIGTERM` triggers graceful scheduler/Socket.IO/Redis shutdown.

---

## 📊 Automated Benchmarks & Concurrency Tests

The platform includes both a **Redis Atomicity & Race-Condition Suite** (`server/scripts/testAtomicity.ts`) and a **Multi-Room WebSocket Benchmark** (`server/scripts/loadTest.ts`).

Run the concurrency & atomicity suite (validates concurrent game starts, forged word rejection, `maxPlayers` cap, 30 simultaneous duplicate/overlapping guesses, 5-worker `ZSET` timer claiming, and rate limiting):
```bash
npm run test:atomicity --prefix server
```

Run the load-test benchmark:
```bash
npm run benchmark --prefix server
```

### Verified Benchmark Results (20 Clients / 5 Rooms / 10s Stream):
```text
=================================================
🚀 DOODL.IO REAL-TIME WEBSOCKET BENCHMARK
=================================================
Concurrent Rooms:   5
Total Clients:      20 (5 Drawers + 15 Guessers)
Test Duration:      10s
Stroke Rate/Room:   ~33 strokes/sec (~160 strokes/sec cluster)
-------------------------------------------------
Strokes Emitted:    1,591
Strokes Received:   4,773
Delivery Ratio:     100.0%
-------------------------------------------------
Min Latency:        0 ms
Avg Latency:        2 ms
p50 (Median):       2 ms
p95 Latency:        4 ms
p99 Latency:        5 ms
Max Latency:        6 ms
=================================================
```

---

## 🛠️ Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | [Next.js](https://nextjs.org/) (App Router), [React 19](https://react.dev/), [Tailwind CSS](https://tailwindcss.com/), [Lucide React](https://lucide.dev/), Custom Animated SVGs |
| **Backend** | [Node.js](https://nodejs.org/), [Express](https://expressjs.com/), [Socket.IO 4.8](https://socket.io/), [TypeScript](https://www.typescriptlang.org/), [Zod](https://zod.dev/), [tsx](https://github.com/privatenumber/tsx) |
| **Data & Pub/Sub**| [Redis 7](https://redis.io/) (Hashes, Sets, Lists, Sorted Sets, Lua Scripts), [ioredis](https://github.com/redis/ioredis), [@socket.io/redis-adapter](https://socket.io/docs/v4/redis-adapter/) |
| **Tooling** | ESLint, PostCSS, Docker Compose |

---

## 📁 Repository Structure

```text
skribble-clone/
├── client/                     # Next.js Frontend Application
│   ├── src/
│   │   ├── app/                # App Router (page.tsx, layout.tsx, globals.css)
│   │   ├── components/
│   │   │   ├── canvas/         # Canvas, Toolbar, Header, Normalization Utils
│   │   │   ├── chat/           # ChatBox, ChatInput, ChatMessageList
│   │   │   ├── common/         # Avatars, Animated DoodlIcons, SkribblLogo
│   │   │   ├── game/           # InGameScoreboard, TurnEndBanner, GamePodium, SoloPodium, TeamPodiumColumn
│   │   │   ├── lobby/          # RoomLobby, PlayerList, LobbySettingsForm, JoinRoomCard
│   │   │   └── modals/         # WordSelectModal, WordOptionButton, TimerProgressBar, Toast
│   │   ├── hooks/              # useGameSocket (Event subscriptions, state machine, reconnect)
│   │   ├── lib/                # Socket client, SoundManager, sessionStorage UUID DAL
│   │   └── types/              # Client-side Socket event contracts
│   └── package.json
│
├── server/                     # Node.js + Socket.IO Backend
│   ├── src/
│   │   ├── handlers/
│   │   │   ├── chat/           # Guess validation & Levenshtein near-miss logic
│   │   │   ├── draw/           # Stroke ingestion & canvas clear dispatch
│   │   │   ├── game/           # Word selection, Turn triggers, Game lifecycle
│   │   │   └── room/           # Join, Leave, Disconnect lease, Team switching, Settings sync
│   │   ├── lib/                # Redis singleton, Lua scripts (redisScripts.ts), Zod schemas, dictionaries
│   │   ├── services/           # Room, Player, Scheduler (ZSET), Time, Turn, Word, Team, Stroke, RateLimiter
│   │   ├── types/              # Server-side event interfaces & payload contracts
│   │   └── index.ts            # HTTP server, Socket.IO, Redis adapter, scheduler & graceful shutdown
│   ├── scripts/
│   │   ├── testAtomicity.ts    # Phase 1-3 concurrency, Lua atomicity, anti-cheat & ZSET test suite
│   │   └── loadTest.ts         # Multi-client automated WebSocket benchmark
│   └── package.json
│
├── docs/
│   ├── screenshots/            # High-resolution visual walkthrough assets
│   └── doodl_architecture_flowchart.jpg
├── ARCHITECTURE_AND_DEFENSE.md # System architecture & interview defense guide
└── README.md
```

---

## ⚡ Getting Started

### Prerequisites
- **Node.js**: v18.0.0 or higher
- **npm** or **pnpm**
- **Docker** (for local Redis 7)

---

### 1. Clone the Repository
```bash
git clone https://github.com/divyal-11/skribble-clone.git
cd skribble-clone
```

### 2. Start Redis
Launch a local Redis 7 instance via Docker:
```bash
docker run -d --name doodl-redis -p 6379:6379 redis:7-alpine
```

### 3. Server Setup
```bash
cd server
npm install

# Create environment configuration
cat <<EOF > .env
PORT=4000
REDIS_URL=redis://localhost:6379
CLIENT_URL=http://localhost:3000
EOF

# Start in development mode (hot-reloading via tsx)
npm run dev
```

### 4. Client Setup
In a new terminal:
```bash
cd client
npm install

# Start Next.js development server
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser. Open multiple tabs or incognito windows to test real-time drawing and guessing across sessions!

---

## 🧪 Testing & Validation

```bash
# 1. Typecheck and build client
npm run build --prefix client

# 2. Typecheck and build server
npm run build --prefix server

# 3. Run live Redis concurrency, Lua atomicity, anti-cheat & ZSET scheduler tests
npm run test:atomicity --prefix server

# 4. Execute automated multi-room WebSocket benchmark (with server running)
npm run benchmark --prefix server
```

---

## 📜 License

This project is licensed under the MIT License — see the [LICENSE](LICENSE) file for details.
