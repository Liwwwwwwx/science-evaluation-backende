-- 移除 MOE 训练发送功能后，删除已无数据的训练映射表；历史提案表保留。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'MOE training mapping cleanup requires the evaluation database';
  END IF;
END $$;
DROP TABLE IF EXISTS public.evaluation_moe_evolution_cases;
COMMIT;
