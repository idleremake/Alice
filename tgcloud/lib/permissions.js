import { db } from 'sdk';
import { eq } from 'sdk/db';
import { sudoUsers } from '../schema.js';
import { SUDO_USER_IDS } from './config.js';
import { getChatMember } from './telegram.js';

export async function isSudo(userId) {
  if (SUDO_USER_IDS.includes(userId)) return true;
  const row = await db.select().from(sudoUsers).where(eq(sudoUsers.userId, userId)).get();
  return Boolean(row);
}

export async function isChatAdmin(chatId, userId) {
  const member = await getChatMember(chatId, userId);
  const status = member?.status;
  return status === 'administrator' || status === 'creator';
}

/** Host, group admin/creator, or sudo. */
export async function canManageGame(game, userId) {
  if (!game) return false;
  if (game.hostId === userId) return true;
  if (await isSudo(userId)) return true;
  return isChatAdmin(game.chatId, userId);
}
