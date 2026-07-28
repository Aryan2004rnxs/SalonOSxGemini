const fs = require('fs');

const files = ['pricing.html', 'privacy.html', 'refunds.html', 'terms.html', 'index.html', 'contact.html'].map(f => 'hivance-landing/' + f);

files.forEach(file => {
  if (!fs.existsSync(file)) return;
  let content = fs.readFileSync(file, 'utf8');

  // Replace operator notice
  content = content.replace(/Operated by Shantanu Awate, Pune, India\./g, 'Operated by ALTERGET, Sangli, India.');

  // Replace proprietor entity description
  content = content.replace(/a proprietary brand owned and operated by <strong>Shantanu Awate<\/strong>, an individual operating under the laws of India, with a principal place of business at Otur, Pune, Maharashtra, 412409, India/g,
    'a proprietary brand owned and operated by <strong>ALTERGET<\/strong> (a sole proprietorship run by Aryan Shinde), operating under the laws of India, with a principal place of business at Flat 201, Harmony Residency, Vishrambag, Sangli, Maharashtra 416415, India');

  // Replace indemnify clause
  content = content.replace(/Shantanu Awate \(operating as Hivance\)/g, 'ALTERGET (operating as Hivance)');

  // Replace addresses in lists
  content = content.replace(/Hivance, Otur, Pune, Maharashtra, 412409, India/g, 'Hivance (a unit of ALTERGET), Flat 201, Harmony Residency, Vishrambag, Sangli, Maharashtra 416415, India');

  // Replace any leftover Shantanu Awate
  content = content.replace(/Shantanu Awate/g, 'ALTERGET');

  fs.writeFileSync(file, content);
  console.log('Updated ' + file);
});
