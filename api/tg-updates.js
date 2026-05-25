const fetch = require('node-fetch');

// Returns chatId only for the session that matches the unique token.
// Token is the deep-link payload: t.me/Bot?start=TOKEN → Telegram sends "/start TOKEN".
// `since` (Unix seconds) filters out messages sent before polling started.
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) return res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN not set' });

  const { token, since } = req.query;
  if (!token) return res.status(400).json({ error: 'Missing token' });
  const sinceTs = parseInt(since, 10) || 0;

  try {
    // Fetch up to 100 updates (Telegram max per call without offset)
    const r = await fetch(
      `https://api.telegram.org/bot${botToken}/getUpdates?limit=100&allowed_updates=["message"]`
    );
    const data = await r.json();
    if (!data.ok) return res.status(500).json({ error: data.description });

    const updates = data.result || [];
    // Search newest-first; only accept messages sent after polling began
    for (let i = updates.length - 1; i >= 0; i--) {
      const msg = updates[i]?.message;
      if (!msg?.text) continue;
      if (sinceTs && msg.date < sinceTs) continue; // too old — skip

      const parts = msg.text.trim().split(/\s+/);
      const cmd = parts[0].split('@')[0]; // strip @BotName if present
      const payload = parts[1] || '';
      if (cmd === '/start' && payload === token) {
        return res.json({
          chatId: msg.chat.id,
          username: msg.chat.username || msg.chat.first_name || 'User',
        });
      }
    }
    res.json({ chatId: null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
