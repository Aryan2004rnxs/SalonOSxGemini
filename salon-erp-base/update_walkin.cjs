const fs = require('fs');
let code = fs.readFileSync('src/pages/NewWalkInPage.tsx', 'utf8');

// 1. Update ActiveOffer type
const oldType = `  // Active Offers State
  interface ActiveOffer {
    id: string;
    title: string;
    discount_type: 'PERCENTAGE' | 'FLAT';
    discount_value: number;
    applies_to_all_services: boolean;
  }`;
const newType = `  // Active Offers State
  interface ActiveOffer {
    id: string;
    title: string;
    discount_type: 'PERCENTAGE' | 'FLAT';
    discount_value: number;
    applies_to_all_services: boolean;
    applies_to_all_customers?: boolean;
    target_customer_ids?: string[];
  }`;
code = code.replace(oldType, newType);

// 2. Update Fetch Query
const oldQuery = `.select(\`
          id,
          campaign_offers ( id, title, discount_type, discount_value, applies_to_all_services )
        \`)`;
const newQuery = `.select(\`
          id, applies_to_all_customers, target_customer_ids,
          campaign_offers ( id, title, discount_type, discount_value, applies_to_all_services )
        \`)`;
code = code.replace(oldQuery, newQuery);

// 3. Update Fetch Mapping
const oldMapping = `        let offers: ActiveOffer[] = [];
        data.forEach((camp: any) => {
          if (camp.campaign_offers) {
            offers = [...offers, ...camp.campaign_offers];
          }
        });
        setActiveOffers(offers);`;
const newMapping = `        let offers: ActiveOffer[] = [];
        data.forEach((camp: any) => {
          if (camp.campaign_offers) {
            camp.campaign_offers.forEach((co: any) => {
              offers.push({
                ...co,
                applies_to_all_customers: camp.applies_to_all_customers,
                target_customer_ids: camp.target_customer_ids
              });
            });
          }
        });
        setActiveOffers(offers);`;
code = code.replace(oldMapping, newMapping);

// 4. Update Best Offer logic
const oldEval = `      activeOffers.forEach(offer => {
        if (offer.id === removedOfferId) return;

        if (offer.applies_to_all_services) {`;
const newEval = `      activeOffers.forEach(offer => {
        if (offer.id === removedOfferId) return;

        const isEligible = offer.applies_to_all_customers !== false || 
          (offer.target_customer_ids && existingCustomer?.id && offer.target_customer_ids.includes(existingCustomer.id));

        if (!isEligible) return;

        if (offer.applies_to_all_services) {`;
code = code.replace(oldEval, newEval);

// Dependencies check for useEffect
const oldDeps = `}, [activeOffers, selectedServices, subtotalAmount, removedOfferId]);`;
const newDeps = `}, [activeOffers, selectedServices, subtotalAmount, removedOfferId, existingCustomer]);`;
code = code.replace(oldDeps, newDeps);

fs.writeFileSync('src/pages/NewWalkInPage.tsx', code);
console.log('NewWalkInPage updated.');
