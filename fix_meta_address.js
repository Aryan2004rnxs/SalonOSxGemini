const fs = require('fs');

const files = ['pricing.html', 'privacy.html', 'refunds.html', 'terms.html', 'index.html', 'contact.html'].map(f => 'hivance-landing/' + f);

files.forEach(file => {
  if (!fs.existsSync(file)) return;
  let content = fs.readFileSync(file, 'utf8');

  // Strict match for Meta bots based on Udyam Address
  content = content.replace(/ALTERGET \(Hivance App\), Flat 201, Harmony Residency, Vishrambag, Sangli, Maharashtra 416415, India/g, 'Flat/Door/Block No. 201, Harmony Residency, Vishrambag, Sangli, MAHARASHTRA, SANGLI, Pin 416415');
  
  content = content.replace(/with a principal place of business at Flat 201, Harmony Residency, Vishrambag, Sangli, Maharashtra 416415, India/g, 'with a principal place of business at Flat/Door/Block No. 201, Harmony Residency, Vishrambag, Sangli, MAHARASHTRA, SANGLI, Pin 416415');

  fs.writeFileSync(file, content);
  console.log('Fixed address for Meta bots in ' + file);
});
