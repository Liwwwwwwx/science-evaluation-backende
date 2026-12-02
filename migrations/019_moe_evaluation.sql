BEGIN;
DO $$ BEGIN
  IF current_database() <> 'science_evaluation' THEN
    RAISE EXCEPTION 'MOE evaluation requires science_evaluation';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.evaluation_moe_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  config jsonb NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.evaluation_moe_batches (
  id uuid PRIMARY KEY,
  plan_date date NOT NULL,
  trigger_source text NOT NULL CHECK (trigger_source IN ('manual', 'nightly')),
  actor_user_id text,
  request_key text,
  settings_snapshot jsonb NOT NULL,
  policy_key text NOT NULL,
  service_address text,
  state text NOT NULL CHECK (state IN ('active', 'completed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK ((trigger_source = 'manual') = (actor_user_id IS NOT NULL AND request_key IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS evaluation_moe_one_active ON public.evaluation_moe_batches (state) WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS evaluation_moe_nightly_once ON public.evaluation_moe_batches (plan_date) WHERE trigger_source = 'nightly';
CREATE UNIQUE INDEX IF NOT EXISTS evaluation_moe_manual_request ON public.evaluation_moe_batches (actor_user_id, request_key) WHERE trigger_source = 'manual';
CREATE INDEX IF NOT EXISTS evaluation_moe_batches_created ON public.evaluation_moe_batches (created_at DESC);

CREATE TABLE IF NOT EXISTS public.evaluation_moe_batch_items (
  batch_id uuid NOT NULL REFERENCES public.evaluation_moe_batches(id),
  position integer NOT NULL CHECK (position >= 0),
  question_id text NOT NULL,
  dataset_version text NOT NULL,
  question text NOT NULL,
  standard_id uuid NOT NULL,
  standard jsonb NOT NULL,
  reason text NOT NULL CHECK (reason IN ('new', 'retry')),
  previous_outcome jsonb,
  outcome jsonb,
  PRIMARY KEY (batch_id, position),
  UNIQUE (batch_id, question_id, dataset_version)
);
CREATE INDEX IF NOT EXISTS evaluation_moe_item_question
  ON public.evaluation_moe_batch_items (question_id, dataset_version, standard_id) WHERE outcome IS NOT NULL;
COMMIT;
