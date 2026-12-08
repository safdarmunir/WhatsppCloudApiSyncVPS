import type { Response } from 'express';
import { loadEnv } from '../env';

export function setSessionCookie(res: Response, token: string, expiresAt: Date): void {
  const env = loadEnv();
  res.cookie(env.SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response): void {
  const env = loadEnv();
  res.clearCookie(env.SESSION_COOKIE_NAME, { path: '/' });
}
