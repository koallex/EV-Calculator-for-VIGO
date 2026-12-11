/**
 * Single Serverless Function for all auth routes (Hobby plan limit).
 * URLs kept via vercel.json rewrites:
 *   /api/auth/login    → /api/auth?action=login
 *   /api/auth/logout   → /api/auth?action=logout
 *   /api/auth/me       → /api/auth?action=me
 *   /api/auth/register → /api/auth?action=register
 */
import {
  authenticate,
  setSessionCookie,
  checkLoginRateLimit,
  recordFailedLoginAttempt,
  clearLoginAttempts,
  recordSuccessfulUserLogin,
  clearSession,
  getCurrentUser,
  createUser,
} from './_lib/auth.js';

function actionOf(req: any): string {
  const q = req.query?.action;
  if (typeof q === 'string' && q) return q;
  // fallback: last path segment /api/auth/login
  const url = String(req.url || '');
  const m = url.match(/\/api\/auth\/?(login|logout|me|register)?/i);
  return (m?.[1] || '').toLowerCase();
}

export default async function handler(req: any, res: any) {
  const action = actionOf(req);

  try {
    if (action === 'login') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { login, password } = req.body || {};
      if (typeof login !== 'string' || typeof password !== 'string' || !login.trim() || !password) {
        return res.status(400).json({ error: 'Введите логин и пароль.' });
      }
      const rateLimit = await checkLoginRateLimit(req, login);
      if (!rateLimit.allowed) {
        res.setHeader('Retry-After', String(rateLimit.retryAfterSeconds));
        return res.status(429).json({
          error: `Слишком много неудачных попыток входа. Повторите через ${Math.ceil(rateLimit.retryAfterSeconds / 60)} мин.`,
        });
      }
      const user = await authenticate(login, password);
      if (!user) {
        await recordFailedLoginAttempt(req, login);
        return res.status(401).json({ error: 'Неверный логин или пароль.' });
      }
      await clearLoginAttempts(req, login);
      await setSessionCookie(res, user);
      await recordSuccessfulUserLogin(user);
      return res.status(200).json({ user });
    }

    if (action === 'logout') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      await clearSession(req, res);
      return res.status(200).json({ ok: true });
    }

    if (action === 'me') {
      if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
      const user = await getCurrentUser(req);
      if (!user) return res.status(401).json({ error: 'Не авторизован.' });
      return res.status(200).json({ user });
    }

    if (action === 'register') {
      if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
      const { login, password } = req.body || {};
      if (typeof login !== 'string' || typeof password !== 'string' || !login.trim() || !password) {
        return res.status(400).json({ error: 'Введите логин и пароль.' });
      }
      const rateLimit = await checkLoginRateLimit(req, login);
      if (!rateLimit.allowed) {
        res.setHeader('Retry-After', String(rateLimit.retryAfterSeconds));
        return res.status(429).json({
          error: `Слишком много попыток регистрации. Повторите через ${Math.ceil(rateLimit.retryAfterSeconds / 60)} мин.`,
        });
      }
      let user;
      try {
        user = await createUser(login, password);
      } catch (err) {
        await recordFailedLoginAttempt(req, login);
        const message = err instanceof Error ? err.message : 'Не удалось создать пользователя.';
        return res.status(400).json({ error: message });
      }
      await clearLoginAttempts(req, login);
      await setSessionCookie(res, user);
      return res.status(201).json({ user });
    }

    return res.status(404).json({ error: 'Unknown auth action', action });
  } catch (error) {
    console.error('Auth error:', error);
    return res.status(500).json({ error: 'Сервис авторизации не настроен или временно недоступен.' });
  }
}
