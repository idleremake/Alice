<p align="center"><img src="alice-logo.png" width="88" height="88" alt="Alice bot icon" /></p>

<h1 align="center">Alice</h1>

<p align="center"><em>your game host, whether you like it or not.</em></p>

<p align="center">
  <img src="https://img.shields.io/badge/Telegram-Serverless-1C1B19?style=for-the-badge" alt="Telegram Serverless" />
  <img src="https://img.shields.io/badge/126%20Group--Lore-Questions-1C1B19?style=for-the-badge" alt="126 Group-Lore Questions" />
  <img src="https://img.shields.io/badge/Bot%20API-10.5-FF4B33?style=for-the-badge" alt="Bot API 10.5" />
  <a href="https://t.me/monarchsama"><img src="https://img.shields.io/badge/Support-t.me%2Fmonarchsama-2B2A28?style=for-the-badge" alt="Support" /></a>
  <img src="https://img.shields.io/badge/Version-v2.0.0-1C1B19?style=for-the-badge" alt="Version v2.0.0" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/JavaScript-ES%20Modules-F7DF1E?style=flat-square&logo=javascript&logoColor=000" alt="JavaScript" />
  <img src="https://img.shields.io/badge/Telegram-Serverless-26A5E4?style=flat-square&logo=telegram&logoColor=white" alt="Telegram Serverless" />
  <img src="https://img.shields.io/badge/SQLite-Built--in-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
  <img src="https://img.shields.io/badge/Zero-Servers-1C1B19?style=flat-square" alt="Zero Servers" />
  <img src="https://img.shields.io/badge/Node-Test-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node Test" />
</p>

---

**Alice** is a social deduction party game for Telegram: everyone gets the same question — except one player, the imposter, who gets a slightly different one. Answers go public, the group votes, Alice keeps score, and this rewrite runs as a **Telegram Serverless** project with plain JavaScript modules in `tgcloud/`, a built-in SQLite database, background tasks, and no server of your own.

### How a Game Works

> *"Everyone gets the same question — except one player who gets a slightly different one."*

1. Someone runs `/startgame` in a group. Alice posts a pinned join message with a countdown.
2. Players tap **Join Game** and confirm in Alice's DM. A player can be in only one active game at a time.
3. When the join window closes (or the host force-starts), Alice sends each player their secret question as a private ephemeral message in the group, with a button that opens her DM. If that ephemeral send fails, she falls back to a private DM.
4. Players reply in DM. Alice announces each submission. The answer phase ends as soon as every active player has answered, or when the timer runs out.
5. Answers appear in the group as a rich table. Each player who answered gets a private vote menu in the group via an ephemeral message.
6. Results drop when everyone has voted or the vote timer ends. A tie goes to the players; the imposter wins a round only when they receive strictly fewer votes than a single most-voted player.
7. Rounds repeat without repeating a question or an imposter while unused ones remain. Then Alice posts the summary and updates group and global leaderboards.

The starter bank has **126** question pairs about shared group lore: running jokes, one-time incidents, catchphrases, traditions, cursed photos, and stories only this friend group would know. Both sides of a pair expect the same kind of answer. Sudo users can add custom pairs with `/addquestion`. After a bank update, the next seed replaces old starter rows and leaves custom questions alone.

Minimum **3 players**. Default **3 rounds** (max 10).

Owners can invite people with `https://t.me/botinvite/<bot_username>`. Alice greets invited users in DM when Telegram delivers the write-access service message.

### Commands

| Command | Who | What |
| --- | --- | --- |
| **`/start`** | Anyone | Intro. `/start join_<id>` confirms a lobby join. |
| **`/help`** | Anyone | Rules and command table. Private (ephemeral) in a group. |
| **`/startgame [1-10]`** | Anyone in a group | Open a lobby. |
| **`/extend [seconds]`** | Host, group admins, sudo | **Add** time to the current join deadline (default +20s, max 120s). Never resets the clock. |
| **`/forcestart`** | Host, group admins, sudo | Close joining and start now. |
| **`/endgame`** | Host, group admins, sudo | End the game and unpin the lobby message. |
| **`/leave`** | Players | Leave the current game. |
| **`/kick`** | Host, group admins, sudo | Reply to a player or `/kick <user_id>`. |
| **`/mystatus`** | Players | Private (ephemeral) status in the group. |
| **`/leaderboard`** | Anyone | Group scores. `/leaderboard global` for worldwide scores. |
| **`/addquestion`** | Sudo | `/addquestion category \| crew question \| imposter question` |
| **`/delquestion <id>`** | Sudo | Disable a question. |
| **`/listquestions [category]`** | Sudo | List enabled questions. Private (ephemeral) in a group. |
| **`/addsudo <user_id>`** | Sudo | Grant sudo. Bootstrap IDs also live in `tgcloud/lib/config.js`. |

Alice needs **Send Messages** and **Pin Messages** in the group. Personal notices, errors, `/help`, and `/listquestions` in a group are ephemeral, with automatic DM fallback if the ephemeral send fails. Players should still open a DM with Alice so they can submit answers.

### Deploy on Telegram Serverless

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Open the bot → **Serverless** and turn it **on**. That unlocks the CLI access token, handlers, library, and database.
3. In this folder:

```bash
npm install
npx tgcloud login          # paste the Serverless CLI access token (app:…), not the Bot API token
npx tgcloud push           # deploy modules and schedules
npx tgcloud migrate        # review and apply schema.js (creates tables)
```

`push` never migrates the database. After the first deploy, run `migrate` once so the tables exist. Do not point a webhook at your own server. Serverless owns update delivery.

Useful follow-ups:

```bash
npx tgcloud status
npx tgcloud run handlers/message '{ chat: { id: 1, type: "private" }, from: { id: 1, first_name: "Ann" }, text: "/start" }'
npx tgcloud tasks
```

### Stack & Runtime

- **Runtime:** JavaScript ES modules in `tgcloud/` · built-in SQLite · no server of your own
- **Background work:** delayed tasks via `tasks.enqueue` (there is no `setTimeout`) · cron schedules in `tgcloud.jsonc`
- **Locks:** idempotency and locks use `cache` / `kv`
- **Tests:** `node --test` with a mocked SDK — `npm test` runs `node --import ./tests/register.mjs --test tests/game.test.js`. The register hook maps `sdk` to an in-memory mock so the suite does not need a live bot. You can also run `node --test` after the same `--import` hook.
- **Constraints:** no npm packages inside `tgcloud/`, no filesystem, no WASM. HTML widgets stay off (`ENABLE_WIDGETS = false` in `tgcloud/lib/config.js`).

```bash
npm test
```

### Layout

```text
alice-logo.png   # bot icon & logo (black speech-bubble emblem)
tgcloud.jsonc    # schedules (phase watchdog, stale-game cleanup)
tgcloud/
  schema.js      # SQLite tables (no foreign keys; integrity is enforced in code)
  handlers/      # message, callback_query, my_chat_member
  tasks/         # join/answer/vote timers, watchdog, cleanup
  lib/           # game engine, questions, rich messages, permissions
tests/           # node --test with a mocked SDK
```

### Support

<p>
  <a href="https://t.me/monarchsama"><img src="https://img.shields.io/badge/Support-t.me%2Fmonarchsama-1C1B19?style=for-the-badge" alt="Support" /></a>
</p>
