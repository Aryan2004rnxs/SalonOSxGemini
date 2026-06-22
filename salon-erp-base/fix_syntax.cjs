const fs = require('fs');
let code = fs.readFileSync('src/pages/CustomersPage.tsx', 'utf8');

const promoStartIdx = code.indexOf('      ) : (\n        /* ACTIVE PROMOTIONS VIEW */');
if (promoStartIdx !== -1) {
  const promoEndIdx = code.indexOf('      )}\n    </div>\n  );\n}\n', promoStartIdx);
  if (promoEndIdx !== -1) {
    const promoCode = code.substring(promoStartIdx, promoEndIdx);
    code = code.substring(0, promoStartIdx) + '    </div>\n  );\n}\n';
    
    const fixedPromoCode = promoCode.replace('      ) : (\n', '      ) : activeTab === \'PROMOTIONS\' ? (\n');
    
    const targetStr = '        </div>\n      )}\n\n      {/* CUSTOMER PROFILE BOTTOM SHEET */}';
    code = code.replace(targetStr, '        </div>\n' + fixedPromoCode + '\n      ) : null}\n\n      {/* CUSTOMER PROFILE BOTTOM SHEET */}');
    
    fs.writeFileSync('src/pages/CustomersPage.tsx', code);
    console.log("Fixed!");
  } else {
    console.log("Could not find end index");
  }
} else {
  console.log("Could not find promo code block");
}
