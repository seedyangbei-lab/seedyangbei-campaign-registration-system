import { randomUUID } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

// LINE 官方帳號「央北跨世代共居」Messaging API 共用工具（伺服器端專用）：
// 上課前一天提醒（/api/cron/course-reminders）與後台課程異動通知（/api/admin/line-notify）共用。

const LINE_API = 'https://api.line.me/v2/bot'
export const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/
export const SITE_URL = 'https://yangbei-campaign.vercel.app'

export type ReminderMode = 'off' | 'test' | 'live'
export type LineResult = { ok: true } | { ok: false; error: string }

async function lineFetch(path: string, token: string, init?: RequestInit) {
  return fetch(`${LINE_API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init?.headers },
  })
}

/** 當月剩餘可發則數；方案沒有上限時回 Infinity，查不到時回 null。 */
export async function remainingQuota(token: string): Promise<number | null> {
  try {
    const [q, c] = await Promise.all([
      lineFetch('/message/quota', token),
      lineFetch('/message/quota/consumption', token),
    ])
    if (!q.ok || !c.ok) return null
    const quota = await q.json() as { type: string; value?: number }
    const used = await c.json() as { totalUsage: number }
    if (quota.type !== 'limited' || quota.value == null) return Infinity
    return Math.max(0, quota.value - used.totalUsage)
  } catch {
    return null
  }
}

/** 是否為官方帳號好友（未加好友或已封鎖會回 404）。查不到時當作是，交給 push 決定。 */
export async function isFriend(token: string, userId: string): Promise<boolean> {
  try {
    const res = await lineFetch(`/profile/${userId}`, token)
    return res.status !== 404
  } catch {
    return true
  }
}

export async function pushText(token: string, to: string, text: string): Promise<LineResult> {
  try {
    const res = await lineFetch('/message/push', token, {
      method: 'POST',
      headers: { 'X-Line-Retry-Key': randomUUID() },
      body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
    })
    if (res.ok) return { ok: true }
    return { ok: false, error: `${res.status} ${(await res.text()).slice(0, 300)}` }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 逐批並行處理，避免一個一個等（Vercel 函式最多跑 60 秒），也不會一次打太多請求給 LINE。 */
export async function runPool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map(fn))
  }
}

export function adminLineIds(): string[] {
  return (process.env.LINE_REMINDER_ADMIN_USER_IDS || '').split(',').map(s => s.trim()).filter(id => LINE_USER_ID_RE.test(id))
}

// ── 後台可控制的狀態（line_notify_state，只有 service role 讀寫）──

export async function getNotifyState<T>(supabase: SupabaseClient, key: string): Promise<T | null> {
  const { data } = await supabase.from('line_notify_state').select('value').eq('key', key).maybeSingle()
  return (data?.value as T) ?? null
}

export async function setNotifyState(supabase: SupabaseClient, key: string, value: unknown) {
  return supabase.from('line_notify_state').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' })
}

function normalizeMode(v: unknown): ReminderMode | null {
  return v === 'off' || v === 'test' || v === 'live' ? v : null
}

/**
 * 提醒模式：後台設定（line_notify_state.reminder_mode）優先，沒設定才看環境變數 LINE_REMINDER_MODE，都沒有＝off。
 * 回傳 source 讓後台知道目前生效的設定是從哪裡來的。
 */
export async function getReminderMode(supabase: SupabaseClient): Promise<{ mode: ReminderMode; source: 'admin' | 'env' | 'default' }> {
  const saved = normalizeMode((await getNotifyState<{ mode?: string }>(supabase, 'reminder_mode'))?.mode)
  if (saved) return { mode: saved, source: 'admin' }
  const env = normalizeMode((process.env.LINE_REMINDER_MODE || '').trim().toLowerCase())
  if (env) return { mode: env, source: 'env' }
  return { mode: 'off', source: 'default' }
}
