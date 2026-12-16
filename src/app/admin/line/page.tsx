'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { getLineNotifyOverview, setLineReminderMode, sendCourseNotice, reviewCourseChangeRequest } from '@/lib/adminApi'
import { formatWhen, type CourseChangeRequest } from '@/lib/courseChangeRequest'

// 後台「LINE 通知」：
// 1. 上課前一天提醒 — 模式開關（關閉／測試／正式）、最近一次排程跑了什麼、近三週每天發送結果
// 2. 講師時間異動申請 — 講師在中台改已有人報名的課程時間，要附已告知學員的截圖送審；
//    這裡核准時一併改課程時間、發 LINE 官方通知（統一由後台發，避免訊息不一致、也控制免費額度）
// 3. 課程臨時異動通知 — 選一堂課、填新時間，從官方帳號推播給該堂課所有報名者

const SITE_URL = 'https://yangbei-campaign.vercel.app'
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

type Mode = 'off' | 'test' | 'live'
type Course = {
  id: string; title: string; date: string; time_start: string | null; time_end: string | null
  location: string | null; is_active: boolean
  lineCount: number; noLine: { name: string | null; phone: string | null }[]
}
type Notice = {
  id: string; course_title: string; message: string; status: string; created_at: string
  total: number; sent: number; failed: number; skipped_not_friend: number; skipped_quota: number; no_line: number
  details: { name: string | null; status: string; error?: string }[]
}
type Overview = {
  reminder: {
    mode: Mode; modeSource: 'admin' | 'env' | 'default'; testIdsCount: number
    lastRun: Record<string, any> | null
    daily: { date: string; counts: Record<string, number> }[]
  }
  tokenConfigured: boolean
  adminIdsCount: number
  quota: number | 'unlimited' | null
  courses: Course[]
  notices: Notice[]
  changeRequests: { pending: CourseChangeRequest[]; reviewed: CourseChangeRequest[] }
}

const MODE_OPTIONS: { value: Mode; label: string; desc: string }[] = [
  { value: 'off', label: '關閉', desc: '不發送任何提醒' },
  { value: 'test', label: '測試', desc: '只發給測試帳號' },
  { value: 'live', label: '正式發送', desc: '發給所有隔天有報名的居民' },
]

const STATUS_TEXT: Record<string, string> = {
  sent: '已送達', failed: '發送失敗', skipped_not_friend: '未加官方帳號好友', skipped_quota: '額度不足', no_line: '沒有 LINE（需人工通知）', sending: '發送中',
}

function hhmm(t: string | null | undefined) {
  return t ? t.slice(0, 5) : ''
}
function md(date: string) {
  const [, m, d] = date.split('-').map(Number)
  return `${m}/${d}（${WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()]}）`
}
function timeRange(s: string | null | undefined, e: string | null | undefined) {
  return [hhmm(s), hhmm(e)].filter(Boolean).join('–')
}
function fmtDateTime(iso: string) {
  return new Date(iso).toLocaleString('zh-TW', { hour12: false, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function buildNoticeMessage(c: Course, date: string, start: string, end: string, note: string) {
  const oldWhen = `${md(c.date)} ${timeRange(c.time_start, c.time_end)}`.trim()
  const newWhen = `${md(date)} ${timeRange(start, end)}`.trim()
  const changed = oldWhen !== newWhen
  const lines = changed
    ? [
        '【課程時間異動通知】',
        `您報名的「${c.title}」上課時間有調整：`,
        '',
        `原本：${oldWhen}`,
        `改為：${newWhen}`,
      ]
    : ['【課程異動通知】', `您報名的「${c.title}」（${oldWhen}）有以下異動：`]
  if (c.location) lines.push(`地點：${c.location}`)
  if (note.trim()) lines.push('', note.trim())
  lines.push('', `若${changed ? '新的時間' : ''}無法出席，請點下方連結取消報名，把名額留給其他鄰居，謝謝！`, `${SITE_URL}/profile?from=line_reminder`)
  return lines.join('\n')
}

function lastRunSentence(r: Record<string, any>): { text: string; tone: 'ok' | 'warn' | 'error' } {
  if (r.error) return { text: `執行失敗：${r.error}`, tone: 'error' }
  if (r.note === 'no courses') return { text: `${md(r.courseDate)} 沒有課程，不需要提醒。`, tone: 'ok' }
  if (r.mode === 'off') return { text: `${md(r.courseDate)} 有 ${r.allRecipients ?? 0} 位居民該收到提醒，但提醒是「關閉」狀態，全部沒有發送。`, tone: 'error' }
  const parts = [`已送達 ${r.sent ?? 0} 人`]
  if (r.skippedNotFriend) parts.push(`${r.skippedNotFriend} 人未加官方帳號好友`)
  if (r.skippedQuota) parts.push(`${r.skippedQuota} 人因額度不足沒發`)
  if (r.failed) parts.push(`${r.failed} 人發送失敗`)
  if (r.alreadyDone) parts.push(`${r.alreadyDone} 人先前已處理`)
  if (r.noLine) parts.push(`${r.noLine} 筆報名沒有 LINE 帳號`)
  let text = `${md(r.courseDate)} 的課程提醒：${parts.join('、')}。`
  if (r.mode === 'test' && r.skippedByTestMode) {
    return { text: `${text} 目前是「測試」模式，另有 ${r.skippedByTestMode} 位居民被略過沒有發送。`, tone: 'error' }
  }
  const bad = (r.skippedNotFriend || 0) + (r.skippedQuota || 0) + (r.failed || 0)
  return { text, tone: bad ? 'warn' : 'ok' }
}

const TONE_CLASS = {
  ok: 'bg-green-50 border-green-200 text-green-800',
  warn: 'bg-amber-50 border-amber-200 text-amber-800',
  error: 'bg-red-50 border-red-200 text-red-700',
}

export default function AdminLinePage() {
  const [data, setData] = useState<Overview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [savingMode, setSavingMode] = useState(false)

  // 異動通知表單
  const [courseId, setCourseId] = useState('')
  const [newDate, setNewDate] = useState('')
  const [newStart, setNewStart] = useState('')
  const [newEnd, setNewEnd] = useState('')
  const [note, setNote] = useState('')
  const [message, setMessage] = useState('')
  const [messageEdited, setMessageEdited] = useState(false)
  const [syncCourse, setSyncCourse] = useState(true)
  const [sending, setSending] = useState<'' | 'test' | 'real'>('')
  const [sendResult, setSendResult] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string; noLine?: Course['noLine'] } | null>(null)
  const [openNotice, setOpenNotice] = useState<string | null>(null)
  // 正在從哪一筆講師申請發通知（發送成功時後端會把申請標成核准）
  const [activeRequest, setActiveRequest] = useState<CourseChangeRequest | null>(null)
  const [reviewing, setReviewing] = useState<string | null>(null)
  const [showReviewed, setShowReviewed] = useState(false)

  const load = useCallback(() => {
    return getLineNotifyOverview()
      .then((body: Overview) => { setData(body); setError('') })
      .catch(e => setError(e?.message || '讀取失敗'))
      .finally(() => setLoading(false))
  }, [])
  useEffect(() => { load() }, [load])

  const course = useMemo(() => data?.courses.find(c => c.id === courseId) ?? null, [data, courseId])

  const pickCourse = (id: string) => {
    setActiveRequest(null)
    setCourseId(id)
    setSendResult(null)
    setNote('')
    setMessageEdited(false)
    const c = data?.courses.find(x => x.id === id)
    setNewDate(c?.date ?? '')
    setNewStart(hhmm(c?.time_start))
    setNewEnd(hhmm(c?.time_end))
  }

  // 沒有手動改過內容時，跟著新時間／補充說明自動產生
  useEffect(() => {
    if (course && !messageEdited) setMessage(buildNoticeMessage(course, newDate || course.date, newStart, newEnd, note))
  }, [course, newDate, newStart, newEnd, note, messageEdited])

  const timeChanged = !!course && (newDate !== course.date || newStart !== hhmm(course.time_start) || newEnd !== hhmm(course.time_end))

  const startFromRequest = (r: CourseChangeRequest) => {
    pickCourse(r.course_id)
    setActiveRequest(r)
    setNewDate(r.new_date)
    setNewStart(hhmm(r.new_time_start))
    setNewEnd(hhmm(r.new_time_end))
    setSyncCourse(true)
    setTimeout(() => document.getElementById('course-notice')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50)
  }

  const review = async (r: CourseChangeRequest, decision: 'approve' | 'reject') => {
    let note: string | undefined
    if (decision === 'reject') {
      const input = prompt('退回原因（講師會在中台看到，可留空）：', '')
      if (input === null) return
      note = input
    } else if (!confirm(`只核准、不發 LINE 通知？\n課程時間會直接改成 ${formatWhen(r.new_date, r.new_time_start, r.new_time_end)}，報名的居民不會收到官方訊息。`)) {
      return
    }
    setReviewing(r.id)
    try {
      await reviewCourseChangeRequest(r.id, decision, note)
      if (activeRequest?.id === r.id) setActiveRequest(null)
      await load()
    } catch (e: any) {
      alert('操作失敗：' + (e?.message || '請稍後再試'))
    } finally {
      setReviewing(null)
    }
  }

  const changeMode = async (mode: Mode) => {
    if (!data || mode === data.reminder.mode) return
    if (mode === 'live' && !confirm('切換成「正式發送」後，每天 18:00 會自動發提醒給隔天有報名、且已加官方帳號好友的居民。確定嗎？')) return
    if (mode !== 'live' && !confirm(`切換成「${MODE_OPTIONS.find(o => o.value === mode)!.label}」後，居民將不會收到上課前一天的提醒。確定嗎？`)) return
    setSavingMode(true)
    try {
      await setLineReminderMode(mode)
      await load()
    } catch (e: any) {
      alert('切換失敗：' + (e?.message || '請稍後再試'))
    } finally {
      setSavingMode(false)
    }
  }

  const send = async (test: boolean) => {
    if (!course || !message.trim()) return
    if (!test) {
      if (newStart && newEnd && newEnd <= newStart) { alert('結束時間要晚於開始時間'); return }
      const willSync = (syncCourse || !!activeRequest) && timeChanged
      const confirmText = [
        `確定要發送異動通知給「${course.title}」的 ${course.lineCount} 位報名者嗎？`,
        willSync ? `\n同時會把課程時間改成 ${md(newDate)} ${timeRange(newStart, newEnd)}。` : '',
        '\n發出後無法收回。',
      ].join('')
      if (!confirm(confirmText)) return
    }
    setSending(test ? 'test' : 'real')
    setSendResult(null)
    try {
      const res = await sendCourseNotice({
        courseId: course.id,
        message,
        test,
        noticeId: test ? undefined : crypto.randomUUID(),
        requestId: !test && activeRequest ? activeRequest.id : undefined,
        updateCourse: !test && (syncCourse || !!activeRequest) && timeChanged
          ? { date: newDate, time_start: `${newStart}:00`, time_end: newEnd ? `${newEnd}:00` : null }
          : undefined,
      })
      if (test) {
        setSendResult({ tone: res.sent ? 'ok' : 'error', text: res.sent ? `測試訊息已傳給 ${res.sent} 位管理員，請到 LINE 確認排版。` : `測試訊息發送失敗：${res.errors?.join('；')}` })
      } else {
        const parts = [`已送達 ${res.sent} 人`]
        if (res.skipped_not_friend) parts.push(`${res.skipped_not_friend} 人未加官方帳號好友`)
        if (res.skipped_quota) parts.push(`${res.skipped_quota} 人因額度不足沒發`)
        if (res.failed) parts.push(`${res.failed} 人發送失敗`)
        const missed = res.skipped_not_friend + res.skipped_quota + res.failed + (res.noLine?.length || 0)
        setSendResult({
          tone: missed ? 'warn' : 'ok',
          text: `${activeRequest ? '講師申請已核准；' : ''}${res.courseUpdated ? '課程時間已更新；' : ''}${parts.join('、')}。${missed ? '沒收到的人請另外以電話或社群通知。' : ''}`,
          noLine: res.noLine,
        })
        setMessageEdited(false)
        setActiveRequest(null)
        await load()
      }
    } catch (e: any) {
      setSendResult({ tone: 'error', text: e?.message || '發送失敗' })
    } finally {
      setSending('')
    }
  }

  if (loading) {
    return <div className="p-4 md:p-8"><div className="bg-white border border-stone-200 rounded-xl p-10 text-center text-stone-400 text-sm">載入中…</div></div>
  }
  if (error || !data) {
    return <div className="p-4 md:p-8"><div className="bg-white border border-red-200 rounded-xl p-6 text-center text-red-600 text-sm">{error || '讀取失敗'}</div></div>
  }

  const { reminder } = data
  const last = reminder.lastRun ? lastRunSentence(reminder.lastRun) : null
  const quotaText = data.quota === 'unlimited' ? '不限' : data.quota == null ? '查不到' : `${data.quota} 則`

  return (
    <div className="p-4 md:p-8 flex flex-col gap-6 max-w-5xl">
      <div>
        <h2 className="text-stone-800 text-2xl font-bold">LINE 通知</h2>
        <p className="text-stone-400 mt-1 text-sm">從官方帳號「央北跨世代共居」發給報名居民的訊息。只有加了官方帳號好友的居民收得到。本月剩餘額度：<span className="text-stone-600 font-medium">{quotaText}</span></p>
      </div>

      {!data.tokenConfigured && (
        <div className="rounded-xl border border-red-200 bg-red-50 text-red-700 text-sm p-4">尚未設定 LINE_MESSAGING_CHANNEL_ACCESS_TOKEN，所有 LINE 訊息都無法發送。</div>
      )}

      {/* ── 上課前一天提醒 ── */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col gap-4">
        <div>
          <h3 className="text-stone-800 font-bold text-lg">上課前一天提醒</h3>
          <p className="text-stone-400 text-sm mt-0.5">每天約 18:00 自動發給隔天有報名的居民（同一人多堂課合併成一則）。</p>
        </div>

        {reminder.mode !== 'live' && (
          <div className="rounded-lg border border-red-200 bg-red-50 text-red-700 text-sm p-3">
            目前是「{MODE_OPTIONS.find(o => o.value === reminder.mode)!.label}」模式，居民<strong>不會</strong>收到提醒
            {reminder.mode === 'test' && `（只發給 ${reminder.testIdsCount} 個測試帳號）`}。要正式發送請切換到「正式發送」。
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-2">
          {MODE_OPTIONS.map(o => {
            const active = reminder.mode === o.value
            return (
              <button key={o.value} onClick={() => changeMode(o.value)} disabled={savingMode}
                className={`flex-1 text-left rounded-lg border px-4 py-3 transition-colors disabled:opacity-60 ${active ? 'border-orange-400 bg-orange-50' : 'border-stone-200 hover:border-orange-200'}`}>
                <p className={`font-medium text-sm ${active ? 'text-orange-600' : 'text-stone-700'}`}>{active ? '● ' : ''}{o.label}</p>
                <p className="text-xs text-stone-400 mt-0.5">{o.desc}</p>
              </button>
            )
          })}
        </div>
        {reminder.modeSource !== 'admin' && (
          <p className="text-xs text-stone-400">目前沿用 Vercel 環境變數 LINE_REMINDER_MODE 的設定；在這裡切換後就以後台為準。</p>
        )}

        <div>
          <p className="text-sm font-medium text-stone-700 mb-1.5">最近一次執行</p>
          {reminder.lastRun && last ? (
            <div className={`rounded-lg border text-sm p-3 ${TONE_CLASS[last.tone]}`}>
              <span className="text-xs opacity-70 mr-2">{fmtDateTime(reminder.lastRun.at)}</span>{last.text}
            </div>
          ) : (
            <p className="text-sm text-stone-400">還沒有執行紀錄（這個功能上線後的下一次排程開始記錄）。</p>
          )}
        </div>

        <div>
          <p className="text-sm font-medium text-stone-700 mb-1.5">近三週發送結果（依上課日）</p>
          {reminder.daily.length === 0 ? (
            <p className="text-sm text-stone-400">近三週沒有任何發送紀錄。</p>
          ) : (
            <div className="overflow-x-auto border border-stone-200 rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-stone-50 text-stone-500 text-xs whitespace-nowrap">
                  <tr>
                    <th className="text-left font-medium px-3 py-2">上課日</th>
                    <th className="text-right font-medium px-3 py-2">已送達</th>
                    <th className="text-right font-medium px-3 py-2">未加好友</th>
                    <th className="text-right font-medium px-3 py-2">額度不足</th>
                    <th className="text-right font-medium px-3 py-2">失敗</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100 tabular-nums">
                  {reminder.daily.map(d => (
                    <tr key={d.date}>
                      <td className="px-3 py-2 text-stone-700 whitespace-nowrap">{md(d.date)}</td>
                      <td className="px-3 py-2 text-right text-green-700 font-medium">{d.counts.sent ?? 0}</td>
                      <td className="px-3 py-2 text-right text-amber-700">{d.counts.skipped_not_friend ?? 0}</td>
                      <td className="px-3 py-2 text-right text-amber-700">{d.counts.skipped_quota ?? 0}</td>
                      <td className="px-3 py-2 text-right text-red-600">{(d.counts.failed ?? 0) + (d.counts.sending ?? 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-stone-400 mt-1.5">「未加好友」的居民收不到任何官方帳號訊息，可在課堂上請他們加入官方帳號好友。</p>
        </div>
      </section>

      {/* ── 講師時間異動申請 ── */}
      <section className={`bg-white border rounded-xl p-5 flex flex-col gap-4 ${data.changeRequests.pending.length ? 'border-orange-300' : 'border-stone-200'}`}>
        <div>
          <h3 className="text-stone-800 font-bold text-lg flex items-center gap-2">
            講師時間異動申請
            {data.changeRequests.pending.length > 0 && (
              <span className="text-xs font-bold bg-orange-500 text-white rounded-full px-2 py-0.5">{data.changeRequests.pending.length} 筆待審</span>
            )}
          </h3>
          <p className="text-stone-400 text-sm mt-0.5">已有人報名的課程，講師在中台改時間要附上已告知學員的截圖送審。核准並發送後，網站上的時間才會更新。</p>
        </div>

        {data.changeRequests.pending.length === 0 ? (
          <p className="text-sm text-stone-400">目前沒有待審的申請。</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {data.changeRequests.pending.map(r => {
              const c = data.courses.find(x => x.id === r.course_id)
              return (
                <li key={r.id} className={`rounded-lg border p-4 flex flex-col gap-3 ${activeRequest?.id === r.id ? 'border-orange-400 bg-orange-50/50' : 'border-stone-200'}`}>
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1">
                    <div>
                      <p className="font-bold text-stone-800">{c?.title || '（課程已刪除）'}</p>
                      <p className="text-xs text-stone-500 mt-0.5">講師：{r.instructor_name || '—'}・送出 {fmtDateTime(r.created_at)}{c ? `・LINE ${c.lineCount} 人${c.noLine.length ? `、無 LINE ${c.noLine.length} 人` : ''}` : ''}</p>
                    </div>
                  </div>
                  <div className="text-sm text-stone-700">
                    <span className="text-stone-500">{formatWhen(r.old_date, r.old_time_start, r.old_time_end)}</span>
                    <span className="mx-2 text-orange-500">→</span>
                    <strong className="text-orange-700">{formatWhen(r.new_date, r.new_time_start, r.new_time_end)}</strong>
                  </div>
                  <p className="text-sm text-stone-600 whitespace-pre-wrap"><span className="text-stone-400">原因：</span>{r.reason}</p>
                  <div>
                    <p className="text-xs text-stone-400 mb-1.5">已告知學員的截圖（點開看大圖）</p>
                    <div className="flex flex-wrap gap-2">
                      {r.proof_urls.map(u => (
                        <a key={u} href={u} target="_blank" rel="noreferrer" className="block w-20 h-20 rounded-lg overflow-hidden border border-stone-200 bg-stone-50">
                          <img src={u} alt="告知截圖" className="w-full h-full object-cover" />
                        </a>
                      ))}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2 justify-end">
                    <button onClick={() => review(r, 'reject')} disabled={reviewing === r.id}
                      className="h-9 px-3 rounded-lg border border-stone-300 text-stone-600 text-sm hover:bg-stone-50 disabled:opacity-50">退回</button>
                    <button onClick={() => review(r, 'approve')} disabled={reviewing === r.id}
                      className="h-9 px-3 rounded-lg border border-stone-300 text-stone-600 text-sm hover:bg-stone-50 disabled:opacity-50">只核准，不發通知</button>
                    <button onClick={() => startFromRequest(r)} disabled={!c}
                      className="h-9 px-4 rounded-lg bg-green-600 hover:bg-green-700 disabled:bg-stone-300 text-white text-sm font-medium">核准並發送 LINE 通知</button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        {data.changeRequests.reviewed.length > 0 && (
          <div>
            <button onClick={() => setShowReviewed(v => !v)} className="text-xs text-stone-500 hover:underline">
              {showReviewed ? '收起' : '查看'}最近審核紀錄（{data.changeRequests.reviewed.length}）
            </button>
            {showReviewed && (
              <ul className="mt-2 divide-y divide-stone-100 text-xs text-stone-600">
                {data.changeRequests.reviewed.map(r => (
                  <li key={r.id} className="py-2 flex flex-wrap gap-x-3 gap-y-1">
                    <span className={r.status === 'approved' ? 'text-green-700 font-medium' : 'text-red-600 font-medium'}>{r.status === 'approved' ? '已核准' : '已退回'}</span>
                    <span>{r.instructor_name || '—'}</span>
                    <span>{formatWhen(r.old_date, r.old_time_start, r.old_time_end)} → {formatWhen(r.new_date, r.new_time_start, r.new_time_end)}</span>
                    {r.admin_note && <span className="text-stone-400">備註：{r.admin_note}</span>}
                    {r.reviewed_at && <span className="text-stone-400">{fmtDateTime(r.reviewed_at)}</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* ── 課程臨時異動通知 ── */}
      <section id="course-notice" className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col gap-4">
        <div>
          <h3 className="text-stone-800 font-bold text-lg">課程臨時異動通知</h3>
          <p className="text-stone-400 text-sm mt-0.5">選擇課程並填寫新的時間，訊息會發給這堂課所有仍有效的報名者（現場報名不含）。不受上面提醒模式影響。</p>
        </div>

        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-medium text-stone-700">課程</span>
          <select value={courseId} onChange={e => pickCourse(e.target.value)}
            className="h-10 px-3 rounded-lg border border-stone-200 bg-white text-sm text-stone-800 focus:outline-none focus:ring-1 focus:ring-orange-300">
            <option value="">請選擇今天以後的課程</option>
            {data.courses.map(c => (
              <option key={c.id} value={c.id}>
                {md(c.date)} {hhmm(c.time_start)}　{c.title}　（LINE {c.lineCount} 人{c.noLine.length ? `、無 LINE ${c.noLine.length} 人` : ''}）{c.is_active ? '' : '［未公開］'}
              </option>
            ))}
          </select>
        </label>

        {course && (
          <>
            {activeRequest && activeRequest.course_id === course.id && (
              <div className="rounded-lg border border-orange-300 bg-orange-50 text-orange-800 text-sm p-3 flex flex-col sm:flex-row sm:items-center gap-2">
                <span className="flex-1">正在處理 <strong>{activeRequest.instructor_name || '講師'}</strong> 的時間異動申請（原因：{activeRequest.reason}）。發送後，申請會標記為核准，課程時間也會一起更新。</span>
                <button onClick={() => setActiveRequest(null)} className="text-xs underline shrink-0">不從申請發送</button>
              </div>
            )}
            <div className="rounded-lg bg-stone-50 border border-stone-200 p-3 text-sm text-stone-600">
              目前：{md(course.date)} {timeRange(course.time_start, course.time_end)}{course.location ? `　地點：${course.location}` : ''}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-stone-700">新日期</span>
                <input type="date" value={newDate} onChange={e => setNewDate(e.target.value)}
                  className="h-10 px-3 rounded-lg border border-stone-200 text-sm focus:outline-none focus:ring-1 focus:ring-orange-300" />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-stone-700">新開始時間</span>
                <input type="time" value={newStart} onChange={e => setNewStart(e.target.value)}
                  className="h-10 px-3 rounded-lg border border-stone-200 text-sm focus:outline-none focus:ring-1 focus:ring-orange-300" />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-stone-700">新結束時間</span>
                <input type="time" value={newEnd} onChange={e => setNewEnd(e.target.value)}
                  className="h-10 px-3 rounded-lg border border-stone-200 text-sm focus:outline-none focus:ring-1 focus:ring-orange-300" />
              </label>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-stone-700">補充說明（選填）</span>
              <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} placeholder="例如：因講師臨時有事，造成不便敬請見諒。"
                className="px-3 py-2 rounded-lg border border-stone-200 text-sm focus:outline-none focus:ring-1 focus:ring-orange-300" />
            </label>

            {timeChanged && !activeRequest && (
              <label className="flex items-start gap-2 text-sm text-stone-700">
                <input type="checkbox" checked={syncCourse} onChange={e => setSyncCourse(e.target.checked)} className="mt-0.5 accent-orange-500" />
                <span>發送時同步把課程時間改成新的時間<span className="block text-xs text-stone-400">建議勾選：網站顯示、前一天提醒才會用新時間。</span></span>
              </label>
            )}

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-stone-700">訊息內容（可直接修改）</span>
                {messageEdited && (
                  <button onClick={() => setMessageEdited(false)} className="text-xs text-orange-600 hover:underline">依上面欄位重新產生</button>
                )}
              </div>
              <textarea value={message} onChange={e => { setMessage(e.target.value); setMessageEdited(true) }} rows={10}
                className="px-3 py-2 rounded-lg border border-stone-200 text-sm leading-relaxed focus:outline-none focus:ring-1 focus:ring-orange-300" />
              <p className="text-xs text-stone-400">每位居民收到時，開頭會自動加上「○○○ 您好：」。</p>
            </div>

            <div className="text-sm text-stone-600">
              將發送給 <strong className="text-stone-800">{course.lineCount}</strong> 位有 LINE 帳號的報名者（每人一則，會用掉 {course.lineCount} 則額度；未加好友的人不會扣額度）。
              {course.noLine.length > 0 && (
                <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-800 p-3">
                  另有 {course.noLine.length} 位沒有 LINE 帳號，需要人工通知：
                  {course.noLine.map((p, i) => <span key={i} className="inline-block mr-3">{p.name || '（未填姓名）'}{p.phone ? ` ${p.phone}` : ''}</span>)}
                </div>
              )}
            </div>

            {sendResult && (
              <div className={`rounded-lg border text-sm p-3 ${TONE_CLASS[sendResult.tone]}`}>
                {sendResult.text}
                {!!sendResult.noLine?.length && (
                  <p className="mt-1">沒有 LINE 的報名者：{sendResult.noLine.map(p => `${p.name || '（未填姓名）'}${p.phone ? ` ${p.phone}` : ''}`).join('、')}</p>
                )}
              </div>
            )}

            <div className="flex flex-col sm:flex-row gap-2 sm:justify-end">
              {data.adminIdsCount > 0 && (
                <button onClick={() => send(true)} disabled={!!sending || !message.trim()}
                  className="h-10 px-4 rounded-lg border border-stone-300 text-stone-700 text-sm font-medium hover:bg-stone-50 disabled:opacity-50">
                  {sending === 'test' ? '傳送中…' : '先傳測試給管理員'}
                </button>
              )}
              <button onClick={() => send(false)} disabled={!!sending || !message.trim() || course.lineCount === 0 || !data.tokenConfigured}
                className="h-10 px-4 rounded-lg bg-green-600 hover:bg-green-700 disabled:bg-stone-300 text-white text-sm font-medium">
                {sending === 'real' ? '發送中…' : `發送給 ${course.lineCount} 位報名者`}
              </button>
            </div>
          </>
        )}
      </section>

      {/* ── 異動通知紀錄 ── */}
      <section className="bg-white border border-stone-200 rounded-xl p-5 flex flex-col gap-3">
        <h3 className="text-stone-800 font-bold text-lg">異動通知紀錄</h3>
        {data.notices.length === 0 ? (
          <p className="text-sm text-stone-400">還沒有發送過異動通知。</p>
        ) : (
          <ul className="divide-y divide-stone-100">
            {data.notices.map(n => (
              <li key={n.id} className="py-3">
                <button onClick={() => setOpenNotice(openNotice === n.id ? null : n.id)} className="w-full text-left flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-3">
                  <span className="text-xs text-stone-400 whitespace-nowrap tabular-nums">{fmtDateTime(n.created_at)}</span>
                  <span className="font-medium text-stone-800 flex-1">{n.course_title}</span>
                  <span className="text-xs text-stone-500 whitespace-nowrap">
                    {n.status === 'sending' ? '發送中／中斷' : `送達 ${n.sent} / ${n.total}`}
                    {n.skipped_not_friend ? `・未加好友 ${n.skipped_not_friend}` : ''}
                    {n.failed ? `・失敗 ${n.failed}` : ''}
                    {n.skipped_quota ? `・額度不足 ${n.skipped_quota}` : ''}
                    {n.no_line ? `・無 LINE ${n.no_line}` : ''}
                  </span>
                </button>
                {openNotice === n.id && (
                  <div className="mt-2 grid gap-3 sm:grid-cols-2">
                    <pre className="whitespace-pre-wrap text-xs text-stone-600 bg-stone-50 rounded-lg p-3 font-sans">{n.message}</pre>
                    <ul className="text-xs text-stone-600 flex flex-col gap-1">
                      {n.details.map((d, i) => (
                        <li key={i} className="flex justify-between gap-2">
                          <span>{d.name || '（未填姓名）'}</span>
                          <span className={d.status === 'sent' ? 'text-green-700' : 'text-amber-700'} title={d.error}>{STATUS_TEXT[d.status] || d.status}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
