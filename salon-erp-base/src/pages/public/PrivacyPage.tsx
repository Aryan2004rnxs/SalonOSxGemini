import PublicLayout from './PublicLayout';

export default function PrivacyPage() {
  return (
    <PublicLayout>
      <h1>Privacy Policy</h1>
      <p className="page-subtitle">Last updated: 25 June 2026</p>

      <p>Alterget Inc ("Company", "we", "us", or "our"), operating this salon management platform, is committed to protecting the privacy and security of your personal and business information. This Privacy Policy explains how we collect, use, store, and protect information when you use our platform and services.</p>

      <p>This policy is published in compliance with the Information Technology Act, 2000, the Information Technology (Reasonable Security Practices and Procedures and Sensitive Personal Data or Information) Rules, 2011, and the Digital Personal Data Protection Act, 2023 (DPDPA).</p>

      <h2>1. Information We Collect</h2>

      <h3>1.1 Information You Provide</h3>
      <ul>
        <li><strong>Account Information:</strong> Phone number, name, email address (optional), and business details during registration.</li>
        <li><strong>Organization Data:</strong> Salon name, address, business type, number of branches, and staff details.</li>
        <li><strong>Customer Records:</strong> Customer names, phone numbers, visit history, service preferences, and notes as entered by you.</li>
        <li><strong>Financial Data:</strong> Transaction records, service pricing, staff commission configurations, and revenue data as entered by you.</li>
        <li><strong>Communications:</strong> Messages sent via the WhatsApp automation feature, support requests, and feedback.</li>
      </ul>

      <h3>1.2 Information Collected Automatically</h3>
      <ul>
        <li><strong>Device Information:</strong> Device type, operating system, browser type, screen resolution, and unique device identifiers.</li>
        <li><strong>Device Fingerprinting:</strong> For fraud prevention and payment security, our payment partner Razorpay may collect dynamic device fingerprints including device attributes, browser configuration, and hardware identifiers. This data is processed securely and used solely for transaction authentication and fraud detection.</li>
        <li><strong>Usage Data:</strong> Pages visited, features used, time spent, click patterns, and interaction logs.</li>
        <li><strong>Network Information:</strong> IP address, approximate geolocation (city-level), and internet service provider.</li>
        <li><strong>Performance Data:</strong> App load times, error reports, and crash logs for service improvement.</li>
      </ul>

      <h3>1.3 Information from Third Parties</h3>
      <ul>
        <li><strong>Payment Processor:</strong> Razorpay provides us with transaction status, payment method type (not full card numbers), and billing confirmations.</li>
        <li><strong>Authentication Services:</strong> Firebase Authentication provides verified phone number confirmation.</li>
      </ul>

      <h2>2. How We Use Your Information</h2>
      <ul>
        <li><strong>Service Delivery:</strong> To provide, maintain, and improve the platform and its features.</li>
        <li><strong>Authentication & Security:</strong> To verify your identity, secure your account, and prevent unauthorized access.</li>
        <li><strong>Payment Processing:</strong> To process subscription payments, generate invoices, and manage billing cycles.</li>
        <li><strong>Communication:</strong> To send service notifications, subscription alerts, feature updates, and respond to support queries.</li>
        <li><strong>WhatsApp Automation:</strong> To deliver appointment reminders, follow-up messages, and promotional communications on your behalf to your customers.</li>
        <li><strong>AI Features:</strong> To provide business insights, recommendations, and analytics through our AI assistant. Your data may be processed by Google AI services in anonymized form.</li>
        <li><strong>Fraud Prevention:</strong> To detect and prevent fraudulent transactions, unauthorized access, and abuse of the Service.</li>
        <li><strong>Analytics:</strong> To understand usage patterns, improve features, and enhance user experience.</li>
        <li><strong>Legal Compliance:</strong> To comply with applicable laws, regulations, legal processes, or governmental requests.</li>
      </ul>

      <h2>3. Data Storage & Security</h2>
      <ul>
        <li>Your data is stored on secure cloud infrastructure provided by Supabase (hosted on AWS), with servers located in the Mumbai (ap-south-1) region.</li>
        <li>All data is encrypted at rest using AES-256 encryption and in transit using TLS 1.3.</li>
        <li>We implement Row Level Security (RLS) policies ensuring complete data isolation between different salon organizations.</li>
        <li>Access to production databases is restricted to authorized personnel only, with audit logging enabled.</li>
        <li>We conduct periodic security assessments and maintain incident response procedures.</li>
        <li>Device fingerprint data collected for payment security is handled in accordance with PCI-DSS standards by our payment processor and is not stored on our servers.</li>
      </ul>

      <h2>4. Data Sharing & Disclosure</h2>
      <p>We do not sell, rent, or trade your personal information. We may share your information only in the following circumstances:</p>
      <ul>
        <li><strong>Payment Processing:</strong> With Razorpay for processing subscription payments and detecting fraud.</li>
        <li><strong>Messaging Services:</strong> With WhatsApp Business API providers for delivering automated messages to your customers.</li>
        <li><strong>AI Processing:</strong> With Google AI services for generating business insights (data is anonymized before processing).</li>
        <li><strong>Legal Requirements:</strong> When required by law, court order, or government authority under applicable Indian law.</li>
        <li><strong>Business Transfers:</strong> In connection with a merger, acquisition, or sale of assets, with prior notice to users.</li>
        <li><strong>With Your Consent:</strong> In any other circumstances where you provide explicit consent.</li>
      </ul>

      <h2>5. Data Retention</h2>
      <ul>
        <li><strong>Active Accounts:</strong> Your data is retained for as long as your account is active and you maintain a subscription.</li>
        <li><strong>Post-Cancellation:</strong> After account cancellation, your data is retained for 30 days to allow recovery. After 30 days, data is permanently deleted from active systems.</li>
        <li><strong>Backups:</strong> Data may persist in encrypted backups for up to 90 days after deletion from active systems.</li>
        <li><strong>Legal Obligations:</strong> Financial transaction records are retained for 8 years as required under the Income Tax Act, 1961 and GST regulations.</li>
        <li><strong>Anonymized Data:</strong> Aggregated, anonymized data that cannot identify individuals may be retained indefinitely for analytics and service improvement purposes.</li>
      </ul>

      <h2>6. Your Rights</h2>
      <p>Under the Digital Personal Data Protection Act, 2023 and applicable regulations, you have the right to:</p>
      <ul>
        <li><strong>Access:</strong> Request a copy of the personal data we hold about you.</li>
        <li><strong>Correction:</strong> Request correction of inaccurate or incomplete data.</li>
        <li><strong>Erasure:</strong> Request deletion of your personal data (subject to legal retention requirements).</li>
        <li><strong>Data Portability:</strong> Request an export of your data in a machine-readable format.</li>
        <li><strong>Withdraw Consent:</strong> Withdraw consent for data processing at any time (this may affect Service availability).</li>
        <li><strong>Grievance Redressal:</strong> Lodge a complaint with our Grievance Officer or the Data Protection Board of India.</li>
      </ul>
      <p>To exercise any of these rights, contact us at <a href="mailto:privacy@alterget.com">privacy@alterget.com</a>. We will respond within 30 days of receiving your request.</p>

      <h2>7. Cookies & Local Storage</h2>
      <p>This platform is a Progressive Web App (PWA) that uses:</p>
      <ul>
        <li><strong>Local Storage:</strong> To store authentication tokens, user preferences (theme settings), and offline data for PWA functionality.</li>
        <li><strong>Service Workers:</strong> To enable offline access and cache application assets for performance.</li>
        <li><strong>Session Storage:</strong> For temporary data needed during your active session.</li>
      </ul>
      <p>We do not use third-party tracking cookies. Essential storage cannot be disabled as it is required for the Service to function.</p>

      <h2>8. Children's Privacy</h2>
      <p>The Service is intended for use by adults (18 years and above) for business purposes. We do not knowingly collect personal data from children under 18. If we become aware that a minor has provided personal data, we will take steps to delete such information promptly.</p>

      <h2>9. Changes to This Policy</h2>
      <p>We may update this Privacy Policy from time to time. Material changes will be communicated via email or in-app notification at least 15 days before they take effect. Your continued use of the Service after such changes constitutes acceptance of the updated policy.</p>

      <h2>10. Grievance Officer</h2>
      <p>In accordance with the Information Technology Act, 2000 and the DPDPA, 2023, the details of our Grievance Officer are:</p>
      <ul>
        <li><strong>Name:</strong> Shantanu (Grievance Officer, Alterget Inc)</li>
        <li><strong>Email:</strong> <a href="mailto:grievance@alterget.com">grievance@alterget.com</a></li>
        <li><strong>Response Time:</strong> Within 30 days of receiving a complaint</li>
      </ul>

      <h2>11. Contact Us</h2>
      <p>For any questions, concerns, or requests regarding this Privacy Policy or our data practices, please contact:</p>
      <ul>
        <li>Email: <a href="mailto:privacy@alterget.com">privacy@alterget.com</a></li>
        <li>General Support: <a href="mailto:support@alterget.com">support@alterget.com</a></li>
        <li>Address: Alterget Inc, Vadgaon BK, Pune, Maharashtra, India</li>
      </ul>

      <p className="legal-effective">By using this Service, you acknowledge that you have read and understood this Privacy Policy and consent to the collection, use, and processing of your information as described herein.</p>
    </PublicLayout>
  );
}
