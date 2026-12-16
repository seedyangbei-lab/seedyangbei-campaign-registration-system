'use client'

import { useEffect, useState } from 'react'
import { createClient } from '@/lib/supabase'
import { getInstructorCourseRegistrations, withdrawChangeRequest } from '@/lib/instructorCoursesApi'
import { MAX_PROOFS, REASON_MAX, formatWhen, scheduleChanged, type CourseChangeRequest } from '@/lib/courseChangeRequest'

// 講師編輯課程時的「時間異動送審」區塊（桌機彈窗、手機編輯頁共用）。
// 已有居民報名的課程，改日期／時間不會直接生效：要填異動原因、附上已在群組／社群告知學員的截圖，
// 儲存後送到後台由輔導團隊審核，核准後才更新網站上的時間，並由後台統一發 LINE 官方通知。

export type ChangeRequestDraft = { registrants: number | null; reason: string; proofs: string[] }
export const emptyChangeRequestDraft: ChangeRequestDraft = { registrants: null, reason: '', proofs: [] }

type Schedule = { date: string | null; time_start: string | null; time_end: string | null }

/** 這次儲存是否要走送審（還不知道報名人數時保守當作要） */
export function needsChangeRequest(course: Schedule | null, form: Schedule, draft: ChangeRequestDraft) {
  return !!course && scheduleChanged(course, form) && (draft.registrants === null || draft.registrants > 0)
}

/** 送審欄位沒填齊時回傳錯誤訊息 */
export function changeRequestError(draft: ChangeRequestDraft): string | null {
  if (!draft.reason.trim()) return '請填寫時間異動原因'
  if (!draft.proofs.length) return '請上傳已在群組或社群告知學員的截圖'
  return null
}

export default function TimeChangeRequestPanel({
  course, form, draft, setDraft, pending, onWithdrawn,
}: {
  course: Schedule & { id: string }
  form: Schedule
  draft: ChangeRequestDraft
  setDraft: (fn: (d: ChangeRequestDraft) => ChangeRequestDraft) => void
  pending: CourseChangeRequest | null
  onWithdrawn?: () => void
}) {
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const [withdrawing, setWithdrawing] = useState(false)
  const changed = scheduleChanged(course, form)

  // 查這堂課目前有效的預先報名人數（現場報名不算），決定改時間要不要送審
  useEffect(() => {
    let cancelled = false
    getInstructorCourseRegistrations(course.id, ['confirmed'])
      .then((rows: any[]) => { if (!cancelled) setDraft(d => ({ ...d, registrants: rows.filter(r => !r.is_walk_in).length })) })
      .catch(() => { /* 查不到就維持 null（保守當作要送審），伺服器端會再判斷一次 */ })
    return () => { cancelled = true }
  }, [course.id, setDraft])

  const upload = async (files: FileList | null) => {
    if (!files?.length) return
    setUploadError('')
    const room = MAX_PROOFS - draft.proofs.length
    const list = Array.from(files).slice(0, room)
    if (list.some(f => f.size > 10 * 1024 * 1024)) { setUploadError('單張截圖請小於 10MB'); return }
    setUploading(true)
    const supabase = createClient()
    const urls: string[] = []
    for (const f of list) {
      const ext = (f.name.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg'
      const path = `change-proofs/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${ext}`
      const { error } = await supabase.storage.from('images').upload(path, f, { contentType: f.type || 'image/jpeg' })
      if (error) { setUploadError('截圖上傳失敗，請再試一次'); continue }
      urls.push(supabase.storage.from('images').getPublicUrl(path).data.publicUrl)
    }
    setDraft(d => ({ ...d, proofs: [...d.proofs, ...urls].slice(0, MAX_PROOFS) }))
    setUploading(false)
  }

  const withdraw = async () => {
    if (!pending || !confirm('確定要撤回這筆時間異動申請嗎？課程會維持原本的時間。')) return
    setWithdrawing(true)
    try {
      await withdrawChangeRequest(pending.id)
      onWithdrawn?.()
    } catch (e: any) {
      alert('撤回失敗：' + (e?.message || '請稍後再試'))
    } finally {
      setWithdrawing(false)
    }
  }

  const pendingBox = pending && (
    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 flex flex-col gap-1.5">
      <p className="font-bold text-sm">時間異動審核中</p>
      <p>申請改為 {formatWhen(pending.new_date, pending.new_time_start, pending.new_time_end)}，輔導團隊審核通過後才會更新網站並通知學員。</p>
      <div className="flex items-center justify-between gap-2">
        <span className="text-amber-700/70">送出時間：{new Date(pending.created_at).toLocaleString('zh-TW', { hour12: false })}</span>
        <button type="button" onClick={withdraw} disabled={withdrawing} className="shrink-0 underline disabled:opacity-50">
          {withdrawing ? '撤回中…' : '撤回申請'}
        </button>
      </div>
    </div>
  )

  if (!changed) return pendingBox || null

  if (draft.registrants === 0) {
    return (
      <div className="flex flex-col gap-2">
        {pendingBox}
        <p className="rounded-xl bg-stone-50 border border-stone-200 p-3 text-xs text-stone-500">目前還沒有人報名，修改的時間儲存後會直接生效。</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-orange-200 bg-orange-50/60 p-4">
      {pendingBox}
      <div>
        <p className="text-sm font-bold text-orange-700">時間異動需要送審</p>
        <p className="text-xs text-stone-600 mt-1 leading-relaxed">
          這堂課{draft.registrants ? `已有 ${draft.registrants} 位居民` : '已有居民'}報名。儲存後新的時間不會馬上更新到網站，
          會先送到輔導團隊審核，通過後由團隊統一從官方帳號發 LINE 通知給學員。
          {pending && ' 送出後會取代目前審核中的申請。'}
        </p>
        <p className="text-xs text-stone-700 mt-2">
          {formatWhen(course.date || '', course.time_start, course.time_end)} → <strong>{form.date ? formatWhen(form.date, form.time_start, form.time_end) : '（請選日期）'}</strong>
        </p>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs font-medium text-stone-700">異動原因 <span className="text-red-500">*</span></span>
        <textarea value={draft.reason} maxLength={REASON_MAX} rows={2} placeholder="例如：講師臨時有事，改到隔天同一時段"
          onChange={e => { const v = e.target.value; setDraft(d => ({ ...d, reason: v })) }}
          className="px-3 py-2 rounded-lg border border-stone-200 bg-white text-sm focus:outline-none focus:ring-1 focus:ring-orange-300" />
      </label>

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-stone-700">已告知學員的截圖 <span className="text-red-500">*</span></span>
        <span className="text-[11px] text-stone-500">請先在課程群組或社群公告時間異動，再上傳公告畫面的截圖（最多 {MAX_PROOFS} 張）。</span>
        <div className="flex flex-wrap gap-2">
          {draft.proofs.map(url => (
            <div key={url} className="relative w-16 h-16 rounded-lg overflow-hidden border border-stone-200 bg-white">
              <img src={url} alt="告知截圖" className="w-full h-full object-cover" />
              <button type="button" aria-label="移除截圖"
                onClick={() => setDraft(d => ({ ...d, proofs: d.proofs.filter(p => p !== url) }))}
                className="absolute top-0.5 right-0.5 w-5 h-5 rounded-full bg-black/60 text-white text-xs leading-5">×</button>
            </div>
          ))}
          {draft.proofs.length < MAX_PROOFS && (
            <label className={`w-16 h-16 rounded-lg border border-dashed border-orange-300 bg-white flex items-center justify-center text-[11px] text-orange-600 text-center cursor-pointer ${uploading ? 'opacity-50 pointer-events-none' : ''}`}>
              {uploading ? '上傳中…' : '＋上傳'}
              <input type="file" accept="image/*" multiple className="hidden" onChange={e => { upload(e.target.files); e.target.value = '' }} />
            </label>
          )}
        </div>
        {uploadError && <p className="text-xs text-red-500">{uploadError}</p>}
      </div>
    </div>
  )
}
