CREATE INDEX process_outputs_by_stage
  ON process_records(execution_id, (data->>'stageInstanceId'), record_key)
  WHERE record_key LIKE 'OUTPUT#%';
