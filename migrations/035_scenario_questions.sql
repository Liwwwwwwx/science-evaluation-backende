-- 多轮场景题：题面复用统一题库，计划以 JSONB 保存轮次、输入来源和验收标准。
-- 仅新增可空字段，不改变现有单题和历史记录。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Scenario question storage requires the evaluation database';
  END IF;
END $$;

ALTER TABLE public.eval_questions
  ADD COLUMN IF NOT EXISTS scenario_plan jsonb;
COMMIT;
