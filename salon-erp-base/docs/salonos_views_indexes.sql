-- ====================================================================
-- ⚡ PERFORMANCE & OPTIMIZATION INDEXES
-- ====================================================================

-- Index for rapid cooling-period lookups
CREATE INDEX IF NOT EXISTS idx_campaign_logs_lookup 
ON campaign_delivery_logs (customer_id, sent_at);

-- Index for supporting strict tenant isolation queries efficiently
CREATE INDEX IF NOT EXISTS idx_campaign_logs_tenant_isolation
ON campaign_delivery_logs (org_id, branch_id);

CREATE INDEX IF NOT EXISTS idx_customer_notes_timeline 
ON public.customer_notes (customer_id, created_at DESC);
