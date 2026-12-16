-- LINE 官方帳號通知：後台可控制的提醒開關、每次排程執行摘要、課程臨時異動通知紀錄。
-- 只有 service role（後台 API、cron）會讀寫：開 RLS 但不給任何 policy，anon 完全碰不到。
-- （不放 site_settings：那張表 anon 可寫，提醒開關放那裡誰都能改。）
-- 已於 2026-12-16 透過 Supabase MCP 執行完成，此檔案僅作紀錄用途

-- key/value 狀態：
--   reminder_mode      {"mode":"off"|"test"|"live"}   後台設定的提醒模式，優先於環境變數 LINE_REMINDER_MODE
--   reminder_last_run  {...}                           最近一次排程執行的摘要（後台顯示「昨天到底有沒有發」）
CREATE TABLE IF NOT EXISTS public.line_notify_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.line_notify_state ENABLE ROW LEVEL SECURITY;

-- 課程臨時異動通知：後台選一堂課、寫好內容，推播給該堂課所有仍有效的預先報名者。
-- id 由前端產生：同一則通知按兩次「發送」，第二次會撞 primary key，不會重複發。
CREATE TABLE IF NOT EXISTS public.line_course_notices (
  id uuid PRIMARY KEY,
  course_id uuid REFERENCES public.courses(id) ON DELETE SET NULL,
  course_title text NOT NULL,
  message text NOT NULL,
  status text NOT NULL DEFAULT 'sending', -- sending / done
  total int NOT NULL DEFAULT 0,
  sent int NOT NULL DEFAULT 0,
  failed int NOT NULL DEFAULT 0,
  skipped_not_friend int NOT NULL DEFAULT 0,
  skipped_quota int NOT NULL DEFAULT 0,
  no_line int NOT NULL DEFAULT 0,          -- 沒有 LINE 帳號（需要人工通知）的報名人數
  details jsonb NOT NULL DEFAULT '[]',     -- 每位收件人的結果：[{ name, status, error? }]
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_line_course_notices_course ON public.line_course_notices (course_id, created_at DESC);
ALTER TABLE public.line_course_notices ENABLE ROW LEVEL SECURITY;
