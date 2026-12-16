import { NextRequest, NextResponse } from 'next/server'
import { createServerClient } from '@/lib/supabase-server'
import { verifyInstructorToken } from '@/lib/instructor-auth-server'

// 講師中台：自己課程的時間異動申請狀態（每堂課只回最新一筆），以及撤回待審申請。
// 申請本身是在編輯課程儲存時由 /api/instructor/courses/[id] 建立。

export const dynamic = 'force-dynamic'

async function myCourseIds(instructorId: string) {
  const supabase = createServerClient()
  const { data } = await supabase.from('courses').select('id').contains('instructor_ids', [instructorId])
  return (data ?? []).map(c => c.id as string)
}

export async function GET(req: NextRequest) {
  const instructorId = verifyInstructorToken(req.headers.get('x-instructor-token'))
  if (!instructorId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const ids = await myCourseIds(instructorId)
  if (!ids.length) return NextResponse.json({ requests: {} })
  const supabase = createServerClient()
  const { data, error } = await supabase.from('course_change_requests').select('*')
    .in('course_id', ids).neq('status', 'withdrawn').order('created_at', { ascending: false }).limit(500)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  const latest: Record<string, unknown> = {}
  for (const r of data ?? []) if (!latest[r.course_id]) latest[r.course_id] = r
  return NextResponse.json({ requests: latest })
}

export async function POST(req: NextRequest) {
  const instructorId = verifyInstructorToken(req.headers.get('x-instructor-token'))
  if (!instructorId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  const body = await req.json().catch(() => ({}))
  if (body.action !== 'withdraw' || typeof body.id !== 'string') return NextResponse.json({ error: '未知的操作' }, { status: 400 })
  const supabase = createServerClient()
  const { data: r } = await supabase.from('course_change_requests').select('course_id, status').eq('id', body.id).maybeSingle()
  if (!r || !(await myCourseIds(instructorId)).includes(r.course_id)) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  if (r.status !== 'pending') return NextResponse.json({ error: '這筆申請已經審核，無法撤回' }, { status: 409 })
  const { error } = await supabase.from('course_change_requests')
    .update({ status: 'withdrawn', reviewed_at: new Date().toISOString() }).eq('id', body.id).eq('status', 'pending')
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}
