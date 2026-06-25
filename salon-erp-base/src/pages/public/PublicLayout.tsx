import { Link } from 'react-router-dom';
import { Scissors } from 'lucide-react';
import './public-pages.css';

export default function PublicLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="public-page">
      <header className="public-page-header">
        <Link to="/">
          <div className="logo-icon"><Scissors size={16} /></div>
          SalonOS
        </Link>
      </header>
      <main className="public-page-content">
        {children}
      </main>
      <footer className="public-page-footer">
        <nav>
          <Link to="/pricing">Pricing</Link>
          <Link to="/terms">Terms & Conditions</Link>
          <Link to="/privacy">Privacy Policy</Link>
          <Link to="/refunds">Refund Policy</Link>
          <Link to="/contact">Contact Us</Link>
        </nav>
      </footer>
    </div>
  );
}
