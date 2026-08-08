-- Add is_test_account column to admin_whatsapp_permissions table
ALTER TABLE admin_whatsapp_permissions 
ADD COLUMN IF NOT EXISTS is_test_account BOOLEAN DEFAULT false;

COMMENT ON COLUMN admin_whatsapp_permissions.is_test_account IS 'Flag to identify demo/test accounts that unlock experimental AI demo features.';
