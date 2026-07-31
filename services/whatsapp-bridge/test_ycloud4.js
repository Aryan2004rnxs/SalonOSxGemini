const axios = require('axios');

async function test() {
  try {
    const res = await axios.post('https://api.ycloud.com/v2/whatsapp/messages', {
      from: '+919422767020',
      to: '+919999999999',
      type: 'template',
      template: {
        name: 'salon_marketing_offer',
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Shana' },
              { type: 'text', text: 'Special offer just for you: special discount. Valid this week only. Book now!' },
              { type: 'text', text: 'https://booking.hivance.app/tom-salon' }
            ]
          }
        ]
      }
    }, {
      headers: { 'X-API-Key': 'f2ab3156bbbb65c7791c00131da5869b' }
    });
    console.log('Success:', res.data);
  } catch (err) {
    console.error('Error:', err.response?.data || err.message);
  }
}
test();
