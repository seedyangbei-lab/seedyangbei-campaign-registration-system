-- 講師課程時間異動申請（中台送出 → 後台輔導團隊審核 → 核准後才改課程時間，並由後台統一發 LINE 官方通知）
-- 已有居民報名的課程，講師在中台改日期／時間不會直接生效，而是寫一筆申請，
-- 申請時必須附上「已在群組／社群告知學員」的截圖（proof_urls）。
-- 只有 service role（講師／後台 API）會讀寫：開 RLS 但不給任何 policy。
-- 已於 2026-12-16 透過 Supabase MCP 執行完成，此檔案僅作紀錄用途
CREATE TABLE IF NOT EXISTS public.course_change_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id uuid NOT NULL REFERENCES public.courses(id) ON DELETE CASCADE,
  instructor_id uuid REFERENCES public.instructors(id) ON DELETE SET NULL,
  instructor_name text,
  old_date date NOT NULL,
  old_time_start time,
  old_time_end time,
  new_date date NOT NULL,
  new_time_start time NOT NULL,
  new_time_end time,
  reason text NOT NULL,
  proof_urls text[] NOT NULL,
  status text NOT NULL DEFAULT 'pending', -- pending / approved / rejected / withdrawn
  admin_note text,
  notice_id uuid,                          -- 核准時一併發出的 line_course_notices.id
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- 同一堂課同時只能有一筆待審申請（新的申請會先把舊的待審申請標成 withdrawn）
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_change_requests_pending ON public.course_change_requests (course_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_course_change_requests_course ON public.course_change_requests (course_id, created_at DESC);
ALTER TABLE public.course_change_requests ENABLE ROW LEVEL SECURITY;
