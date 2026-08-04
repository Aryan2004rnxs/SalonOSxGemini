require('dotenv').config();
const axios = require('axios');

async function run() {
    try {
        const res = await axios.get('https://api.ycloud.com/v2/whatsapp/messages/6a71b4dc1936327b258ba9a6', {
            headers: { 'X-API-Key': process.env.YCLOUD_API_KEY }
        });
        console.log(JSON.stringify(res.data, null, 2));
    } catch (e) {
        console.error(e.response?.data || e.message);
    }
}
run();
