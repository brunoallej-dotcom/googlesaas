import { createSessionToken, OPERATOR_SESSION_VERSION } from '../../src/lib/auth/session';

export const OPERATOR_USER_ID = '0a000000-0000-4000-8000-000000000001';

/** Cookie de operador como o login emite. Estar ou não na lista é o que cada teste decide. */
export const operatorToken = (email: string, secret: string, now?: number, ttlMs?: number): Promise<string> =>
  createSessionToken({ userId: OPERATOR_USER_ID, email, kind: 'A', sessionVersion: OPERATOR_SESSION_VERSION }, secret, now, ttlMs);
