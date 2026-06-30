import PublicLayout from './PublicLayout';

export default function PricingPage() {
  return (
    <PublicLayout>
      <div className="pricing-hero">
        <h1>Simple, Transparent Pricing</h1>
        <p>Everything you need to run your salon digitally. No hidden fees. No setup charges.</p>
      </div>

      <div className="pricing-cards">
        <div className="pricing-card">
          <h3>Monthly</h3>
          <p className="duration">Billed every month</p>
          <p className="price">₹349<span>/month</span></p>
          <p className="savings">&nbsp;</p>
          <ul>
            <li>Full software access</li>
            <li>Unlimited staff & services</li>
            <li>Walk-in & appointment management</li>
            <li>Customer records & history</li>
            <li>Revenue & commission tracking</li>
            <li>30 WhatsApp messages included*</li>
            <li>20 AI assistant usages included</li>
          </ul>
        </div>

        <div className="pricing-card popular">
          <div className="badge">Best Value</div>
          <h3>Quarterly</h3>
          <p className="duration">Billed every 3 months</p>
          <p className="price">₹299<span>/month</span></p>
          <p className="savings">Save ₹150 every quarter</p>
          <ul>
            <li>Everything in Monthly plan</li>
            <li>Billed as ₹897 every 3 months</li>
            <li>30 WhatsApp messages/month included*</li>
            <li>20 AI assistant usages/month included</li>
            <li>Priority support</li>
          </ul>
        </div>

        <div className="pricing-card">
          <h3>Half-Yearly</h3>
          <p className="duration">Billed every 6 months</p>
          <p className="price">₹249<span>/month</span></p>
          <p className="savings">Save ₹600 every 6 months</p>
          <ul>
            <li>Everything in Monthly plan</li>
            <li>Billed as ₹1,494 every 6 months</li>
            <li>30 WhatsApp messages/month included*</li>
            <li>20 AI assistant usages/month included</li>
            <li>Priority support</li>
            <li>Early access to new features</li>
          </ul>
        </div>
      </div>

      <div className="addon-section">
        <h2>Add-On Usage Packs</h2>
        <p>Your plan includes free monthly quotas. Need more? Purchase additional usage at affordable pay-as-you-go rates.</p>
        <table className="addon-table">
          <thead>
            <tr>
              <th>Add-On</th>
              <th>Included Free</th>
              <th>Additional Cost</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>WhatsApp Messages*</strong> (automated appointment reminders, follow-ups, promotions)</td>
              <td>30 messages/month</td>
              <td>₹1 per message</td>
            </tr>
            <tr>
              <td><strong>AI Assistant</strong> (smart insights, auto-recommendations, business analytics)</td>
              <td>20 usages/month</td>
              <td>₹2 per usage</td>
            </tr>
          </tbody>
        </table>
        <p style={{ fontSize: '0.8rem', color: 'var(--text-tertiary)', marginTop: '12px', marginBottom: 0 }}>
          *WhatsApp messaging requires you to independently set up and configure your own WhatsApp Business API account. The platform provides the automation tools, but the WhatsApp Business verification, number registration, and compliance with WhatsApp's policies is entirely the user's responsibility. Message delivery charges from Meta/WhatsApp (if any) are separate and borne by the user.
        </p>
      </div>

      <div className="addon-section">
        <h2>What's Included in Every Plan</h2>
        <ul>
          <li><strong>Unlimited Staff Profiles</strong> — Add all your barbers, stylists, and beauty professionals</li>
          <li><strong>Unlimited Services</strong> — Configure haircuts, facials, spa treatments, and more</li>
          <li><strong>Walk-in & Appointment Management</strong> — Handle busy days with ease</li>
          <li><strong>Customer Database</strong> — Track visit history, preferences, and loyalty</li>
          <li><strong>Revenue Dashboard</strong> — Real-time earnings, daily/weekly/monthly breakdowns</li>
          <li><strong>Staff Commission Tracking</strong> — Auto-calculate payouts per service</li>
          <li><strong>Multi-Branch Support</strong> — Manage multiple salon locations from one account</li>
          <li><strong>Offline-First PWA</strong> — Works even with poor internet connectivity</li>
          <li><strong>WhatsApp Automation*</strong> — Appointment reminders & follow-ups (30 free/month)</li>
          <li><strong>AI Business Assistant</strong> — Insights and recommendations (20 free/month)</li>
        </ul>
      </div>

      <h2>Frequently Asked Questions</h2>

      <h3>Can I try the platform before paying?</h3>
      <p>Yes. You get a 21-day free trial with full access to all features when you sign up. No credit card required during the trial period.</p>

      <h3>How does billing work?</h3>
      <p>Subscriptions are billed in advance for the chosen period (monthly, quarterly, or half-yearly). Payments are processed securely through Razorpay. You will receive a tax invoice via email for every payment.</p>

      <h3>Can I switch plans?</h3>
      <p>Yes. You can upgrade or downgrade your plan at any time from your account settings. Changes take effect at the start of your next billing cycle.</p>

      <h3>What happens if I exceed my free WhatsApp/AI quota?</h3>
      <p>You will be notified when you approach your monthly limit. Additional usage is charged at the rates mentioned above and billed at the end of the month or added to your next subscription payment. Note: WhatsApp messaging requires your own WhatsApp Business API setup — see the disclaimer above.</p>

      <h3>Is GST included in the pricing?</h3>
      <p>All prices displayed are exclusive of applicable GST (18%). GST will be added at checkout as per Government of India regulations.</p>

      <p className="legal-effective">All prices are in Indian Rupees (INR). Pricing is subject to change with 30 days' prior notice to existing subscribers. This platform is operated by Alterget Inc. Last updated: June 2026.</p>
    </PublicLayout>
  );
}
