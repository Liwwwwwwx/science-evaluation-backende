-- 开放式测试题库：独立存放题面、评审细则和固定题批次，不复用旧题库的评分规则字段。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Open tests require the evaluation database';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.evaluation_open_test_sets (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.evaluation_open_test_questions (
  id uuid PRIMARY KEY,
  set_id uuid NOT NULL REFERENCES public.evaluation_open_test_sets(id) ON DELETE CASCADE,
  ordinal text NOT NULL DEFAULT '',
  scenario text NOT NULL DEFAULT '',
  prompt text NOT NULL,
  acceptance text NOT NULL DEFAULT '',
  evidence text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (set_id, ordinal)
);
CREATE INDEX IF NOT EXISTS evaluation_open_test_questions_set_idx
  ON public.evaluation_open_test_questions(set_id, position);

CREATE TABLE IF NOT EXISTS public.evaluation_open_test_batches (
  id uuid PRIMARY KEY,
  set_id uuid NOT NULL REFERENCES public.evaluation_open_test_sets(id),
  service_key text NOT NULL,
  concurrency integer NOT NULL DEFAULT 2,
  state text NOT NULL DEFAULT 'dispatching',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  error text,
  created_by text,
  request_key text,
  request_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (created_by, request_key)
);
CREATE INDEX IF NOT EXISTS evaluation_open_test_batches_set_idx
  ON public.evaluation_open_test_batches(set_id, created_at DESC);
COMMIT;
