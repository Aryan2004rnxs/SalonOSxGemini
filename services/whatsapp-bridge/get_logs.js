const axios = require('axios');

async function getLogs() {
  try {
    const res = await axios.get('https://api.ycloud.com/v2/whatsapp/messages?page=1&limit=5', {
      headers: { 'X-API-Key': 'f2ab3156bbbb65c7791c00131da5869b' }
    });
    console.log(JSON.stringify(res.data, null, 2));
  } catch (err) {
    console.error(err.response?.data || err.message);
  }
}
getLogs();
