-- 发布时先用 psql -v ON_ERROR_STOP=1 执行本文件，再启动新版后端，使进程识别新列。
-- 安装触发器后先释放结构锁，再在独立事务中补齐历史摘要。锁等待超时后可重试。
-- 回滚应用时可以保留摘要列和触发器，旧版后端仍按原明细查询。
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$ BEGIN
  IF current_database() NOT IN ('science_admin', 'science_evaluation') THEN
    RAISE EXCEPTION 'Batch summaries require the evaluation database';
  END IF;
END $$;
ALTER TABLE public.unified_evaluation_runs ADD COLUMN IF NOT EXISTS batch_list_entry jsonb;

-- 数组顺序对应 batch-read.service.js 中的 mapSummaryEntry，保留 JSON null 与缺少评委的区别。
CREATE OR REPLACE FUNCTION public.evaluation_batch_list_entry(
  state text, run_doc jsonb, error_text text, truncated boolean, scores_doc jsonb
) RETURNS jsonb LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT jsonb_build_array(
    state, run_doc->>'status', COALESCE(error_text,'') ~* '(超时|timeout)', truncated,
    ds IS NOT NULL, ds->'status', ds->'model', ds #> '{quality,total}', ds #> '{quality,source,truncated}',
    qw IS NOT NULL, qw->'status', qw->'model', qw #> '{quality,total}', qw #> '{quality,source,truncated}'
  )
  FROM (SELECT scores_doc->'deepSeekScore' AS ds, scores_doc->'qwenScore' AS qw OFFSET 0) judges
$$;

CREATE OR REPLACE FUNCTION public.evaluation_set_batch_list_entry()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.batch_list_entry := CASE WHEN NEW.batch_id IS NOT NULL THEN
    public.evaluation_batch_list_entry(NEW.status, NEW.run, NEW.error, NEW.answer_truncated, NEW.scores) END;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS evaluation_batch_list_entry_write ON public.unified_evaluation_runs;
CREATE TRIGGER evaluation_batch_list_entry_write
  BEFORE INSERT OR UPDATE OF batch_id, status, run, error, answer_truncated, scores
  ON public.unified_evaluation_runs FOR EACH ROW
  EXECUTE FUNCTION public.evaluation_set_batch_list_entry();
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '3s';
UPDATE public.unified_evaluation_runs
SET batch_list_entry = public.evaluation_batch_list_entry(status, run, error, answer_truncated, scores)
WHERE batch_id IS NOT NULL AND batch_list_entry IS NULL;
COMMIT;
