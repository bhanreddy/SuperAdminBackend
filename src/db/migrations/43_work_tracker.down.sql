-- Refuse to drop business data. Use scoped import reversal for individual batches.
DO $$ BEGIN
 IF EXISTS(SELECT FROM work_history) OR EXISTS(SELECT FROM work_tasks) OR EXISTS(SELECT FROM work_access) THEN
 RAISE EXCEPTION 'Nonempty work tracker. Preserve history and use import rollback or restore a verified backup.';
 END IF;
END $$;
DROP TABLE work_receipts,work_history,work_evidence,work_checklist,work_people,work_dependencies,work_tasks,work_imports,work_capacity,work_access,work_settings;
DROP FUNCTION work_immutable();
