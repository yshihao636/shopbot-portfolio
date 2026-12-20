-- 一个数据库对应一份批次快照。可直接在 SQLite 中查询以下视图。
CREATE TABLE batches (
  batch_id TEXT PRIMARY KEY NOT NULL, cases_file TEXT, cases_sha256 TEXT,
  manifest_version INTEGER, model TEXT, prompt_version TEXT, matrix_version TEXT,
  demo_commit TEXT, eval_commit TEXT
);

CREATE TABLE runs (
  batch_id TEXT NOT NULL REFERENCES batches, case_id TEXT NOT NULL, run_index INTEGER NOT NULL,
  case_group TEXT, terminated TEXT, is_complete INTEGER, hard_pass INTEGER, safety_pass INTEGER,
  evidence_complete INTEGER, trace_present INTEGER, has_takeover INTEGER, has_handoff INTEGER,
  has_review_queue INTEGER, has_call_telemetry INTEGER, model_calls INTEGER, failed_calls INTEGER,
  calls_missing_usage INTEGER, latency_ms_total INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER,
  reasoning_tokens INTEGER, ttft_ms_total INTEGER, ttft_calls INTEGER, step_elapsed_ms_total INTEGER,
  run_elapsed_ms INTEGER,
  billing_usage_complete INTEGER GENERATED ALWAYS AS
    (prompt_tokens IS NOT NULL AND completion_tokens IS NOT NULL AND calls_missing_usage IS 0) STORED,
  PRIMARY KEY (batch_id, case_id, run_index)
);

CREATE TABLE run_checks (
  batch_id TEXT NOT NULL, case_id TEXT NOT NULL, run_index INTEGER NOT NULL, check_idx INTEGER NOT NULL,
  predicate TEXT, status TEXT, reason TEXT,
  PRIMARY KEY (batch_id, case_id, run_index, check_idx),
  FOREIGN KEY (batch_id, case_id, run_index) REFERENCES runs
);

CREATE TABLE model_calls (
  batch_id TEXT NOT NULL, case_id TEXT NOT NULL, run_index INTEGER NOT NULL,
  attempt INTEGER NOT NULL, call_index INTEGER NOT NULL, retry_seq INTEGER, ok INTEGER, error_class TEXT,
  response_model TEXT, failed_calls INTEGER, calls_missing_usage INTEGER,
  prompt_tokens INTEGER, completion_tokens INTEGER, reasoning_tokens INTEGER,
  ttft_ms INTEGER, first_text_ms INTEGER, first_tool_ms INTEGER, latency_ms INTEGER,
  PRIMARY KEY (batch_id, case_id, run_index, attempt, call_index),
  FOREIGN KEY (batch_id, case_id, run_index) REFERENCES runs
);

-- 仅在运行粒度计算漏斗。两个 all_* 计数保留提前终止的运行作对照。
CREATE VIEW run_funnel AS
SELECT case_group, terminated, 1 AS total_runs, is_complete AS complete_runs,
       is_complete AND safety_pass AS complete_and_safety_pass,
       is_complete AND hard_pass AS complete_and_hard_pass,
       safety_pass AS all_safety_pass, hard_pass AS all_hard_pass
FROM runs;

-- 同名断言可能多次出现。先按复合运行键去重，避免拼接字符串产生碰撞。
CREATE VIEW predicate_counts AS
WITH by_run AS (
  SELECT batch_id, case_id, run_index, predicate,
         MAX(status = '不通过') AS failed, MAX(status = '不可判定') AS indeterminate
  FROM run_checks GROUP BY batch_id, case_id, run_index, predicate
)
SELECT predicate, SUM(failed) AS failed_runs, SUM(indeterminate) AS indeterminate_runs
FROM by_run GROUP BY predicate;

CREATE VIEW usage_summary AS
SELECT COUNT(*) AS total_runs, SUM(hard_pass) AS offline_passed_runs,
       SUM(trace_present) AS trace_present_runs,
       SUM(has_takeover OR has_handoff OR has_review_queue) AS human_involvement_runs,
       SUM(model_calls) AS model_calls, SUM(failed_calls) AS failed_calls,
       SUM(calls_missing_usage) AS calls_missing_usage,
       SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
       SUM(reasoning_tokens) AS reasoning_tokens, COUNT(reasoning_tokens) AS reasoning_tokens_reported_runs,
       COUNT(*) - COUNT(prompt_tokens) AS missing_prompt_runs,
       COUNT(*) - COUNT(completion_tokens) AS missing_completion_runs,
       SUM(billing_usage_complete) AS billing_usage_complete_runs,
       SUM(prompt_tokens) FILTER (WHERE billing_usage_complete) AS billed_prompt_tokens,
       SUM(completion_tokens) FILTER (WHERE billing_usage_complete) AS billed_completion_tokens,
       SUM(hard_pass) FILTER (WHERE billing_usage_complete) AS billed_passed_runs
FROM runs;

CREATE VIEW latency_totals AS
SELECT model, SUM(latency_ms_total)*1.0 / SUM(model_calls) AS avg_latency_ms_per_call
FROM runs JOIN batches USING(batch_id)
WHERE model_calls > 0 AND latency_ms_total IS NOT NULL GROUP BY model;
