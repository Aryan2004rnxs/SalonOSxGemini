const fs = require('fs');
let code = fs.readFileSync('src/pages/CustomersPage.tsx', 'utf8');

// 1. Add promoAudience state
const stateInsert = `  const [promoAudience, setPromoAudience] = useState<'ALL' | 'TARGETED'>('ALL');`;
code = code.replace(
  "  const [applyToWalkins, setApplyToWalkins] = useState(false);",
  "  const [applyToWalkins, setApplyToWalkins] = useState(false);\n" + stateInsert
);

// 2. Update launchCampaign insertion logic
// Search for the active_campaigns insert payload
const oldInsert = `.insert({
        org_id: orgId,
        name: campaignTitle,
        start_date: promoStartDate,
        end_date: promoEndDate,
        is_active: true
      })`;

const newInsert = `.insert({
        org_id: orgId,
        name: campaignTitle,
        start_date: promoStartDate,
        end_date: promoEndDate,
        is_active: true,
        applies_to_all_customers: promoAudience === 'ALL',
        target_customer_ids: promoAudience === 'TARGETED' ? selectedTargetIds : null
      })`;
code = code.replace(oldInsert, newInsert);

// 3. Update the Step 2 UI (Bigger Date fields, Audience Selection)
const oldUI = `<hr style={{ borderColor: 'var(--border-color)', margin: '1rem 0' }} />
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
                      )}`;

const newUI = `<hr style={{ borderColor: 'var(--border-color)', margin: '1.5rem 0' }} />
                      <div className="glass-panel" style={{ padding: '1.25rem', border: '1px solid var(--accent-secondary-light)', background: 'linear-gradient(to bottom right, var(--bg-primary), var(--bg-tertiary))' }}>
                        <div className="form-group" style={{ flexDirection: 'row', alignItems: 'center', gap: '0.75rem', marginBottom: applyToWalkins ? '1.25rem' : '0' }}>
                          <div style={{ position: 'relative', width: '48px', height: '24px', background: applyToWalkins ? 'var(--accent-secondary)' : 'var(--border-color)', borderRadius: '12px', cursor: 'pointer', transition: '0.3s' }} onClick={() => setApplyToWalkins(!applyToWalkins)}>
                            <div style={{ position: 'absolute', top: '2px', left: applyToWalkins ? '26px' : '2px', width: '20px', height: '20px', background: 'white', borderRadius: '50%', transition: '0.3s' }} />
                          </div>
                          <label style={{ marginBottom: 0, fontWeight: 700, color: 'var(--text-primary)', fontSize: '1.05rem', cursor: 'pointer' }} onClick={() => setApplyToWalkins(!applyToWalkins)}>
                            Enable Auto-Discount at Checkout / Billing?
                          </label>
                        </div>
                        
                        {applyToWalkins && (
                          <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                            <div className="form-group">
                              <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Who can use this offer?</label>
                              <select className="input-field" style={{ fontSize: '0.95rem', padding: '0.875rem' }} value={promoAudience} onChange={e => setPromoAudience(e.target.value as 'ALL' | 'TARGETED')}>
                                <option value="ALL">All Customers (Existing & New Walk-ins)</option>
                                <option value="TARGETED">Only Targeted Customers (People in this campaign)</option>
                              </select>
                              <div style={{ fontSize: '0.75rem', color: 'var(--text-tertiary)', marginTop: '0.5rem' }}>
                                {promoAudience === 'ALL' ? "Everyone checking out during the validity period will receive this discount." : "Only the specific clients selected in Step 1 will get this discount at checkout."}
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: '1rem' }}>
                              <div className="form-group" style={{ flex: 1 }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Valid From</label>
                                <input type="date" className="input-field" style={{ padding: '0.875rem' }} required value={promoStartDate} onChange={e => setPromoStartDate(e.target.value)} />
                              </div>
                              <div className="form-group" style={{ flex: 1 }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Valid Until</label>
                                <input type="date" className="input-field" style={{ padding: '0.875rem' }} required value={promoEndDate} onChange={e => setPromoEndDate(e.target.value)} />
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '1rem' }}>
                              <div className="form-group" style={{ flex: 1 }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Discount Type</label>
                                <select className="input-field" style={{ padding: '0.875rem' }} value={promoDiscountType} onChange={e => setPromoDiscountType(e.target.value as 'PERCENTAGE' | 'FLAT')}>
                                  <option value="PERCENTAGE">Percentage (%)</option>
                                  <option value="FLAT">Flat Amount (₹)</option>
                                </select>
                              </div>
                              <div className="form-group" style={{ flex: 1 }}>
                                <label style={{ fontSize: '0.875rem', fontWeight: 700, color: 'var(--text-primary)' }}>Discount Value</label>
                                <input type="number" step="0.01" className="input-field" style={{ padding: '0.875rem' }} required value={promoDiscountValue} onChange={e => setPromoDiscountValue(e.target.value)} placeholder={promoDiscountType === 'PERCENTAGE' ? '15' : '100'} />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>`;
code = code.replace(oldUI, newUI);

fs.writeFileSync('src/pages/CustomersPage.tsx', code);
console.log('CustomersPage updated.');
