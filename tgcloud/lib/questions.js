import { db } from 'sdk';
import { and, eq } from 'sdk/db';
import { questions, bankMeta } from '../schema.js';
import { STARTER_QUESTIONS, STARTER_BANK_VERSION } from './questions-bank.js';
import { clock } from './clock.js';
import { asArray } from './util.js';

export async function seedStarterQuestions() {
  const meta = await db.select().from(bankMeta).where(eq(bankMeta.key, 'starter_version')).get();
  if (meta?.value === STARTER_BANK_VERSION) {
    const existing = await db.$count(questions, eq(questions.source, 'starter'));
    if (existing > 0) return existing;
  }

  await db.delete(questions).where(eq(questions.source, 'starter')).run();

  const now = clock.now();
  const rows = STARTER_QUESTIONS.map((q) => ({
    category: q.category,
    question: q.question,
    imposterQuestion: q.imposterQuestion,
    source: 'starter',
    enabled: true,
    createdAt: now,
  }));
  const chunk = 20;
  for (let i = 0; i < rows.length; i += chunk) {
    await db.insert(questions).values(rows.slice(i, i + chunk)).run();
  }

  if (meta) {
    await db.update(bankMeta).set({ value: STARTER_BANK_VERSION }).where(eq(bankMeta.key, 'starter_version')).run();
  } else {
    await db.insert(bankMeta).values({ key: 'starter_version', value: STARTER_BANK_VERSION }).run();
  }
  return rows.length;
}

export async function pickQuestion(usedIds) {
  await seedStarterQuestions();
  const used = new Set(asArray(usedIds).map(Number));
  const enabled = await db.select().from(questions).where(eq(questions.enabled, true)).all();
  const unused = enabled.filter((q) => !used.has(q.id));
  const pool = unused.length ? unused : enabled;
  if (!pool.length) {
    return {
      id: 0,
      category: 'fallback',
      question: "What's the running joke about someone in this group that started from one incident nobody lets them forget?",
      imposterQuestion: "What's the funniest excuse someone in this group actually used to bail on plans?",
    };
  }
  return pool[Math.floor(Math.random() * pool.length)];
}

export function pickImposter(players, usedImposterIds) {
  const used = new Set(asArray(usedImposterIds).map(Number));
  const unused = players.filter((p) => !used.has(p.userId));
  const pool = unused.length ? unused : players;
  return pool[Math.floor(Math.random() * pool.length)];
}

export async function addCustomQuestion({ category, question, imposterQuestion, createdBy }) {
  const now = clock.now();
  const [row] = await db.insert(questions).values({
    category: category || 'custom',
    question,
    imposterQuestion,
    source: 'custom',
    enabled: true,
    createdBy,
    createdAt: now,
  }).returning().run();
  return row;
}

export async function disableQuestion(id) {
  const result = await db.update(questions)
    .set({ enabled: false })
    .where(eq(questions.id, id))
    .returning()
    .run();
  return result[0] || null;
}

export async function listQuestions(category) {
  await seedStarterQuestions();
  if (category) {
    return db.select().from(questions)
      .where(and(eq(questions.enabled, true), eq(questions.category, category)))
      .all();
  }
  return db.select().from(questions).where(eq(questions.enabled, true)).all();
}
