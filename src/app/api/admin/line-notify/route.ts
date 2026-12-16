import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServerClient } from '@/lib/supabase-server'
import { verifyAdminToken } from '@/lib/admin-auth-server'
import { nowInTaipei } from '@/lib/lineReminder'
import {
  LINE_USER_ID_RE, adminLineIds, getNotifyState, getReminderMode, isFriend, pushText, remainingQuota, runPool, setNotifyState,
} from '@/lib/lineMessaging'

// 後台「LINE 通知」頁：
// GET  — 前一天提醒的模式／最近一次執行摘要／近三週發送紀錄、本月剩餘額度、可發異動通知的課程、異動通知紀錄
// POST { action: 'set_mode', mode }                               — 切換提醒模式（off / test / live）
// POST { action: 'reject_request', requestId, note }               — 退回講師的時間異動申請（課程維持原時間）
// POST { action: 'approve_request', requestId }                     — 核准申請但不發通知（例如沒有人有 LINE）：只改課程時間
// POST { action: 'send_notice', noticeId, courseId, message, test?, updateCourse?, requestId? }
//      — 課程臨時異動通知：推播給該堂課所有仍有效的預先報名者（同一人只發一則）。
//        test=true 只發給管理員（LINE_REMINDER_ADMIN_USER_IDS）預覽，不留紀錄、不改課程。
//        updateCourse={ date, time_start, time_end } 會先把課程時間改掉再發，前一天提醒才會用新時間。
//        requestId：從講師時間異動申請進來的，發送時一併把申請標成核准。

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const MAX_MESSAGE = 4000 // LINE 文字訊息上限 5000 字，問候語另外加
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^\d{2}:\d{2}(:\d{2})?$/

function unauthorized() {
  return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
}

type NoticeRecipient = { lineUserId: string; name: string | null }

/** 一堂課仍有效的預先報名者：有 LINE 的依 LINE 帳號合併（同一人報了兩次只發一則），沒有 LINE 的另外列出供人工通知。 */
async function courseRecipients(supabase: SupabaseClient, courseIds: string[]) {
  const { data, error } = await supabase
    .from('registrations')
    .select('course_id, resident_name, resident_line_id, resident_phone, is_walk_in, users(name, line_id, phone)')
    .in('course_id', courseIds)
    .eq('status', 'confirmed')
  if (error) throw error
  const byCourse = new Map<string, { withLine: Map<string, NoticeRecipient>; noLine: { name: string | null; phone: string | null }[] }>()
  for (const id of courseIds) byCourse.set(id, { withLine: new Map(), noLine: [] })
  for (const r of (data ?? []) as any[]) {
    if (r.is_walk_in) continue
    const u = Array.isArray(r.users) ? r.users[0] : r.users
    const lineId = u?.line_id || r.resident_line_id || null
    const name = u?.name || r.resident_name || null
    const bucket = byCourse.get(r.course_id)!
    if (lineId && LINE_USER_ID_RE.test(lineId)) {
      if (!bucket.withLine.has(lineId)) bucket.withLine.set(lineId, { lineUserId: lineId, name })
    } else {
      bucket.noLine.push({ name, phone: u?.phone || r.resident_phone || null })
    }
  }
  return byCourse
}

async function pendingRequest(supabase: SupabaseClient, id: unknown):
  Promise<{ request: any } | { error: string; status: number }> {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return { error: '缺少申請 ID', status: 400 }
  const { data } = await supabase.from('course_change_requests').select('*').eq('id', id).maybeSingle()
  if (!data) return { error: '找不到這筆申請', status: 404 }
  if (data.status !== 'pending') return { error: '這筆申請已經不是待審狀態（可能講師已撤回或已審核）', status: 409 }
  return { request: data }
}

function noticeText(name: string | null, message: string) {
  return `${name ? `${name} 您好` : '您好'}：\n\n${message.trim()}`
}

export async function GET(req: NextRequest) {
  if (!verifyAdminToken(req.headers.get('x-admin-token'))) return unauthorized()
  const supabase = createServerClient()
  // 側邊欄角標用：只回待審的講師時間異動申請數量（不查 LINE 額度，輕量）
  if (req.nextUrl.searchParams.get('pendingCount') === '1') {
    const { count } = await supabase.from('course_change_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending')
    return NextResponse.json({ pending: count ?? 0 })
  }
  const token = process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN
  const today = nowInTaipei().date
  const since = new Date(Date.now() - 21 * 86400000).toISOString().slice(0, 10)

  try {
    const [modeInfo, lastRun, quota, logsRes, coursesRes, noticesRes] = await Promise.all([
      getReminderMode(supabase),
      getNotifyState<Record<string, unknown>>(supabase, 'reminder_last_run'),
      token ? remainingQuota(token) : Promise.resolve(null),
      supabase.from('line_reminder_logs').select('course_date, status').gte('course_date', since).neq('status', 'admin_alert'),
      supabase.from('courses').select('id, title, date, time_start, time_end, location, is_active')
        .gte('date', today).order('date').order('time_start').limit(80),
      supabase.from('line_course_notices').select('*').order('created_at', { ascending: false }).limit(30),
    ])
    // 講師時間異動申請：待審全部列出，已審核的列最近 20 筆
    const [pendingReqRes, reviewedReqRes] = await Promise.all([
      supabase.from('course_change_requests').select('*').eq('status', 'pending').order('created_at'),
      supabase.from('course_change_requests').select('*').in('status', ['approved', 'rejected'])
        .order('reviewed_at', { ascending: false }).limit(20),
    ])
    if (coursesRes.error) throw coursesRes.error

    // 近三週每個上課日的發送結果
    const daily = new Map<string, Record<string, number>>()
    for (const l of logsRes.data ?? []) {
      const d = daily.get(l.course_date) ?? {}
      d[l.status] = (d[l.status] ?? 0) + 1
      daily.set(l.course_date, d)
    }

    const courses = coursesRes.data ?? []
    // 待審申請的課程如果不在「今天以後」的清單裡（例如原日期已過），也補進來，才能從申請直接發通知
    const missing = Array.from(new Set((pendingReqRes.data ?? []).map(r => r.course_id))).filter(id => !courses.some(c => c.id === id))
    if (missing.length) {
      const { data: extra } = await supabase.from('courses').select('id, title, date, time_start, time_end, location, is_active').in('id', missing)
      courses.push(...(extra ?? []))
    }
    const recips = courses.length ? await courseRecipients(supabase, courses.map(c => c.id)) : new Map()
    return NextResponse.json({
      reminder: {
        mode: modeInfo.mode,
        modeSource: modeInfo.source,
        testIdsCount: (process.env.LINE_REMINDER_TEST_USER_IDS || '').split(',').filter(s => s.trim()).length,
        lastRun,
        daily: Array.from(daily.entries()).sort((a, b) => b[0].localeCompare(a[0])).map(([date, counts]) => ({ date, counts })),
      },
      tokenConfigured: !!token,
      adminIdsCount: adminLineIds().length,
      quota: quota === Infinity ? 'unlimited' : quota,
      courses: courses.map(c => {
        const b = recips.get(c.id)
        return {
          ...c,
          lineCount: b ? b.withLine.size : 0,
          noLine: b ? b.noLine : [],
        }
      }),
      notices: noticesRes.data ?? [],
      changeRequests: { pending: pendingReqRes.data ?? [], reviewed: reviewedReqRes.data ?? [] },
    })
  } catch (e: any) {
    const msg = e?.message || '讀取失敗'
    return NextResponse.json({ error: /line_course_notices|line_notify_state/.test(msg) ? `${msg}（sql/2026-12-16_line_notify.sql 可能還沒執行）` : msg }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  if (!verifyAdminToken(req.headers.get('x-admin-token'))) return unauthorized()
  const supabase = createServerClient()
  const body = await req.json().catch(() => ({}))

  if (body.action === 'set_mode') {
    if (!['off', 'test', 'live'].includes(body.mode)) return NextResponse.json({ error: '模式不正確' }, { status: 400 })
    const { error } = await setNotifyState(supabase, 'reminder_mode', { mode: body.mode })
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
    return NextResponse.json({ ok: true, mode: body.mode })
  }

  if (body.action === 'reject_request' || body.action === 'approve_request') {
    const req0 = await pendingRequest(supabase, body.requestId)
    if ('error' in req0) return NextResponse.json({ error: req0.error }, { status: req0.status })
    const r = req0.request
    if (body.action === 'approve_request') {
      const { error } = await supabase.from('courses')
        .update({ date: r.new_date, time_start: r.new_time_start, time_end: r.new_time_end }).eq('id', r.course_id)
      if (error) return NextResponse.json({ error: `課程時間更新失敗：${error.message}` }, { status: 500 })
    }
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''
    const { data: done } = await supabase.from('course_change_requests')
      .update({ status: body.action === 'approve_request' ? 'approved' : 'rejected', admin_note: note || null, reviewed_at: new Date().toISOString() })
      .eq('id', r.id).eq('status', 'pending').select('id')
    if (!done?.length) return NextResponse.json({ error: '這筆申請已經不是待審狀態（可能講師已撤回）' }, { status: 409 })
    return NextResponse.json({ ok: true })
  }

  if (body.action !== 'send_notice') return NextResponse.json({ error: '未知的操作' }, { status: 400 })

  const token = process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN
  if (!token) return NextResponse.json({ error: '尚未設定 LINE_MESSAGING_CHANNEL_ACCESS_TOKEN' }, { status: 500 })
  const message = typeof body.message === 'string' ? body.message.trim() : ''
  if (!message) return NextResponse.json({ error: '請輸入通知內容' }, { status: 400 })
  if (message.length > MAX_MESSAGE) return NextResponse.json({ error: `通知內容請在 ${MAX_MESSAGE} 字以內` }, { status: 400 })

  const { data: course } = await supabase.from('courses').select('id, title, date, time_start, time_end').eq('id', body.courseId).maybeSingle()
  if (!course) return NextResponse.json({ error: '找不到這堂課程' }, { status: 404 })

  // 測試：只發給管理員自己看看排版
  if (body.test) {
    const ids = adminLineIds()
    if (!ids.length) return NextResponse.json({ error: '尚未設定 LINE_REMINDER_ADMIN_USER_IDS，無法發送測試訊息' }, { status: 400 })
    let sent = 0
    const errors: string[] = []
    for (const id of ids) {
      const r = await pushText(token, id, `【測試預覽，學員不會收到】\n\n${noticeText('（學員姓名）', message)}`)
      if (r.ok) sent++
      else errors.push(r.error)
    }
    return NextResponse.json({ ok: sent > 0, test: true, sent, errors })
  }

  // 從講師申請進來的：申請必須還是待審、而且是同一堂課（講師可能剛好撤回了）
  let requestId: string | null = null
  if (body.requestId) {
    const req0 = await pendingRequest(supabase, body.requestId)
    if ('error' in req0) return NextResponse.json({ error: req0.error }, { status: req0.status })
    if (req0.request.course_id !== course.id) return NextResponse.json({ error: '申請和選擇的課程不一致' }, { status: 400 })
    requestId = req0.request.id
  }

  const noticeId = typeof body.noticeId === 'string' && /^[0-9a-f-]{36}$/i.test(body.noticeId) ? body.noticeId : null
  if (!noticeId) return NextResponse.json({ error: '缺少通知 ID' }, { status: 400 })

  // 同步修改課程時間（選填）：先改再發，改失敗就不發
  const uc = body.updateCourse
  if (uc) {
    if (!DATE_RE.test(uc.date) || !TIME_RE.test(uc.time_start) || (uc.time_end && !TIME_RE.test(uc.time_end))) {
      return NextResponse.json({ error: '新的日期／時間格式不正確' }, { status: 400 })
    }
    const { error } = await supabase.from('courses')
      .update({ date: uc.date, time_start: uc.time_start, time_end: uc.time_end || null })
      .eq('id', course.id)
    if (error) return NextResponse.json({ error: `課程時間更新失敗，通知沒有發出：${error.message}` }, { status: 500 })
  }

  const recips = (await courseRecipients(supabase, [course.id])).get(course.id)!
  const list = Array.from(recips.withLine.values())

  // 佔位：同一個 noticeId 只能發一次（按兩下、網路重送都不會重複發）
  const { error: insErr } = await supabase.from('line_course_notices').insert({
    id: noticeId, course_id: course.id, course_title: course.title, message,
    total: list.length, no_line: recips.noLine.length,
  })
  if (insErr) {
    if (insErr.code === '23505') return NextResponse.json({ error: '這則通知已經發送過了' }, { status: 409 })
    return NextResponse.json({ error: insErr.message }, { status: 500 })
  }
  if (requestId) {
    await supabase.from('course_change_requests')
      .update({ status: 'approved', notice_id: noticeId, reviewed_at: new Date().toISOString() })
      .eq('id', requestId).eq('status', 'pending')
  }

  // 異動通知比較重要，可以用掉提醒保留的額度
  const quota = await remainingQuota(token)
  let budget = quota === null ? Infinity : quota
  const counts = { sent: 0, failed: 0, skipped_not_friend: 0, skipped_quota: 0 }
  const details: { name: string | null; status: string; error?: string }[] = []

  await runPool(list, 5, async rec => {
    if (!(await isFriend(token, rec.lineUserId))) {
      counts.skipped_not_friend++
      details.push({ name: rec.name, status: 'skipped_not_friend' })
      return
    }
    if (budget <= 0) {
      counts.skipped_quota++
      details.push({ name: rec.name, status: 'skipped_quota' })
      return
    }
    budget--
    const r = await pushText(token, rec.lineUserId, noticeText(rec.name, message))
    if (r.ok) {
      counts.sent++
      details.push({ name: rec.name, status: 'sent' })
    } else {
      budget++
      counts.failed++
      details.push({ name: rec.name, status: 'failed', error: r.error })
    }
  })
  for (const p of recips.noLine) details.push({ name: p.name, status: 'no_line' })

  await supabase.from('line_course_notices').update({ ...counts, details, status: 'done' }).eq('id', noticeId)
  return NextResponse.json({ ok: true, total: list.length, ...counts, noLine: recips.noLine, courseUpdated: !!uc })
}
