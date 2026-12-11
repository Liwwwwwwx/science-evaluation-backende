-- 统一题库：题目只有一张表，测试集是题目的分组；开放测试题并入题库。
-- 旧的 evaluation_open_test_* 表保留只读，供历史批次和回滚核对，不在此迁移中删除。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Unified questions require the evaluation database';
  END IF;
END $$;

ALTER TABLE public.eval_questions ADD COLUMN IF NOT EXISTS scoring_standard jsonb;
ALTER TABLE public.eval_questions ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
ALTER TABLE public.eval_questions ADD COLUMN IF NOT EXISTS position integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS eval_questions_test_set_enabled_idx
  ON public.eval_questions (test_set, enabled);

CREATE TABLE IF NOT EXISTS public.evaluation_test_sets (
  name text PRIMARY KEY,
  description text NOT NULL DEFAULT '',
  service_key text,
  concurrency integer NOT NULL DEFAULT 1 CHECK (concurrency BETWEEN 1 AND 5),
  mode text NOT NULL DEFAULT 'batch' CHECK (mode IN ('single', 'batch')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 先把现有题库里的测试集名称纳入配置表，缺省不改变行为。
INSERT INTO public.evaluation_test_sets (name)
SELECT DISTINCT test_set FROM public.eval_questions WHERE COALESCE(test_set, '') <> ''
ON CONFLICT (name) DO NOTHING;

UPDATE public.evaluation_test_sets
SET description = '材料配方、性能预测与验证', service_key = NULL, concurrency = 5
WHERE name = '材料研发测试案例集';

UPDATE public.evaluation_test_sets
SET description = '后台阶、矩形通道与势流圆柱算例', service_key = 'openfoam', concurrency = 1
WHERE name = 'OpenFOAM 参数算例';

UPDATE public.evaluation_test_sets
SET description = '三维热求解器、铜柱回流与热压键合', service_key = 'physics-moe', concurrency = 5
WHERE name = 'MOE 专项';

-- 开放测试集单独写入配置表；题目随后并入同一张题目表。
DO $$ BEGIN
  IF to_regclass('public.evaluation_open_test_sets') IS NOT NULL THEN
    INSERT INTO public.evaluation_test_sets (name, description, service_key, concurrency, mode)
    SELECT name, description, 'advanced_research', 2, 'batch'
    FROM public.evaluation_open_test_sets
    ON CONFLICT (name) DO NOTHING;
  END IF;
END $$;

DO $$ BEGIN
  IF to_regclass('public.evaluation_open_test_questions') IS NOT NULL
     AND to_regclass('public.evaluation_open_test_sets') IS NOT NULL THEN
    ALTER TABLE public.evaluation_open_test_questions
      ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;
    INSERT INTO public.eval_questions (
      id, layer, service_key, source_type, question, fingerprint, criteria,
      criteria_version, dataset_version, status, retired_reason, created_at,
      domain_key, test_set, applicable_services, scoring_standard, enabled, position
    )
    SELECT
      q.id::text, 'base', 'advanced_research', 'open-test', q.prompt, NULL, NULL,
      NULL, 'open-v1', 'active', NULL, q.created_at,
      NULL, s.name, ARRAY['advanced_research']::text[],
      jsonb_build_object(
        'acceptance', q.acceptance,
        'evidence', q.evidence,
        'scenario', q.scenario,
        'ordinal', q.ordinal,
        'setId', q.set_id::text,
        'legacyOpenTestId', q.id::text,
        'position', q.position
      ),
      q.enabled, q.position
    FROM public.evaluation_open_test_questions q
    JOIN public.evaluation_open_test_sets s ON s.id = q.set_id
    ON CONFLICT (id, dataset_version) DO NOTHING;
  END IF;
END $$;
COMMIT;
