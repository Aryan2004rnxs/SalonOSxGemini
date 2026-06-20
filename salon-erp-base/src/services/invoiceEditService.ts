import { supabase } from '../lib/supabase';

// ─── Proposed Change Payloads ────────────────────────────────────────────────

export interface ProposedLineItem {
  catalog_item_id: string | null;
  item_name: string;
  staff_user_id: string;
  quantity: number;
  unit_price: number;
  line_discount_amount: number;
  commission_earned: number;
}

export interface ProposedPayment {
  payment_method: 'CASH' | 'UPI' | 'CARD' | 'WALLET';
  amount: number;
}

// EDIT: nested invoice_totals + line_items + payments (matches DB trigger)
export interface EditProposedChanges {
  invoice_totals: {
    subtotal_amount: number;
    discount_amount: number;
    tax_amount: number;
    total_amount: number;
  };
  line_items: ProposedLineItem[];
  payments: ProposedPayment[];
}

// VOID / REFUND: just the target status
export interface StatusProposedChanges {
  proposed_status: 'CANCELLED' | 'REFUNDED';
}

export type ProposedChanges = EditProposedChanges | StatusProposedChanges;
export type RequestType = 'EDIT' | 'VOID' | 'REFUND';

// ─── Core Types ──────────────────────────────────────────────────────────────

export interface InvoiceEditRequest {
  id: string;
  invoice_id: string;
  org_id: string;
  branch_id: string;
  requested_by: string;
  reason: string;
  type: RequestType;
  proposed_changes: ProposedChanges;
  previous_state: any | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  requester?: { full_name: string } | null;
  reviewer?: { full_name: string } | null;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

export async function fetchInvoiceDetail(invoiceId: string) {
  const { data, error } = await supabase
    .from('invoices')
    .select(`
      id, org_id, branch_id, total_amount, subtotal_amount,
      discount_amount, tax_amount, status, created_at,
      created_by_user_id,
      customers ( full_name, phone_number ),
      invoice_line_items (
        id, catalog_item_id, item_name, staff_user_id, quantity,
        unit_price, line_discount_amount, commission_earned,
        users ( full_name )
      ),
      invoice_payments ( id, payment_method, amount )
    `)
    .eq('id', invoiceId)
    .single();

  if (error) throw error;
  return data;
}

export async function fetchCatalogItems(orgId: string) {
  const { data, error } = await supabase
    .from('catalog_items')
    .select('id, name, type, default_price, default_commission_percent')
    .eq('org_id', orgId)
    .eq('is_active', true)
    .order('name');

  if (error) throw error;
  return data ?? [];
}

export async function fetchBranchMembers(orgId: string, _branchId: string) {
  const { data, error } = await supabase
    .from('memberships')
    .select('id, user_id, role, users ( full_name )')
    .eq('org_id', orgId)
    .eq('is_active', true);

  if (error) throw error;

  return (data ?? []).map((m: any) => ({
    id: m.user_id as string,
    full_name: (m.users?.full_name ?? 'Unknown') as string,
    role: m.role as string,
  }));
}

export async function submitInvoiceEditRequest(params: {
  invoiceId: string;
  orgId: string;
  branchId: string;
  requestedBy: string;
  reason: string;
  type: RequestType;
  proposedChanges: ProposedChanges;
}) {
  const { data, error } = await supabase
    .from('invoice_edit_requests')
    .insert({
      invoice_id: params.invoiceId,
      org_id: params.orgId,
      branch_id: params.branchId,
      requested_by: params.requestedBy,
      reason: params.reason,
      type: params.type,
      proposed_changes: params.proposedChanges,
    })
    .select()
    .single();

  if (error) throw error;
  return data;
}

export async function fetchEditRequestById(requestId: string): Promise<InvoiceEditRequest> {
  // Two FK columns to users (requested_by + reviewed_by) — fetch names separately
  const { data, error } = await supabase
    .from('invoice_edit_requests')
    .select('*')
    .eq('id', requestId)
    .single();

  if (error) throw error;
  if (!data) return null as unknown as InvoiceEditRequest;

  const [{ data: requesterData }, { data: reviewerData }] = await Promise.all([
    supabase.from('users').select('full_name').eq('id', data.requested_by).single(),
    data.reviewed_by
      ? supabase.from('users').select('full_name').eq('id', data.reviewed_by).single()
      : Promise.resolve({ data: null }),
  ]);

  return {
    ...data,
    requester: requesterData ? { full_name: requesterData.full_name } : null,
    reviewer: reviewerData ? { full_name: (reviewerData as any).full_name } : null,
  } as InvoiceEditRequest;
}

export async function fetchInvoiceHistory(invoiceId: string): Promise<InvoiceEditRequest[]> {
  const { data, error } = await supabase
    .from('invoice_edit_requests')
    .select('*')
    .eq('invoice_id', invoiceId)
    .order('created_at', { ascending: false });

  if (error) throw error;
  if (!data || data.length === 0) return [];

  const userIds = new Set<string>();
  data.forEach(r => {
    if (r.requested_by) userIds.add(r.requested_by);
    if (r.reviewed_by) userIds.add(r.reviewed_by);
  });

  const { data: users } = await supabase
    .from('users')
    .select('id, full_name')
    .in('id', Array.from(userIds));

  const userMap = new Map<string, string>();
  (users ?? []).forEach((u: any) => userMap.set(u.id, u.full_name));

  return data.map(r => ({
    ...r,
    requester: r.requested_by ? { full_name: userMap.get(r.requested_by) ?? 'Unknown' } : null,
    reviewer: r.reviewed_by ? { full_name: userMap.get(r.reviewed_by) ?? 'Unknown' } : null,
  })) as InvoiceEditRequest[];
}

export async function approveEditRequest(requestId: string) {
  const { error } = await supabase
    .from('invoice_edit_requests')
    .update({ status: 'APPROVED' })
    .eq('id', requestId);

  if (error) throw error;
}

export async function rejectEditRequest(requestId: string, _rejectReason: string) {
  const { error } = await supabase
    .from('invoice_edit_requests')
    .update({ status: 'REJECTED' })
    .eq('id', requestId);

  if (error) throw error;
}

export async function markNotificationRead(notificationId: string) {
  const { error } = await supabase
    .from('app_notifications')
    .update({ is_read: true })
    .eq('id', notificationId);

  if (error) throw error;
}

export function subscribeToNotifications(
  userId: string,
  onNew: (notification: any) => void,
  channelSuffix = 'default',
) {
  const channelName = `notifications:${userId}:${channelSuffix}`;
  const channel = supabase
    .channel(channelName)
    .on(
      'postgres_changes',
      {
        event: 'INSERT',
        schema: 'public',
        table: 'app_notifications',
        filter: `user_id=eq.${userId}`,
      },
      payload => onNew(payload.new),
    )
    .subscribe();

  return () => { supabase.removeChannel(channel); };
}
