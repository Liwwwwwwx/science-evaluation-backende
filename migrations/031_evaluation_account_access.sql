BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() <> 'science_evaluation' THEN
    RAISE EXCEPTION 'Account access requires the independent evaluation database';
  END IF;
END $$;

ALTER TABLE public.auth_users
  ADD COLUMN IF NOT EXISTS evaluation_mode text
    CHECK (evaluation_mode IN ('read_only', 'single', 'multi')),
  ADD COLUMN IF NOT EXISTS evaluation_service_keys text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS evaluation_manual_batch boolean NOT NULL DEFAULT false;

-- 已有账号的 NULL 表示沿用现有权限，新插入的账号默认仅查看。
ALTER TABLE public.auth_users ALTER COLUMN evaluation_mode SET DEFAULT 'read_only';
COMMIT;
