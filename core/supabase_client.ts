import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';

let envLoaded = false;

/**
 * Carrega variáveis de /root/paletscan-etl/.env e usa /root/repo_pwa/.env.local
 * como fallback automático para chaves privilegiadas (SUPABASE_SERVICE_ROLE_KEY / SUPABASE_JWT_SECRET).
 */
export function loadEtlEnv(): void {
  if (envLoaded) return;
  dotenv.config();

  const pwaEnvPath = '/root/repo_pwa/.env.local';
  if (fs.existsSync(pwaEnvPath)) {
    try {
      const parsed = dotenv.parse(fs.readFileSync(pwaEnvPath, 'utf-8'));
      const fallbackKeys = [
        'SUPABASE_SERVICE_ROLE_KEY',
        'SUPABASE_JWT_SECRET',
        'NEXT_PUBLIC_SUPABASE_URL',
        'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      ];
      for (const key of fallbackKeys) {
        if (!process.env[key] && parsed[key]) {
          process.env[key] = parsed[key];
        }
      }
    } catch {
      // Ignora falha de leitura de fallback externo
    }
  }

  envLoaded = true;
}

function base64UrlEncode(input: string | Buffer): string {
  const b64 = (Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf-8')).toString('base64');
  return b64.replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodeJwtPayload(token: string): Record<string, any> | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const raw = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isPlaceholderValue(val: string | undefined | null): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return (
    trimmed.includes('sua-instancia') ||
    trimmed.includes('seu-service-role-key') ||
    trimmed.includes('placeholder-') ||
    trimmed.startsWith('cole_aqui')
  );
}

/**
 * Detecta se a chave corresponde ao papel público 'anon' (sb_publishable_* ou JWT com role=anon),
 * bloqueado no PostgreSQL após 05_migration_rls_hardening.sql (REVOKE ALL ... FROM anon).
 */
export function isAnonOrPublishableKey(key: string | undefined | null): boolean {
  if (!key) return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('sb_publishable_')) return true;

  const payload = decodeJwtPayload(trimmed);
  if (payload && String(payload.role || '').toLowerCase() === 'anon') {
    return true;
  }
  return false;
}

/**
 * Assina um JWT HS256 administrativo compatível com as políticas RLS de 05_migration_rls_hardening.sql
 * caso SUPABASE_JWT_SECRET esteja disponível como alternativa à SUPABASE_SERVICE_ROLE_KEY.
 */
export function mintEtlAdminJwt(jwtSecret: string, ttlSeconds = 3600): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const sub = '00000000-0000-4000-8000-000000000e71';

  const payload = {
    aud: 'authenticated',
    role: 'authenticated',
    sub,
    id: sub,
    username: 'paletscan_etl_service',
    email: 'etl@paletscan.internal',
    appRole: 'admin',
    isReadonly: false,
    isAdmin: true,
    acessoTodasMarcas: true,
    filialId: '410',
    empresaId: '09.477.652/0178-38',
    iat: now,
    exp: now + ttlSeconds,
    app_metadata: {
      provider: 'paletscan_etl',
      role: 'admin',
      is_readonly: false,
      is_admin: true,
      acesso_todas_marcas: true,
      pode_editar_catalogo: true,
      pode_cadastrar_produto: true,
      pode_cadastrar_palete: true,
      filial_id: '410',
      empresa_id: '09.477.652/0178-38',
    },
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const sig = crypto.createHmac('sha256', jwtSecret.trim()).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export type ResolvedSupabaseAuth =
  | {
      ok: true;
      mode: 'service_role' | 'admin_jwt';
      sourceVar: string;
      url: string;
      apiKey: string;
      bearerToken: string | null;
    }
  | {
      ok: false;
      reason: 'missing_url' | 'anon_blocked_by_rls' | 'missing_key';
      url: string;
      message: string;
    };

export function resolveSupabaseCredentials(
  env: Record<string, string | undefined> = process.env
): ResolvedSupabaseAuth {
  const rawUrl = (env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  if (!rawUrl || isPlaceholderValue(rawUrl)) {
    return {
      ok: false,
      reason: 'missing_url',
      url: '',
      message:
        'SUPABASE_URL não configurada em /root/paletscan-etl/.env.',
    };
  }

  const serviceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (serviceRoleKey && !isPlaceholderValue(serviceRoleKey) && !isAnonOrPublishableKey(serviceRoleKey)) {
    return {
      ok: true,
      mode: 'service_role',
      sourceVar: 'SUPABASE_SERVICE_ROLE_KEY',
      url: rawUrl,
      apiKey: serviceRoleKey,
      bearerToken: null,
    };
  }

  const legacyKey = (env.SUPABASE_KEY || '').trim();
  if (legacyKey && !isPlaceholderValue(legacyKey) && !isAnonOrPublishableKey(legacyKey)) {
    return {
      ok: true,
      mode: 'service_role',
      sourceVar: 'SUPABASE_KEY',
      url: rawUrl,
      apiKey: legacyKey,
      bearerToken: null,
    };
  }

  const jwtSecret = (env.SUPABASE_JWT_SECRET || '').trim();
  const anonApiKey = (env.NEXT_PUBLIC_SUPABASE_ANON_KEY || legacyKey || serviceRoleKey || '').trim();
  if (jwtSecret && !isPlaceholderValue(jwtSecret) && anonApiKey && !isPlaceholderValue(anonApiKey)) {
    return {
      ok: true,
      mode: 'admin_jwt',
      sourceVar: 'SUPABASE_JWT_SECRET',
      url: rawUrl,
      apiKey: anonApiKey,
      bearerToken: mintEtlAdminJwt(jwtSecret),
    };
  }

  const hasAnonKey =
    isAnonOrPublishableKey(serviceRoleKey) ||
    isAnonOrPublishableKey(legacyKey) ||
    isAnonOrPublishableKey(env.NEXT_PUBLIC_SUPABASE_ANON_KEY);

  if (hasAnonKey) {
    return {
      ok: false,
      reason: 'anon_blocked_by_rls',
      url: rawUrl,
      message: [
        'Chave pública (sb_publishable_... / role anon) detectada após ativação do RLS estrito.',
        'A migração 05_migration_rls_hardening.sql revogou acesso anon em todas as tabelas.',
        'Defina SUPABASE_SERVICE_ROLE_KEY=sb_secret_... (ou JWT service_role) em /root/paletscan-etl/.env.',
      ].join(' '),
    };
  }

  return {
    ok: false,
    reason: 'missing_key',
    url: rawUrl,
    message:
      'SUPABASE_SERVICE_ROLE_KEY ausente em /root/paletscan-etl/.env.',
  };
}

/**
 * Wrapper HTTP resiliente para redes móveis (Android/Termux) e Cloudflare/PostgREST:
 * aplica timeout por requisição (25s) e até 3 retentativas automáticas em quedas
 * transitórias de socket ("TypeError: terminated", "fetch failed", 502/503/504/52x).
 */
export function createResilientFetch(maxRetries = 3, timeoutMs = 25000): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    let attempt = 0;
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const mergedInit: RequestInit = {
          ...init,
          signal: init?.signal ?? controller.signal,
        };
        const response = await fetch(input, mergedInit);
        clearTimeout(timer);

        const isTransientGateway =
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504 ||
          (response.status >= 520 && response.status <= 524);

        if (isTransientGateway && attempt < maxRetries) {
          attempt++;
          const delayMs = attempt * 600;
          console.warn(
            `⚠️ [Supabase HTTP ${response.status}] Oscilação transitória; retentativa ${attempt}/${maxRetries} em ${delayMs}ms...`
          );
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }

        return response;
      } catch (err: any) {
        clearTimeout(timer);
        const msg = String(err?.message || err || '');
        const causeMsg = String(err?.cause?.message || err?.cause?.code || '');
        const combined = `${msg} ${causeMsg}`.toLowerCase();
        const isTransientNet =
          combined.includes('terminated') ||
          combined.includes('fetch failed') ||
          combined.includes('abort') ||
          combined.includes('timeout') ||
          combined.includes('econnreset') ||
          combined.includes('etimedout') ||
          combined.includes('eai_again') ||
          combined.includes('und_err') ||
          combined.includes('socket');

        if (isTransientNet && attempt < maxRetries) {
          attempt++;
          const delayMs = attempt * 600;
          console.warn(
            `⚠️ [Supabase Rede] Socket interrompido (${msg || 'timeout'}); retentativa ${attempt}/${maxRetries} em ${delayMs}ms...`
          );
          await new Promise((r) => setTimeout(r, delayMs));
          continue;
        }
        throw err;
      }
    }
  };
}

/**
 * Instancia um SupabaseClient autenticado com privilégio de escrita/leitura pós-RLS
 * (priorizando SUPABASE_SERVICE_ROLE_KEY sobre SUPABASE_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY).
 */
export function getPrivilegedSupabaseClient(contextName = 'PaletScan ETL'): SupabaseClient {
  loadEtlEnv();
  const resolved = resolveSupabaseCredentials(process.env);
  if (!resolved.ok) {
    throw new Error(`[${contextName}] ${resolved.message}`);
  }

  return createClient(resolved.url, resolved.apiKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: createResilientFetch(),
      ...(resolved.bearerToken
        ? {
            headers: {
              Authorization: `Bearer ${resolved.bearerToken}`,
            },
          }
        : {}),
    },
  });
}
