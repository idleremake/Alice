import { api } from 'sdk';
import { kv } from 'sdk';

/**
 * Apply bot-wide settings once per deploy generation.
 * Privacy mode stays on: answers happen in DM; questions, votes, and personal notices
 * happen privately in the group via ephemeral messages.
 */
export async function applyBotSettings() {
  await api.setMySettings({
    can_join_groups: true,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
    callback_query_mode: 'default',
  });

  await api.setMyCommands({
    commands: [
      { command: 'start', description: 'Meet Alice' },
      { command: 'help', description: 'Rules and commands', is_ephemeral: true },
      { command: 'startgame', description: 'Open a join lobby in this group' },
      { command: 'extend', description: 'Add time to the join window' },
      { command: 'forcestart', description: 'Close joining and start now' },
      { command: 'endgame', description: 'End the current game' },
      { command: 'leave', description: 'Leave the current game' },
      { command: 'kick', description: 'Remove a player from the game' },
      { command: 'mystatus', description: 'Your private game status', is_ephemeral: true },
      { command: 'leaderboard', description: 'Group or global scores' },
      { command: 'addquestion', description: 'Sudo: add a custom question', is_ephemeral: true },
      { command: 'delquestion', description: 'Sudo: disable a question', is_ephemeral: true },
      { command: 'listquestions', description: 'Sudo: list questions', is_ephemeral: true },
    ],
  });

  await kv.set('settings:applied', { at: Date.now() });
}

export async function ensureBotSettings() {
  const applied = await kv.get('settings:applied');
  if (applied) return;
  try {
    await applyBotSettings();
  } catch (err) {
    console.warn('setMySettings failed', err);
  }
}
