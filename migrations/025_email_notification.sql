-- 手工审核后在授权的测评数据库执行；应用不会自动建表。
BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin','science_evaluation') THEN
    RAISE EXCEPTION 'email notification requires evaluation database';
  END IF;
END $$;

ALTER TABLE public.evaluation_daily_reports
  ADD COLUMN IF NOT EXISTS email_notification_state text CHECK (email_notification_state IN ('sending','sent','failed','unknown')),
  ADD COLUMN IF NOT EXISTS email_notification_hash text;

CREATE TABLE IF NOT EXISTS public.evaluation_email_settings (
  id integer PRIMARY KEY CHECK (id = 1),
  enabled boolean NOT NULL DEFAULT false,
  sender_name text,
  sender_email text,
  recipients jsonb NOT NULL DEFAULT '["xianghuir@foxmail.com"]'::jsonb CHECK (jsonb_typeof(recipients) = 'array'),
  version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.evaluation_email_settings (id) VALUES (1) ON CONFLICT DO NOTHING;

COMMIT;
