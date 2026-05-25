const fetch = require('node-fetch');

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const { inputMint, outputMint, amount, slippageBps = 50 } = req.query;
  if (!inputMint || !outputMint || !amount) {
    return res.status(400).json({ error: 'Missing params' });
  }

  const apiKey = (process.env.JUPITER_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(500).json({ error: 'JUPITER_API_KEY not configured' });
  }

  try {
    const url = `https://api.jup.ag/swap/v1/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&restrictIntermediateTokens=true`;
    const r = await fetch(url, { headers: { 'x-api-key': apiKey } });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
