import { NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase-server'
import { isAuthorizedCron } from '@/lib/cronAuth'
import {
  buildReminderText,
  groupByRecipient,
  nowInTaipei,
  tomorrowInTaipei,
  type ReminderRegistration,
} from '@/lib/lineReminder'
import {
  LINE_USER_ID_RE, SITE_URL, adminLineIds, getReminderMode, isFriend, pushText, remainingQuota, runPool, setNotifyState,
} from '@/lib/lineMessaging'

// 上課前一天 LINE 提醒。Vercel Cron 每天台灣時間 18:00 左右呼叫（vercel.json：UTC 10:00）。
// - 找出明天的課程、仍有效（confirmed）的預先報名，同一人多堂課合併成一則
// - 用 LINE 官方帳號「央北跨世代共居」的 Messaging API push 給個人，不是群發
// - 每人每天只發一次：先在 line_reminder_logs 佔位（unique line_user_id + course_date），重跑不會重複發
// - 發送前查 LINE 當月剩餘額度，不夠就只發得完的部分，其餘記 skipped_quota（免費方案超量只會發不出去，不會扣款）
// - 每次執行（包含沒課、模式關閉）都把摘要寫進 line_notify_state.reminder_last_run，後台「LINE 通知」頁看得到
// 測試：GET ?dry=1（可加 &date=YYYY-MM-DD）只回傳會發給誰、內容是什麼，不會真的發送。
// 發送模式（後台「LINE 通知」頁設定優先；沒設定才看環境變數 LINE_REMINDER_MODE；都沒有＝off）：
//   off  — 不發送
//   test — 只發給 LINE_REMINDER_TEST_USER_IDS（逗號分隔的 LINE 使用者 ID），其他人一律略過
//   live — 正式發給所有隔天有報名的學員
// ※ 2026-11 試行期間環境變數一直停在測試／關閉，正式學員全部被略過且沒有任何紀錄，
//   所以才改成後台可切換、每次執行都留摘要，避免再發生「以為有發其實沒發」。
// 一次性發送 LINE_REMINDER_ONE_OFF_COURSE_ID（選填）：填課程 ID 時，若那堂課是「今天」且還沒開始，
//   這次執行只發這堂課的「今天」提醒給它的報名者（仍受 test/live 模式限制），不做平常的明天提醒。
//   一過開課時間就自動失效、恢復平常流程，所以不用記得刪掉。
// 需要環境變數：CRON_SECRET、LINE_MESSAGING_CHANNEL_ACCESS_TOKEN；
// 選填：LINE_REMINDER_ADMIN_USER_IDS（逗號分隔的管理員 LINE ID；額度快用完、額度不足時各通知一次，每月最多兩則）
//
// 節省額度／防濫用：
// - 只有帶正確 CRON_SECRET 的請求能觸發（見 lib/cronAuth.ts）；按很多次 Run 也不會重複發（每人每天一筆紀錄）
// - 發送前先查是否為官方帳號好友（查詢不算訊息則數），沒加好友或已封鎖的人不發，記 skipped_not_friend
// - 正式模式略過不公開（is_active=false）的課程；同一人一天最多一則，不論報了幾堂、用了幾個報名
// - 保留 LINE_REMINDER_RESERVE 則（預設 5）不給提醒用，留給管理員通知或臨時公告

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const LOW_QUOTA_THRESHOLD = 30
// 這些狀態下次排程重跑時可以再試（例如當天才加好友、月初額度恢復）
const RETRYABLE = new Set(['skipped_not_friend', 'skipped_quota'])

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const url = new URL(request.url)
  const dryRun = url.searchParams.get('dry') === '1'
  const dateParam = url.searchParams.get('date')
  const supabase = createServerClient()
  const { mode, source: modeSource } = await getReminderMode(supabase)

  // 每次真正執行（非 dry run）都留下摘要，回傳的 JSON 也就是這份摘要
  const finish = async (summary: Record<string, unknown>, status = 200) => {
    const body = { ok: status === 200, mode, modeSource, ...summary }
    if (!dryRun) await setNotifyState(supabase, 'reminder_last_run', { at: new Date().toISOString(), ...body })
    return NextResponse.json(body, { status })
  }

  // 一次性發送：指定的課程是今天、而且還沒開始，才改成只發這堂課
  const oneOffId = (process.env.LINE_REMINDER_ONE_OFF_COURSE_ID || '').trim()
  let oneOff = false
  if (/^[0-9a-f-]{36}$/.test(oneOffId)) {
    const now = nowInTaipei()
    const { data: c } = await supabase.from('courses').select('date, time_start').eq('id', oneOffId).maybeSingle()
    oneOff = !!c && c.date === now.date && (c.time_start ?? '00:00:00') > now.time
  }
  const when: 'today' | 'tomorrow' = oneOff ? 'today' : 'tomorrow'
  // 指定日期只開放給 dry run，避免誤發非隔天的提醒
  const courseDate = oneOff
    ? nowInTaipei().date
    : dryRun && dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : tomorrowInTaipei()

  let courseQuery = supabase
    .from('courses')
    .select('id, title, date, time_start, time_end, location')
    .eq('date', courseDate)
  if (oneOff) courseQuery = courseQuery.eq('id', oneOffId)
  // 正式模式只提醒公開中的課程；測試模式允許不公開的測試課
  if (mode !== 'test') courseQuery = courseQuery.eq('is_active', true)
  const { data: courses, error: courseErr } = await courseQuery
  if (courseErr) return finish({ oneOff, courseDate, error: courseErr.message }, 500)
  if (!courses?.length) return finish({ oneOff, courseDate, courses: 0, recipients: 0, note: 'no courses' })

  const { data: regs, error: regErr } = await supabase
    .from('registrations')
    .select('course_id, resident_name, resident_line_id, is_walk_in, users(name, line_id)')
    .in('course_id', courses.map(c => c.id))
    .eq('status', 'confirmed')
  if (regErr) return finish({ oneOff, courseDate, error: regErr.message }, 500)

  const courseById = new Map(courses.map(c => [c.id, c]))
  const preRegs = (regs ?? []).filter(r => !r.is_walk_in)
  const rows: ReminderRegistration[] = preRegs.map(r => {
    const u = (Array.isArray(r.users) ? r.users[0] : r.users) as { name: string | null; line_id: string | null } | null
    const lineUserId = u?.line_id || r.resident_line_id || null
    return {
      // 格式不對的 ID 一定發不出去，直接略過
      lineUserId: lineUserId && LINE_USER_ID_RE.test(lineUserId) ? lineUserId : null,
      name: u?.name || r.resident_name || null,
      course: courseById.get(r.course_id)!,
    }
  })
  const noLine = rows.filter(r => !r.lineUserId).length
  const testIds = new Set((process.env.LINE_REMINDER_TEST_USER_IDS || '').split(',').map(x => x.trim()).filter(Boolean))
  const allRecipients = groupByRecipient(rows)
  const recipients = mode === 'test' ? allRecipients.filter(r => testIds.has(r.lineUserId)) : allRecipients
  const base = {
    oneOff, courseDate, courses: courses.length, registrations: preRegs.length, noLine,
    allRecipients: allRecipients.length, recipients: recipients.length,
    skippedByTestMode: allRecipients.length - recipients.length,
  }

  if (dryRun) {
    return finish({
      dryRun: true,
      ...base,
      preview: recipients.map(r => ({
        lineUserId: `${r.lineUserId.slice(0, 6)}…`,
        courses: r.courses.map(c => c.title),
        text: buildReminderText(r, SITE_URL, when),
      })),
    })
  }

  if (mode !== 'test' && mode !== 'live') {
    return finish({ ...base, recipients: 0, note: 'reminders disabled (mode is off)' })
  }

  const token = process.env.LINE_MESSAGING_CHANNEL_ACCESS_TOKEN
  if (!token) return finish({ ...base, error: 'LINE_MESSAGING_CHANNEL_ACCESS_TOKEN not set' }, 500)

  // 已發過、發送中、發送失敗的人跳過；沒加好友／額度不足而略過的人，這次可以再試
  const { data: existing } = await supabase
    .from('line_reminder_logs')
    .select('line_user_id, status')
    .eq('course_date', courseDate)
  const existingStatus = new Map((existing ?? []).map(e => [e.line_user_id, e.status as string]))
  const pending = recipients.filter(r => {
    const st = existingStatus.get(r.lineUserId)
    return st === undefined || RETRYABLE.has(st)
  })

  const reserve = Math.max(0, Number(process.env.LINE_REMINDER_RESERVE ?? 5) || 0)
  const quota = await remainingQuota(token)
  let budget = quota === null ? Infinity : quota - reserve
  const result = {
    sent: 0, failed: 0, skippedNotFriend: 0, skippedQuota: 0,
    alreadyDone: recipients.length - pending.length,
  }

  await runPool(pending, 5, async rec => {
    const courseIds = rec.courses.map(c => c.id)
    const prev = existingStatus.get(rec.lineUserId)

    // 先確認是好友（不耗額度），沒加好友的人不浪費一則；額度在這裡先預扣，發送失敗再退回
    let status: 'sending' | 'skipped_not_friend' | 'skipped_quota' = 'sending'
    if (!(await isFriend(token, rec.lineUserId))) status = 'skipped_not_friend'
    else if (budget <= 0) status = 'skipped_quota'
    else budget--

    // 佔位：新的一筆用 insert（unique 擋重複）；重試的一筆只在狀態仍是可重試時才改成 sending
    let claimed = false
    if (prev === undefined) {
      const { error } = await supabase.from('line_reminder_logs').insert({
        course_date: courseDate, line_user_id: rec.lineUserId, course_ids: courseIds, status,
      })
      claimed = !error
    } else {
      const { data } = await supabase.from('line_reminder_logs')
        .update({ status, course_ids: courseIds, error: null })
        .eq('course_date', courseDate).eq('line_user_id', rec.lineUserId).eq('status', prev)
        .select('id')
      claimed = !!data?.length
    }
    if (!claimed) {
      if (status === 'sending') budget++
      result.alreadyDone++
      return
    }
    if (status === 'skipped_not_friend') { result.skippedNotFriend++; return }
    if (status === 'skipped_quota') { result.skippedQuota++; return }

    const r = await pushText(token, rec.lineUserId, buildReminderText(rec, SITE_URL, when))
    await supabase
      .from('line_reminder_logs')
      .update(r.ok ? { status: 'sent' } : { status: 'failed', error: r.error })
      .eq('line_user_id', rec.lineUserId)
      .eq('course_date', courseDate)
    if (r.ok) result.sent++
    else { result.failed++; budget++ }
  })

  // 通知管理員，每月最多兩次（各記一筆在當月 1 號，所以不會重複）：
  //   low — 剩不到 LOW_QUOTA_THRESHOLD 則，提早一週左右示警
  //   out — 額度不足、有人沒收到提醒
  // 這兩則從保留額度支出，不會擠掉學員的提醒
  const remaining = quota === null ? null : quota - result.sent
  const adminIds = adminLineIds()
  const alerts: { kind: string; text: string }[] = []
  if (remaining !== null && remaining !== Infinity) {
    if (result.skippedQuota > 0) {
      alerts.push({ kind: 'out', text: `【報名系統】本月 LINE 訊息額度不足，${courseDate.slice(5).replace('-', '/')} 的課程提醒有 ${result.skippedQuota} 人沒收到。下個月額度恢復後會自動繼續，必要時請人工通知。` })
    } else if (remaining < LOW_QUOTA_THRESHOLD) {
      alerts.push({ kind: 'low', text: `【報名系統】本月 LINE 訊息額度剩約 ${remaining} 則，用完後課程提醒會暫停到下個月。這段期間請避免從官方帳號群發訊息。` })
    }
  }
  let alertBudget = remaining === null ? 0 : remaining
  for (const alert of alerts) {
    for (const id of adminIds) {
      if (alertBudget <= 0) break
      const { error } = await supabase.from('line_reminder_logs').insert({
        course_date: `${courseDate.slice(0, 7)}-01`, line_user_id: `admin-${alert.kind}:${id}`, course_ids: [], status: 'admin_alert',
      })
      if (error) continue // 這個月已經通知過
      const r = await pushText(token, id, alert.text)
      if (r.ok) alertBudget--
    }
  }

  return finish({ ...base, remaining: remaining === Infinity ? 'unlimited' : remaining, reserve, ...result })
}
