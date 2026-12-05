function env(name: string): string {
  return (process.env[name] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
}

const SUPABASE_URL = env("UNSEEN_SUPABASE_URL");
const SUPABASE_KEY = env("UNSEEN_SUPABASE_KEY");
const REST_URL = `${SUPABASE_URL}/rest/v1`;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.warn(
    "[unseen.africa] UNSEEN_SUPABASE_URL / UNSEEN_SUPABASE_KEY are not set — unseen.africa endpoints will fail"
  );
}

const HEADERS: Record<string, string> = {
  apikey: SUPABASE_KEY,
  Authorization: `Bearer ${SUPABASE_KEY}`,
  Accept: "application/json",
  Prefer: "count=exact",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
};

interface Account {
  email: string;
  password: string;
  emailVar: string;
  passwordVar: string;
}

interface Session {
  token: string;
  expiresAt: number;
  rejectedUntil: number;
  pending?: Promise<string>;
}

interface TokenResult {
  token: string;
  accountIndex: number;
}

const MAX_ACCOUNTS = Math.max(1, Math.floor(Number(env("UNSEEN_MAX_ACCOUNTS")) || 500));
const ACCOUNT_COOLDOWN_MS = 10 * 60_000;
const PLAYBACK_API = "https://unseen.africa/api/playback-url";

function readAccounts(): Account[] {
  const pairs: [string, string][] = [["UNSEEN_EMAIL", "UNSEEN_PASSWORD"]];
  for (let i = 2; i <= MAX_ACCOUNTS; i++) pairs.push([`UNSEEN_EMAIL_${i}`, `UNSEEN_PASSWORD_${i}`]);
  const list: Account[] = [];
  for (const [emailVar, passwordVar] of pairs) {
    const email = env(emailVar);
    const password = env(passwordVar);
    if (email || password) list.push({ email, password, emailVar, passwordVar });
  }
  return list;
}

const accounts = readAccounts();
const sessions: Session[] = accounts.map(() => ({ token: "", expiresAt: 0, rejectedUntil: 0 }));
let nextAccount = 0;
let lastRejection = "";
const playbackCache = new Map<string, string>();
const playbackPending = new Map<string, Promise<string>>();

/** The catalogue's video_link values are stale; the site resolves them with a signed-in call to its playback API. */
export function playbackCredentialsMissing(): string[] {
  if (accounts.some((a) => a.email && a.password)) return [];
  if (!accounts.length) return ["UNSEEN_EMAIL", "UNSEEN_PASSWORD"];
  const missing = new Set<string>();
  for (const a of accounts) {
    if (!a.email) missing.add(a.emailVar);
    if (!a.password) missing.add(a.passwordVar);
  }
  return [...missing];
}

function errorOf(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function rejectAccount(index: number, reason: string): void {
  const s = sessions[index];
  s.token = "";
  s.expiresAt = 0;
  s.rejectedUntil = Date.now() + ACCOUNT_COOLDOWN_MS;
  lastRejection = reason;
}

export function isPlaybackAuthFailure(status: number, message: string): boolean {
  return status === 401 || (status === 403 && /session|token|unauthor|sign.?in/i.test(message));
}

export function isPlaybackSubscriptionFailure(status: number, message: string): boolean {
  return status === 403 && /subscription/i.test(message);
}

function usableAccounts(exclude: Set<number>): number[] {
  const now = Date.now();
  const order: number[] = [];
  for (let n = 0; n < accounts.length; n++) {
    const i = (nextAccount + n) % accounts.length;
    const a = accounts[i];
    const s = sessions[i];
    if (!a.email || !a.password || exclude.has(i) || s.rejectedUntil > now) continue;
    order.push(i);
  }
  return order;
}

async function signIn(index: number, fetchImpl: typeof fetch): Promise<string> {
  const a = accounts[index];
  const res = await fetchImpl(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY },
    body: JSON.stringify({ email: a.email, password: a.password }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; msg?: string };
  if (!res.ok || !json.access_token) {
    throw new Error(`UnseenTV sign-in failed (${res.status}): ${json.msg ?? "invalid credentials"} — check ${a.emailVar} (${a.email || "(not set)"}) / ${a.passwordVar}`);
  }
  const s = sessions[index];
  s.token = json.access_token;
  s.expiresAt = Date.now() + Math.max(60, (Number(json.expires_in) || 3600) - 60) * 1000;
  s.rejectedUntil = 0;
  return s.token;
}

async function accessToken(fetchImpl: typeof fetch = fetch, exclude: Set<number> = new Set()): Promise<TokenResult> {
  const order = usableAccounts(exclude);
  if (!order.length) {
    const missing = playbackCredentialsMissing();
    if (missing.length) throw new Error(`${missing.join(" / ")} are not set — cannot resolve unseen.africa video links`);
    const reason = lastRejection ? ` (last failure: ${lastRejection})` : "";
    throw new Error(`All unseen.africa accounts are temporarily unavailable — check UNSEEN_EMAIL* / UNSEEN_PASSWORD*${reason}`);
  }

  for (const i of order) {
    const s = sessions[i];
    if (s.token && Date.now() < s.expiresAt) {
      nextAccount = (i + 1) % accounts.length;
      return { token: s.token, accountIndex: i };
    }
  }

  let lastError: Error | null = null;
  for (const i of order) {
    const s = sessions[i];
    if (s.pending) {
      try {
        const token = await s.pending;
        nextAccount = (i + 1) % accounts.length;
        return { token, accountIndex: i };
      } catch (err) {
        lastError = errorOf(err);
        continue;
      }
    }
    s.pending = signIn(i, fetchImpl)
      .then((token) => {
        nextAccount = (i + 1) % accounts.length;
        return token;
      })
      .catch((err) => {
        rejectAccount(i, errorOf(err).message);
        throw err;
      })
      .finally(() => {
        s.pending = undefined;
      });
    try {
      const token = await s.pending;
      return { token, accountIndex: i };
    } catch (err) {
      lastError = errorOf(err);
    }
  }
  throw lastError ?? new Error("Could not sign in to any unseen.africa account");
}

/** Turns a stale catalogue video_link into the current playable address from unseen.africa. */
export async function resolvePlaybackUrl(url: string | null | undefined, fetchImpl: typeof fetch = fetch): Promise<string> {
  const original = String(url ?? "").trim();
  if (!original) return "";
  const cached = playbackCache.get(original);
  if (cached) return cached;
  const pending = playbackPending.get(original);
  if (pending) return pending;

  const task = (async () => {
    const excluded = new Set<number>();
    let lastError: Error | null = null;
    let subscriptionFailures = 0;
    for (let attempt = 0; attempt < Math.max(1, accounts.length); attempt++) {
      let current: TokenResult;
      try {
        current = await accessToken(fetchImpl, excluded);
      } catch (err) {
        if (lastError) throw lastError;
        throw err;
      }
      const res = await fetchImpl(PLAYBACK_API, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${current.token}` },
        body: JSON.stringify({ url: original }),
        signal: AbortSignal.timeout(60_000),
      });
      const json = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (res.ok && json.url) {
        playbackCache.set(original, json.url);
        return json.url;
      }
      const message = json.error ?? "";
      lastError = new Error(`UnseenTV playback resolver failed (${res.status}): ${message || "no playable URL returned"}`);
      if (isPlaybackAuthFailure(res.status, message)) {
        rejectAccount(current.accountIndex, lastError.message);
        excluded.add(current.accountIndex);
        continue;
      }
      if (isPlaybackSubscriptionFailure(res.status, message)) {
        subscriptionFailures++;
        excluded.add(current.accountIndex);
        continue;
      }
      throw lastError;
    }
    if (subscriptionFailures && lastError) {
      const noun = accounts.length === 1 ? "account" : "accounts";
      throw new Error(`${subscriptionFailures} ${noun} have subscription issues`);
    }
