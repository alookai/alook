-- Drop retired Workbench tables after all live Workers run with zero references.
-- Drop order satisfies work_thread_meta.project_id -> work_project(id) under foreign_keys = ON
-- and automatically removes all 9 owned indexes (0157, 0163, 0173).

DROP TABLE IF EXISTS "work_thread_daily_token_usage";
DROP TABLE IF EXISTS "work_thread_meta";
DROP TABLE IF EXISTS "work_project";
