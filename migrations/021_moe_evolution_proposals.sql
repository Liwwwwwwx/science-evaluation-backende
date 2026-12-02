-- 手工执行。MOE 训练建议发送到 Physics MoE RSI 后记录提案编号，用于幂等和状态展示。
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'science_evaluation' THEN
    RAISE EXCEPTION 'MOE evolution proposals require science_evaluation';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.evaluation_moe_evolution_proposals (
  event_id text PRIMARY KEY,
  question_id text NOT NULL,
  dataset_version text NOT NULL,
  batch_id text,
  kind text NOT NULL,
  proposal_id text NOT NULL,
  status text NOT NULL DEFAULT 'submitted',
  submitted_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS evaluation_moe_evolution_proposals_question_idx
  ON public.evaluation_moe_evolution_proposals (question_id, dataset_version);

COMMIT;
