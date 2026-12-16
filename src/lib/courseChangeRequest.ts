// 講師課程時間異動申請（course_change_requests）共用型別與小工具，前後端都可用。
// 流程：已有居民報名的課程，講師在中台改日期／時間 → 送出申請（附「已告知學員」截圖）
//      → 後台輔導團隊審核 → 核准時才改課程時間，並統一從官方帳號發 LINE 通知；退回則維持原時間。

export type ChangeRequestStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn'

export type CourseChangeRequest = {
  id: string
  course_id: string
  instructor_id: string | null
  instructor_name: string | null
  old_date: string
  old_time_start: string | null
  old_time_end: string | null
  new_date: string
  new_time_start: string
  new_time_end: string | null
  reason: string
  proof_urls: string[]
  status: ChangeRequestStatus
  admin_note: string | null
  reviewed_at: string | null
  created_at: string
}

export const MAX_PROOFS = 5
export const REASON_MAX = 300

function hm(t: string | null | undefined) {
  return t ? t.slice(0, 5) : ''
}

/** 表單上的日期／時間跟課程目前的是否不同（只比到分鐘） */
export function scheduleChanged(
  original: { date: string | null; time_start: string | null; time_end: string | null },
  next: { date: string | null; time_start: string | null; time_end: string | null },
) {
  return (original.date || '') !== (next.date || '')
    || hm(original.time_start) !== hm(next.time_start)
    || hm(original.time_end) !== hm(next.time_end)
}

export function formatWhen(date: string, start: string | null | undefined, end: string | null | undefined) {
  const [, m, d] = date.split('-').map(Number)
  const wd = ['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T00:00:00Z`).getUTCDay()]
  const t = [hm(start), hm(end)].filter(Boolean).join('–')
  return `${m}/${d}（${wd}）${t ? ` ${t}` : ''}`
}
