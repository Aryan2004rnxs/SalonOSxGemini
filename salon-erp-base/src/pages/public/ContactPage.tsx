import PublicLayout from './PublicLayout';

export default function ContactPage() {
  return (
    <PublicLayout>
      <h1>Contact Us</h1>
      <p className="page-subtitle">We're here to help. Reach out to us through any of the channels below.</p>

      <div className="contact-grid">
        <div className="contact-card">
          <h3>General Support</h3>
          <p><a href="mailto:support@salonos.in">support@salonos.in</a></p>
          <p>For account issues, feature questions, and technical support.</p>
        </div>

        <div className="contact-card">
          <h3>Billing & Payments</h3>
          <p><a href="mailto:billing@salonos.in">billing@salonos.in</a></p>
          <p>For subscription, invoicing, and refund queries.</p>
        </div>

        <div className="contact-card">
          <h3>Privacy & Data</h3>
          <p><a href="mailto:privacy@salonos.in">privacy@salonos.in</a></p>
          <p>For data access, deletion, and privacy-related requests.</p>
        </div>

        <div className="contact-card">
          <h3>Grievance Officer</h3>
          <p><a href="mailto:grievance@salonos.in">grievance@salonos.in</a></p>
          <p>For formal complaints and dispute escalation.</p>
        </div>
      </div>

      <h2>Business Details</h2>

      <p><strong>Business Name:</strong> SalonOS</p>
      <p><strong>Operated By:</strong> Shantanu</p>
      <p><strong>Registered Address:</strong></p>
      <p>SalonOS<br />
      Bengaluru, Karnataka 560001<br />
      India</p>

      <h2>Support Hours</h2>
      <ul>
        <li><strong>Email Support:</strong> Monday to Saturday, 9:00 AM – 7:00 PM IST</li>
        <li><strong>Response Time:</strong> Within 24 hours on business days</li>
        <li><strong>In-App Support:</strong> Available within the SalonOS app under Settings → Help & Support</li>
      </ul>

      <h2>Grievance Redressal</h2>
      <p>In accordance with the Information Technology Act, 2000, the Consumer Protection Act, 2019, and the Digital Personal Data Protection Act, 2023, we have appointed a Grievance Officer to address your concerns:</p>
      <ul>
        <li><strong>Grievance Officer:</strong> Shantanu</li>
        <li><strong>Email:</strong> <a href="mailto:grievance@salonos.in">grievance@salonos.in</a></li>
        <li><strong>Resolution Timeline:</strong> All grievances will be acknowledged within 24 hours and resolved within 15 days of receipt.</li>
      </ul>

      <h2>Report a Security Vulnerability</h2>
      <p>If you discover a security vulnerability in our platform, please report it responsibly to <a href="mailto:security@salonos.in">security@salonos.in</a>. We take all reports seriously and will acknowledge receipt within 24 hours.</p>

      <p className="legal-effective">For matters related to payments and subscriptions, please include your registered phone number and relevant transaction IDs to help us assist you faster.</p>
    </PublicLayout>
  );
}
