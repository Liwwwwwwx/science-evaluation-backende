-- 区分单题手动测评与整批自动测评：单题进入侧栏会话，整批不进入。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Open tests require the evaluation database';
  END IF;
END $$;
ALTER TABLE public.evaluation_open_test_batches
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'batch';
COMMIT;
