/** In-memory session. On Vercel serverless prefer Upstash Redis (same as the app). */

export type ConnectorFilter = 'ccs2' | 'gbt' | 'type2' | 'any';

export interface BotSession {
  lat?: number;
  lon?: number;
  connector: ConnectorFilter;
  minPowerKw: number | null;
  operator: string | null; // null = any
  updatedAt: number;
}

const store = new Map<number, BotSession>();

export function getSession(chatId: number): BotSession {
  const s = store.get(chatId);
  if (s) return s;
  const fresh: BotSession = {
    connector: 'ccs2',
    minPowerKw: 80,
    operator: null,
    updatedAt: Date.now(),
  };
  store.set(chatId, fresh);
  return fresh;
}

export function patchSession(chatId: number, patch: Partial<BotSession>): BotSession {
  const s = { ...getSession(chatId), ...patch, updatedAt: Date.now() };
  store.set(chatId, s);
  return s;
}
