import { db } from 'sdk';
import { and, eq, sql } from 'sdk/db';
import {
  games, activeChats, activeUsers, players, answers, votes, roundResults, scores,
} from '../schema.js';
import { clock } from './clock.js';
import { asArray } from './util.js';
import { GLOBAL_CHAT_ID, STATES } from './config.js';

export async function getGameById(gameId) {
  return db.select().from(games).where(eq(games.gameId, gameId)).get();
}

export async function getActiveGameByChat(chatId) {
  const link = await db.select().from(activeChats).where(eq(activeChats.chatId, chatId)).get();
  if (!link) return null;
  const game = await getGameById(link.gameId);
  if (!game || game.state === STATES.ENDED) {
    await db.delete(activeChats).where(eq(activeChats.chatId, chatId)).run();
    return null;
  }
  return game;
}

export async function getActiveGameByUser(userId) {
  const link = await db.select().from(activeUsers).where(eq(activeUsers.userId, userId)).get();
  if (!link) return null;
  const game = await getGameById(link.gameId);
  if (!game || game.state === STATES.ENDED) {
    await db.delete(activeUsers).where(eq(activeUsers.userId, userId)).run();
    return null;
  }
  return game;
}

export async function listActivePlayers(gameId) {
  return db.select().from(players)
    .where(and(eq(players.gameId, gameId), eq(players.active, true)))
    .all();
}

export async function getPlayer(gameId, userId) {
  return db.select().from(players)
    .where(and(eq(players.gameId, gameId), eq(players.userId, userId)))
    .get();
}

export async function listAnswers(gameId, round) {
  return db.select().from(answers)
    .where(and(eq(answers.gameId, gameId), eq(answers.round, round)))
    .all();
}

export async function listVotes(gameId, round) {
  return db.select().from(votes)
    .where(and(eq(votes.gameId, gameId), eq(votes.round, round)))
    .all();
}

export async function getAnswer(gameId, round, userId) {
  return db.select().from(answers)
    .where(and(eq(answers.gameId, gameId), eq(answers.round, round), eq(answers.userId, userId)))
    .get();
}

export async function touchGame(gameId, patch) {
  await db.update(games)
    .set({ ...patch, updatedAt: clock.now() })
    .where(eq(games.gameId, gameId))
    .run();
  return getGameById(gameId);
}

/**
 * Compare-and-swap a phase. Returns the updated row or null if another run won.
 */
export async function casPhase(gameId, fromState, fromToken, patch) {
  const rows = await db.update(games)
    .set({
      ...patch,
      phaseToken: sql`${games.phaseToken} + 1`,
      updatedAt: clock.now(),
    })
    .where(and(
      eq(games.gameId, gameId),
      eq(games.state, fromState),
      eq(games.phaseToken, fromToken),
    ))
    .returning()
    .run();
  return rows[0] || null;
}

export async function insertGame(row) {
  const [game] = await db.insert(games).values(row).returning().run();
  return game;
}

export async function claimChat(chatId, gameId) {
  try {
    await db.insert(activeChats).values({ chatId, gameId }).run();
    return true;
  } catch {
    return false;
  }
}

export async function claimUser(userId, gameId, chatId) {
  try {
    await db.insert(activeUsers).values({ userId, gameId, chatId }).run();
    return true;
  } catch {
    return false;
  }
}

export async function releaseChat(chatId) {
  await db.delete(activeChats).where(eq(activeChats.chatId, chatId)).run();
}

export async function releaseUser(userId) {
  await db.delete(activeUsers).where(eq(activeUsers.userId, userId)).run();
}

export async function releaseGameUsers(gameId) {
  const roster = await db.select().from(players).where(eq(players.gameId, gameId)).all();
  for (const p of roster) {
    const link = await db.select().from(activeUsers).where(eq(activeUsers.userId, p.userId)).get();
    if (link && link.gameId === gameId) {
      await db.delete(activeUsers).where(eq(activeUsers.userId, p.userId)).run();
    }
  }
}

export async function addScore(userId, chatId, displayName, delta) {
  const nowName = displayName || 'Player';
  const existing = await db.select().from(scores)
    .where(and(eq(scores.userId, userId), eq(scores.chatId, chatId)))
    .get();
  if (!existing) {
    await db.insert(scores).values({
      userId,
      chatId,
      displayName: nowName,
      points: delta.points || 0,
      gamesPlayed: delta.gamesPlayed || 0,
      roundsPlayed: delta.roundsPlayed || 0,
      impostersCaught: delta.impostersCaught || 0,
      imposterWins: delta.imposterWins || 0,
    }).run();
    return;
  }
  await db.update(scores).set({
    displayName: nowName,
    points: existing.points + (delta.points || 0),
    gamesPlayed: existing.gamesPlayed + (delta.gamesPlayed || 0),
    roundsPlayed: existing.roundsPlayed + (delta.roundsPlayed || 0),
    impostersCaught: existing.impostersCaught + (delta.impostersCaught || 0),
    imposterWins: existing.imposterWins + (delta.imposterWins || 0),
  }).where(eq(scores.id, existing.id)).run();
}

export async function bumpScores(userId, chatId, displayName, delta) {
  await addScore(userId, chatId, displayName, delta);
  await addScore(userId, GLOBAL_CHAT_ID, displayName, delta);
}

export async function topScores(chatId, limit = 10) {
  const rows = await db.select().from(scores).where(eq(scores.chatId, chatId)).all();
  return rows.sort((a, b) => b.points - a.points || a.userId - b.userId).slice(0, limit);
}

export function usedIds(game, field) {
  return asArray(game[field]);
}

export async function listOpenGames() {
  const rows = await db.select().from(games).all();
  return rows.filter((g) => g.state !== STATES.ENDED);
}

export { answers, votes, roundResults, players, games };
