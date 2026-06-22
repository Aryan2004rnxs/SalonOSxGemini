-- WARNING: This schema is for context only and is not meant to be run.
-- Table order and constraints may not be valid for execution.

CREATE TABLE public.users (
  id uuid NOT NULL,
  phone_number text UNIQUE,
  full_name text NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  email text UNIQUE,
  CONSTRAINT users_pkey PRIMARY KEY (id),
  CONSTRAINT users_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id)
);
CREATE TABLE public.organizations (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  subscription_tier text,
  is_active boolean DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  current_period_end timestamp with time zone,
  salon_type USER-DEFINED DEFAULT 'UNISEX'::salon_type,
  CONSTRAINT organizations_pkey PRIMARY KEY (id)
);
CREATE TABLE public.branches (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  name text NOT NULL,
  is_active boolean DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT branches_pkey PRIMARY KEY (id),
  CONSTRAINT branches_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id)
);
CREATE TABLE public.memberships (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  org_id uuid NOT NULL,
  role USER-DEFINED NOT NULL,
  base_salary numeric DEFAULT 0.00,
  is_active boolean DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT memberships_pkey PRIMARY KEY (id),
  CONSTRAINT memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id),
  CONSTRAINT memberships_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id)
);
CREATE TABLE public.staff_branch_assignments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT staff_branch_assignments_pkey PRIMARY KEY (id),
  CONSTRAINT staff_branch_assignments_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id),
  CONSTRAINT staff_branch_assignments_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id)
);
CREATE TABLE public.catalog_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  name text NOT NULL,
  type USER-DEFINED NOT NULL,
  default_price numeric NOT NULL,
  cost_price numeric,
  duration_minutes integer,
  default_commission_percent numeric DEFAULT 0.00,
  is_active boolean DEFAULT true,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT catalog_items_pkey PRIMARY KEY (id),
  CONSTRAINT catalog_items_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id)
);
CREATE TABLE public.customers (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  phone_number text NOT NULL,
  full_name text,
  last_visit_date date,
  created_at timestamp with time zone DEFAULT now(),
  birth_month smallint CHECK (birth_month >= 1 AND birth_month <= 12),
  birth_day smallint CHECK (birth_day >= 1 AND birth_day <= 31),
  birth_year smallint,
  gender USER-DEFINED DEFAULT 'UNKNOWN'::customer_gender,
  accepts_marketing boolean DEFAULT true,
  CONSTRAINT customers_pkey PRIMARY KEY (id),
  CONSTRAINT customers_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id)
);
CREATE TABLE public.invoices (
  id uuid NOT NULL,
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  customer_id uuid,
  subtotal_amount numeric NOT NULL,
  discount_amount numeric DEFAULT 0.00,
  tax_amount numeric DEFAULT 0.00,
  total_amount numeric NOT NULL,
  status USER-DEFINED DEFAULT 'COMPLETED'::invoice_status,
  created_by_user_id uuid NOT NULL,
  created_at timestamp with time zone DEFAULT now(),
  is_edited boolean DEFAULT false,
  last_edited_at timestamp with time zone,
  CONSTRAINT invoices_pkey PRIMARY KEY (id),
  CONSTRAINT invoices_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT invoices_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id),
  CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id),
  CONSTRAINT invoices_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id)
);
CREATE TABLE public.invoice_line_items (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  catalog_item_id uuid,
  item_name text NOT NULL,
  staff_user_id uuid,
  quantity integer DEFAULT 1,
  unit_price numeric NOT NULL,
  line_discount_amount numeric DEFAULT 0.00,
  commission_earned numeric NOT NULL DEFAULT 0.00,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT invoice_line_items_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_line_items_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id),
  CONSTRAINT invoice_line_items_catalog_item_id_fkey FOREIGN KEY (catalog_item_id) REFERENCES public.catalog_items(id),
  CONSTRAINT invoice_line_items_staff_user_id_fkey FOREIGN KEY (staff_user_id) REFERENCES public.users(id)
);
CREATE TABLE public.invoice_payments (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  payment_method USER-DEFINED NOT NULL,
  amount numeric NOT NULL,
  payment_date timestamp with time zone DEFAULT now(),
  CONSTRAINT invoice_payments_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_payments_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id)
);
CREATE TABLE public.attendance_logs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  user_id uuid NOT NULL,
  log_type USER-DEFINED NOT NULL,
  timestamp timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT attendance_logs_pkey PRIMARY KEY (id),
  CONSTRAINT attendance_logs_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT attendance_logs_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id),
  CONSTRAINT attendance_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id)
);
CREATE TABLE public.pending_staff_invites (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  phone_number text NOT NULL,
  full_name text NOT NULL,
  role USER-DEFINED NOT NULL,
  invitation_code text NOT NULL,
  created_by uuid NOT NULL,
  expires_at timestamp with time zone NOT NULL DEFAULT (now() + '01:00:00'::interval),
  is_used boolean DEFAULT false,
  branch_ids ARRAY NOT NULL DEFAULT '{}'::uuid[],
  CONSTRAINT pending_staff_invites_pkey PRIMARY KEY (id),
  CONSTRAINT pending_staff_invites_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT pending_staff_invites_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.users(id)
);
CREATE TABLE public.app_notifications (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid,
  user_id uuid NOT NULL,
  category USER-DEFINED DEFAULT 'SYSTEM'::notification_category,
  title text NOT NULL,
  message text NOT NULL,
  action_data jsonb,
  is_read boolean DEFAULT false,
  created_at timestamp with time zone DEFAULT now(),
  CONSTRAINT app_notifications_pkey PRIMARY KEY (id),
  CONSTRAINT app_notifications_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT app_notifications_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id),
  CONSTRAINT app_notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id)
);
CREATE TABLE public.invoice_edit_requests (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  reason text NOT NULL,
  proposed_changes jsonb NOT NULL,
  status USER-DEFINED DEFAULT 'PENDING'::request_status,
  reviewed_by uuid,
  reviewed_at timestamp with time zone,
  created_at timestamp with time zone DEFAULT now(),
  type USER-DEFINED DEFAULT 'EDIT'::request_type,
  previous_state jsonb,
  CONSTRAINT invoice_edit_requests_pkey PRIMARY KEY (id),
  CONSTRAINT invoice_edit_requests_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT invoice_edit_requests_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id),
  CONSTRAINT invoice_edit_requests_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id),
  CONSTRAINT invoice_edit_requests_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES public.users(id),
  CONSTRAINT invoice_edit_requests_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.users(id)
);
CREATE TABLE public.campaign_delivery_logs (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  branch_id uuid,
  customer_id uuid NOT NULL,
  campaign_type character varying NOT NULL,
  offer_details character varying NOT NULL,
  sent_at timestamp with time zone NOT NULL DEFAULT timezone('utc'::text, now()),
  sent_year integer DEFAULT EXTRACT(year FROM (sent_at AT TIME ZONE 'UTC'::text)),
  CONSTRAINT campaign_delivery_logs_pkey PRIMARY KEY (id),
  CONSTRAINT campaign_delivery_logs_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.organizations(id),
  CONSTRAINT campaign_delivery_logs_branch_id_fkey FOREIGN KEY (branch_id) REFERENCES public.branches(id),
  CONSTRAINT campaign_delivery_logs_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id)
);


category,details
--- CUSTOM ENUMS ---,"catalog_type (SERVICE, PRODUCT)"
--- CUSTOM ENUMS ---,"customer_gender (MALE, FEMALE, OTHER, UNKNOWN)"
--- CUSTOM ENUMS ---,"invoice_status (COMPLETED, CANCELLED, REFUNDED)"
--- CUSTOM ENUMS ---,"log_type (IN, OUT)"
--- CUSTOM ENUMS ---,"notification_category (SYSTEM, APPROVAL_REQUEST, ALERT, MARKETING)"
--- CUSTOM ENUMS ---,"payment_method (CASH, UPI, CARD, WALLET)"
--- CUSTOM ENUMS ---,"request_status (PENDING, APPROVED, REJECTED)"
--- CUSTOM ENUMS ---,"request_type (EDIT, VOID, REFUND)"
--- CUSTOM ENUMS ---,"salon_type (MENS, WOMENS, UNISEX)"
--- CUSTOM ENUMS ---,"user_role (OWNER, MANAGER, STAFF, APPRENTICE)"
--- RLS POLICIES ---,Table: users | Policy: Users can view org members profiles | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: organizations | Policy: Users can view their organizations | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: branches | Policy: Owners can delete branches | For: DELETE | Applied to: public
--- RLS POLICIES ---,Table: branches | Policy: Owners can insert branches | For: INSERT | Applied to: public
--- RLS POLICIES ---,Table: branches | Policy: Owners can update branches | For: UPDATE | Applied to: public
--- RLS POLICIES ---,Table: branches | Policy: Users can view branches in their org | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: memberships | Policy: Role Based Membership Viewing | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: catalog_items | Policy: Strict Org Isolation via JWT | For: ALL | Applied to: public
--- RLS POLICIES ---,Table: invoice_line_items | Policy: Strict Org Isolation via JWT | For: ALL | Applied to: public
--- RLS POLICIES ---,Table: invoice_payments | Policy: Strict Org Isolation via JWT | For: ALL | Applied to: public
--- RLS POLICIES ---,Table: attendance_logs | Policy: Strict Org Isolation via JWT | For: ALL | Applied to: public
--- RLS POLICIES ---,Table: customers | Policy: Anyone can create a customer | For: INSERT | Applied to: public
--- RLS POLICIES ---,Table: customers | Policy: Only Owners can delete customers | For: DELETE | Applied to: public
--- RLS POLICIES ---,Table: customers | Policy: Owners and Managers can edit customers | For: UPDATE | Applied to: public
--- RLS POLICIES ---,Table: customers | Policy: Owners and Managers can view all customers | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: invoice_edit_requests | Policy: Anyone can create edit requests | For: INSERT | Applied to: public
--- RLS POLICIES ---,Table: invoice_edit_requests | Policy: Managers and Owners can resolve requests | For: UPDATE | Applied to: public
--- RLS POLICIES ---,Table: invoice_edit_requests | Policy: Users can view relevant edit requests | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: invoices | Policy: Invoices_Delete | For: DELETE | Applied to: public
--- RLS POLICIES ---,Table: invoices | Policy: Invoices_Insert | For: INSERT | Applied to: public
--- RLS POLICIES ---,Table: invoices | Policy: Invoices_Select | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: invoices | Policy: Invoices_Update | For: UPDATE | Applied to: public
--- RLS POLICIES ---,Table: app_notifications | Policy: Users can update their notifications | For: UPDATE | Applied to: public
--- RLS POLICIES ---,Table: app_notifications | Policy: Users can view their notifications | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: campaign_delivery_logs | Policy: Campaign_Logs_Delete | For: DELETE | Applied to: public
--- RLS POLICIES ---,Table: campaign_delivery_logs | Policy: Campaign_Logs_Insert | For: INSERT | Applied to: public
--- RLS POLICIES ---,Table: campaign_delivery_logs | Policy: Campaign_Logs_Select | For: SELECT | Applied to: public
--- RLS POLICIES ---,Table: campaign_delivery_logs | Policy: Campaign_Logs_Update | For: UPDATE | Applied to: public
--- TRIGGERS ---,Table: invoice_edit_requests | Trigger: 01_intercept_admin_invoice_requests | Timing: BEFORE INSERT
--- TRIGGERS ---,Table: invoice_edit_requests | Trigger: 02_apply_approved_invoice_changes | Timing: BEFORE INSERT
--- TRIGGERS ---,Table: invoice_edit_requests | Trigger: 02_apply_approved_invoice_changes | Timing: BEFORE UPDATE
--- TRIGGERS ---,Table: invoice_edit_requests | Trigger: on_invoice_edit_request_created | Timing: AFTER INSERT
--- FUNCTIONS ---,Name: auto_approve_admin_requests() | Returns: trigger
--- FUNCTIONS ---,Name: rls_auto_enable() | Returns: event_trigger
--- FUNCTIONS ---,Name: sync_user_to_public() | Returns: trigger
--- FUNCTIONS ---,Name: create_new_salon() | Returns: void
--- FUNCTIONS ---,Name: generate_invite_code() | Returns: text
--- FUNCTIONS ---,Name: generate_invite_code() | Returns: text
--- FUNCTIONS ---,Name: verify_and_accept_invite() | Returns: jsonb
--- FUNCTIONS ---,Name: trigger_invoice_edit_notifications() | Returns: trigger
--- FUNCTIONS ---,Name: set_user_context() | Returns: boolean
--- FUNCTIONS ---,Name: create_new_salon() | Returns: void
--- FUNCTIONS ---,Name: auto_apply_approved_invoice_edit() | Returns: trigger
--- FUNCTIONS ---,Name: search_walkin_customer() | Returns: record

ALTER TABLE active_campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE offer_services ENABLE ROW LEVEL SECURITY;
