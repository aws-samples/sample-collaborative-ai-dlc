-- Retirement records and paired authoring/execution snapshots require the
-- catalog-authoring reader. Recording this semantic migration makes older
-- hosts fail their schema check instead of treating retired definitions as live.
SELECT 1;
