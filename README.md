# Alice V2

A social deduction party game for Telegram. Everyone gets the same question — except one player, the imposter, who gets a slightly different one. Answers go public, the group votes, and Alice keeps score.

This rewrite runs as a **Telegram Serverless** project: plain JavaScript modules in `tgcloud/`, a built-in SQLite database, background tasks, and no server of your own.

## How a game works

1. Someone runs `/startgame` in a group. Alice posts a pinned join message with a countdown.
2. Players tap **Join Game** and confirm in Alice's DM. A player can be in only one active game at a time.
3. When the join window closes (or the host force-starts), Alice DMs each player their question.
4. Players reply in DM. Alice announces each submission. The answer phase ends as soon as every active player has answered, or when the timer runs out.
5. Answers appear in the group as a rich table. Each player who answered gets a vote menu in DM.
6. Results drop when everyone has voted or the vote timer ends. A tie goes to the players; the imposter wins a round only when they receive strictly fewer votes than a single most-voted player.
7. Rounds repeat without repeating a question or an imposter while unused ones remain. Then Alice posts the summary and updates group and global leaderboards.

The starter bank has **135** question pairs about this group and its members: chat habits, hangouts, food and money, music/movies/games, drama, roasting and loyalty, nights out, school/work vibes, and inside quirks. Both sides of a pair expect the same kind of answer, usually a member's name. Sudo users can add custom pairs with `/addquestion`. After a bank update, the next seed replaces old starter rows and leaves custom questions alone.

Minimum **3 players**. Default **3 rounds** (max 10).

## Commands

| Command | Who | What |
| --- | --- | --- |
| `/start` | Anyone | Intro. `/start join_<id>` confirms a lobby join. |
| `/help` | Anyone | Rules and command table. |
| `/startgame [1-10]` | Anyone in a group | Open a lobby. |
| `/extend [seconds]` | Host, group admins, sudo | **Add** time to the current join deadline (default +20s, max 120s). Never resets the clock. |
| `/forcestart` | Host, group admins, sudo | Close joining and start now. |
| `/endgame` | Host, group admins, sudo | End the game and unpin the lobby message. |
| `/leave` | Players | Leave the current game. |
| `/kick` | Host, group admins, sudo | Reply to a player or `/kick <user_id>`. |
| `/mystatus` | Players | Private (ephemeral) status in the group. |
| `/leaderboard` | Anyone | Group scores. `/leaderboard global` for worldwide scores. |
| `/addquestion` | Sudo | `/addquestion category \| crew question \| imposter question` |
| `/delquestion <id>` | Sudo | Disable a question. |
| `/listquestions [category]` | Sudo | List enabled questions. |
| `/addsudo <user_id>` | Sudo | Grant sudo. Bootstrap IDs also live in `tgcloud/lib/config.js`. |

Alice needs **Send Messages** and **Pin Messages** in the group. Players must open a DM with Alice before the game starts, or they are dropped at lock-in.

## Enable Serverless and deploy

1. Create a bot with [@BotFather](https://t.me/BotFather).
2. Open the bot → **Serverless** and turn it **on**. That unlocks the CLI access token, handlers, library, and database.
3. In this folder:

```bash
npm install
npx tgcloud login          # paste the Serverless CLI access token (app:…), not the Bot API token
npx tgcloud push           # deploy modules and schedules
npx tgcloud migrate        # review and apply schema.js (creates tables)
```

`push` never migrates the database. After the first deploy, run `migrate` once so the tables exist.

Useful follow-ups:

```bash
npx tgcloud status
npx tgcloud run handlers/message '{ chat: { id: 1, type: "private" }, from: { id: 1, first_name: "Ann" }, text: "/start" }'
npx tgcloud tasks
```

Do not point a webhook at your own server. Serverless owns update delivery.

## Project layout

```
tgcloud.jsonc              schedules (phase watchdog, stale-game cleanup)
tgcloud/
  schema.js                SQLite tables (no foreign keys; integrity is enforced in code)
  handlers/                message, callback_query, my_chat_member
  tasks/                   join/answer/vote timers, watchdog, cleanup
  lib/                     game engine, questions, rich messages, permissions
tests/                     node --test with a mocked SDK
```

Runtime constraints: no npm packages inside `tgcloud/`, no filesystem, no WASM. Delayed work uses `tasks.enqueue` (there is no `setTimeout`). Locks and idempotency use `cache` / `kv`. HTML widgets stay off (`ENABLE_WIDGETS = false` in `tgcloud/lib/config.js`).

## Tests

```bash
npm test
```

That runs `node --import ./tests/register.mjs --test tests/game.test.js`. The register hook maps `sdk` to an in-memory mock so the suite does not need a live bot. You can also run `node --test` after the same `--import` hook.

## Bot invite

Owners can invite people with `https://t.me/botinvite/<bot_username>`. Alice greets invited users in DM when Telegram delivers the write-access service message.

## Support

[t.me/monarchsama](https://t.me/monarchsama)
