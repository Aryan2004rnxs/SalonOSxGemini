const fs = require('fs');

const files = ['pricing.html', 'privacy.html', 'refunds.html', 'terms.html', 'index.html', 'contact.html'].map(f => 'hivance-landing/' + f);

files.forEach(file => {
  if (!fs.existsSync(file)) return;
  let content = fs.readFileSync(file, 'utf8');

  // Fix "managed by ALTERGET" to "managed by Aryan Shinde"
  content = content.replace(/managed by ALTERGET/g, 'managed by Aryan Shinde');

  fs.writeFileSync(file, content);
  console.log('Fixed Aryan in ' + file);
});
