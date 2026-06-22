const fs = require('fs');
let code = fs.readFileSync('src/pages/CustomersPage.tsx', 'utf8');

// 1. Change activeTab type
code = code.replace(
  "const [activeTab, setActiveTab] = useState<'DIRECTORY' | 'CAMPAIGNS' | 'PROMOTIONS'>('DIRECTORY');",
  "const [activeTab, setActiveTab] = useState<'DIRECTORY' | 'CAMPAIGNS'>('DIRECTORY');"
);

// 2. Remove Active Promotions toggle button
const toggleBtn = `<button \n          className={\`page-toggle-btn \${activeTab === 'PROMOTIONS' ? 'active' : ''}\`}\n          onClick={() => setActiveTab('PROMOTIONS')}\n        >\n          <Tag size={16} /> \n          Active Promotions\n        </button>`;
code = code.replace(toggleBtn, '');

// 3. Update useEffect for fetchPromotions
code = code.replace(
  "if (activeTab === 'PROMOTIONS') {",
  "if (activeTab === 'CAMPAIGNS') {"
);

// 4. Add campaign/walk-in states before campaignStep
const statesToInject = `  const [applyToWalkins, setApplyToWalkins] = useState(false);
  const [promoStartDate, setPromoStartDate] = useState('');
  const [promoEndDate, setPromoEndDate] = useState('');
  const [promoDiscountType, setPromoDiscountType] = useState<'PERCENTAGE' | 'FLAT'>('PERCENTAGE');
  const [promoDiscountValue, setPromoDiscountValue] = useState('');

  // Campaigns & Offers States`;
code = code.replace("// Campaigns & Offers States", statesToInject);

// 5. Make handleStartCampaign async
code = code.replace(
  "const handleStartCampaign = () => {",
  "const handleStartCampaign = async () => {"
);

// 6. Hook database insert in handleStartCampaign
const hookCode = `
    if (applyToWalkins && orgId && orgId !== 'default') {
      const { data: campData, error: campErr } = await supabase
        .from('active_campaigns')
        .insert({
          org_id: orgId,
          name: campaignTitle,
          start_date: promoStartDate,
          end_date: promoEndDate,
          is_active: true
        })
        .select('id')
        .single();

      if (!campErr && campData) {
        await supabase
          .from('campaign_offers')
          .insert({
            campaign_id: campData.id,
            title: customCampaignOffer || 'Campaign Offer',
            discount_type: promoDiscountType,
            discount_value: parseFloat(promoDiscountValue),
            applies_to_all_services: true
          });
      }
      fetchPromotions();
    }
`;
code = code.replace(
  "if (deliveryChannel === 'AUTOMATED') {",
  hookCode + "\n    if (deliveryChannel === 'AUTOMATED') {"
);

// 7. Inject Apply to Walkins UI in Step 2
const walkinUI = `
                      <hr style={{ borderColor: 'var(--border-color)', margin: '1rem 0' }} />
                      <div className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: '0.5rem', marginBottom: '0.5rem' }}>
                        <input type="checkbox" id="applyWalkins" checked={applyToWalkins} onChange={e => setApplyToWalkins(e.target.checked)} />
                        <label htmlFor="applyWalkins" style={{ marginBottom: 0, fontWeight: 700, color: 'var(--text-primary)' }}>Also apply this offer to Walk-ins automatically?</label>
                      </div>
                      
                      {applyToWalkins && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.875rem', background: 'var(--bg-secondary)', padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
                          <div style={{ display: 'flex', gap: '1rem' }}>
                            <div className="form-group" style={{ flex: 1 }}>
                              <label style={{ fontSize: '0.75rem', fontWeight: 600 }}>Start Date</label>
                              <input type="date" className="input-field" required value={promoStartDate} onChange={e => setPromoStartDate(e.target.value)} />
                            </div>
                            <div className="form-group" style={{ flex: 1 }}>
                              <label style={{ fontSize: '0.75rem', fontWeight: 600 }}>End Date</label>
                              <input type="date" className="input-field" required value={promoEndDate} onChange={e => setPromoEndDate(e.target.value)} />
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: '1rem' }}>
                            <div className="form-group" style={{ flex: 1 }}>
                              <label style={{ fontSize: '0.75rem', fontWeight: 600 }}>Discount Type</label>
                              <select className="input-field" value={promoDiscountType} onChange={e => setPromoDiscountType(e.target.value as 'PERCENTAGE' | 'FLAT')}>
                                <option value="PERCENTAGE">Percentage (%)</option>
                                <option value="FLAT">Flat Amount (₹)</option>
                              </select>
                            </div>
                            <div className="form-group" style={{ flex: 1 }}>
                              <label style={{ fontSize: '0.75rem', fontWeight: 600 }}>Discount Value</label>
                              <input type="number" step="0.01" className="input-field" required value={promoDiscountValue} onChange={e => setPromoDiscountValue(e.target.value)} placeholder={promoDiscountType === 'PERCENTAGE' ? '15' : '100'} />
                            </div>
                          </div>
                        </div>
                      )}
`;
code = code.replace(
  "<div>\n                        <div className=\"campaign-label\">Message Template</div>",
  walkinUI + "\n                      <div>\n                        <div className=\"campaign-label\">Message Template</div>"
);

// 8. Inject Active Promotions List in Step 1
const activePromosList = `
                  <div className="campaign-history-section" style={{ marginTop: '2rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <h4 className="campaign-history-header" style={{ marginBottom: '1rem' }}>Active Walk-In Promotions</h4>
                    </div>
                    {loadingPromos ? (
                      <div style={{ padding: '1rem', textAlign: 'center' }}><Loader2 className="animate-spin" /></div>
                    ) : promotions.filter(p => p.is_active).length === 0 ? (
                      <div className="empty-history-card">
                        <Tag size={28} style={{ opacity: 0.3 }} />
                        <div style={{ fontWeight: 700, fontSize: '0.875rem' }}>No active walk-in promotions</div>
                        <div style={{ fontSize: '0.75rem', maxWidth: '200px' }}>When creating a custom campaign, you can automatically apply its offer to walk-ins.</div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                        {promotions.filter(p => p.is_active).map(promo => (
                          <div key={promo.id} className="campaign-history-card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                              <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>{promo.name}</div>
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
                                Valid: {promo.start_date} to {promo.end_date}
                              </div>
                              {promo.campaign_offers?.map(offer => (
                                <div key={offer.id} style={{ fontSize: '0.75rem', marginTop: '0.25rem', color: 'var(--primary-color)' }}>
                                  {offer.title} ({offer.discount_type === 'PERCENTAGE' ? offer.discount_value + '% Off' : '₹' + offer.discount_value + ' Off'})
                                </div>
                              ))}
                            </div>
                            {(workspace?.role === 'OWNER' || workspace?.role === 'MANAGER') && (
                              <button 
                                onClick={() => handleTogglePromo(promo.id, true)}
                                className="btn-secondary"
                                style={{ padding: '0.25rem 0.75rem', fontSize: '0.75rem', background: '#ef444410', color: '#ef4444', border: '1px solid #ef444430' }}
                              >
                                Stop Offer
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
`;
code = code.replace(
  "{/* CAMPAIGN HISTORY LOG */}",
  activePromosList + "\n              {/* CAMPAIGN HISTORY LOG */}"
);

// 9. Remove the ACTIVE PROMOTIONS VIEW block at the very end
const promoViewStart = "      ) : activeTab === 'PROMOTIONS' ? (\n        /* ACTIVE PROMOTIONS VIEW */";
const promoViewIdx = code.indexOf(promoViewStart);
if (promoViewIdx !== -1) {
  const promoViewEndIdx = code.indexOf('      ) : null}\n\n      {/* CUSTOMER PROFILE BOTTOM SHEET */}', promoViewIdx);
  if (promoViewEndIdx !== -1) {
    code = code.substring(0, promoViewIdx) + '      )}' + code.substring(promoViewEndIdx + 15);
  }
}

// 10. Fix activeTab closing logic just above the DEDICATED HISTORY PANEL
// We deleted `) : activeTab === 'PROMOTIONS' ? ... ) : null}` and replaced it with `)}`
// Which restores `activeTab === 'CAMPAIGNS' ? ( ... )}` syntax correctly because we changed activeTab to 2 options.
// Wait, if it's `{activeTab === 'DIRECTORY' ? ( ... ) : activeTab === 'CAMPAIGNS' ? ( ... )}` 
// wait, if we only have two tabs now, we can just do `{activeTab === 'DIRECTORY' ? ( ... ) : ( ... )}`
code = code.replace(
  ") : activeTab === 'CAMPAIGNS' ? (",
  ") : ("
);

// We need to carefully make sure we replaced everything right
fs.writeFileSync('src/pages/CustomersPage.tsx', code);
console.log('Refactor script done');
