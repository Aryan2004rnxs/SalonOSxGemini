import { useState, useEffect } from 'react';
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

export default function AppointmentsPage() {
  const { workspace } = useAuth();
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [loading, setLoading] = useState(true);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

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

  const formatTime = (timeString: string) => {
    return new Date(`2000-01-01T${timeString}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  };

  const formatDate = (dateString: string) => {
    const today = new Date().toISOString().split('T')[0];
    const date = new Date(dateString);
    if (dateString === today) return 'Today';
    
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    if (dateString === tomorrow.toISOString().split('T')[0]) return 'Tomorrow';
    
    return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  };

  return (
    <div style={{ paddingBottom: '5rem' }}>
      <div style={{ marginBottom: '1.5rem' }}>
        <h2 className="h2 text-gradient">Bookings</h2>
        <p className="text-body text-small">Manage upcoming appointments.</p>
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          {appointments.map(app => (
            <div key={app.id} className="glass-panel" style={{ padding: '1.25rem', display: 'flex', flexDirection: 'column', gap: '1rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                  <span style={{ fontSize: '1.125rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                    {app.customer_name || 'Walk-in Customer'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-tertiary)', fontSize: '0.8125rem' }}>
                    <Phone size={12} /> {app.customer_phone ? `+91 ${app.customer_phone}` : 'No phone'}
                  </div>
                </div>
                {canCancel && (
                  <button 
                    onClick={() => handleCancel(app)}
                    disabled={cancellingId === app.id}
                    className="btn btn-secondary btn-sm"
                    style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.2)', padding: '0.375rem 0.75rem', display: 'flex', alignItems: 'center', gap: '0.375rem' }}
                  >
                    <XCircle size={14} />
                    {cancellingId === app.id ? 'Cancelling...' : 'Cancel'}
                  </button>
                )}
              </div>
              
              <div style={{ background: 'var(--bg-tertiary)', borderRadius: 'var(--radius-md)', padding: '0.75rem', display: 'flex', gap: '1rem', border: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.875rem', fontWeight: 500 }}>
                  <Calendar size={16} color="var(--accent-primary)" />
                  {formatDate(app.appointment_date)}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.375rem', color: 'var(--text-secondary)', fontSize: '0.875rem', fontWeight: 500 }}>
                  <Clock size={16} color="var(--accent-primary)" />
                  {formatTime(app.start_time)}
                </div>
              </div>

              {app.services && app.services.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                  {app.services.map((srv: any, idx: number) => (
                    <span key={idx} style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-color)', borderRadius: '100px', padding: '0.25rem 0.625rem', fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                      {srv.item_name || srv.name || 'Service'}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
