-- 手工审核后在授权的测评数据库执行；不修改首轮记录，不自动导入本机文件。
BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin','science_evaluation') THEN
    RAISE EXCEPTION 'research turns require evaluation database';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.evaluation_research_turns (
  run_id uuid PRIMARY KEY REFERENCES public.unified_evaluation_runs(id),
  turns jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(turns) = 'array'),
  active_turn_id text,
  active_token uuid,
  lease_until timestamptz,
  stop_requested boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((active_turn_id IS NULL AND active_token IS NULL AND lease_until IS NULL)
    OR (active_turn_id IS NOT NULL AND active_token IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS evaluation_research_turns_active
  ON public.evaluation_research_turns(lease_until) WHERE active_token IS NOT NULL;

-- 发起追问和发布检查共用这一行锁，避免检查通过后又派发新追问。
CREATE TABLE IF NOT EXISTS public.evaluation_research_turn_control (
  id integer PRIMARY KEY CHECK (id = 1),
  deployment_until timestamptz
);
INSERT INTO public.evaluation_research_turn_control(id) VALUES (1) ON CONFLICT DO NOTHING;
COMMIT;
