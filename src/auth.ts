import crypto from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { AppConfig } from './config.js';

export type RateLimitWindows = Map<string, { count: number; resetAt: number }>;

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function tokenFromRequest(req: Request, appConfig: AppConfig): string {
  const raw = req.get(appConfig.authHeader) || '';
  if (!appConfig.authScheme) return raw.trim();
  const prefix = `${appConfig.authScheme} `;
  return raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : '';
}

export function isAuthorized(req: Request, appConfig: AppConfig): boolean {
  const presented = tokenFromRequest(req, appConfig);
  return Boolean(
    presented &&
      appConfig.tokens.some((candidate) => safeEqual(candidate, presented)),
  );
}

export function authMiddleware(appConfig: AppConfig): RequestHandler {
  const failures = new Map<string, { count: number; blockedUntil: number }>();
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    if (failures.size > 10_000) {
      for (const [address, entry] of failures) {
        if (entry.blockedUntil <= now) failures.delete(address);
      }
      if (failures.size > 10_000) failures.delete(failures.keys().next().value as string);
    }
    const failure = failures.get(key);
    if (failure && failure.blockedUntil > now) {
      const retryAfter = Math.ceil((failure.blockedUntil - now) / 1000);
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({
        error: {
          code: 'auth_cooldown',
          message: `认证失败次数过多，请在 ${retryAfter} 秒后重试`,
        },
      });
      return;
    }
    if (isAuthorized(req, appConfig)) {
      failures.delete(key);
      return next();
    }
    const count = (failure?.count || 0) + 1;
    failures.set(key, {
      count,
      blockedUntil:
        count >= appConfig.authFailureLimit
          ? now + appConfig.authCooldownSeconds * 1000
          : 0,
    });
    res.status(401).json({
      error: { code: 'unauthorized', message: '认证 Token 无效或缺失' },
    });
  };
}

export function rateLimitMiddleware(
  appConfig: AppConfig,
  windows: RateLimitWindows = new Map(),
  requestCost: (req: Request) => number = () => 1,
): RequestHandler {
  return (req, res, next) => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    if (windows.size > 10_000) {
      for (const [address, entry] of windows) {
        if (entry.resetAt <= now) windows.delete(address);
      }
      if (windows.size > 10_000) windows.delete(windows.keys().next().value as string);
    }
    let window = windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + 60_000 };
      windows.set(key, window);
    }
    const cost = Math.max(1, Math.floor(requestCost(req)) || 1);
    window.count += cost;
    res.set({
      'RateLimit-Limit': String(appConfig.apiRateLimit),
      'RateLimit-Remaining': String(Math.max(0, appConfig.apiRateLimit - window.count)),
      'RateLimit-Reset': String(Math.ceil(window.resetAt / 1000)),
    });
    if (window.count > appConfig.apiRateLimit) {
      res.set('Retry-After', String(Math.ceil((window.resetAt - now) / 1000)));
      res.status(429).json({
        error: { code: 'rate_limited', message: '请求过于频繁，请稍后重试' },
      });
      return;
    }
    next();
  };
}
