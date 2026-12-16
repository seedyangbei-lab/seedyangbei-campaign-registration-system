import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase-server'
import { verifyInstructorToken } from '@/lib/instructor-auth-server'
import { courseScheduleError } from '@/lib/courseFeedback'
import { MAX_PROOFS, REASON_MAX } from '@/lib/courseChangeRequest'

// 講師編輯課程（含海報照片更新，共用這支）：原本前端直接用 anon key 寫 courses 表，
// 任何講師都能改任何一堂課。這裡先查出這堂課現在的 instructor_ids，
// 確認 token 解出來的 instructorId 在裡面才放行，不在就當作別堂課，一律拒絕。
//
// 時間異動審核：已有居民報名（confirmed、非現場報名）的課程，改日期／時間不會直接生效，
// 必須帶 changeRequest { reason, proof_urls }（已在群組／社群告知學員的截圖），
// 這裡會把日期／時間從這次更新拿掉、改寫一筆 course_change_requests 待審申請，
// 其他欄位（標題、說明、照片…）照常更新。後台核准後才改時間並統一發 LINE 官方通知（/api/admin/line-notify）。
// 還沒有人報名的課程，改時間照舊直接生效。
const SCHEDULE_KEYS = ['date', 'time_start', 'time_end'] as const
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const instructorId = verifyInstructorToken(req.headers.get('x-instructor-token'))
  if (!instructorId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const { id } = await params
  const supabase = createServerClient()
  const { data: existing } = await supabase.from('courses').select('*').eq('id', id).maybeSingle()
  if (!existing || !(existing.instructor_ids || []).includes(instructorId)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const payload = await req.json()
  const updatePayload: Record<string, any> = { ...(payload.logChange ? payload.data : payload) }
  delete updatePayload.changeRequest
  delete updatePayload.logChange

  // 有改到日期或時間才檢查（海報照片更新等不動時間的 PATCH 不受影響）；只比到分鐘，避免 14:00 vs 14:00:00 被當成有改
  const norm = (k: string, v: any) => (k === 'date' ? (v || '') : String(v || '').slice(0, 5))
  const timeChanged = SCHEDULE_KEYS.some(k => k in updatePayload && norm(k, updatePayload[k]) !== norm(k, existing[k]))
  let changeRequested = false
  if (timeChanged) {
    const scheduleError = courseScheduleError({ ...existing, ...updatePayload })
    if (scheduleError) return NextResponse.json({ error: scheduleError }, { status: 400 })

    const { count } = await supabase.from('registrations').select('id', { count: 'exact', head: true })
      .eq('course_id', id).eq('status', 'confirmed').or('is_walk_in.is.null,is_walk_in.eq.false')
    if ((count ?? 0) > 0) {
      const cr = payload.changeRequest
      const reason = typeof cr?.reason === 'string' ? cr.reason.trim() : ''
      const proofPrefix = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/images/change-proofs/`
      const proofs: string[] = Array.isArray(cr?.proof_urls)
        ? cr.proof_urls.filter((u: unknown) => typeof u === 'string' && u.startsWith(proofPrefix)).slice(0, MAX_PROOFS)
        : []
      if (!reason) return NextResponse.json({ error: '這堂課已有居民報名，改時間需要填寫異動原因並送審' }, { status: 400 })
      if (reason.length > REASON_MAX) return NextResponse.json({ error: `異動原因請在 ${REASON_MAX} 字以內` }, { status: 400 })
      if (!proofs.length) return NextResponse.json({ error: '請附上已在群組或社群告知學員的截圖' }, { status: 400 })

      const next = { ...existing, ...updatePayload }
      const { data: me } = await supabase.from('instructors').select('name').eq('id', instructorId).maybeSingle()
      // 同一堂課只留一筆待審：舊的待審申請改成 withdrawn
      await supabase.from('course_change_requests').update({ status: 'withdrawn', reviewed_at: new Date().toISOString() })
        .eq('course_id', id).eq('status', 'pending')
      const { error: reqErr } = await supabase.from('course_change_requests').insert({
        course_id: id, instructor_id: instructorId, instructor_name: me?.name ?? null,
        old_date: existing.date, old_time_start: existing.time_start, old_time_end: existing.time_end,
        new_date: next.date, new_time_start: next.time_start, new_time_end: next.time_end || null,
        reason, proof_urls: proofs,
      })
      if (reqErr) return NextResponse.json({ error: `送出時間異動申請失敗：${reqErr.message}` }, { status: 500 })
      for (const k of SCHEDULE_KEYS) delete updatePayload[k]
      changeRequested = true
    }
  }

  // 課程異動紀錄：原本是前端另外呼叫一次 insert，搬進來一起做，順便也堵掉這張表原本一樣沒驗證的寫入路徑
  if (payload.logChange) {
    await supabase.from('course_edit_logs').insert({
      course_id: id,
      instructor_id: instructorId,
      before_data: existing,
      after_data: { ...existing, ...updatePayload },
    })
  }

  if (Object.keys(updatePayload).length) {
    const { error } = await supabase.from('courses').update(updatePayload).eq('id', id)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }
  return NextResponse.json({ ok: true, changeRequested })
}
