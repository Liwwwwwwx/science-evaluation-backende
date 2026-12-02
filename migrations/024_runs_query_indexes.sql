-- 手工执行。CREATE INDEX CONCURRENTLY 不能放在事务块中。
-- 运行表约 7.6k 行、累计 76 万次全表扫描：后台超时/队列轮询、题库评分列、批次详情各缺一个索引。
CREATE INDEX CONCURRENTLY IF NOT EXISTS unified_evaluation_runs_status_updated_idx
  ON public.unified_evaluation_runs (status, updated_at) WHERE status IN ('queued', 'running', 'scoring');
CREATE INDEX CONCURRENTLY IF NOT EXISTS unified_evaluation_runs_question_started_idx
  ON public.unified_evaluation_runs (question_id, dataset_version, started_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS unified_evaluation_runs_batch_started_idx
  ON public.unified_evaluation_runs (batch_id, started_at DESC) WHERE batch_id IS NOT NULL;
