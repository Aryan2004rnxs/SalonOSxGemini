const fs = require('fs');

const files = ['pricing.html', 'privacy.html', 'refunds.html', 'terms.html', 'index.html', 'contact.html'].map(f => 'hivance-landing/' + f);

files.forEach(file => {
  if (!fs.existsSync(file)) return;
  let content = fs.readFileSync(file, 'utf8');

  // Replace entity names
  content = content.replace(/Printinfra Labs/g, 'ALTERGET');
  content = content.replace(/Shantanu Awate/g, 'Aryan Shinde');

  // Replace addresses
  content = content.replace(/Flat No\. 001, Sawmi Samarath Mandirajaval, Saraf Ali, MG Road, Otur, Junnar, Pune, Maharashtra, India - 412409/g, 'Flat 201, Harmony Residency, Vishrambag, Sangli, Maharashtra 416415, India');
  content = content.replace(/Otur, Pune, Maharashtra, 412409, India/g, 'Sangli, Maharashtra 416415, India');
  content = content.replace(/Pune, India/g, 'Sangli, India');
  
  // Specific fix for footer
  content = content.replace(/Operated by Aryan Shinde, Sangli, India/g, 'Operated by ALTERGET, Sangli, India');

  fs.writeFileSync(file, content);
  console.log('Fully Updated ' + file);
});
