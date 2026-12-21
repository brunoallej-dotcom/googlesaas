import { createClient } from '@supabase/supabase-js';
import type { AuthEnv } from './guard';

export interface AuthenticatedUser {
  readonly userId: string;
  readonly email: string;
}

/**
 * Confere e-mail e senha no Supabase Auth (sem criar usuários e sem persistir sessão do Supabase). Só confirma a IDENTIDADE: quem decide
 * se ela pode entrar é a lista de operadores ou a conta. Devolve `null` para qualquer falha (credencial errada, serviço fora do ar,
 * configuração ausente): o chamador nunca distingue o motivo ao cliente.
 */
export type CredentialVerifier = (email: string, password: string, env: AuthEnv) => Promise<AuthenticatedUser | null>;

export const verifyWithSupabase: CredentialVerifier = async (email, password, env) => {
  const url = env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey || url.includes('your-project-ref')) return null;
  try {
    const client = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.user?.email) return null;
    // Garante que a conta autenticada é a mesma pedida (e-mail confirmado pelo provedor).
    const confirmed = data.user.email.trim().toLowerCase();
    return confirmed === email.trim().toLowerCase() ? { userId: data.user.id, email: confirmed } : null;
  } catch {
    return null;
  }
};
