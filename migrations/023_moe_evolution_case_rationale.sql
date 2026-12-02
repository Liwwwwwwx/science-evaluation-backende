-- 手工执行。训练建议正文可在页面上修改并保存，发送时优先使用保存的正文。
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'science_evaluation' THEN
    RAISE EXCEPTION 'MOE evolution case rationale requires science_evaluation';
  END IF;
END $$;

ALTER TABLE public.evaluation_moe_evolution_cases ADD COLUMN IF NOT EXISTS rationale text;

COMMIT;
