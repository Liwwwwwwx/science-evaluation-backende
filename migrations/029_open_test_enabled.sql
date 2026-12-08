-- 开放式测试题是否参与整批测评；单题测评不受该开关限制。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Open tests require the evaluation database';
  END IF;
END $$;
ALTER TABLE public.evaluation_open_test_questions
  ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
COMMIT;
