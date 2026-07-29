import { useState, useEffect } from 'react';
import { useParams, useSearchParams, useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import { Calendar, Clock, CheckCircle2, ChevronLeft } from 'lucide-react';
import './booking.css';

export default function BookingPage() {
  const { branchId } = useParams();
  const [searchParams] = useSearchParams();
  const phoneParam = searchParams.get('phone') || '';
  const navigate = useNavigate();

  const [step, setStep] = useState(2); // Start at step 2 (Services) since branch is known
  const [orgName, setOrgName] = useState('Salon');
  const [orgId, setOrgId] = useState<string | null>(null);
  
  // Data
  const [services, setServices] = useState<any[]>([]);
  const [appointments, setAppointments] = useState<any[]>([]);
  
  // Selections
  const [selectedBranch, setSelectedBranch] = useState<any>(null);
  const [selectedServices, setSelectedServices] = useState<any[]>([]);
  
  // Date & Time
  const [selectedDate, setSelectedDate] = useState<Date>(new Date());
  const [selectedTime, setSelectedTime] = useState<string | null>(null);
  
  // Customer Details
  const [customerPhone, setCustomerPhone] = useState(phoneParam);
  const [customerName, setCustomerName] = useState('');
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');

  // Fetch Branch and Org on mount
  useEffect(() => {
    async function fetchInitData() {
      if (!branchId) return;
      
      const { data: branchData } = await supabase
        .from('branches')
        .select('*, organizations(name, id)')
        .eq('id', branchId)
        .single();
        
      if (branchData) {
        setSelectedBranch(branchData);
        if (branchData.organizations) {
          setOrgName(branchData.organizations.name);
          setOrgId(branchData.organizations.id);
        }
      }
    }
    fetchInitData();
  }, [branchId]);

  // Fetch services when branch is selected
  useEffect(() => {
    async function fetchServices() {
      if (!orgId) return;
      const { data } = await supabase
        .from('catalog_items')
        .select('*')
        .eq('org_id', orgId)
        .eq('type', 'SERVICE')
        .eq('is_active', true);
        
      if (data) setServices(data);
    }
    if (selectedBranch) {
      fetchServices();
    }
  }, [selectedBranch, orgId]);

  // Fetch appointments when date is selected to find available slots
  useEffect(() => {
    async function fetchAppointments() {
      if (!orgId || !selectedBranch) return;
      
      const dateStr = selectedDate.toISOString().split('T')[0];
      const { data } = await supabase
        .from('appointments')
        .select('start_time')
        .eq('org_id', orgId)
        .eq('branch_id', selectedBranch.id)
        .eq('appointment_date', dateStr)
        .not('status', 'eq', 'CANCELLED');
        
      if (data) {
        setAppointments(data);
      }
    }
    if (step === 3) {
      fetchAppointments();
    }
  }, [selectedDate, step, orgId, selectedBranch]);

  // Toggle Service Selection
  const toggleService = (service: any) => {
    const exists = selectedServices.find(s => s.id === service.id);
    if (exists) {
      setSelectedServices(selectedServices.filter(s => s.id !== service.id));
    } else {
      setSelectedServices([...selectedServices, service]);
    }
  };

  // Generate Time Slots
  const generateTimeSlots = () => {
    const slots = [];
    let current = new Date();
    current.setHours(10, 0, 0, 0); // Start at 10 AM
    const end = new Date();
    end.setHours(20, 0, 0, 0); // End at 8 PM

    // Prevent booking in the past for today
    const now = new Date();
    const isToday = selectedDate.toDateString() === now.toDateString();

    while (current <= end) {
      const timeString = current.toTimeString().substring(0, 5) + ':00'; // HH:MM:00
      const displayString = current.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      
      // Check if booked
      const isBooked = appointments.some(app => app.start_time === timeString);
      const isPast = isToday && current < now;

      slots.push({
        timeString,
        displayString,
        disabled: isBooked || isPast
      });
      
      current.setMinutes(current.getMinutes() + 30);
    }
    return slots;
  };

  // Generate Date Buttons (Next 7 days)
  const generateDateButtons = () => {
    const dates = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date();
      d.setDate(d.getDate() + i);
      dates.push(d);
    }
    return dates;
  };

  const handleNext = () => {
    if (step === 1 && !selectedBranch) return;
    if (step === 2 && selectedServices.length === 0) return;
    if (step === 3 && !selectedTime) return;
    setStep(step + 1);
  };

  const handleSubmitBooking = async () => {
    if (!orgId || !selectedBranch || !selectedTime || !customerPhone) return;
    
    setIsSubmitting(true);
    setError('');
    
    try {
      const cleanPhone = customerPhone.replace(/\D/g, '');
      const dateStr = selectedDate.toISOString().split('T')[0];
      
      const { error: insertErr } = await supabase
        .from('appointments')
        .insert({
          org_id: orgId,
          branch_id: selectedBranch.id,
          customer_phone: cleanPhone,
          customer_name: customerName.trim() || null,
          appointment_date: dateStr,
          start_time: selectedTime,
          services: selectedServices,
          status: 'SCHEDULED'
        });
        
      if (insertErr) throw insertErr;
      
      // Send WhatsApp Confirmation
      try {
        const bridgeUrl = import.meta.env.VITE_WHATSAPP_BRIDGE_URL || 'https://salonosxgemini.onrender.com/api/whatsapp';
        if (bridgeUrl && cleanPhone.length >= 10) {
          const formattedDate = selectedDate.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
          const formattedTime = new Date(`2000-01-01T${selectedTime}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          
          const message = `🎉 Congratulations ${customerName.trim() || ''}! Your booking at ${orgName} (${selectedBranch.name}) is confirmed.\n\n📅 Date: ${formattedDate}\n⏰ Time: ${formattedTime}\n\nSee you soon!`;
          
          await fetch(`${bridgeUrl}/send`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              to: cleanPhone,
              text: message,
              branchId: selectedBranch.id
            })
          });
        }
      } catch (e) {
        console.error('Failed to send confirmation WhatsApp', e);
      }
      
      setStep(5); // Success step
    } catch (err: any) {
      setError(err.message || 'Failed to complete booking.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderStepContent = () => {
    switch (step) {
      case 2:
        return (
          <div className="step-content">
            <h2 className="step-title">Select Services</h2>
            <div className="selection-grid">
              {services.map(service => (
                <div 
                  key={service.id}
                  className={`selection-item ${selectedServices.find(s => s.id === service.id) ? 'selected' : ''}`}
                  onClick={() => toggleService(service)}
                >
                  <div>
                    <span className="item-title">{service.name}</span>
                    <span className="item-desc">{service.duration_mins} mins</span>
                  </div>
                  <span className="item-price">₹{service.price}</span>
                </div>
              ))}
              {services.length === 0 && <p style={{textAlign: 'center', color: '#78716c'}}>No services available.</p>}
            </div>
          </div>
        );
      case 3:
        return (
          <div className="step-content">
            <h2 className="step-title">Pick Date & Time</h2>
            
            <div className="date-selector">
              {generateDateButtons().map((d, i) => {
                const isSelected = d.toDateString() === selectedDate.toDateString();
                return (
                  <div 
                    key={i} 
                    className={`date-btn ${isSelected ? 'active' : ''}`}
                    onClick={() => { setSelectedDate(d); setSelectedTime(null); }}
                  >
                    <span className="date-day">{d.toLocaleDateString('en-US', { weekday: 'short' })}</span>
                    <span className="date-num">{d.getDate()}</span>
                  </div>
                );
              })}
            </div>

            <div className="time-grid">
              {generateTimeSlots().map((slot, i) => (
                <div 
                  key={i}
                  className={`time-slot ${slot.disabled ? 'disabled' : ''} ${selectedTime === slot.timeString ? 'selected' : ''}`}
                  onClick={() => !slot.disabled && setSelectedTime(slot.timeString)}
                >
                  {slot.displayString}
                </div>
              ))}
            </div>
          </div>
        );
      case 4:
        return (
          <div className="step-content">
            <h2 className="step-title">Your Details</h2>
            {error && <div style={{color: '#ef4444', marginBottom: '1rem', textAlign: 'center', fontWeight: 600}}>{error}</div>}
            
            <div className="booking-form">
              <div className="input-group">
                <label>Mobile Number</label>
                <input 
                  type="tel" 
                  placeholder="Enter 10-digit number"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                />
              </div>
              <div className="input-group">
                <label>Full Name (Optional)</label>
                <input 
                  type="text" 
                  placeholder="e.g. Jane Doe"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                />
              </div>
              
              <div style={{ background: '#fafaf9', border: '1px solid #e7e5e4', padding: '1.25rem', borderRadius: '10px', marginTop: '1rem' }}>
                <h4 style={{ margin: '0 0 0.75rem 0', fontSize: '0.875rem', color: '#78716c', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Booking Summary</h4>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', marginBottom: '0.5rem', fontSize: '1rem', fontWeight: 700, color: '#111827' }}>
                  <Calendar size={16} color="#111827" />
                  {selectedDate.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', fontSize: '1rem', fontWeight: 700, color: '#111827' }}>
                  <Clock size={16} color="#111827" />
                  {selectedTime && new Date(`2000-01-01T${selectedTime}`).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
            </div>
          </div>
        );
      case 5:
        return (
          <div className="step-content" style={{ textAlign: 'center', padding: '3rem 1.5rem' }}>
            <CheckCircle2 size={64} color="#111827" style={{ margin: '0 auto 1.5rem' }} />
            <h2 className="step-title" style={{ marginBottom: '0.5rem' }}>Booking Confirmed!</h2>
            <p style={{ color: '#78716c', marginBottom: '2rem' }}>
              We've successfully scheduled your appointment. We look forward to seeing you!
            </p>
            <button 
              className="btn-primary" 
              style={{ margin: 0, width: '100%' }}
              onClick={() => navigate('/booking')}
            >
              Done
            </button>
          </div>
        );
      default:
        return null;
    }
  };

  return (
    <div className="booking-portal">
      <header className="booking-header">
        <button 
          onClick={() => step > 2 && step < 5 ? setStep(step - 1) : navigate('/booking')} 
          style={{ background: 'none', border: 'none', display: 'flex', alignItems: 'center', cursor: 'pointer', padding: 0, marginRight: '1rem' }}
        >
          <ChevronLeft size={24} color="#111827" />
        </button>
        <div className="booking-header-logo-box">
          <span>H</span>
        </div>
        <h1>{orgName} Bookings</h1>
      </header>

      <main className="booking-container">
        {step < 5 && (
          <div className="wizard-progress">
            <div className={`progress-step ${step >= 1 ? 'completed' : ''}`}>1</div>
            <div className={`progress-step ${step >= 2 ? (step === 2 ? 'active' : 'completed') : ''}`}>2</div>
            <div className={`progress-step ${step >= 3 ? (step === 3 ? 'active' : 'completed') : ''}`}>3</div>
            <div className={`progress-step ${step >= 4 ? (step === 4 ? 'active' : 'completed') : ''}`}>4</div>
          </div>
        )}

        {renderStepContent()}

        {step < 5 && (
          <div className="wizard-nav">
            <button 
              className="btn-secondary"
              style={{ visibility: step === 2 ? 'hidden' : 'visible' }}
              onClick={() => setStep(step - 1)}
            >
              Back
            </button>
            
            {step === 4 ? (
              <button 
                className="btn-primary"
                onClick={handleSubmitBooking}
                disabled={isSubmitting || customerPhone.replace(/\D/g, '').length < 10}
              >
                {isSubmitting ? 'Confirming...' : 'Confirm Booking'}
              </button>
            ) : (
              <button 
                className="btn-primary"
                onClick={handleNext}
                disabled={
                  (step === 2 && selectedServices.length === 0) ||
                  (step === 3 && !selectedTime)
                }
              >
                Next Step
              </button>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
