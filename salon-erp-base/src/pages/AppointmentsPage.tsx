import { useState, useEffect, useMemo } from 'react';
import { Calendar, Clock, Phone, XCircle } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';

interface Appointment {
  id: string;
  customer_name: string;
  customer_phone: string;
  appointment_date: string;
  start_time: string;
  status: string;
  services: any[];
}

function formatTime(timeString: string) {
  return new Date(`2000-01-01T${timeString}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function groupLabel(dateString: string) {
  const today = new Date().toISOString().split('T')[0];
  if (dateString === today) return 'Today';

  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (dateString === tomorrow.toISOString().split('T')[0]) return 'Tomorrow';

  return new Date(dateString).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

export default function AppointmentsPage() {
  const { workspace } = useAuth();
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const canCancel = workspace?.role === 'OWNER' || workspace?.role === 'MANAGER';

  useEffect(() => {
    async function fetchAppointments() {
      if (!workspace?.branchId) return;

      const { data, error } = await supabase
        .from('appointments')
        .select('*')
        .eq('branch_id', workspace.branchId)
        .in('status', ['SCHEDULED'])
        .order('appointment_date', { ascending: true })
        .order('start_time', { ascending: true });

      if (!error && data) {
        setAppointments(data);
      }
      setLoading(false);
    }
    fetchAppointments();

    // Subscribe to new appointments
    const sub = supabase
      .channel('public:appointments')
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'appointments',
        filter: `branch_id=eq.${workspace?.branchId}`
      }, () => {
        fetchAppointments();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(sub);
    };
  }, [workspace?.branchId]);

  const handleCancel = async (app: Appointment) => {
    if (!window.confirm(`Are you sure you want to cancel the appointment for ${app.customer_name || 'this customer'}?`)) {
      return;
    }

    setCancellingId(app.id);

    // Update DB
    const { error } = await supabase
      .from('appointments')
      .update({ status: 'CANCELLED' })
      .eq('id', app.id);

    if (!error) {
      // Send WhatsApp Cancellation Message
      try {
        const bridgeUrl = import.meta.env.VITE_WHATSAPP_BRIDGE_URL || 'https://salonosxgemini.onrender.com/api/whatsapp';
        if (bridgeUrl && app.customer_phone) {
          const formattedDate = new Date(app.appointment_date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
          const message = `Hi ${app.customer_name || 'there'},\n\nWe sincerely apologize, but your appointment at ${workspace?.orgName} on ${formattedDate} has been cancelled due to unforeseen circumstances. Please contact us to reschedule.\n\nThank you for your understanding.`;

          await fetch(`${bridgeUrl}/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              to: app.customer_phone,
              text: message,
              branchId: workspace?.branchId,
              messageType: 'booking'
            })
          });
        }
      } catch (e) {
        console.error('Failed to send cancellation WhatsApp', e);
      }

      setAppointments(prev => prev.filter(a => a.id !== app.id));
    } else {
      alert('Failed to cancel appointment.');
    }
    setCancellingId(null);
  };

  const groups = useMemo(() => {
    const map = new Map<string, Appointment[]>();
    for (const app of appointments) {
      const key = groupLabel(app.appointment_date);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(app);
    }
    return Array.from(map.entries());
  }, [appointments]);

  return (
    <div style={{ paddingBottom: '5rem' }}>
      <div style={{ marginBottom: '1.5rem' }}>
        <h2 className="h2 text-gradient">Bookings</h2>
        <p className="text-body text-small">
          {appointments.length > 0
            ? `${appointments.length} upcoming appointment${appointments.length === 1 ? '' : 's'}`
            : 'Manage upcoming appointments.'}
        </p>
      </div>

      {loading ? (
        <div className="skeleton-pulse skeleton-title" style={{ height: '100px', width: '100%', borderRadius: '12px' }}></div>
      ) : appointments.length === 0 ? (
        <div className="glass-panel" style={{ textAlign: 'center', padding: '3rem 1rem', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem' }}>
          <Calendar size={48} color="var(--text-tertiary)" />
          <h3 className="h3">No upcoming bookings</h3>
          <p className="text-small" style={{ color: 'var(--text-tertiary)' }}>New appointments will appear here.</p>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
          {groups.map(([label, apps]) => (
            <div key={label}>
              <div style={{
                fontSize: '0.75rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em',
                color: 'var(--text-tertiary)', marginBottom: '0.625rem', padding: '0 0.25rem'
              }}>
                {label} · {apps.length}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {apps.map(app => {
                  const isExpanded = expandedId === app.id;
                  return (
                    <div
                      key={app.id}
                      className="glass-panel"
                      onClick={() => setExpandedId(isExpanded ? null : app.id)}
                      style={{
                        padding: '0.875rem 1rem',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: isExpanded ? '0.75rem' : 0,
                        cursor: 'pointer',
                        transition: 'gap 0.15s'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
                        <div style={{
                          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                          minWidth: '3.25rem', padding: '0.375rem 0.25rem', borderRadius: 'var(--radius-md)',
                          background: 'var(--bg-tertiary)', flexShrink: 0
                        }}>
                          <span style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--accent-primary)', lineHeight: 1.2 }}>
                            {formatTime(app.start_time)}
                          </span>
                        </div>

                        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '0.125rem' }}>
                          <span style={{ fontSize: '0.9375rem', fontWeight: 600, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {app.customer_name || 'Walk-in Customer'}
                          </span>
                          <span style={{ fontSize: '0.8125rem', color: 'var(--text-tertiary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {app.services && app.services.length > 0
                              ? app.services.map((s: any) => s.item_name || s.name || 'Service').join(', ')
                              : 'No services listed'}
                          </span>
                        </div>

                        {canCancel && (
                          <button
                            onClick={(e) => { e.stopPropagation(); handleCancel(app); }}
                            disabled={cancellingId === app.id}
                            aria-label="Cancel appointment"
                            className="btn btn-secondary btn-sm"
                            style={{
                              background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.2)',
                              padding: '0.375rem', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center'
                            }}
                          >
                            <XCircle size={14} />
                          </button>
                        )}
                      </div>

                      {isExpanded && (
                        <div style={{
                          borderTop: '1px solid var(--border-color)', paddingTop: '0.75rem',
                          display: 'flex', flexWrap: 'wrap', gap: '0.75rem'
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>
                            <Phone size={13} /> {app.customer_phone ? `+91 ${app.customer_phone}` : 'No phone'}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.8125rem' }}>
                            <Clock size={13} /> {formatTime(app.start_time)} · {label}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
