-- 手工执行。CREATE INDEX CONCURRENTLY 不能放在事务块中。
-- MOE 题库按 service_key 过滤运行记录；缺少索引会全表扫描 unified_evaluation_runs，
-- 目录加载随运行总量增长而变慢（本地实测 7629 行时单次查询 12–38 秒）。
CREATE INDEX CONCURRENTLY IF NOT EXISTS unified_evaluation_runs_service_key_idx
  ON public.unified_evaluation_runs (service_key, started_at DESC);
