import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import './booking.css';
import { Search, MapPin } from 'lucide-react';

export default function SalonDirectoryPage() {
  const [salons, setSalons] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const navigate = useNavigate();

  useEffect(() => {
    async function fetchSalons() {
      // Fetch active branches and their org name for the directory
      const { data, error } = await supabase
        .from('branches')
        .select('id, name, organizations(name)')
        .order('name');
        
      if (error) {
        console.error('Error fetching salons:', error);
      }
      
      if (!error && data) {
        setSalons(data);
      }
      setLoading(false);
    }
    fetchSalons();
  }, []);

  const filteredSalons = salons.filter(s => 
    s.name?.toLowerCase().includes(search.toLowerCase()) || 
    (s.organizations?.name && s.organizations.name.toLowerCase().includes(search.toLowerCase()))
  );

  return (
    <div className="booking-portal">
      <header className="booking-header">
        <div className="booking-header-logo-box">
          <span>H</span>
        </div>
        <h1>Hivance Bookings</h1>
      </header>

      <main className="booking-container">
        <div className="salon-search-header">
          <h2>Find Your Salon</h2>
          <p>Book your next appointment in seconds.</p>
        </div>

        <div className="input-group" style={{ marginBottom: '2.5rem' }}>
          <div style={{ position: 'relative' }}>
            <Search size={20} color="#a8a29e" style={{ position: 'absolute', left: '1rem', top: '50%', transform: 'translateY(-50%)' }} />
            <input 
              type="text" 
              placeholder="Search by salon name..." 
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ paddingLeft: '3rem' }}
            />
          </div>
        </div>

        {loading ? (
          <div style={{ textAlign: 'center', padding: '2rem', color: '#78716c' }}>Loading salons...</div>
        ) : (
          <div className="salon-grid">
            {filteredSalons.map(salon => (
              <div 
                key={salon.id} 
                className="salon-card"
                onClick={() => navigate(`/book/${salon.id}`)}
              >
                <div className="salon-card-info">
                  <h3>{salon.organizations?.name || 'Salon'}</h3>
                  <p><MapPin size={14} style={{ display: 'inline', verticalAlign: 'text-bottom', marginRight: '4px', color: '#a8a29e' }}/> {salon.name}</p>
                </div>
                <div style={{ color: '#111827', fontWeight: 700, fontSize: '0.875rem' }}>
                  Book →
                </div>
              </div>
            ))}
            
            {filteredSalons.length === 0 && (
              <div style={{ textAlign: 'center', padding: '2rem', color: '#78716c' }}>
                No salons found matching your search.
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
