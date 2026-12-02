-- 手工执行。MOE 训练建议的题目→训练目标映射，优先于环境变量，改完无需重启。
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'science_evaluation' THEN
    RAISE EXCEPTION 'MOE evolution cases require science_evaluation';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.evaluation_moe_evolution_cases (
  question_id text PRIMARY KEY,
  dataset_version text NOT NULL,
  case_id text,
  expert_ref text,
  kind text CHECK (kind IS NULL OR kind IN ('new_physics', 'model_quality')),
  acceptance jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (case_id IS NOT NULL OR expert_ref IS NOT NULL OR kind IS NOT NULL OR acceptance <> '{}'::jsonb)
);

COMMIT;
