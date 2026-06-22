const fs = require('fs');
let code = fs.readFileSync('src/pages/CustomersPage.tsx', 'utf8');

const oldButton = `                    <button 
                      className="btn-wizard-next"
                      disabled={selectedTargetIds.length === 0 || (selectedOfferType === 'CUSTOM' && (!customCampaignName || !customCampaignMessage))}
                      onClick={() => setCampaignStep(3)}
                    >
                      Continue to Send <ArrowRight size={16} />
                    </button>`;

const newButton = `                    {(() => {
                      let validationError = '';
                      if (selectedOfferType === 'CUSTOM' && !customCampaignName) validationError = 'Enter Campaign Name';
                      else if (selectedOfferType === 'CUSTOM' && !customCampaignMessage) validationError = 'Enter Message Template';
                      else if (applyToWalkins && (!promoStartDate || !promoEndDate || !promoDiscountValue)) validationError = 'Fill Auto-Discount Details';
                      else if (selectedTargetIds.length === 0) validationError = 'Select at least 1 Customer';

                      return (
                        <button 
                          className="btn-wizard-next"
                          disabled={!!validationError}
                          onClick={() => setCampaignStep(3)}
                        >
                          {validationError || <>Continue to Send <ArrowRight size={16} /></>}
                        </button>
                      );
                    })()}`;

code = code.replace(oldButton, newButton);
fs.writeFileSync('src/pages/CustomersPage.tsx', code);
console.log('Button patched');
