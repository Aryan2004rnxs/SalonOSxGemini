import PublicLayout from './PublicLayout';

export default function TermsPage() {
  return (
    <PublicLayout>
      <h1>Terms & Conditions</h1>
      <p className="page-subtitle">Last updated: 25 June 2026</p>

      <p>These Terms and Conditions ("Terms") govern your access to and use of this salon management platform, including our website, mobile progressive web application, and all related services (collectively, the "Service"), operated by Alterget Inc ("Company", "we", "us", or "our"), a company registered in India with its office at Vadgaon BK, Pune, Maharashtra, India.</p>

      <p>By accessing or using the Service, you agree to be bound by these Terms. If you do not agree to these Terms, you may not access or use the Service.</p>

      <h2>1. Definitions</h2>
      <ul>
        <li><strong>"User"</strong> means any individual or business entity that registers for and/or uses the Service, including salon owners, managers, and staff members.</li>
        <li><strong>"Subscription"</strong> means the paid plan chosen by the User to access the Service features.</li>
        <li><strong>"Content"</strong> means all data, text, information, and materials uploaded or entered by the User into the Service.</li>
        <li><strong>"Platform"</strong> means the salon management web application and progressive web app operated by Alterget Inc, accessible via supported browsers.</li>
      </ul>

      <h2>2. Eligibility</h2>
      <p>You must be at least 18 years of age and capable of entering into a legally binding agreement under the Indian Contract Act, 1872 to use this Service. By using the Service, you represent and warrant that you meet these requirements.</p>

      <h2>3. Account Registration</h2>
      <ul>
        <li>You must provide accurate, complete, and current information during registration.</li>
        <li>You are responsible for maintaining the confidentiality of your account credentials, including OTP-based login sessions.</li>
        <li>You are responsible for all activities that occur under your account.</li>
        <li>You must notify us immediately of any unauthorized use of your account.</li>
        <li>We reserve the right to suspend or terminate accounts that violate these Terms.</li>
      </ul>

      <h2>4. Subscription & Payments</h2>
      <ul>
        <li>Access to the Service requires an active paid subscription after the free trial period.</li>
        <li>Subscription fees are as displayed on our <a href="/pricing">Pricing page</a> and are billed in advance for the chosen billing period.</li>
        <li>All payments are processed securely through Razorpay, our authorized payment gateway partner.</li>
        <li>Prices are exclusive of GST (18%), which will be charged additionally as per applicable law.</li>
        <li>We reserve the right to modify pricing with at least 30 days' prior written notice to existing subscribers.</li>
        <li>Failed payment attempts may result in temporary suspension of Service access until payment is resolved.</li>
      </ul>

      <h2>5. Free Trial</h2>
      <p>New users are eligible for a 21-day free trial with full feature access. No payment information is required during the trial period. At the end of the trial, you must subscribe to a paid plan to continue using the Service. Unused trial days are non-transferable and non-refundable.</p>

      <h2>6. Acceptable Use</h2>
      <p>You agree not to:</p>
      <ul>
        <li>Use the Service for any unlawful purpose or in violation of any applicable laws or regulations.</li>
        <li>Upload or transmit viruses, malware, or any malicious code.</li>
        <li>Attempt to gain unauthorized access to any part of the Service, other user accounts, or our systems.</li>
        <li>Reverse-engineer, decompile, or disassemble any part of the Service.</li>
        <li>Use the Service to send unsolicited communications (spam) via the WhatsApp messaging feature.</li>
        <li>Resell, sublicense, or redistribute access to the Service without our written consent.</li>
        <li>Use automated scripts, bots, or scrapers to access the Service.</li>
        <li>Misrepresent your identity or affiliation with any person or entity.</li>
      </ul>

      <h2>7. Intellectual Property</h2>
      <p>The Service, including its design, features, source code, graphics, logos, and documentation, is the exclusive property of Alterget Inc and is protected under the Copyright Act, 1957 and other applicable intellectual property laws of India. You are granted a limited, non-exclusive, non-transferable license to use the Service solely for your business operations during your active subscription.</p>

      <h2>8. User Content & Data</h2>
      <ul>
        <li>You retain ownership of all Content you upload to the Service.</li>
        <li>You grant us a limited license to store, process, and display your Content solely for the purpose of providing the Service to you.</li>
        <li>You are solely responsible for the accuracy, legality, and appropriateness of your Content.</li>
        <li>We do not claim ownership over your business data, customer records, or operational information.</li>
        <li>Upon account termination, you may request an export of your data within 30 days.</li>
      </ul>

      <h2>9. Data Security & Privacy</h2>
      <p>We implement industry-standard security measures to protect your data, including encryption at rest and in transit. Our data handling practices are detailed in our <a href="/privacy">Privacy Policy</a>, which forms an integral part of these Terms. By using the Service, you consent to the collection and processing of data as described therein.</p>

      <h2>10. Service Availability</h2>
      <ul>
        <li>We strive to maintain 99.9% uptime but do not guarantee uninterrupted access to the Service.</li>
        <li>Scheduled maintenance will be communicated at least 24 hours in advance where possible.</li>
        <li>We are not liable for any loss or damage arising from Service unavailability due to circumstances beyond our reasonable control, including internet outages, third-party service failures, or force majeure events.</li>
      </ul>

      <h2>11. Third-Party Services</h2>
      <p>The Service integrates with third-party services including but not limited to Razorpay (payments), WhatsApp Business API (messaging), and Google AI services. Your use of such integrations is subject to the respective third-party terms and policies. We are not responsible for the performance, availability, or actions of third-party service providers.</p>

      <h2>12. Limitation of Liability</h2>
      <p>To the maximum extent permitted by applicable law:</p>
      <ul>
        <li>The Service is provided on an "as-is" and "as-available" basis without warranties of any kind, either express or implied.</li>
        <li>Our total liability for any claims arising out of or related to the Service shall not exceed the total subscription fees paid by you in the 3 months preceding the claim.</li>
        <li>We shall not be liable for any indirect, incidental, special, consequential, or punitive damages, including loss of profits, data, or business opportunities.</li>
        <li>We are not liable for any loss arising from your failure to maintain adequate backups of your data.</li>
      </ul>

      <h2>13. Indemnification</h2>
      <p>You agree to indemnify and hold harmless Alterget Inc, its directors, employees, and agents from any claims, liabilities, damages, losses, or expenses (including reasonable legal fees) arising out of or related to your use of the Service, your violation of these Terms, or your violation of any rights of a third party.</p>

      <h2>14. Termination</h2>
      <ul>
        <li>You may cancel your subscription at any time from your account settings.</li>
        <li>We may terminate or suspend your access to the Service immediately, without prior notice, if you breach these Terms.</li>
        <li>Upon termination, your right to use the Service ceases immediately.</li>
        <li>Provisions that by their nature should survive termination shall survive, including intellectual property, indemnification, limitation of liability, and dispute resolution clauses.</li>
        <li>For refund terms upon cancellation, please refer to our <a href="/refunds">Cancellation & Refund Policy</a>.</li>
      </ul>

      <h2>15. Modifications to Terms</h2>
      <p>We reserve the right to modify these Terms at any time. Material changes will be communicated via email or in-app notification at least 15 days before they take effect. Your continued use of the Service after such modifications constitutes acceptance of the updated Terms. If you do not agree with the modified Terms, you must discontinue use of the Service.</p>

      <h2>16. Governing Law & Dispute Resolution</h2>
      <ul>
        <li>These Terms shall be governed by and construed in accordance with the laws of India.</li>
        <li>Any disputes arising out of or related to these Terms or the Service shall first be attempted to be resolved through good-faith negotiation.</li>
        <li>If negotiation fails, disputes shall be subject to binding arbitration under the Arbitration and Conciliation Act, 1996, conducted in Pune, Maharashtra, India.</li>
        <li>The courts of Pune, Maharashtra shall have exclusive jurisdiction over any matters not subject to arbitration.</li>
      </ul>

      <h2>17. Severability</h2>
      <p>If any provision of these Terms is found to be invalid or unenforceable by a court of competent jurisdiction, the remaining provisions shall continue in full force and effect.</p>

      <h2>18. Entire Agreement</h2>
      <p>These Terms, together with our Privacy Policy, Cancellation & Refund Policy, and any other policies referenced herein, constitute the entire agreement between you and Alterget Inc regarding the use of the Service.</p>

      <h2>19. Contact</h2>
      <p>For questions or concerns regarding these Terms, please contact us at:</p>
      <ul>
        <li>Email: <a href="mailto:support@alterget.com">support@alterget.com</a></li>
        <li>Address: Alterget Inc, Vadgaon BK, Pune, Maharashtra, India</li>
      </ul>

      <p className="legal-effective">By using this Service, you acknowledge that you have read, understood, and agree to be bound by these Terms and Conditions.</p>
    </PublicLayout>
  );
}
