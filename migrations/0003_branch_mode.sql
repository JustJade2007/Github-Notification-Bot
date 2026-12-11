ALTER TABLE notification_rules ADD COLUMN branch_mode TEXT NOT NULL DEFAULT 'default';
UPDATE notification_rules SET branch_mode = 'include' WHERE branch_filter IS NOT NULL AND TRIM(branch_filter) != '';
