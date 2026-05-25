const fetch = require('node-fetch');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return res.status(500).json({ error: 'no token' });
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const d = await r.json();
    res.json({ username: d.result?.username || '' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
