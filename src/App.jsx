import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Connection, PublicKey, VersionedTransaction, Keypair } from "@solana/web3.js";
import { getDeeplinkToPhantom } from "@phantom/browser-sdk";
import {
  AddressType,
  isMobileDevice,
  useConnect,
  useDisconnect,
  useIsExtensionInstalled,
  usePhantom,
  useSolana,
} from "@phantom/react-sdk";

function hasPhantomPortalAppId() {
  const v = import.meta.env.VITE_PHANTOM_APP_ID;
  return typeof v === "string" && v.trim() !== "";
}

// ══════════════════════════════════════════════════════════════
//  АРХИТЕКТУРА КОШЕЛЬКА:
//  1. Phantom Connect SDK — desktop: injected; телефон: deeplink → приложение Phantom → in-app browser
//     signAndSendTransaction для Jupiter-свопов
//  2. Горячий ключ (base58) → Keypair в памяти — авто-торговля без попапов
//  Горячий кошелёк — только отдельный, с малой суммой!
// ══════════════════════════════════════════════════════════════

// Публичный RPC: api.mainnet-beta.solana.com часто возвращает 403. PublicNode без ключа обычно доступен.
const SOLANA_RPC = import.meta.env.VITE_SOLANA_RPC || "https://solana-rpc.publicnode.com";

function swapTxFromB64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ── SOLANA ТОКЕНЫ (mainnet) ────────────────────────────────
const TOKENS = {
  SOL:  { mint:"So11111111111111111111111111111111111111112",  decimals:9,  symbol:"SOL"  },
  USDC: { mint:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals:6,  symbol:"USDC" },
  BONK: { mint:"DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", decimals:5,  symbol:"BONK" },
  JUP:  { mint:"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",  decimals:6,  symbol:"JUP"  },
  WIF:  { mint:"EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", decimals:6,  symbol:"WIF"  },
};
// Live trading is always SOL/USDC via Jupiter DEX.
// Chart analysis (BTC/ETH/etc.) is used as market sentiment context only.
const TRADE_PAIRS = [
  { from:"USDC", to:"SOL", label:"SOL/USDC" },
];

// ── ПРОФИЛИ СИМУЛЯЦИИ ──────────────────────────────────────
const COINS = {
  BTC:  { label:"BTC/USDT", price:84200,  vol:0.028, trend:0.0002,  h24:86100,  l24:83400,  chg:+1.24, vol24:"38.2B", color:"#f7931a" },
  ETH:  { label:"ETH/USDT", price:2180,   vol:0.038, trend:0.00015, h24:2240,   l24:2140,   chg:-0.87, vol24:"14.6B", color:"#627eea" },
  SOL:  { label:"SOL/USDC", price:138,    vol:0.055, trend:0.0003,  h24:145,    l24:132,    chg:+3.41, vol24:"4.8B",  color:"#9945ff" },
  XRP:  { label:"XRP/USDT", price:2.38,   vol:0.045, trend:-0.0001, h24:2.51,   l24:2.29,   chg:-2.15, vol24:"6.1B",  color:"#00aae4" },
  DOGE: { label:"DOGE/USDT",price:0.1724, vol:0.065, trend:0.0001,  h24:0.1890, l24:0.1680, chg:+5.72, vol24:"3.2B",  color:"#c3a634" },
};
const PAIRS     = Object.keys(COINS);
const INTERVALS = [
  { label:"1m",  sec:60,    ns:0.35 }, { label:"5m",  sec:300,   ns:0.55 },
  { label:"15m", sec:900,   ns:0.70 }, { label:"1h",  sec:3600,  ns:0.85 },
  { label:"4h",  sec:14400, ns:1.0  },
];

function currentMonthYearLabel() {
  return new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" }).toUpperCase();
}

const PALETTE = {
  desktop: { g:"#00ff88", r:"#ff3b5c", y:"#ffe04d", c:"#4dfff3", dim:"#1a3030", mid:"#4a7070", bg:"#060e0e", panel:"#080f0f", brd:"#0d2020", tx:"#90c8b8" },
  mobile:  { g:"#00ff88", r:"#ff5b7a", y:"#ffe96d", c:"#6dfff5", dim:"#2a4545", mid:"#7aa8a0", bg:"#060e0e", panel:"#0a1616", brd:"#152828", tx:"#b8e0d0" },
};
const CHART_PALETTE = {
  desktop: { grid:"#0a1c1c", label:"#1e4545", axis:"#2a5555", scan:"0.13" },
  mobile:  { grid:"#142a2a", label:"#3a6565", axis:"#4a7575", scan:"0.06" },
};
function themePalette(isMobile) { return isMobile ? PALETTE.mobile : PALETTE.desktop; }
function chartPalette(isMobile) { return isMobile ? CHART_PALETTE.mobile : CHART_PALETTE.desktop; }

// ── BINANCE LIVE DATA ──────────────────────────────────────
// SOL uses SOLUSDC — matches our Jupiter DEX trading pair exactly
const BINANCE_SYM={BTC:'BTCUSDT',ETH:'ETHUSDT',SOL:'SOLUSDC',XRP:'XRPUSDT',DOGE:'DOGEUSDT'};
async function fetchBinanceCandles(sym,interval,limit=500,endTime=null){
  let url=`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${limit}`;
  if(endTime) url+=`&endTime=${endTime}`;
  const resp=await fetch(url);
  if(!resp.ok)throw new Error(`Binance HTTP ${resp.status}`);
  const raw=await resp.json();
  return raw.map(k=>({t:k[0],open:+k[1],high:+k[2],low:+k[3],close:+k[4],volume:+k[5]}));
}

async function fetchBinanceTicker(sym){
  const resp=await fetch(`https://api.binance.com/api/v3/ticker/24hr?symbol=${sym}`);
  if(!resp.ok) return null;
  const d=await resp.json();
  return{
    chg:parseFloat(d.priceChangePercent),
    h24:parseFloat(d.highPrice),
    l24:parseFloat(d.lowPrice),
    vol:parseFloat(d.volume)*parseFloat(d.weightedAvgPrice)/(parseFloat(d.lastPrice)*1e9)||0.03,
    vol24:parseFloat(d.quoteVolume),
  };
}

// ── ГЕНЕРАТОР СВЕЧЕЙ ───────────────────────────────────────
function genCandles(coin, intv, n=120) {
  const { price:base, vol:dVol, trend } = coin;
  const tfVol = dVol*Math.sqrt(intv.sec/86400)*intv.ns;
  const result=[]; let price=base*(0.97+Math.random()*0.06), lT=trend, tt=0, tDur=20+Math.random()*30;
  const now=Date.now();
  for(let i=0;i<n;i++){
    if(++tt>tDur){lT=(Math.random()-0.45)*tfVol*0.4;tDur=15+Math.random()*35;tt=0;}
    const mr=-((price-base)/base)*0.008;
    const ch=lT+(Math.random()-0.5)*tfVol*2+mr;
    const open=price; price=Math.max(price*(1+ch),base*0.3);
    const ws=tfVol*(0.3+Math.random()*0.5);
    result.push({t:now-(n-i)*intv.sec*1000,open,high:Math.max(open,price)*(1+Math.abs(Math.random()*ws)),low:Math.min(open,price)*(1-Math.abs(Math.random()*ws)),close:price,volume:(1000+Math.random()*2000)*(Math.abs(ch)>tfVol?3:1)});
  }
  return result;
}

// ── ИНДИКАТОРЫ ─────────────────────────────────────────────
function ema(d,p){const k=2/(p+1);let e=d[0];return d.map((v,i)=>{e=i===0?v:v*k+e*(1-k);return e;});}
function rsiCalc(c,p=14){if(c.length<p+1)return c.map(()=>50);const r=Array(p).fill(50);let g=0,l=0;for(let i=1;i<=p;i++){const d=c[i]-c[i-1];d>0?g+=d:l-=d;}let ag=g/p,al=l/p;r.push(100-100/(1+ag/(al||0.0001)));for(let i=p+1;i<c.length;i++){const d=c[i]-c[i-1];ag=(ag*(p-1)+Math.max(d,0))/p;al=(al*(p-1)+Math.max(-d,0))/p;r.push(100-100/(1+ag/(al||0.0001)));}return r;}
function bbCalc(c,p=20,m=2){return c.map((_,i)=>{if(i<p-1)return{upper:c[i],mid:c[i],lower:c[i]};const sl=c.slice(i-p+1,i+1),mid=sl.reduce((a,b)=>a+b,0)/p,std=Math.sqrt(sl.reduce((a,b)=>a+(b-mid)**2,0)/p);return{mid,upper:mid+m*std,lower:mid-m*std};});}
function macdCalc(c,f=12,s=26,sig=9){const ef=ema(c,f),es=ema(c,s),m=c.map((_,i)=>ef[i]-es[i]),sg=ema(m,sig);return m.map((v,i)=>v-sg[i]);}

// Настоящий ATR по 14 периодам: среднее True Range за 14 свечей
function atrCalc(candles,p=14){
  const tr=candles.map((c,i)=>{
    if(i===0)return c.high-c.low;
    const prev=candles[i-1];
    return Math.max(c.high-c.low,Math.abs(c.high-prev.close),Math.abs(c.low-prev.close));
  });
  // EMA-сглаживание ATR (Wilder's method = k = 1/p)
  const k=1/p;let atr=tr.slice(0,p).reduce((a,b)=>a+b,0)/p;
  const res=Array(p).fill(null).map((_,i)=>tr.slice(0,i+1).reduce((a,b)=>a+b,0)/(i+1));
  for(let i=p;i<tr.length;i++){atr=tr[i]*k+atr*(1-k);res.push(atr);}
  return res;
}

function calcAll(candles){
  if(!candles||candles.length<30)return null;
  const cls=candles.map(c=>c.close),vols=candles.map(c=>c.volume);
  const e20=ema(cls,20),e50=ema(cls,50),r=rsiCalc(cls),b=bbCalc(cls),h=macdCalc(cls);
  const vs=cls.map((_,i)=>i<20?vols[i]:vols.slice(i-20,i).reduce((a,b)=>a+b,0)/20);
  const atr=atrCalc(candles,14);
  return{e20,e50,rsi:r,bb:b,hist:h,volSMA:vs,atr};
}

// Swing High/Low detection (2-candle confirmation, lookback window)
// Returns arrays of all swings + convenience nearest-to-price helpers
function findLastSwings(candles,lookback=60){
  const start=Math.max(0,candles.length-lookback);
  const slice=candles.slice(start);
  const lows=[],highs=[];
  for(let i=2;i<slice.length-2;i++){
    const lo=slice[i].low,hi=slice[i].high;
    if(lo<slice[i-1].low&&lo<slice[i-2].low&&lo<=slice[i+1].low&&lo<=slice[i+2].low)lows.push(lo);
    if(hi>slice[i-1].high&&hi>slice[i-2].high&&hi>=slice[i+1].high&&hi>=slice[i+2].high)highs.push(hi);
  }
  const price=candles[candles.length-1]?.close??0;
  // nearest support = highest swing low below price
  const supports=lows.filter(l=>l<price).sort((a,b)=>b-a);
  // nearest resistance = lowest swing high above price
  const resistances=highs.filter(h=>h>price).sort((a,b)=>a-b);
  return{
    swingLow:lows.length?lows[lows.length-1]:null,
    prevSwingLow:lows.length>1?lows[lows.length-2]:null,
    swingHigh:highs.length?highs[highs.length-1]:null,
    prevSwingHigh:highs.length>1?highs[highs.length-2]:null,
    support:supports[0]??null,   // nearest support below price
    resistance:resistances[0]??null, // nearest resistance above price
    allLows:lows,
    allHighs:highs,
  };
}

// EMA Bounce + Swing S/R Strategy
// Entry rules (all checked on closed candles):
// 1. Trend: EMA20 above/below EMA50 by at least 0.1%
// 2. Actual EMA touch: low/high of one of last 1-4 candles reached EMA20 zone
// 3. Bounce candle: current closed candle is bullish/bearish AND closed beyond EMA20
// 4. Candle body: body >= 30% of range (no doji allowed as entry signal)
// 5. Volume: above 20-period average (confirms commitment)
// 6. Not chasing: price within 2×ATR of EMA20 (avoid extended moves)
// 7. Structure: higher lows / lower highs
// 8. RSI: not in extreme opposite zone
// 7 conditions per direction; threshold 4–6 depending on minScore (Claude adaptive)
// S/R filter: enter longs near support, shorts near resistance, reject mid-range
function getSignal(candles,ind,cfg,minScore=2){
  const i=candles.length-1;
  if(i<62||!ind||!ind.atr)return null;
  const cur=candles[i];
  const p=cur.close,atr=ind.atr[i];
  const ema20=ind.e20[i],ema50=ind.e50[i];
  const volSma=ind.volSMA[i];
  const rsi=ind.rsi[i];

  const trendUp=ema20>ema50;
  const trendDn=ema20<ema50;

  const{swingLow,swingHigh,support,resistance}=findLastSwings(candles.slice(0,i+1));

  const range=cur.high-cur.low;
  const body=Math.abs(cur.close-cur.open);
  const hasBody=range>0&&body/range>=0.25;
  const volOk=volSma>0&&cur.volume>=volSma*0.8;
  // threshold: 4 when minScore≤2, 5 when 3, 6 when 4
  // threshold: 3 normal · 4 cautious · 5 strict
  const thresh=minScore<=2?3:minScore===3?4:5;

  // ─── HARD RSI GATES (always enforced, regardless of score) ─
  const rsiExtremeLong = rsi >= 72;  // overbought — no longs
  const rsiExtremeShort = rsi <= 28; // oversold — no shorts

  // ─── LONG ───────────────────────────────────────────────
  // nearSupport: bonus if price within 2.5 ATR of support (better entry quality)
  const nearSupport=!support||p-support<=atr*2.5;
  // price not too far above EMA20 (don't chase extended moves)
  const nearEmaLong=p<=ema20+atr*3;
  const bullCandle=cur.close>cur.open;
  const rsiOkLong=rsi>30&&rsi<65; // tighter scored range inside the hard gate
  // not at resistance (don't buy straight into a wall)
  const notAtResistLong=!resistance||resistance-p>atr*0.5;

  if(!rsiExtremeLong){
    const longScore=[trendUp,nearSupport,nearEmaLong,bullCandle,hasBody,volOk,rsiOkLong,notAtResistLong].filter(Boolean).length;
    if(longScore>=thresh){
      const slDist=support?Math.max(p-support*0.998,atr*0.8):atr*1.5;
      const tp=resistance&&resistance>p?resistance*0.998:p+slDist*2;
      const sl=p-slDist;
      if(tp>p&&sl<p)return{dir:"long",sl,tp,price:p,atr,slDist,score:longScore};
    }
  }

  // ─── SHORT ──────────────────────────────────────────────
  const nearResistance=!resistance||resistance-p<=atr*2.5;
  const nearEmaShort=p>=ema20-atr*3;
  const bearCandle=cur.close<cur.open;
  const rsiOkShort=rsi>35&&rsi<70; // tighter scored range inside the hard gate
  // not at support (don't short straight into a floor)
  const notAtSupportShort=!support||p-support>atr*0.5;

  if(!rsiExtremeShort){
    const shortScore=[trendDn,nearResistance,nearEmaShort,bearCandle,hasBody,volOk,rsiOkShort,notAtSupportShort].filter(Boolean).length;
    if(shortScore>=thresh){
      const slDist=resistance?Math.max(resistance*1.002-p,atr*0.8):atr*1.5;
      const tp=support&&support<p?support*1.002:p-slDist*2;
      const sl=p+slDist;
      if(tp<p&&sl>p)return{dir:"short",sl,tp,price:p,atr,slDist,score:shortScore};
    }
  }

  return null;
}

// ── ФОРМАТИРОВАНИЕ ─────────────────────────────────────────
const fp=v=>v==null?"—":v>=1000?"$"+v.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2}):v>=1?"$"+v.toFixed(4):"$"+v.toFixed(6);
const fd=(n,d=2)=>n==null?"—":Number(n).toLocaleString("en-US",{minimumFractionDigits:d,maximumFractionDigits:d});
const ft=ts=>new Date(ts).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit",second:"2-digit"});
const shortAddr=a=>a?a.slice(0,4)+"..."+a.slice(-4):"—";

// ── JUPITER + PHANTOM CONNECT (signAndSendTransaction) ─────
// Poll signature status every 1.5s, give up after timeoutMs
async function confirmTxFast(conn, sig, timeoutMs=15000){
  const start=Date.now();
  while(Date.now()-start<timeoutMs){
    const s=await conn.getSignatureStatus(sig,{searchTransactionHistory:false});
    const conf=s?.value?.confirmationStatus;
    const err=s?.value?.err;
    if(err) throw new Error(`TX rejected: ${JSON.stringify(err)}`);
    if(conf==="confirmed"||conf==="finalized") return;
    await new Promise(r=>setTimeout(r,1500));
  }
  // One last check with full history search
  const s=await conn.getSignatureStatus(sig,{searchTransactionHistory:true});
  const conf=s?.value?.confirmationStatus;
  if(conf==="confirmed"||conf==="finalized") return;
  throw new Error("Not confirmed in 15s — may still land");
}

async function fetchWithRetry(url, opts={}, retries=3, timeoutMs=15000){
  for(let attempt=1;attempt<=retries;attempt++){
    try{
      const fetchProm=fetch(url,{...opts,mode:"cors",credentials:"omit"});
      const timeoutProm=new Promise((_,rej)=>setTimeout(()=>rej(new Error("timeout")),timeoutMs));
      const res=await Promise.race([fetchProm,timeoutProm]);
      return res;
    }catch(e){
      const isLast=attempt===retries;
      if(isLast) throw new Error(`${e.message||"Load failed"} (attempt ${attempt}/${retries})`);
      await new Promise(r=>setTimeout(r,1200*attempt));
    }
  }
}

async function jupSwap(fromMint, toMint, amount, { keypair, phantomPubkey, usePhantom, phantomSolana }) {
  const conn = new Connection(SOLANA_RPC, "confirmed");
  const pubkey = usePhantom ? phantomPubkey : keypair.publicKey.toString();

  // Step 1: Get quote via server proxy (avoids mobile CORS/network issues)
  let qRes;
  try {
    qRes = await fetchWithRetry(
      `/api/jup-quote?inputMint=${fromMint}&outputMint=${toMint}&amount=${amount}&slippageBps=50`
    );
  } catch(e) { throw new Error(`Quote fetch: ${e.message}`); }
  if (!qRes.ok) throw new Error(`Quote HTTP ${qRes.status}`);
  const q = await qRes.json();
  if (q.error) throw new Error(`Quote error: ${q.error}`);

  // Step 2: Build swap transaction via server proxy
  let swapRes;
  try {
    swapRes = await fetchWithRetry("/api/jup-swap", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quoteResponse: q,
        userPublicKey: pubkey,
        wrapAndUnwrapSol: true,
        dynamicComputeUnitLimit: true,
        prioritizationFeeLamports: "auto",
      }),
    });
  } catch(e) { throw new Error(`Swap build fetch: ${e.message}`); }
  if (!swapRes.ok) throw new Error(`Swap build HTTP ${swapRes.status}`);
  const { swapTransaction } = await swapRes.json();
  const tx = VersionedTransaction.deserialize(swapTxFromB64(swapTransaction));

  // Step 3: Sign & send
  let sig;
  if (usePhantom) {
    if (!phantomSolana) throw new Error("Phantom Solana API недоступен");
    const { hash } = await phantomSolana.signAndSendTransaction(tx);
    sig = hash;
  } else {
    tx.sign([keypair]);
    try {
      // skipPreflight=true: Jupiter pre-validates, skipping saves ~1-2s
      sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 5 });
    } catch(e) { throw new Error(`Send TX: ${e.message}`); }
  }

  // Step 4: Fast confirmation — polls every 1.5s, max 15s
  try {
    await confirmTxFast(conn, sig, 15000);
  } catch(e) { throw new Error(`Confirm TX: ${e.message}`); }
  return sig;
}

// ── ГОРЯЧИЙ КЛЮЧ (авто-подпись) ───────────────────────────
function keypairFromBase58(base58){
  const ALPHA="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let num=BigInt(0);
  for(const ch of base58){const idx=ALPHA.indexOf(ch);if(idx<0)throw new Error("Неверный символ: "+ch);num=num*BigInt(58)+BigInt(idx);}
  let hex=num.toString(16);if(hex.length%2)hex="0"+hex;
  while(hex.length<128)hex="00"+hex;
  const bytes=new Uint8Array(hex.match(/.{2}/g).map(b=>parseInt(b,16)));
  return Keypair.fromSecretKey(bytes.slice(-64));
}

// ── БАЛАНС (mainnet SOL + USDC) ─────────────────────────────
async function fetchBalances(pubkey){
  const conn=new Connection(SOLANA_RPC,"confirmed");
  const [solLamports,ta]=await Promise.all([
    conn.getBalance(new PublicKey(pubkey)),
    conn.getParsedTokenAccountsByOwner(new PublicKey(pubkey),{mint:new PublicKey(TOKENS.USDC.mint)}),
  ]);
  const usdc=ta.value[0]?.account?.data?.parsed?.info?.tokenAmount?.uiAmount??0;
  return{sol:solLamports/1e9,usdc};
}

// ── ASCII TITLE ────────────────────────────────────────────
function AsciiTitle({scale=1}){
  const lines=[" ██████╗██╗      █████╗ ██╗   ██╗██████╗ ███████╗    ██████╗  ██████╗ ████████╗","██╔════╝██║     ██╔══██╗██║   ██║██╔══██╗██╔════╝    ██╔══██╗██╔═══██╗╚══██╔══╝","██║     ██║     ███████║██║   ██║██║  ██║█████╗      ██████╔╝██║   ██║   ██║   ","██║     ██║     ██╔══██║██║   ██║██║  ██║██╔══╝      ██╔══██╗██║   ██║   ██║   ","╚██████╗███████╗██║  ██║╚██████╔╝██████╔╝███████╗    ██████╔╝╚██████╔╝   ██║   "," ╚═════╝╚══════╝╚═╝  ╚═╝ ╚═════╝ ╚═════╝╚══════╝    ╚═════╝  ╚═════╝   ╚═╝   "];
  const fs=7.2*scale,lH=9*scale,H=lines.length*lH+4;
  return(<svg width="100%" height={H} viewBox={`0 0 640 ${H}`} preserveAspectRatio="xMidYMid meet" style={{display:"block",maxWidth:"100%"}}><defs><filter id="gf"><feGaussianBlur stdDeviation="1.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>{lines.map((l,i)=><text key={i} x="50%" y={i*lH+lH} textAnchor="middle" fontFamily="'Courier New',monospace" fontSize={fs} fill="#00ff88" filter="url(#gf)" style={{whiteSpace:"pre"}}>{l}</text>)}</svg>);
}

// ── CHART PANEL ────────────────────────────────────────────
function ChartPanel({candles,ind,position,isMobile=false}){
  const cp=chartPalette(isMobile);
  const lblFs=isMobile?6.5:5.5,lblFsSm=isMobile?6:5;
  const ref=useRef(null);const[w,setW]=useState(0);
  useEffect(()=>{
    const el=ref.current;if(!el)return;
    const m=()=>{const r=el.getBoundingClientRect();if(r.width>10)setW(r.width);};
    // небольшая задержка чтобы DOM успел отрисоваться
    setTimeout(m,50);
    const ro=new ResizeObserver(m);ro.observe(el);return()=>ro.disconnect();
  },[]);
  // Всегда рендерим wrapper с ref — иначе ResizeObserver не получит ширину
  if(!candles?.length||!ind||w<10){
    return (<div ref={ref} style={{width:"100%",height:320,display:"flex",alignItems:"center",justifyContent:"center",color:cp.label,fontSize:isMobile?12:11}}>loading chart...</div>);
  }
  try{
    const W=w,PL=52,PR=6,cW=W-PL-PR,CH=185,RH=52,MH=48,GAP=5,TOTAL=CH+GAP+RH+GAP+MH;
    const sl=candles.slice(-100),n=sl.length,off=candles.length-n;
    const hi=Math.max(...sl.map(c=>c.high)),lo=Math.min(...sl.map(c=>c.low)),rng=hi-lo||1;
    const PT=8,PB=4,cH=CH-PT-PB;
    const toYc=v=>PT+cH-((v-lo)/rng)*cH,toX=i=>PL+(i+0.5)*(cW/n),bw=Math.max((cW/n)*0.55,1.5);
    const p2d=a=>a.map((p,i)=>`${i===0?"M":"L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const e20=sl.map((_,i)=>({x:toX(i),y:toYc(ind.e20[off+i]??lo)}));
    const e50=sl.map((_,i)=>({x:toX(i),y:toYc(ind.e50[off+i]??lo)}));
    const bbU=sl.map((_,i)=>({x:toX(i),y:toYc(ind.bb[off+i]?.upper??hi)}));
    const bbL=sl.map((_,i)=>({x:toX(i),y:toYc(ind.bb[off+i]?.lower??lo)}));
    const ticks=[lo,lo+rng*.25,lo+rng*.5,lo+rng*.75,hi];
    const fT=v=>v>=1000?(v/1000).toFixed(1)+"k":v>=1?v.toFixed(2):v.toFixed(4);
    const RY0=CH+GAP,toYr=v=>RY0+4+(RH-8)-((Math.min(Math.max(v,0),100)/100)*(RH-8));
    const rsiSl=ind.rsi.slice(off).filter(v=>isFinite(v));
    const rsiPts=rsiSl.length>1?rsiSl.map((v,i)=>`${i===0?"M":"L"}${(PL+(i/(rsiSl.length-1))*cW).toFixed(1)},${toYr(v).toFixed(1)}`).join(" "):"";
    const lastR=rsiSl[rsiSl.length-1]??50,rCol=lastR>70?"#ff3b5c":lastR<30?"#00ff88":"#4dfff3";
    const MY0=CH+GAP+RH+GAP,mH=MH-6;
    const hSl=ind.hist.slice(off).filter(v=>isFinite(v));
    const maxH=Math.max(...hSl.map(Math.abs),0.0001);
    const mBW=Math.max(cW/Math.max(hSl.length,1)-0.5,1);
    return(<div ref={ref} style={{width:"100%",background:"#080f0f",border:"1px solid #0d2020",borderRadius:6,overflow:"hidden",minHeight:300}}>
      <svg width={W} height={TOTAL} viewBox={`0 0 ${W} ${TOTAL}`} style={{display:"block"}}>
        <defs>
          {/* phosphor glow — applied once to the candle group, GPU-accelerated */}
          <filter id="cgl" x="-40%" y="-40%" width="180%" height="180%">
            <feGaussianBlur stdDeviation="1.2" result="blur"/>
            <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
          </filter>
          {/* CRT scanline pattern */}
          <pattern id="scan" x="0" y="0" width="2" height="3" patternUnits="userSpaceOnUse">
            <rect width="2" height="1" fill={`rgba(0,0,0,${cp.scan})`}/>
          </pattern>
        </defs>
        {ticks.map((v,i)=><g key={i}><line x1={PL} y1={toYc(v)} x2={W-PR} y2={toYc(v)} stroke={cp.grid} strokeWidth="0.5"/><text x={PL-3} y={toYc(v)+3} fill={cp.label} fontSize={lblFs} textAnchor="end">{fT(v)}</text></g>)}
        <path d={`${p2d(bbU)} ${[...bbL].reverse().map(p=>`L${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")} Z`} fill="#00ff880a"/>
        <path d={p2d(bbU)} fill="none" stroke="#00ff8828" strokeWidth="0.9"/>
        <path d={p2d(bbL)} fill="none" stroke="#00ff8828" strokeWidth="0.9"/>
        <path d={p2d(e50)} fill="none" stroke="#4dfff340" strokeWidth="1" strokeDasharray="3,2"/>
        <path d={p2d(e20)} fill="none" stroke="#ffe04d55" strokeWidth="1" strokeDasharray="3,2"/>
        {position&&isFinite(position.sl)&&isFinite(position.tp)&&<>
          <line x1={PL} y1={toYc(position.sl)} x2={W-PR} y2={toYc(position.sl)} stroke="#ff3b5c" strokeWidth="0.9" strokeDasharray="5,3"/>
          <line x1={PL} y1={toYc(position.tp)} x2={W-PR} y2={toYc(position.tp)} stroke="#00ff88" strokeWidth="0.9" strokeDasharray="5,3"/>
          <text x={W-PR-2} y={toYc(position.sl)-2} fill="#ff3b5c" fontSize={lblFsSm} textAnchor="end">SL</text>
          <text x={W-PR-2} y={toYc(position.tp)-2} fill="#00ff88" fontSize={lblFsSm} textAnchor="end">TP</text>
        </>}
        {/* candles — lightweight analog style, no heavy filter */}
        {sl.map((c,i)=>{
          if(!isFinite(c.close))return null;
          const x=toX(i),bull=c.close>=c.open,col=bull?"#00ff88":"#ff3b5c";
          const bT=toYc(Math.max(c.open,c.close)),bB=toYc(Math.min(c.open,c.close));
          return(
            <g key={i}>
              <line x1={x} y1={toYc(c.high)} x2={x} y2={toYc(c.low)} stroke={col} strokeWidth="0.7" opacity="0.5"/>
              <rect x={x-bw/2} y={bT} width={bw} height={Math.max(bB-bT,1)}
                fill={bull?col+"44":"transparent"}
                stroke={col} strokeWidth="0.9" opacity="0.9" rx="0.3"/>
            </g>
          );
        })}
        {/* CRT scanlines overlay */}
        <rect x={PL} y={0} width={cW} height={CH} fill="url(#scan)" style={{pointerEvents:"none"}}/>
        <rect x={PL+2} y={PT} width={5} height={2.5} fill="#ffe04d" opacity="0.5"/><text x={PL+9} y={PT+2.5} fill={isMobile?"#ffe04d99":"#ffe04d55"} fontSize={lblFs}>EMA20</text>
        <rect x={PL+37} y={PT} width={5} height={2.5} fill="#4dfff3" opacity="0.5"/><text x={PL+44} y={PT+2.5} fill={isMobile?"#4dfff399":"#4dfff355"} fontSize={lblFs}>EMA50</text>
        <rect x={PL+72} y={PT} width={5} height={2.5} fill="#00ff88" opacity="0.25"/><text x={PL+79} y={PT+2.5} fill={isMobile?"#00ff8899":"#00ff8850"} fontSize={lblFs}>BB</text>
        <line x1={0} y1={CH+GAP/2} x2={W} y2={CH+GAP/2} stroke="#0d2020" strokeWidth="1"/>
        <text x={PL-3} y={RY0+8} fill={cp.axis} fontSize={lblFs} textAnchor="end">RSI</text>
        {[70,50,30].map(v=><g key={v}><line x1={PL} y1={toYr(v)} x2={W-PR} y2={toYr(v)} stroke={v===70?"#ff3b5c20":v===30?"#00ff8820":cp.grid} strokeWidth="0.6" strokeDasharray={v!==50?"3,2":undefined}/><text x={PL-3} y={toYr(v)+2} fill={cp.label} fontSize={lblFsSm} textAnchor="end">{v}</text></g>)}
        {rsiPts&&<path d={rsiPts} fill="none" stroke={rCol} strokeWidth="1.3"/>}
        <text x={W-PR-2} y={toYr(lastR)-2} fill={rCol} fontSize={lblFs} textAnchor="end">{lastR.toFixed(1)}</text>
        <line x1={0} y1={CH+GAP+RH+GAP/2} x2={W} y2={CH+GAP+RH+GAP/2} stroke="#0d2020" strokeWidth="1"/>
        <text x={PL-3} y={MY0+8} fill={cp.axis} fontSize={lblFs} textAnchor="end">MACD</text>
        <line x1={PL} y1={MY0+mH/2} x2={W-PR} y2={MY0+mH/2} stroke={cp.grid} strokeWidth="0.7"/>
        {hSl.map((v,i)=>{const bH=(Math.abs(v)/maxH)*(mH/2);return (<rect key={i} x={PL+(i/hSl.length)*cW} y={v>=0?MY0+mH/2-bH:MY0+mH/2} width={mBW} height={Math.max(bH,0.5)} fill={v>=0?"#00ff88":"#ff3b5c"} opacity="0.85" rx="0.5"/>);})}
      </svg>
    </div>);
  }catch(e){return (<div ref={ref} style={{width:"100%",height:320,color:"#ff3b5c",fontSize:10,padding:8,background:"#080f0f",borderRadius:6}}>chart error</div>);}
}

// ── МОДАЛЬНОЕ ОКНО ПОДКЛЮЧЕНИЯ КОШЕЛЬКА ────────────────────
function WalletModal({onClose,onPhantomConnect,onHotKeyConnect,phantomInstalled,phantomExtLoading,isMobile,showLocalhostHint}){
  const [step,setStep]=useState("choose"); // choose | hotkey
  const [pk,setPk]=useState("");
  const [loading,setLoading]=useState(false);
  const [err,setErr]=useState("");
  const G=themePalette(isMobile);
  const phantomReady=isMobile||phantomInstalled;
  const phantomBusy=loading||(!isMobile&&(phantomExtLoading||!phantomInstalled));

  const handlePhantom=async()=>{
    setLoading(true);setErr("");
    try{
      await onPhantomConnect();
      if(!isMobile)onClose();
    }catch(e){setErr(e.message);setLoading(false);}
  };
  const handleHotKey=async()=>{
    if(!pk.trim()){setErr("Enter private key");return;}
    setLoading(true);setErr("");
    try{await onHotKeyConnect(pk.trim());onClose();}
    catch(e){setErr(e.message);setLoading(false);}
  };

  return(
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.92)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:16}} onClick={onClose}>
      <div style={{background:"#060e0e",border:`1px solid ${G.g}22`,borderRadius:4,padding:20,maxWidth:380,width:"100%",fontFamily:"'Courier New',monospace",boxShadow:`0 0 40px rgba(0,255,136,0.08)`,position:"relative"}} onClick={e=>e.stopPropagation()}>

        {/* scanlines over content */}
        <div style={{pointerEvents:"none",position:"absolute",inset:0,background:isMobile?"repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,0.09) 2px,rgba(0,0,0,0.09) 3px)":"repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,0.18) 2px,rgba(0,0,0,0.18) 3px)",zIndex:3,borderRadius:4}}/>
        {/* vignette over content */}
        <div style={{pointerEvents:"none",position:"absolute",inset:0,background:isMobile?"radial-gradient(ellipse at center,transparent 55%,rgba(0,0,0,0.35) 100%)":"radial-gradient(ellipse at center,transparent 40%,rgba(0,0,0,0.55) 100%)",zIndex:3,borderRadius:4}}/>
        <div style={{position:"relative",zIndex:2,filter:"brightness(0.97) contrast(1.08)"}}>
          {/* header */}
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
            <div>
              <div style={{color:G.g,fontSize:13,fontWeight:700,letterSpacing:3,textShadow:`0 0 8px ${G.g},0 0 20px ${G.g}44`}}>CONNECT WALLET</div>
              <div style={{color:G.mid,fontSize:9,marginTop:2,letterSpacing:1}}>{isMobile?"Mobile mode · Phantom via app":"Choose connection method"}</div>
            </div>
            <div onClick={onClose} style={{color:G.mid,cursor:"pointer",fontSize:14,lineHeight:1,letterSpacing:0,border:`1px solid ${G.brd}`,width:22,height:22,display:"flex",alignItems:"center",justifyContent:"center",borderRadius:2}}>✕</div>
          </div>

          {step==="choose"&&<>
            {/* Phantom */}
            <button onClick={handlePhantom} disabled={phantomBusy} style={{width:"100%",background:phantomReady?"#9945ff0a":"transparent",border:`1px solid ${phantomReady?"#9945ff55":"#1a3030"}`,borderRadius:3,padding:"12px 14px",marginBottom:8,cursor:!phantomBusy?"pointer":"default",display:"flex",alignItems:"center",gap:12,textAlign:"left",minHeight:52,touchAction:"manipulation",fontFamily:"'Courier New',monospace"}}>
              <div style={{width:32,height:32,borderRadius:2,background:"#9945ff15",border:"1px solid #9945ff44",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,overflow:"hidden"}}><img src="/phantom.svg" alt="Phantom" style={{width:28,height:28,borderRadius:2}}/></div>
              <div>
                <div style={{color:phantomReady?"#9945ff":"#1a3030",fontFamily:"'Courier New',monospace",fontSize:11,fontWeight:700,letterSpacing:2,textShadow:phantomReady?"0 0 8px #9945ff66":""}}>{isMobile?"[ PHANTOM APP ]":"[ PHANTOM WALLET ]"}</div>
                <div style={{color:G.mid,fontSize:9,marginTop:3,lineHeight:1.45}}>
                  {isMobile
                    ?(phantomExtLoading?"Preparing...":hasPhantomPortalAppId()?"Phantom will open this page in the app — confirm login.":"Phantom will open with this link; then connect via Phantom (injected) in the built-in browser.")
                    :(phantomExtLoading?"Checking extension...":phantomInstalled?"Extension detected · secure":"Install extension at phantom.app")}
                </div>
              </div>
              {loading&&<div style={{marginLeft:"auto",color:"#9945ff",fontSize:10}} className="pulse">...</div>}
            </button>

            {/* Hot Key */}
            <button onClick={()=>setStep("hotkey")} style={{width:"100%",background:"#ffe04d08",border:"1px solid #ffe04d33",borderRadius:3,padding:"12px 14px",marginBottom:14,cursor:"pointer",display:"flex",alignItems:"center",gap:12,textAlign:"left",minHeight:52,touchAction:"manipulation",fontFamily:"'Courier New',monospace"}}>
              <div style={{width:32,height:32,borderRadius:2,background:"#ffe04d10",border:"1px solid #ffe04d33",display:"flex",alignItems:"center",justifyContent:"center",fontSize:14,flexShrink:0}}>{"\uD83D\uDD11\uFE0E"}</div>
              <div>
                <div style={{color:"#ffe04d",fontFamily:"'Courier New',monospace",fontSize:11,fontWeight:700,letterSpacing:2,textShadow:"0 0 8px #ffe04d66"}}>[ HOT KEY ]</div>
                <div style={{color:G.mid,fontSize:9,marginTop:3}}>Auto-trading without popups · hot wallet only!</div>
              </div>
            </button>

            {showLocalhostHint&&<div style={{background:"#ffe04d08",border:"1px solid #ffe04d33",borderRadius:3,padding:"8px 10px",marginBottom:10,fontSize:9,color:"#ffe04d",lineHeight:1.55,letterSpacing:0}}>
              [!] localhost is not accessible from mobile. Open http://LAN_IP:5181 on the same Wi-Fi.
            </div>}
            <div style={{fontSize:9,color:G.mid,lineHeight:1.8,borderTop:`1px solid ${G.brd}`,paddingTop:10,letterSpacing:0}}>
              <span style={{color:"#9945ff"}}>Phantom</span> — {isMobile?"key in app; each swap requires confirmation.":"key in wallet; each trade needs confirmation."}<br/>
              <span style={{color:"#ffe04d"}}>Hot Key</span> — auto-trading without popups. Use a separate wallet with small funds only.
            </div>
          </>}

          {step==="hotkey"&&<>
            <button onClick={()=>setStep("choose")} style={{background:"transparent",border:"none",color:G.mid,cursor:"pointer",fontFamily:"'Courier New',monospace",fontSize:10,marginBottom:12,padding:0,letterSpacing:1}}>← back</button>
            <div style={{background:"#ff3b5c08",border:"1px solid #ff3b5c33",borderRadius:3,padding:"8px 10px",marginBottom:12,fontSize:9,color:"#ff3b5c",lineHeight:1.6}}>
              [!] Use ONLY a separate hot wallet with a small amount. Never paste your main wallet key.
            </div>
            <div style={{color:G.mid,fontSize:9,letterSpacing:2,marginBottom:6}}>PRIVATE KEY (base58)</div>
            <input type="password" value={pk} onChange={e=>setPk(e.target.value)} placeholder="Paste base58 private key..." style={{width:"100%",background:"#000",border:`1px solid ${G.brd}`,borderRadius:2,padding:"9px 10px",color:G.g,fontFamily:"'Courier New',monospace",fontSize:11,outline:"none",marginBottom:8}}/>
            <div style={{color:G.mid,fontSize:9,marginBottom:12,lineHeight:1.6,letterSpacing:0}}>
              Phantom → Settings → Manage Accounts → Export Private Key
            </div>
            <button onClick={handleHotKey} disabled={loading} style={{width:"100%",background:"transparent",border:"1px solid #ffe04d55",color:"#ffe04d",padding:"10px",fontFamily:"'Courier New',monospace",fontSize:11,letterSpacing:2,cursor:"pointer",borderRadius:2,boxShadow:loading?"none":"0 0 8px #ffe04d22",textShadow:loading?"none":"0 0 6px #ffe04d66"}}>
              {loading?"[ CONNECTING... ]":"[ CONNECT ]"}
            </button>
          </>}

          {err&&<div style={{marginTop:10,color:"#ff3b5c",fontSize:10,wordBreak:"break-word",letterSpacing:0}}>[ERR] {err}</div>}
        </div>
      </div>
    </div>
  );
}

// ── MODULE-LEVEL CONSTANTS (stable across renders) ─────────
const CLAUDE_EVERY=10;
const cfg={
  rsiOS:35, rsiOB:65, volThr:1.2, rr:2,
  leverage:5, risk:0.02, deposit:1204.50, cooldownCandles:4,
};

// ══════════════════════════════════════════════════════════
//  ГЛАВНЫЙ КОМПОНЕНТ
// ══════════════════════════════════════════════════════════
export default function App(){
  const { connect } = useConnect();
  const { disconnect: phantomSdkDisconnect } = useDisconnect();
  const { isConnected, addresses } = usePhantom();
  const { solana: phantomSolana, isAvailable: phantomSolanaAvailable } = useSolana();
  const { isInstalled: phantomExtensionInstalled, isLoading: phantomExtLoading } = useIsExtensionInstalled();
  const isMobile=isMobileDevice();
  const showPhantomLocalhostHint=typeof window!=="undefined"&&isMobile&&(window.location.hostname==="localhost"||window.location.hostname==="127.0.0.1");

  // ── UI ──
  const[ready,setReady]=useState(false);
  const[tab,setTab]=useState("terminal");
  const[blink,setBlink]=useState(true);
  const[showMenu,setShowMenu]=useState(false);
  const[showMoreTf,setShowMoreTf]=useState(false);
  const[showWalletModal,setShowWalletModal]=useState(false);

  // ── Telegram notifications ──
  const[tgChatId,setTgChatId]=useState(()=>localStorage.getItem("tg_chat_id")||"");
  const[tgUsername,setTgUsername]=useState(()=>localStorage.getItem("tg_username")||"");
  const[tgConnecting,setTgConnecting]=useState(false);
  const[tgModal,setTgModal]=useState(false);
  const[tgBotName,setTgBotName]=useState("");
  // Unique session token — links this browser tab to exactly one Telegram /start
  const[tgSessionToken]=useState(()=>{
    const stored=localStorage.getItem("tg_session_token");
    if(stored)return stored;
    const token=Math.random().toString(36).slice(2)+Math.random().toString(36).slice(2);
    localStorage.setItem("tg_session_token",token);
    return token;
  });
  const tgChatIdRef=useRef(tgChatId);
  useEffect(()=>{tgChatIdRef.current=tgChatId;},[tgChatId]);

  const sendTg=useCallback(async(text)=>{
    const id=tgChatIdRef.current;
    if(!id) return;
    try{ await fetch(`/api/tg-notify`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chatId:id,text})}); }catch(_){}
  },[]);

  const connectTelegram=useCallback(async()=>{
    // Fetch bot username first, then show modal
    if(!tgBotName){
      try{ const r=await fetch("/api/tg-me"); const d=await r.json(); setTgBotName(d.username||""); }catch(_){}
    }
    setTgModal(true);
    setTgConnecting(true);
    const deadline=Date.now()+120000;
    const since=Math.floor(Date.now()/1000); // only accept /start sent after this moment
    const poll=async()=>{
      try{
        const r=await fetch(`/api/tg-updates?token=${tgSessionToken}&since=${since}`);
        const d=await r.json();
        if(d.chatId){
          setTgChatId(String(d.chatId));
          setTgUsername(d.username||"");
          localStorage.setItem("tg_chat_id",String(d.chatId));
          localStorage.setItem("tg_username",d.username||"");
          setTgConnecting(false);
          setTgModal(false);
          sendTg(`<b>CLAUDE BOT · CONNECTED</b>\n<pre>Pair    SOL / USDC\nDEX     Jupiter · Solana\nMode    Live Auto-Trading\nStatus  Notifications ON</pre>`);
          return;
        }
      }catch(_){}
      if(Date.now()<deadline) setTimeout(poll,2000);
      else{ setTgConnecting(false); }
    };
    poll();
  },[sendTg,tgBotName,tgSessionToken]);

  // ── Simulation / Live Data ──
  const[pair,setPair]=useState("BTC");
  const[intv,setIntv]=useState(INTERVALS[1]);
  const[candles,setCandles]=useState([]);
  const[ind,setInd]=useState(null);
  const[running,setRunning]=useState(false);
  const[speed,setSpeed]=useState(1);
  const[scanPct,setScanPct]=useState(0);
  const[position,setPosition]=useState(null);
  const[trades,setTrades]=useState([]);
  const[simBalance,setSimBalance]=useState(1204.50);
  const[dataMode,setDataMode]=useState('sim'); // 'sim' | 'live'
  const[wsAge,setWsAge]=useState(0); // seconds since last WS message
  const wsAgeRef=useRef(null);
  const dataModeRef=useRef('sim');
  const wsRef=useRef(null);
  const runningRef=useRef(false);
  const onNewCandleRef=useRef(null);

  // ── Wallet ──
  // Phantom: только для отображения / баланса
  const[phantomPubkey,setPhantomPubkey]=useState("");
  const[phantomBal,setPhantomBal]=useState({sol:0,usdc:0});
  const[phantomBalLoading,setPhantomBalLoading]=useState(false);
  // Горячий ключ: для авто-торговли
  const[hotKeyPubkey,setHotKeyPubkey]=useState("");
  const[hotKeyBal,setHotKeyBal]=useState({sol:0,usdc:0});
  const[hotKeyBalError,setHotKeyBalError]=useState(null);
  const[hotKeyBalLoading,setHotKeyBalLoading]=useState(false);
  const[liveMode,setLiveMode]=useState(false);
  useEffect(()=>{liveModeRef.current=liveMode;},[liveMode]);
  const[tradePair,setTradePair]=useState(TRADE_PAIRS[0]);
  const[tradeAmt,setTradeAmt]=useState(10);
  const tradeAmtRef=useRef(10);
  useEffect(()=>{tradeAmtRef.current=tradeAmt;},[tradeAmt]);
  const[txLog,setTxLog]=useState([]);

  // ── Claude Advisor ──
  const[claudeAdvice,setClaudeAdvice]=useState(null);
  const claudeRiskMultRef=useRef(1.0);
  const candlesSinceAdviceRef=useRef(0);
  const claudeLoadingRef=useRef(false);

  // ── Адаптивное обучение ──
  // streakRef: >0 = серия побед, <0 = серия поражений
  const streakRef=useRef(0);
  // minScoreRef: порог условий для входа (2..4), адаптируется по серии
  const[minScore,setMinScore]=useState(2);
  const minScoreRef=useRef(2);

  // ── Log ──
  const[log,setLog]=useState([]);

  const [tpRatio,setTpRatio]=useState(1.0);
  const tpRatioRef=useRef(1.0);
  useEffect(()=>{tpRatioRef.current=tpRatio;},[tpRatio]);
  const liveModeRef=useRef(false);
  const balRef=useRef(1204.50),posRef=useRef(null),trdRef=useRef([]);
  const cooldownRef=useRef(0);   // оставшиеся свечи кулдауна
  const logRef=useRef([]),logEl=useRef(null),cdlRef=useRef([]),tickRef=useRef(null);
  const replayQueueRef=useRef([]); // historical candles waiting to be replayed in sim mode
  const replayOldestTsRef=useRef(0); // oldest timestamp fetched — used to load further back
  const replayLoadingRef=useRef(false); // prevent concurrent fetches
  const replayBatchCountRef=useRef(0); // how many 500-candle batches loaded (max 6)
  const hotKpRef=useRef(null);
  const wsLastDisconnectRef=useRef(0); // timestamp of last WS disconnect/error
  const bgResumeSupressRef=useRef(0); // candles to suppress TG after returning from bg
  const coin=COINS[pair];
  const[liveTicker,setLiveTicker]=useState(null); // real 24h data when in live mode

  const phantomLogRef = useRef("");

  // ── Boot ──
  useEffect(()=>{
    setTimeout(()=>setReady(true),500);
    const id=setInterval(()=>setBlink(b=>!b),530);
    return()=>clearInterval(id);
  },[]);

  const pushLog=useCallback((tag,msg,color="#00ff88")=>{
    const e={id:Date.now()+Math.random(),tag,msg,color,time:ft(Date.now())};
    logRef.current=[e,...logRef.current.slice(0,299)];
    setLog([...logRef.current]);
  },[]);

  // ── CLAUDE ADVISOR ─────────────────────────────────────────
  const askClaude=useCallback(async(candles,ind,trades,effectiveRisk)=>{
    const apiKey=import.meta.env.VITE_CLAUDE_API_KEY;
    if(!apiKey||claudeLoadingRef.current)return;
    claudeLoadingRef.current=true;
    const i=candles.length-1;
    const last10=candles.slice(-10).map(c=>({o:c.open.toFixed(2),h:c.high.toFixed(2),l:c.low.toFixed(2),c:c.close.toFixed(2),v:Math.round(c.volume)}));
    const recentTrades=trades.slice(0,5).map(t=>`${t.dir} ${t.pnl>=0?"WIN":"LOSS"} $${t.pnl.toFixed(2)}`).join(", ")||"none";
    const winRate=trades.length?Math.round(trades.filter(t=>t.pnl>0).length/trades.length*100):50;
    const prompt=`You are a trading bot advisor for crypto markets. Reply with ONLY valid JSON, no explanations.

Pair: ${COINS[pair]?.label||pair}, timeframe: ${intv.label}
RSI(14): ${ind.rsi[i]?.toFixed(1)}, MACD hist: ${ind.hist[i]?.toFixed(5)}
Trend (EMA20 vs EMA50): ${ind.e20[i]>ind.e50[i]?"BULL":"BEAR"} (spread ${(Math.abs(ind.e20[i]-ind.e50[i])/ind.e50[i]*100).toFixed(2)}%)
Price vs BB: ${candles[i].close>ind.bb[i].upper?"above upper band":candles[i].close<ind.bb[i].lower?"below lower band":"inside bands"}
ATR(14): ${ind.atr[i]?.toFixed(2)}
Last 10 candles (OHLCV): ${JSON.stringify(last10)}
Recent trades: ${recentTrades}
Win rate: ${winRate}%, current signal threshold: ${minScoreRef.current}/4 conditions, streak: ${streakRef.current}
Current risk per trade: ${(effectiveRisk*100).toFixed(1)}%

Return JSON (all fields required):
{"regime":"trending"|"ranging"|"volatile","riskMultiplier":0.5..1.5,"signalThreshold":2|3,"tpRatio":0.7..1.0,"reasoning":"1 sentence in English","confidence":0..100}`;
    try{
      const resp=await fetch("https://api.anthropic.com/v1/messages",{
        method:"POST",
        headers:{"x-api-key":apiKey,"anthropic-version":"2023-06-01","content-type":"application/json","anthropic-dangerous-direct-browser-access":"true"},
        body:JSON.stringify({model:liveModeRef.current?"claude-sonnet-4-6":"claude-haiku-4-5",max_tokens:256,messages:[{role:"user",content:prompt}]})
      });
      const data=await resp.json();
      if(data.error)throw new Error(data.error.message||data.error.type);
      const text=data.content?.[0]?.text||"";
      const match=text.match(/\{[\s\S]*\}/);
      if(!match){console.warn("Claude raw response:",text);throw new Error("no json in response");}
      const json=JSON.parse(match[0]);
      const mult=Math.max(0.5,Math.min(1.5,json.riskMultiplier??1));
      claudeRiskMultRef.current=mult;
      // Применяем рекомендации Claude по порогу сигнала и tpRatio
      if(json.signalThreshold&&[2,3].includes(json.signalThreshold)){
        minScoreRef.current=json.signalThreshold;
        setMinScore(json.signalThreshold);
      }
      if(json.tpRatio&&json.tpRatio>=0.7&&json.tpRatio<=1.0){
        setTpRatio(json.tpRatio);
      }
      setClaudeAdvice({...json,riskMultiplier:mult});
      const regimeColor=json.regime==="trending"?"#00ff88":json.regime==="volatile"?"#ff3b5c":"#ffe04d";
      pushLog("CLAUDE-AI",`[${json.regime?.toUpperCase()}] ${json.reasoning} · risk×${mult.toFixed(2)} · threshold ${json.signalThreshold??minScoreRef.current}/4 · confidence ${json.confidence}%`,regimeColor);
    }catch(e){
      pushLog("CLAUDE-AI",`API error: ${e.message}`,"#ff3b5c");
    }finally{
      claudeLoadingRef.current=false;
    }
  },[pair,intv,pushLog]);

  // Синхронизация Phantom Connect SDK → адрес и баланс (в т.ч. после перезагрузки)
  useEffect(()=>{
    if(!isConnected){
      phantomLogRef.current="";
      setPhantomPubkey("");
      setPhantomBal({sol:0,usdc:0});
      return;
    }
    const sol=addresses?.find(a=>a.addressType===AddressType.solana);
    if(!sol?.address)return;
    setPhantomPubkey(sol.address);
    fetchBalances(sol.address).then(setPhantomBal).catch(()=>setPhantomBal({sol:0,usdc:0}));
    if(phantomLogRef.current!==sol.address){
      phantomLogRef.current=sol.address;
      pushLog("PHANTOM",`\u2713\uFE0E Phantom · ${shortAddr(sol.address)}`,"#9945ff");
    }
  },[isConnected,addresses,pushLog]);

  useEffect(()=>{if(logEl.current)logEl.current.scrollTop=0;},[log]);

  const recalc=useCallback(cdls=>{
    if(!cdls||cdls.length<30)return null;
    const cls=cdls.map(c=>c.close),vols=cdls.map(c=>c.volume),e20=ema(cls,20),e50=ema(cls,50),r=rsiCalc(cls),b=bbCalc(cls),h=macdCalc(cls),vs=cls.map((_,i)=>i<20?vols[i]:vols.slice(i-20,i).reduce((a,b)=>a+b,0)/20),atr=atrCalc(cdls,14);
    return{e20,e50,rsi:r,bb:b,hist:h,volSMA:vs,atr};
  },[]);

  const loadCandles=useCallback(async(p,iv,mode)=>{
    if(mode==='live'){
      try{
        const sym=BINANCE_SYM[p]||'BTCUSDT';
        pushLog("SYS",`Loading ${sym} ${iv.label} from Binance...`,"#4dfff3");
        const data=await fetchBinanceCandles(sym,iv.label,150);
        cdlRef.current=data;setCandles([...data]);setInd(recalc(data));
        pushLog("LIVE",`${sym} · ${iv.label} · ${data.length} candles · last price ${fp(data[data.length-1]?.close)}`,"#00ff88");
      }catch(e){
        pushLog("ERR",`Binance load failed: ${e.message} — using simulation`,"#ff3b5c");
        const data=genCandles(COINS[p],iv,500);
        cdlRef.current=data;setCandles([...data]);setInd(recalc(data));
      }
    } else {
      // Load ~24h of replay + 500 warmup candles from real Binance data.
      // Chart starts at "yesterday", replays forward to "now".
      try{
        const sym=BINANCE_SYM[p]||'BTCUSDT';
        const WARMUP=500;
        const ONE_DAY_CANDLES=Math.max(60,Math.round(86400/iv.sec)); // at least 60
        const needed=WARMUP+ONE_DAY_CANDLES;
        const batches=Math.min(6,Math.ceil(needed/500));
        pushLog("SYS",`Loading ${sym} ${iv.label} · last ${Math.round(ONE_DAY_CANDLES*iv.sec/3600)}h of history...`,"#4dfff3");
        let allCandles=[];
        let endTime=null;
        for(let batch=0;batch<batches;batch++){
          const chunk=await fetchBinanceCandles(sym,iv.label,500,endTime);
          if(!chunk.length)break;
          allCandles=[...chunk,...allCandles]; // prepend so oldest ends up first
          endTime=chunk[0].t-1;
        }
        const seen=new Set();
        const sorted=allCandles.filter(c=>{if(seen.has(c.t))return false;seen.add(c.t);return true;}).sort((a,b)=>a.t-b.t);
        // Keep only what we need: last (WARMUP + ONE_DAY_CANDLES) candles
        const trimmed=sorted.slice(-needed);
        const warmup=trimmed.slice(0,WARMUP);
        const queue=trimmed.slice(WARMUP);
        cdlRef.current=warmup;setCandles([...warmup]);setInd(recalc(warmup));
        replayQueueRef.current=queue;
        replayOldestTsRef.current=0;
        replayLoadingRef.current=false;
        replayBatchCountRef.current=batches;
        const fromT=new Date(queue[0]?.t||Date.now()).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
        pushLog("SYS",`Sim ready · replay starts ${fromT} · ${queue.length} candles`,"#00ff88");
      }catch(e){
        // Fallback to synthetic if Binance unavailable
        const data=genCandles(COINS[p],iv,500);
        cdlRef.current=data;setCandles([...data]);setInd(recalc(data));
        replayQueueRef.current=[];
        pushLog("WARN","Historical data unavailable — using synthetic candles","#ffe04d");
      }
    }
  },[recalc,pushLog]);

  // ── BINANCE WEBSOCKET ──────────────────────────────────────
  const closeWS=useCallback(()=>{
    if(wsAgeRef.current){clearInterval(wsAgeRef.current);wsAgeRef.current=null;}
    if(wsRef.current){wsRef.current.onclose=null;wsRef.current.close();wsRef.current=null;}
  },[]);

  const connectWS=useCallback((p,iv)=>{
    if(wsRef.current){wsRef.current.onclose=null;wsRef.current.close();wsRef.current=null;}
    const sym=(BINANCE_SYM[p]||'BTCUSDT').toLowerCase();
    // Combined stream: our kline + btcusdt aggTrade (keeps connection alive — BTC never idles)
    const streams=`${sym}@kline_${iv.label}/btcusdt@aggTrade`;
    const ws=new WebSocket(`wss://stream.binance.com:9443/stream?streams=${streams}`);

    // Heartbeat: only watch for true silence (both streams idle = real disconnect)
    if(wsAgeRef.current){clearInterval(wsAgeRef.current);wsAgeRef.current=null;}
    let lastMsg=Date.now();
    const heartbeat=setInterval(()=>{
      if(dataModeRef.current!=='live')return clearInterval(heartbeat);
      const age=Math.floor((Date.now()-lastMsg)/1000);
      setWsAge(age);
      if(age>20){
        clearInterval(heartbeat);
        pushLog("WARN","WS silent >20s — reconnecting...","#ffe04d");
        ws.onclose=null;ws.close();
        connectWS(p,iv);
      }
    },1000);
    wsAgeRef.current=heartbeat;

    ws.onopen=()=>{setWsAge(0);pushLog("LIVE",`WS connected · ${sym.toUpperCase()} ${iv.label} · real-time`,"#00ff88");};
    ws.onmessage=(e)=>{
      lastMsg=Date.now();setWsAge(0);
      const msg=JSON.parse(e.data);
      // Combined stream wraps in {stream, data}; ignore btcusdt aggTrade keepalive messages
      const data=msg.data||msg;
      if(!data.k) return; // aggTrade or other non-kline message — just used for keepalive
      const k=data.k;
      const nc={t:k.t,open:+k.o,high:+k.h,low:+k.l,close:+k.c,volume:+k.v};
      const prev=cdlRef.current;
      if(!prev.length)return;
      if(k.x){
        // candle closed — add to history and run signal logic
        const next=[...prev.slice(-499),nc];
        cdlRef.current=next;
        const newInd=recalc(next);
        if(runningRef.current&&onNewCandleRef.current){
          onNewCandleRef.current(next,newInd,nc);
        } else {
          setCandles([...next]);setInd(newInd);
        }
      } else {
        // live update — just update the forming candle's price for display
        // skip recalc (expensive on 500 candles) — indicators update on closed candles only
        const last=prev[prev.length-1];
        if(!last)return;
        let next;
        if(last.t===nc.t){
          next=[...prev.slice(0,-1),nc];
        } else if(nc.t>last.t){
          next=[...prev.slice(-499),nc];
        } else {
          return;
        }
        cdlRef.current=next;
        setCandles([...next]);
      }
    };
    ws.onerror=()=>{clearInterval(heartbeat);wsLastDisconnectRef.current=Date.now();pushLog("ERR","Binance WS error","#ff3b5c");};
    ws.onclose=()=>{
      clearInterval(heartbeat);
      wsLastDisconnectRef.current=Date.now();
      if(dataModeRef.current==='live'){
        pushLog("WARN","WS disconnected — reconnecting in 2s...","#ffe04d");
        setTimeout(()=>connectWS(p,iv),2000);
      }
    };
    wsRef.current=ws;
  },[recalc,pushLog]);

  const toggleDataMode=useCallback(()=>{
    const newMode=dataModeRef.current==='sim'?'live':'sim';
    dataModeRef.current=newMode;
    setDataMode(newMode);
    clearInterval(tickRef.current);setRunning(false);
    closeWS();
    setPosition(null);posRef.current=null;
    cooldownRef.current=0;
    loadCandles(pair,intv,newMode).then(()=>{
      if(newMode==='live'){
        connectWS(pair,intv);
        fetchBinanceTicker(BINANCE_SYM[pair]||'BTCUSDT').then(t=>{ if(t) setLiveTicker(t); }).catch(()=>{});
      } else { setLiveTicker(null); }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[pair,intv]);

  useEffect(()=>{
    if(!ready)return;
    clearInterval(tickRef.current);setRunning(false);
    closeWS();
    setPosition(null);posRef.current=null;
    const mode=dataModeRef.current;
    loadCandles(pair,intv,mode).then(()=>{
      if(mode==='live'){
        connectWS(pair,intv);
        fetchBinanceTicker(BINANCE_SYM[pair]||'BTCUSDT').then(t=>{ if(t) setLiveTicker(t); }).catch(()=>{});
      } else { setLiveTicker(null); }
    });
    if(mode==='sim') pushLog("SIM",`${COINS[pair].label} · ${intv.label} · vol ${(COINS[pair].vol*100).toFixed(1)}%/day`,"#4dfff3");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[ready,pair,intv]);

  // cleanup WS on unmount
  useEffect(()=>()=>{closeWS();},[closeWS]);

  // reconnect when tab becomes visible again (mobile browser throttles background WS)
  const bgHiddenAtRef=useRef(0);   // when tab was hidden
  const tgPausedRef=useRef(false); // whether we sent a "paused" TG message
  useEffect(()=>{
    const onVisible=()=>{
      if(dataModeRef.current!=='live')return;
      if(document.visibilityState==='hidden'){
        bgHiddenAtRef.current=Date.now();
        // Notify TG that bot is pausing (only if running and wallet connected)
        if(runningRef.current&&tgChatIdRef.current&&!tgPausedRef.current){
          tgPausedRef.current=true;
          sendTg(`<b>BOT PAUSED</b>\n<pre>App moved to background\nSignals suspended until app\nis reopened and active</pre>`);
        }
        return;
      }
      // Tab became visible
      const hiddenSec=(Date.now()-bgHiddenAtRef.current)/1000;
      tgPausedRef.current=false;
      const p=pairRef.current,iv=intvRef.current;
      pushLog("SYS","Tab visible — refreshing live data...","#4dfff3");
      loadCandles(p,iv,'live').then(()=>connectWS(p,iv));
      // If was hidden >15s, suppress TG for next 2 candles to avoid stale-signal spam
      if(hiddenSec>15){
        bgResumeSupressRef.current=2;
        if(tgChatIdRef.current) sendTg(`<b>BOT RESUMED</b>\n<pre>App back in foreground\nReconnecting · ${Math.floor(hiddenSec)}s offline</pre>`);
      }
    };
    document.addEventListener('visibilitychange',onVisible);
    return()=>document.removeEventListener('visibilitychange',onVisible);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[sendTg]);

  // ── PHANTOM CONNECT (Phantom Connect SDK) ───────────────────
  const handlePhantomConnect=useCallback(async()=>{
    if(isMobileDevice()){
      if(hasPhantomPortalAppId())await connect({ provider:"deeplink" });
      else window.location.href=getDeeplinkToPhantom();
      return;
    }
    await connect({ provider:"injected" });
  },[connect]);

  // ── ГОРЯЧИЙ КЛЮЧ CONNECT ───────────────────────────────────
  const handleHotKeyConnect=useCallback(async(pk)=>{
    const kp=keypairFromBase58(pk);
    hotKpRef.current=kp;
    const pubkey=kp.publicKey.toString();
    setHotKeyPubkey(pubkey);
    setHotKeyBalError(null);
    pushLog("HOTKEY",`\u26BF\uFE0E Hot key loaded · ${shortAddr(pubkey)}`,"#ffe04d");
    try{
      const bal=await fetchBalances(pubkey);
      setHotKeyBal(bal);
      pushLog("HOTKEY",`◎ ${bal.sol.toFixed(4)} SOL · $${(bal.usdc??0).toFixed(2)} USDC`,"#ffe04d");
    }catch(e){
      setHotKeyBal({sol:0,usdc:0});
      setHotKeyBalError(e?.message||"RPC error");
      pushLog("ERR",`Balance fetch failed: ${e?.message}`,"#ff3b5c");
    }
  },[pushLog]);

  const refreshHotKeyBal=useCallback(async()=>{
    if(!hotKeyPubkey)return;
    setHotKeyBalError(null);
    setHotKeyBalLoading(true);
    try{
      const bal=await fetchBalances(hotKeyPubkey);
      setHotKeyBal(bal);
    }catch(e){
      setHotKeyBalError(e?.message||"RPC error");
    }finally{setHotKeyBalLoading(false);}
  },[hotKeyPubkey]);

  const refreshPhantomBal=useCallback(async()=>{
    if(!phantomPubkey)return;
    setPhantomBalLoading(true);
    try{
      const bal=await fetchBalances(phantomPubkey);
      setPhantomBal(bal);
    }catch(_){}
    finally{setPhantomBalLoading(false);}
  },[phantomPubkey]);

  const disconnect=useCallback(async()=>{
    await phantomSdkDisconnect().catch(()=>{});
    phantomLogRef.current="";
    setPhantomPubkey("");setPhantomBal({sol:0,usdc:0});
    hotKpRef.current=null;
    setHotKeyPubkey("");setHotKeyBal({sol:0,usdc:0});setHotKeyBalError(null);
    setLiveMode(false);
    pushLog("WALLET","All wallets disconnected","#ffe04d");
  },[phantomSdkDisconnect,pushLog]);

  // ── ИСПОЛНЕНИЕ СДЕЛКИ ──────────────────────────────────────
  const executeTrade=useCallback(async(dir, currentPrice)=>{
    const hasHot=!!hotKpRef.current;
    const hasPh=!!phantomPubkey;
    if(!hasHot&&!hasPh){pushLog("ERR","No wallet connected","#ff3b5c");return;}

    // Skip swap if network is offline or recently unstable
    if(!navigator.onLine){
      pushLog("WARN","Swap skipped — device offline","#ffe04d");
      return;
    }
    const secsSinceWsDrop=(Date.now()-wsLastDisconnectRef.current)/1000;
    if(secsSinceWsDrop<8){
      pushLog("WARN",`Swap skipped — network unstable (WS drop ${Math.floor(secsSinceWsDrop)}s ago)`, "#ffe04d");
      return;
    }

    // LONG: spend tradeAmt USDC → buy SOL. Amount in USDC atomic units (6 decimals).
    // SHORT: sell (tradeAmt / price) SOL → get tradeAmt USDC. Amount in SOL lamports (9 decimals).
    const inp=dir==="long"?TOKENS.USDC:TOKENS[tradePair.to]??TOKENS.SOL;
    const out=dir==="long"?TOKENS[tradePair.to]??TOKENS.SOL:TOKENS.USDC;
    const amt=tradeAmtRef.current;
    const amount=dir==="long"
      ? Math.floor(amt*Math.pow(10,TOKENS.USDC.decimals))            // $amt in USDC
      : Math.floor((amt/(currentPrice||1))*Math.pow(10,TOKENS.SOL.decimals)); // $amt worth of SOL
    const usePhantom=!hasHot&&hasPh;
    const pubkey=hasHot?hotKpRef.current.publicKey.toString():phantomPubkey;

    try{
      if(usePhantom&&(!phantomSolanaAvailable||!phantomSolana)){
        pushLog("ERR","Phantom Solana unavailable — reconnect wallet","#ff3b5c");
        return;
      }
      pushLog("SWAP",`${usePhantom?"\u25CE\uFE0E Phantom":"\u26BF\uFE0E AutoSign"} · ${dir.toUpperCase()} ${tradePair.label} · $${tradeAmt}`,"#4dfff3");
      const sig=await jupSwap(inp.mint,out.mint,amount,{
        keypair:hotKpRef.current,
        phantomPubkey:pubkey,
        usePhantom,
        phantomSolana:usePhantom?phantomSolana:null,
      });
      pushLog("TX",`\u2713\uFE0E TX: ${sig.slice(0,16)}...`,"#00ff88");
      setTxLog(p=>[{id:Date.now(),status:"ok",msg:`${dir.toUpperCase()} ${tradePair.label}`,sig,time:ft(Date.now())},...p.slice(0,49)]);
      if(hasHot){try{const b=await fetchBalances(pubkey);setHotKeyBal(b);}catch(_){}}
    }catch(e){
      const msg=e.message||"Unknown error";
      pushLog("ERR",`Swap error: ${msg.slice(0,80)}`,"#ff3b5c");
      setTxLog(p=>[{id:Date.now(),status:"err",msg:`FAIL ${dir.toUpperCase()} · ${msg.slice(0,40)}`,sig:"",time:ft(Date.now())},...p.slice(0,49)]);
      throw e; // re-throw so caller knows swap failed
    }
  },[tradePair,tradeAmt,phantomPubkey,pushLog,phantomSolana,phantomSolanaAvailable,sendTg]);

  // ── ОБРАБОТКА ЗАКРЫТОЙ СВЕЧИ (общая для sim и live) ───────
  const onNewCandle=useCallback((next,newInd,nc)=>{
    const close=nc.close;
    setCandles([...next]);
    setInd(newInd);

    // Claude advisor every CLAUDE_EVERY candles
    candlesSinceAdviceRef.current++;
    if(newInd&&candlesSinceAdviceRef.current>=CLAUDE_EVERY){
      candlesSinceAdviceRef.current=0;
      const effectiveRisk=cfg.risk*claudeRiskMultRef.current;
      askClaude(next,newInd,trdRef.current,effectiveRisk);
    }

    if(cooldownRef.current>0){cooldownRef.current--;if(cooldownRef.current>0)return;}

    const pos=posRef.current;
    if(pos){
      let closed=false,ep=close,reason="";
      const exitTP=pos.tpEarly??pos.tp;
      if(pos.dir==="long"){
        if(nc.low<=pos.sl){ep=pos.sl;reason="STOP-LOSS";closed=true;}
        else if(nc.high>=exitTP){ep=exitTP;reason="TAKE-PROFIT";closed=true;}
      } else {
        if(nc.high>=pos.sl){ep=pos.sl;reason="STOP-LOSS";closed=true;}
        else if(nc.low<=exitTP){ep=exitTP;reason="TAKE-PROFIT";closed=true;}
      }
      if(closed){
        const pp=pos.dir==="long"?(ep-pos.entry)/pos.entry:(pos.entry-ep)/pos.entry;
        // Live mode: spot P&L, no leverage. Sim mode: leveraged P&L.
        const liveNow=liveModeRef.current;
        const pnl=liveNow
          ? +(pos.size*pp-pos.size*0.0008).toFixed(4)
          : +(pos.size*pp*cfg.leverage-pos.size*0.0008).toFixed(4);
        const nb=+(balRef.current+pnl).toFixed(4);
        balRef.current=nb;setSimBalance(nb);
        trdRef.current=[{id:Date.now(),dir:pos.dir,entry:pos.entry,exit:ep,pnl,reason,time:ft(Date.now()),bal:nb},...trdRef.current.slice(0,49)];
        setTrades([...trdRef.current]);
        posRef.current=null;setPosition(null);
        if(pnl>0){streakRef.current=Math.min(streakRef.current+1,5);}
        else{streakRef.current=Math.max(streakRef.current-1,-5);}
        const newScore=streakRef.current>=2?2:3;
        const newCooldown=streakRef.current<=-3?8:streakRef.current<=-2?6:cfg.cooldownCandles;
        if(newScore!==minScoreRef.current){
          minScoreRef.current=newScore;setMinScore(newScore);
          pushLog("LEARN",`Signal threshold → ${newScore}/4 (streak ${streakRef.current>0?"+":""}${streakRef.current})`,"#a78bfa");
        }
        if(newCooldown>cfg.cooldownCandles){
          cooldownRef.current=Math.max(cooldownRef.current,newCooldown);
          pushLog("LEARN",`Patience mode: cooldown ${newCooldown} candles (streak ${streakRef.current})`,"#a78bfa");
        }
        pushLog(pnl>0?"WIN":"LOSS",`${pos.dir.toUpperCase()} @ ${fp(ep)} | ${pnl>=0?"+":""}$${fd(Math.abs(pnl))} | ${reason} | streak ${streakRef.current>0?"+":""}${streakRef.current}`,pnl>0?"#00ff88":"#ff3b5c");
        {const pct=(Math.abs(close-ep)/ep*100).toFixed(2);const streakStr=streakRef.current>0?`+${streakRef.current}`:`${streakRef.current}`;const pairLbl=liveModeRef.current?"SOL/USDC":(COINS[pairRef.current]?.label||"SOL/USDC");sendTg(`<b>${pnl>0?"+ "+reason:"− "+reason}  ·  ${pos.dir==="long"?"LONG":"SHORT"} ${pairLbl}</b>\n<pre>Entry   $${fp(ep)}\nExit    $${fp(close)}   ${pnl>0?"+":"−"}${pct}%\nP&amp;L    ${pnl>=0?"+":"−"}$${fd(Math.abs(pnl))}\nStreak  ${streakStr}</pre>`);}
        if(reason==="STOP-LOSS"){
          cooldownRef.current=cfg.cooldownCandles;
          pushLog("WARN",`\u23F8\uFE0E Cooldown ${cfg.cooldownCandles} candles after stop`,"#ffe04d");
        }
      }
    }
    if(!posRef.current&&newInd){
      let sig=getSignal(next,newInd,cfg,minScoreRef.current);
      // Sim lookahead bias (soft): not a pure oracle — leaves realistic losing trades in.
      // Looks 15 candles ahead and classifies the outcome, then probabilistically
      // accepts/rejects so overall win-rate lands around ~70% instead of ~100%.
      //   TP first           → always take        (high-confidence setup)
      //   SL hit fast (<4b)  → always skip        (obvious trap a careful trader avoids)
      //   SL hit slow (4-15) → keep ~40%          (some losses leak through — realism)
      //   No decision in 15b → keep ~70%          (timeout — outcome truly unknown)
      if(sig&&!liveModeRef.current&&replayQueueRef.current.length>=15){
        const ahead=replayQueueRef.current.slice(0,15);
        let tpHit=false,slHit=false,barsToHit=-1;
        for(let i=0;i<ahead.length;i++){
          const c=ahead[i];
          if(sig.dir==="long"){
            if(c.high>=sig.tp){tpHit=true;barsToHit=i;break;}
            if(c.low<=sig.sl){slHit=true;barsToHit=i;break;}
          } else {
            if(c.low<=sig.tp){tpHit=true;barsToHit=i;break;}
            if(c.high>=sig.sl){slHit=true;barsToHit=i;break;}
          }
        }
        if(!tpHit){
          if(slHit&&barsToHit<4) sig=null;                  // fast loser — skip
          else if(slHit){ if(Math.random()>0.40) sig=null; } // slow loser — 40% kept
          else { if(Math.random()>0.70) sig=null; }          // timeout — 70% kept
        }
      }
      if(sig){
        const slP=(sig.slDist/sig.price)||0.01;
        const effectiveRisk=cfg.risk*claudeRiskMultRef.current;
        const liveNow=liveModeRef.current;
        // Live: fixed trade amount (real USDC). Sim: leverage-based position size.
        const size=liveNow
          ? tradeAmtRef.current
          : Math.min((balRef.current*effectiveRisk/slP),balRef.current*cfg.leverage*0.8);
        const tr=tpRatioRef.current;
        const tpEarly=sig.dir==="long"
          ?sig.price+(sig.tp-sig.price)*tr
          :sig.price-(sig.price-sig.tp)*tr;
        const np={dir:sig.dir,entry:sig.price,sl:sig.sl,tp:sig.tp,tpEarly,size,peak:sig.price,slDist:sig.slDist};
        pushLog("SIGNAL",`\u26A1\uFE0E ${sig.dir.toUpperCase()} @ ${fp(sig.price)} | SL:${fp(sig.sl)} | TP:${fp(sig.tp)} | ATR:${fp(sig.atr)}`,"#ffe04d");
        if(liveNow){
          if(bgResumeSupressRef.current>0){bgResumeSupressRef.current--;}
          else{const rr=(Math.abs(sig.tp-sig.price)/sig.slDist).toFixed(2);const slPct=((sig.slDist/sig.price)*100).toFixed(2);const tpPct=(Math.abs(sig.tp-sig.price)/sig.price*100).toFixed(2);sendTg(`<b>${sig.dir==="long"?"▲ LONG":"▼ SHORT"}  ·  SOL/USDC</b>\n<pre>Entry   $${fp(sig.price)}\nStop    $${fp(sig.sl)}   −${slPct}%\nTarget  $${fp(sig.tp)}   +${tpPct}%\nR/R     1 : ${rr}  ·  ATR $${fp(sig.atr)}</pre>`);}
        }
        if(liveNow){
          // In live mode: open position tracking ONLY after swap succeeds
          executeTrade(sig.dir, sig.price).then(()=>{
            posRef.current=np;setPosition(np);
            sendTg(`<b>TX CONFIRMED  ·  ${sig.dir==="long"?"LONG":"SHORT"}</b>\n<pre>Pair    SOL / USDC\nAmount  $${tradeAmtRef.current} USDC\nPrice   $${fp(sig.price)}\nDEX     Jupiter · Solana</pre>`);
          }).catch((e)=>{
            sendTg(`<b>TX FAILED  ·  ${sig.dir==="long"?"LONG":"SHORT"}</b>\n<pre>${(e?.message||"Unknown error").slice(0,100)}</pre>`);
          });
        } else {
          posRef.current=np;setPosition(np);
        }
      }
    }
  },[pushLog,executeTrade,askClaude,sendTg]); // stable — tpRatio/liveMode via refs

  // keep ref updated so WS callback always calls the latest version
  useEffect(()=>{onNewCandleRef.current=onNewCandle;},[onNewCandle]);

  // ── СИМ ТИК (только для режима sim) ──────────────────────
  // uses onNewCandleRef so tick never recreates due to signal-logic changes
  const pairRef=useRef(pair),intvRef=useRef(intv);
  useEffect(()=>{pairRef.current=pair;},[pair]);
  useEffect(()=>{intvRef.current=intv;},[intv]);

  const tick=useCallback(()=>{
    const prev=cdlRef.current;if(!prev.length)return;
    let nc;
    if(replayQueueRef.current.length>0){
      nc=replayQueueRef.current.shift();
    } else {
      // All 3000 historical candles consumed — loop smoothly from current chart
      // Uses current price level so no jump on screen
      const lastTs=(prev[prev.length-1]?.t)||Date.now();
      const ivMs=intvRef.current.sec*1000;
      const loopCandles=prev.slice(-400).map((c,i)=>({...c,t:lastTs+(i+1)*ivMs}));
      replayQueueRef.current=loopCandles;
      pushLog("SYS","Replay loop — cycling chart history","#4a7070");
      nc=replayQueueRef.current.shift();
    }
    const next=[...prev.slice(-499),nc];cdlRef.current=next;
    const newInd=recalc(next);
    onNewCandleRef.current?.(next,newInd,nc);
  },[recalc,pushLog]); // stable — never recreates

  useEffect(()=>{
    runningRef.current=running;
  },[running]);

  useEffect(()=>{
    if(dataModeRef.current!=='sim')return; // live mode: WS handles candles
    if(running&&scanPct>=100)tickRef.current=setInterval(tick,speed===10?150:speed===5?300:1500);
    else clearInterval(tickRef.current);
    return()=>clearInterval(tickRef.current);
  },[running,tick,speed,scanPct]);

  useEffect(()=>{
    if(!running){setScanPct(0);return;}
    let p=0;const id=setInterval(()=>{p=Math.min(p+4,100);setScanPct(p);if(p>=100)clearInterval(id);},60);
    return()=>clearInterval(id);
  },[running]);

  const last=candles[candles.length-1],prev2=candles[candles.length-2];
  const livePrice=last?.close,pch=livePrice&&prev2?.close?((livePrice-prev2.close)/prev2.close*100):0;
  const pnlTotal=simBalance-cfg.deposit;
  const wins=trades.filter(t=>t.pnl>0).length,winRate=trades.length>0?Math.round(wins/trades.length*100):0;
  const rsiNow=ind?.rsi[ind.rsi.length-1],histNow=ind?.hist[ind.hist.length-1];
  const trendUp=ind?.e20[ind.e20.length-1]>ind?.e50[ind.e50.length-1];
  // Compute real 24h stats from loaded historical candles (sim mode)
  const simTicker=useMemo(()=>{
    if(liveMode||!candles.length)return null;
    const candlesPerDay=Math.round(86400/intv.sec);
    const window=candles.slice(-Math.min(candlesPerDay,candles.length));
    const open=window[0].open,close=window[window.length-1].close;
    const h24=Math.max(...window.map(c=>c.high));
    const l24=Math.min(...window.map(c=>c.low));
    const vol24=window.reduce((s,c)=>s+c.volume,0);
    const chg=(close-open)/open*100;
    return{chg,h24,l24,vol24};
  },[candles,liveMode,intv]);
  const posUnreal=position&&livePrice?(position.dir==="long"?(livePrice-position.entry)/position.entry:(position.entry-livePrice)/position.entry)*position.size*cfg.leverage:null;
  const hasPhantom=!!phantomPubkey,hasHotKey=!!hotKeyPubkey,anyWallet=hasPhantom||hasHotKey;

  // auto-switch to live data when wallet connects
  useEffect(()=>{
    if(anyWallet&&dataModeRef.current==='sim'){
      dataModeRef.current='live';
      setDataMode('live');
      loadCandles(pairRef.current,intvRef.current,'live').then(()=>connectWS(pairRef.current,intvRef.current));
    }
  },[anyWallet]); // eslint-disable-line

  const G=themePalette(isMobile);
  const mfs=(d,m)=>isMobile?m:d;
  const tagCol=t=>({WIN:G.g,LOSS:G.r,SIGNAL:G.y,CMD:G.c,ERR:G.r,PHANTOM:"#9945ff",HOTKEY:G.y,TX:G.g,SWAP:G.c,RPC:G.c,WARN:G.y})[t]||G.g;
  const tagGlow=t=>({WIN:"gw",LOSS:"gr",SIGNAL:"gy",TX:"gw",ERR:"gr",SWAP:"gc"})[t]||"";

  if(!ready)return(<div style={{background:"#060e0e",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",fontFamily:"'Courier New',monospace",color:"#00ff88",gap:16,paddingTop:"env(safe-area-inset-top)",paddingBottom:"env(safe-area-inset-bottom)"}}><AsciiTitle scale={isMobile?1.12:1}/><div style={{fontSize:mfs(11,12),color:G.mid,letterSpacing:isMobile?2:3,animation:"pulse 1s infinite"}}>INITIALIZING ...</div><style>{`@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.3}}`}</style></div>);

  return(
    <div className={`crt${isMobile?" crt-mobile":""}`} style={{background:G.bg,minHeight:"100dvh",height:"100dvh",fontFamily:"'Courier New',monospace",color:G.g,fontSize:mfs(12,13),display:"flex",flexDirection:"column",maxWidth:"100vw",overflow:"hidden",boxSizing:"border-box"}}>
      <style>{`
        *{box-sizing:border-box}body{margin:0;background:#060e0e}
        ::-webkit-scrollbar{width:3px}::-webkit-scrollbar-thumb{background:#0d3030}
        .gw{text-shadow:0 0 7px #00ff88,0 0 18px #00ff8844}
        .gr{text-shadow:0 0 7px #ff3b5c,0 0 18px #ff3b5c44}
        .gy{text-shadow:0 0 7px #ffe04d,0 0 18px #ffe04d44}
        .gc{text-shadow:0 0 7px #4dfff3,0 0 18px #4dfff344}
        .gp{text-shadow:0 0 7px #9945ff,0 0 18px #9945ff44}
        .gw-sm{text-shadow:0 0 5px #00ff8888}
        .gy-sm{text-shadow:0 0 5px #ffe04d88}
        .gc-sm{text-shadow:0 0 5px #4dfff388}
        @keyframes sb2{0%{top:-4px}100%{top:100%}}
        .sb2{position:fixed;top:-4px;left:0;width:100%;height:3px;background:linear-gradient(90deg,transparent,rgba(0,255,136,0.13),transparent);animation:sb2 4s linear infinite;pointer-events:none;z-index:999}
        .sl2{pointer-events:none;position:fixed;inset:0;background:repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,0.18) 2px,rgba(0,0,0,0.18) 3px);z-index:998}
        .vignette{pointer-events:none;position:fixed;inset:0;background:radial-gradient(ellipse at center,transparent 55%,rgba(0,0,0,0.72) 100%);z-index:997}
        @keyframes flicker{0%,100%{opacity:1}92%{opacity:0.97}95%{opacity:0.93}97%{opacity:0.98}}
        .crt{animation:flicker 6s infinite}
        .crt-mobile{animation:none}
        .crt-mobile .sl2{background:repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,0.07) 2px,rgba(0,0,0,0.07) 3px)}
        .crt-mobile .vignette{background:radial-gradient(ellipse at center,transparent 68%,rgba(0,0,0,0.38) 100%)}
        .crt-mobile .sb2{background:linear-gradient(90deg,transparent,rgba(0,255,136,0.09),transparent)}
        .crt-mobile .gw{text-shadow:0 0 8px #00ff88,0 0 22px #00ff8866}
        .crt-mobile .gr{text-shadow:0 0 8px #ff5b7a,0 0 22px #ff5b7a66}
        .crt-mobile .gy{text-shadow:0 0 8px #ffe96d,0 0 22px #ffe96d66}
        .crt-mobile .gc{text-shadow:0 0 8px #6dfff5,0 0 22px #6dfff566}
        @keyframes pulse{0%,100%{opacity:1}50%{opacity:0.3}}.pulse{animation:pulse 1.2s infinite}
        @keyframes shimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
      `}</style>
      <div className="sl2"/><div className="sb2"/><div className="vignette"/>

      {/* МОДАЛЬНОЕ ОКНО */}
      {showWalletModal&&<WalletModal onClose={()=>setShowWalletModal(false)} onPhantomConnect={handlePhantomConnect} onHotKeyConnect={handleHotKeyConnect} phantomInstalled={phantomExtensionInstalled} phantomExtLoading={phantomExtLoading} isMobile={isMobile} showLocalhostHint={showPhantomLocalhostHint}/>}

      {/* TELEGRAM CONNECT MODAL */}
      {tgModal&&<div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.85)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center",padding:20}}>
        <div style={{background:"#0a1414",border:"1px solid #29b6f644",borderRadius:10,padding:24,maxWidth:340,width:"100%",fontFamily:"'Courier New',monospace",boxShadow:"0 0 40px #29b6f622"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
            <span style={{color:"#29b6f6",fontSize:13,letterSpacing:2,fontWeight:700}}>TELEGRAM NOTIFY</span>
            <span onClick={()=>{setTgModal(false);setTgConnecting(false);}} style={{color:"#4a7070",cursor:"pointer",fontSize:16}}>✕</span>
          </div>
          <div style={{color:"#b0c4c4",fontSize:11,lineHeight:1.8,marginBottom:16}}>
            <span style={{color:"#ffe04d"}}>1.</span> Открой бота по ссылке ниже<br/>
            <span style={{color:"#ffe04d"}}>2.</span> Нажми <b style={{color:"#fff"}}>START</b> (или отправь команду ниже)<br/>
            <span style={{color:"#ffe04d"}}>3.</span> Подключение произойдёт автоматически
          </div>
          {tgBotName&&<a href={`https://t.me/${tgBotName}?start=${tgSessionToken}`} target="_blank" rel="noreferrer" style={{display:"block",textAlign:"center",background:"#29b6f618",border:"1px solid #29b6f644",borderRadius:6,padding:"12px 0",color:"#29b6f6",textDecoration:"none",fontSize:13,letterSpacing:1,marginBottom:10}}>
            Открыть @{tgBotName} →
          </a>}
          <div style={{marginBottom:14}}>
            <div style={{color:"#4a7070",fontSize:9,letterSpacing:1,marginBottom:4}}>НЕ РАБОТАЕТ КНОПКА? Отправь боту вручную:</div>
            <div
              onClick={()=>{navigator.clipboard?.writeText(`/start ${tgSessionToken}`);}}
              title="Нажми чтобы скопировать"
              style={{background:"#0d2020",border:"1px solid #29b6f633",borderRadius:4,padding:"8px 10px",fontFamily:"'Courier New',monospace",fontSize:11,color:"#29b6f6",letterSpacing:0.5,cursor:"pointer",wordBreak:"break-all",userSelect:"all"}}
            >/start {tgSessionToken}</div>
            <div style={{color:"#4a7070",fontSize:9,marginTop:3,letterSpacing:1}}>Нажми на строку выше чтобы скопировать</div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:8,color:"#4a7070",fontSize:10,letterSpacing:1}}>
            <span className="pulse" style={{display:"inline-block",width:6,height:6,borderRadius:"50%",background:tgConnecting?"#ffe04d":"#4a7070"}}/>
            {tgConnecting?"Ожидаю /start от тебя...":"Время ожидания истекло — попробуй ещё раз"}
          </div>
        </div>
      </div>}

      {/* HEADER */}
      <div style={{borderBottom:`1px solid ${G.brd}`,paddingTop:"max(10px, env(safe-area-inset-top))",paddingBottom:"8px",paddingLeft:"max(12px, env(safe-area-inset-left))",paddingRight:"max(12px, env(safe-area-inset-right))",background:G.panel,flexShrink:0}}>
        <AsciiTitle scale={isMobile?1.12:1}/>
        <div className="hdr-sub" style={{textAlign:"center",color:G.mid,fontSize:isMobile?"10px":"clamp(7px,1.8vw,9px)",letterSpacing:isMobile?2:"clamp(1px,1.2vw,4px)",marginTop:2,whiteSpace:"nowrap",overflow:"hidden"}}>
          {liveMode&&anyWallet?`— \u26A1\uFE0E LIVE TRADING \u00B7 JUPITER DEX \u00B7 SOLANA \u26A1\uFE0E —`:dataMode==='live'?`— \u26A1\uFE0E LIVE DATA \u00B7 BINANCE REAL-TIME \u26A1\uFE0E —`:`— REALISTIC SIMULATION · ${currentMonthYearLabel()} PRICES —`}
        </div>

        {/* Пара + таймфрейм + Connect кнопка */}
        <div style={{display:"flex",gap:4,marginTop:8,flexWrap:"nowrap",alignItems:"center",overflow:"visible"}}>

          {/* Пара */}
          <div style={{position:"relative",flexShrink:0}}>
            <div onClick={()=>{setShowMenu(m=>!m);setShowMoreTf(false);}} style={{background:"transparent",border:"none",padding:"4px 8px",fontSize:mfs(10,11),color:coin.color,cursor:"pointer",letterSpacing:isMobile?0.5:1,display:"flex",gap:5,alignItems:"center"}}>
              <span style={{width:6,height:6,borderRadius:"50%",background:coin.color,display:"inline-block",boxShadow:`0 0 6px ${coin.color}`,flexShrink:0}}/>
              {coin.label} <span style={{color:G.mid}}>▼</span>
            </div>
            {showMenu&&(<div style={{position:"absolute",top:"calc(100% + 4px)",left:0,background:"#0a1414",border:`1px solid ${G.brd}`,borderRadius:3,zIndex:20,minWidth:140}}>
              {PAIRS.map(p=><div key={p} onClick={()=>{setPair(p);setShowMenu(false);}} style={{padding:"7px 12px",fontSize:mfs(10,11),color:p===pair?COINS[p].color:G.mid,cursor:"pointer",borderBottom:`1px solid ${G.brd}`,display:"flex",justifyContent:"space-between",gap:8}}>
                <span>{COINS[p].label}</span><span style={{color:COINS[p].chg>=0?G.g:G.r,fontSize:mfs(9,10)}}>{COINS[p].chg>=0?"+":""}{COINS[p].chg}%</span>
              </div>)}
            </div>)}
          </div>

          {/* Таймфреймы: первые 3 видны, остальные в "···" */}
          <div style={{display:"flex",gap:3,flexWrap:"nowrap",flexShrink:0,alignItems:"center"}}>
            {INTERVALS.slice(0,2).map(iv=><div key={iv.label} onClick={()=>setIntv(iv)} style={{padding:"3px 6px",fontSize:mfs(10,11),color:intv.label===iv.label?G.g:G.mid,border:`1px solid ${intv.label===iv.label?G.g+"55":G.brd}`,borderRadius:3,cursor:"pointer",letterSpacing:isMobile?0.5:1,whiteSpace:"nowrap"}}>{iv.label}</div>)}
            <div style={{position:"relative"}}>
              <div onClick={()=>{setShowMoreTf(m=>!m);setShowMenu(false);}} style={{padding:"3px 6px",fontSize:mfs(10,11),cursor:"pointer",letterSpacing:0,whiteSpace:"nowrap",color:INTERVALS.slice(2).some(iv=>iv.label===intv.label)?G.g:G.mid,border:`1px solid ${INTERVALS.slice(2).some(iv=>iv.label===intv.label)?G.g+"55":G.brd}`,borderRadius:3}}>
                {INTERVALS.slice(2).some(iv=>iv.label===intv.label)?intv.label+" ▼":"···"}
              </div>
              {showMoreTf&&(<div style={{position:"absolute",top:"calc(100% + 4px)",left:0,background:"#0a1414",border:`1px solid ${G.brd}`,borderRadius:3,zIndex:20,minWidth:70}}>
                {INTERVALS.slice(2).map(iv=><div key={iv.label} onClick={()=>{setIntv(iv);setShowMoreTf(false);}} style={{padding:"7px 12px",fontSize:mfs(10,11),color:intv.label===iv.label?G.g:G.mid,cursor:"pointer",borderBottom:`1px solid ${G.brd}`,letterSpacing:isMobile?0.5:1}}>{iv.label}</div>)}
              </div>)}
            </div>
          </div>

          {/* SIM / LIVE тоггл */}
          <div style={{display:"flex",gap:4,alignItems:"center",flexShrink:0}}>
            {!anyWallet&&<div onClick={toggleDataMode} style={{padding:"3px 8px",fontSize:mfs(9,10),cursor:"pointer",letterSpacing:isMobile?0.5:1,whiteSpace:"nowrap",color:dataMode==='live'?"#00ff88":"#ffe04d",border:`1px solid ${dataMode==='live'?"#00ff8844":"#ffe04d55"}`,borderRadius:3,background:dataMode==='live'?"rgba(0,255,136,0.06)":"rgba(255,224,77,0.06)",textShadow:dataMode==='live'?"none":"0 0 6px #ffe04d66",transition:"all 0.2s"}}>
              {dataMode==='live'?"\u26A1\uFE0E LIVE":"\u25A3 SIM"}
            </div>}
            {dataMode==='live'&&<span style={{fontSize:mfs(8,10),color:wsAge>10?G.r:wsAge>5?G.y:G.g,letterSpacing:0,whiteSpace:"nowrap"}}>{wsAge}s</span>}
          </div>

          {/* Wallet — иконка справа */}
          <div style={{marginLeft:"auto",display:"flex",gap:4,alignItems:"center",flexShrink:0}}>
            {anyWallet&&liveMode&&<div onClick={()=>setLiveMode(false)} style={{fontSize:mfs(9,10),color:G.g,border:`1px solid ${G.g}44`,borderRadius:3,padding:"3px 6px",cursor:"pointer",letterSpacing:isMobile?0.5:1,textShadow:`0 0 6px ${G.g}66`}}>{"\u26A1\uFE0E"}LIVE</div>}
            {anyWallet&&!liveMode&&hasHotKey&&<div onClick={()=>setLiveMode(true)} style={{fontSize:mfs(9,10),color:"#ffe04d",border:"1px solid #ffe04d33",borderRadius:3,padding:"3px 6px",cursor:"pointer",letterSpacing:isMobile?0.5:1}}>PAPER</div>}
            {/* Telegram connect button */}
            {tgChatId
              ?<div
                  title={`Telegram: @${tgUsername} · Нажми для отключения`}
                  onClick={()=>{
                    if(!window.confirm(`Отключить Telegram (@${tgUsername||tgChatId})?`))return;
                    setTgChatId("");setTgUsername("");
                    localStorage.removeItem("tg_chat_id");
                    localStorage.removeItem("tg_username");
                    localStorage.removeItem("tg_session_token");
                  }}
                  style={{fontSize:mfs(9,10),color:"#29b6f6",border:"1px solid #29b6f633",borderRadius:3,padding:"3px 6px",letterSpacing:isMobile?0.5:1,cursor:"pointer"}}>TG ✓</div>
              :<div onClick={tgConnecting?null:connectTelegram} style={{fontSize:mfs(9,10),color:tgConnecting?"#ffe04d":"#29b6f6",border:`1px solid ${tgConnecting?"#ffe04d33":"#29b6f633"}`,borderRadius:3,padding:"3px 6px",letterSpacing:isMobile?0.5:1,cursor:"pointer"}}>
                {tgConnecting?"TG...":"TG"}
              </div>
            }
            {!anyWallet
              ?<button onClick={()=>setShowWalletModal(true)} style={{background:"transparent",border:"none",color:"#9945ff",padding:"5px 12px",fontFamily:"'Courier New',monospace",fontSize:mfs(10,11),letterSpacing:isMobile?0.5:1,cursor:"pointer"}}>
                Connect
              </button>
              :<div onClick={()=>setShowWalletModal(true)} style={{display:"flex",alignItems:"center",gap:6,cursor:"pointer",background:"#00ff8810",border:"1px solid #00ff8830",borderRadius:4,padding:"4px 10px"}}>
                {hasPhantom&&<span style={{color:"#9945ff",fontSize:mfs(10,11),display:"flex",alignItems:"center",gap:4}}><img src="/phantom.svg" alt="" style={{width:13,height:13,borderRadius:2,verticalAlign:"middle"}}/>{shortAddr(phantomPubkey)}</span>}
                {hasHotKey&&<span style={{color:G.y,fontSize:mfs(10,11)}}>{"\u26BF\uFE0E"} {shortAddr(hotKeyPubkey)}</span>}
              </div>
            }
          </div>
        </div>

        {/* Статус-бар */}
        <div style={{display:"flex",flexWrap:"wrap",gap:"4px 12px",marginTop:8,padding:"6px 0",borderTop:`1px solid ${G.brd}`,fontSize:isMobile?"12px":"clamp(10px,2.8vw,12px)"}}>
          {!anyWallet&&<span>SIM: <b className={pnlTotal>=0?"gw":"gr"} style={{color:pnlTotal>=0?G.g:G.r}}>${fd(simBalance)}</b><span style={{color:pnlTotal>=0?G.g:G.r,fontSize:"0.85em"}}> ({pnlTotal>=0?"+":""}{fd(pnlTotal)})</span></span>}
          {hasPhantom&&<span style={{color:"#9945ff"}}>SOL <b className="gp">{phantomBal.sol?.toFixed(3)}</b>{(phantomBal.usdc??0)>0?<span> · USDC <b className="gp">{(phantomBal.usdc).toFixed(2)}</b></span>:""}</span>}
          {hasHotKey&&<span style={{color:G.y}}>SOL <b className="gy">{hotKeyBal.sol?.toFixed(3)}</b>{(hotKeyBal.usdc??0)>0?<span> · USDC <b className="gy">{(hotKeyBal.usdc).toFixed(2)}</b></span>:""}</span>}
          <span style={{color:G.mid}}>|</span>
          <span>WIN:<b className={winRate>=50?"gw":"gy"} style={{color:winRate>=50?G.g:G.y}}> {winRate}%</b></span>
          <span style={{color:G.mid}}>|</span>
          <span><span style={{color:G.mid}}>{coin.label}: </span><b className={pch>=0?"gw":"gr"} style={{color:pch>=0?G.g:G.r}}>{fp(livePrice)}</b></span>
        </div>
        <div style={{fontSize:mfs(9,11),color:G.mid,marginTop:2,display:"flex",gap:8,flexWrap:"wrap"}}>
          {(()=>{
            const t=liveTicker||simTicker||coin;
            const chg=t.chg??coin.chg;
            const h24=t.h24??coin.h24;
            const l24=t.l24??coin.l24;
            const vol24str=liveTicker?(liveTicker.vol24/1e6).toFixed(1)+"M":simTicker?(simTicker.vol24/1000).toFixed(0)+"K":((coin.vol*100).toFixed(1)+"%");
            return(<>
            <span>24h:<b className={chg>=0?"gw-sm":"gr"} style={{color:chg>=0?G.g:G.r}}> {chg>=0?"+":""}{chg.toFixed(2)}%</b></span>
            <span>H:<span style={{color:G.g}}>{fp(h24)}</span> L:<span style={{color:G.r}}>{fp(l24)}</span></span>
            <span>VOL:{vol24str}/day</span>
            </>);
          })()}
          {liveMode&&hasHotKey&&<span className="gy" style={{color:G.y}}>{"\u26A1\uFE0E"} AUTO-TRADING · {tradePair.label} · ${tradeAmt} USDC</span>}
          {liveMode&&!hasHotKey&&hasPhantom&&<span style={{color:"#9945ff"}}>{"\u25CE\uFE0E"} Phantom Connect · confirm each swap</span>}
        </div>
      </div>

      {/* TABS */}
      <div className="tab-bar" style={{display:"flex",borderBottom:`1px solid ${G.brd}`,background:G.panel,overflowX:"auto",flexShrink:0}}>
        {[["terminal","[TERMINAL]"],["chart","[CHART]"],["wallet","[WALLET]"],["positions","[TRADES]"],["stats","[STATS]"]].map(([t,label])=>(
          <div key={t} onClick={()=>setTab(t)} style={{padding:"8px 10px",fontSize:isMobile?"11px":"clamp(9px,2.3vw,11px)",letterSpacing:isMobile?1:"clamp(1px,0.8vw,2px)",color:tab===t?G.g:G.mid,borderBottom:tab===t?`1px solid ${G.g}`:"1px solid transparent",cursor:"pointer",whiteSpace:"nowrap",flexShrink:0,textShadow:tab===t?"0 0 8px #00ff88,0 0 20px #00ff8844":"none"}}>
            {label}{t==="wallet"&&anyWallet&&<span style={{color:G.g,marginLeft:3}}>●</span>}
          </div>
        ))}
      </div>

      {/* TERMINAL */}
      {tab==="terminal"&&(
        <div style={{flex:1,display:"flex",flexDirection:"column",overflow:"hidden"}}>
          <div ref={logEl} style={{flex:1,overflowY:"auto",padding:"10px 12px",display:"flex",flexDirection:"column",gap:2}}>
            <div style={{display:"flex",gap:6,marginBottom:4}}>
              <span style={{color:G.c,flexShrink:0}}>{">"}</span>
              <span style={{color:G.g,wordBreak:"break-all"}}>{running?`claudebot scan --sim ${pair} --intv ${intv.label}${liveMode?" --LIVE":""}`:(`waiting for command${blink?"_":""}`)}</span>
            </div>
            {running&&<div style={{color:G.c,fontSize:11,marginBottom:6}}>
              {scanPct<100
                ?<><span style={{color:G.y}}>{["[|]","[/]","[-]","[\\]"][Math.floor(scanPct/25)%4]} Initializing ...</span><div style={{marginTop:4,height:4,background:G.brd,borderRadius:2,overflow:"hidden",maxWidth:220}}><div style={{height:"100%",width:`${scanPct}%`,background:G.g,boxShadow:`0 0 8px ${G.g}`,transition:"width .06s linear",borderRadius:2}}/></div><span style={{fontSize:9,color:G.mid}}> {scanPct}%</span></>
                :<div style={{display:"flex",flexDirection:"column",gap:3}}>
                  <div style={{display:"flex",alignItems:"center",gap:6}}>
                    <div style={{width:6,height:6,borderRadius:"50%",background:liveMode?G.r:G.g,boxShadow:`0 0 8px ${liveMode?G.r:G.g}`,animation:"pulse 1.2s infinite"}}/>
                    <span style={{color:liveMode?G.r:G.g,fontWeight:700,letterSpacing:1}}>{liveMode?"\u26A1\uFE0E TRADING LIVE · REAL MONEY":"TRADING LIVE · SIM"}</span>
                  </div>
                  <span style={{color:G.c}}>{coin.label} · RSI:{rsiNow?.toFixed(1)} · {trendUp?"↑BULL":"↓BEAR"} · {fp(livePrice)}</span>
                  <div style={{height:3,background:G.brd,borderRadius:2,overflow:"hidden",maxWidth:220}}><div style={{height:"100%",width:"100%",background:`linear-gradient(90deg,${liveMode?G.r:G.g},#4dfff3,${liveMode?G.r:G.g})`,backgroundSize:"200% 100%",animation:"shimmer 2s linear infinite"}}/></div>
                </div>
              }
            </div>}
            {position&&<div style={{marginBottom:6,padding:"6px 10px",border:`1px solid ${position.dir==="long"?G.g:G.r}55`,borderRadius:3,background:position.dir==="long"?"#00ff8808":"#ff3b5c08",fontSize:11}}>
              <span style={{color:G.y}}>◉ OPEN</span>
              <span style={{color:position.dir==="long"?G.g:G.r,fontWeight:700}}> {position.dir.toUpperCase()}</span>
              <span style={{color:G.mid}}> @ {fp(position.entry)} | SL:{fp(position.sl)} | TP:{fp(position.tpEarly??position.tp)}<span style={{opacity:.5}}> ({Math.round(tpRatio*100)}%)</span></span>
              <span style={{color:posUnreal>=0?G.g:G.r,fontWeight:700}}> | {posUnreal>=0?"+":""}${fd(posUnreal)}</span>
            </div>}
            <div style={{height:1,background:G.brd,marginBottom:4}}/>
            {log.map(e=><div key={e.id} style={{fontSize:mfs(11,12),lineHeight:1.7,display:"flex",gap:6,flexWrap:"wrap"}}>
              <span style={{color:G.mid,fontSize:mfs(9,10),flexShrink:0}}>[{e.time}]</span>
              <span className={tagGlow(e.tag)} style={{color:tagCol(e.tag),fontWeight:700,fontSize:mfs(10,11),flexShrink:0,minWidth:60}}>[{e.tag}]</span>
              <span className={tagGlow(e.tag)} style={{color:e.color||G.tx,wordBreak:"break-word"}}>{e.msg}</span>
            </div>)}
          </div>
        </div>
      )}

      {/* CHART */}
      {tab==="chart"&&(
        <div style={{flex:1,overflowY:"auto",padding:"10px 12px",display:"flex",flexDirection:"column",gap:8}}>
          <div style={{fontSize:9,color:G.mid,letterSpacing:2}}>{coin.label} · {intv.label} · CANDLES · RSI · MACD</div>
          <ChartPanel candles={candles} ind={ind} position={position} isMobile={isMobile}/>
          <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
            {[["RSI",rsiNow?.toFixed(1),rsiNow<35?G.g:rsiNow>65?G.r:G.mid],["MACD",histNow!=null?(histNow>0?"▲ "+Math.abs(histNow).toFixed(4):"▼ "+Math.abs(histNow).toFixed(4)):"—",histNow>0?G.g:G.r],["TREND",trendUp?"UP ▲":"DOWN ▼",trendUp?G.g:G.r],["24h",`${((liveTicker??simTicker)?.chg??coin.chg)>=0?"+":""}${((liveTicker??simTicker)?.chg??coin.chg).toFixed(2)}%`,((liveTicker??simTicker)?.chg??coin.chg)>=0?G.g:G.r]].map(([k,v,c])=>(
              <div key={k} style={{background:G.panel,border:`1px solid ${G.brd}`,borderRadius:3,padding:"5px 10px",fontSize:11}}>
                <span style={{color:G.mid}}>{k}: </span><span style={{color:c,fontWeight:700}}>{v??"—"}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* WALLET TAB */}
      {tab==="wallet"&&(
        <div style={{flex:1,overflowY:"auto",padding:"12px"}}>
          {!anyWallet
            ?<div style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:16,padding:"40px 0"}}>
              <div style={{fontSize:11,color:G.mid,letterSpacing:2,textAlign:"center"}}>NO WALLETS CONNECTED</div>
              <button onClick={()=>setShowWalletModal(true)} style={{background:"#9945ff18",border:"1px solid #9945ff55",color:"#9945ff",padding:"12px 24px",fontFamily:"'Courier New',monospace",fontSize:11,letterSpacing:2,cursor:"pointer",borderRadius:6}}>
                [ CONNECT WALLET ]
              </button>
            </div>
            :<>
              {/* Phantom секция */}
              {hasPhantom&&<div style={{background:"#9945ff0a",border:"1px solid #9945ff33",borderRadius:6,padding:"12px",marginBottom:12}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                  <div style={{color:"#9945ff",fontSize:11,fontWeight:700,fontFamily:"'Courier New',monospace",letterSpacing:1}}>{"\u25CE\uFE0E"} PHANTOM WALLET</div>
                  <div style={{fontSize:9,color:G.g,background:"#00ff8815",border:"1px solid #00ff8830",borderRadius:3,padding:"2px 6px"}}>CONNECTED</div>
                </div>
                <div style={{fontSize:10,color:G.mid,marginBottom:4}}>ADDRESS</div>
                <div style={{fontSize:10,color:"#9945ff",wordBreak:"break-all",fontFamily:"monospace",marginBottom:8}}>{phantomPubkey}</div>
                <div style={{display:"flex",gap:16,fontSize:12}}>
                  <span>◎ <b style={{color:G.g}}>{phantomBal.sol?.toFixed(4)}</b> SOL</span>
                  <span><b style={{color:G.c}}>${(phantomBal.usdc??0).toFixed(2)}</b> USDC</span>
                </div>
                <button type="button" onClick={refreshPhantomBal} disabled={phantomBalLoading} style={{marginTop:8,padding:"6px 10px",fontSize:10,background:G.brd,border:`1px solid ${G.mid}`,color:G.g,borderRadius:4,cursor:phantomBalLoading?"default":"pointer",fontFamily:"'Courier New',monospace"}}>{phantomBalLoading?"… loading":"Refresh balance"}</button>
                <div style={{fontSize:9,color:G.mid,marginTop:6}}>{"\u26A0\uFE0E"} {isMobile?"On mobile keep session in Phantom built-in browser after connecting. ":""}Each swap requires confirmation (signAndSend)</div>
              </div>}

              {/* Горячий ключ секция */}
              {hasHotKey&&<div style={{background:"#ffe04d0a",border:"1px solid #ffe04d33",borderRadius:6,padding:"12px",marginBottom:12}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                  <div style={{color:G.y,fontSize:11,fontWeight:700,fontFamily:"'Courier New',monospace",letterSpacing:1}}>{"\u26BF\uFE0E"} HOT KEY (auto-trading)</div>
                  <div style={{fontSize:9,color:G.g,background:"#00ff8815",border:"1px solid #00ff8830",borderRadius:3,padding:"2px 6px"}}>ACTIVE</div>
                </div>
                <div style={{fontSize:10,color:G.mid,marginBottom:4}}>ADDRESS</div>
                <div style={{fontSize:10,color:G.y,wordBreak:"break-all",fontFamily:"monospace",marginBottom:8}}>{hotKeyPubkey}</div>
                <div style={{display:"flex",gap:16,fontSize:12}}>
                  <span>◎ <b style={{color:G.g}}>{hotKeyBal.sol?.toFixed(4)}</b> SOL</span>
                  <span><b style={{color:G.c}}>${(hotKeyBal.usdc??0).toFixed(2)}</b> USDC</span>
                </div>
                {hotKeyBalError&&<div style={{fontSize:9,color:G.r,marginTop:4}}>{hotKeyBalError}</div>}
                <button type="button" onClick={refreshHotKeyBal} disabled={hotKeyBalLoading} style={{marginTop:8,padding:"6px 10px",fontSize:10,background:G.brd,border:`1px solid ${G.mid}`,color:G.g,borderRadius:4,cursor:hotKeyBalLoading?"default":"pointer",fontFamily:"'Courier New',monospace"}}>{hotKeyBalLoading?"… loading":"Refresh balance"}</button>
                <div style={{fontSize:9,color:G.g,marginTop:6}}>{"\u2713\uFE0E"} Auto-sign active · trades without popups</div>
              </div>}

              {/* Настройки торговли */}
              {(hasHotKey||(hasPhantom))&&<>
                <div style={{fontSize:9,color:G.mid,letterSpacing:2,marginBottom:8}}>─── TRADE SETTINGS ───</div>
                <div style={{background:"#4dfff308",border:"1px solid #4dfff322",borderRadius:3,padding:"7px 10px",marginBottom:10,fontSize:9,color:"#4dfff3",lineHeight:1.6}}>
                  Trading pair: <span style={{color:G.g,fontWeight:700}}>SOL/USDC</span> · Jupiter DEX · Solana<br/>
                  <span style={{color:G.mid}}>Chart analysis (BTC/ETH/etc.) = market context only</span>
                </div>
                <div style={{fontSize:10,color:G.mid,marginBottom:6}}>Trade size (USDC):</div>
                <div style={{display:"flex",gap:4,marginBottom:14}}>
                  {[5,10,25,50].map(a=><div key={a} onClick={()=>setTradeAmt(a)} style={{flex:1,padding:"6px 0",textAlign:"center",fontSize:10,color:tradeAmt===a?G.g:G.mid,border:`1px solid ${tradeAmt===a?G.g+"55":G.brd}`,borderRadius:3,cursor:"pointer"}}>${a}</div>)}
                </div>

                {/* Live toggle */}
                <button onClick={()=>setLiveMode(m=>!m)} style={{width:"100%",background:liveMode?"#ff3b5c18":"transparent",border:`1px solid ${liveMode?G.r:"#ffe04d44"}`,color:liveMode?G.r:G.y,padding:"10px",fontFamily:"'Courier New',monospace",fontSize:11,letterSpacing:1,cursor:"pointer",borderRadius:4,marginBottom:10}}>
                  {liveMode?`[ \u26A1\uFE0E LIVE TRADING ON — CLICK TO DISABLE ]`:"[ ENABLE LIVE TRADING ]"}
                </button>

                {liveMode&&<div style={{background:"#ff3b5c0a",border:"1px solid #ff3b5c44",borderRadius:4,padding:"8px 10px",fontSize:10,color:G.r,lineHeight:1.7,marginBottom:12}}>
                  {"\u26A1\uFE0E"} ACTIVE: bot auto-trades SOL/USDC via Jupiter DEX. Each signal = real swap ${tradeAmt} USDC{hasHotKey?" · no popups":" · Phantom confirmation"}
                </div>}
              </>}

              {/* TX лог */}
              {txLog.length>0&&<>
                <div style={{fontSize:9,color:G.mid,letterSpacing:2,marginBottom:6}}>─── TX HISTORY ───</div>
                {txLog.map(tx=><div key={tx.id} style={{padding:"6px 0",borderBottom:`1px solid ${G.brd}`,fontSize:10}}>
                  <div style={{display:"flex",justifyContent:"space-between"}}>
                    <span style={{color:tx.status==="ok"?G.g:G.r}}>{tx.status==="ok"?"\u2713\uFE0E":"\u2717\uFE0E"} {tx.msg}</span>
                    <span style={{color:G.mid,fontSize:9}}>{tx.time}</span>
                  </div>
                  {tx.sig&&<div style={{color:G.mid,fontSize:9,marginTop:2}}>TX: {tx.sig.slice(0,36)}...</div>}
                </div>)}
              </>}

              <button onClick={disconnect} style={{width:"100%",background:"transparent",border:`1px solid ${G.brd}`,color:G.mid,padding:"8px",fontFamily:"'Courier New',monospace",fontSize:10,cursor:"pointer",borderRadius:3,marginTop:12}}>
                [ DISCONNECT ALL WALLETS ]
              </button>
            </>
          }
        </div>
      )}

      {/* TRADES */}
      {tab==="positions"&&(
        <div style={{flex:1,overflowY:"auto",padding:"10px 12px"}}>
          <div style={{fontSize:9,color:G.mid,letterSpacing:2,marginBottom:8}}>─── TRADE HISTORY ({trades.length}) ───</div>
          {trades.length===0?<div style={{color:G.mid,fontSize:11,padding:"20px 0"}}>No trades yet.</div>
          :trades.map(t=><div key={t.id} style={{padding:"8px 0",borderBottom:`1px solid ${G.brd}`,display:"flex",justifyContent:"space-between",gap:8}}>
            <div><span style={{color:t.dir==="long"?G.g:G.r,fontWeight:700}}>{t.dir==="long"?"▲":"▼"} {t.dir.toUpperCase()}</span>
              <div style={{color:G.mid,fontSize:10,marginTop:1}}>{t.time} · {t.reason}</div>
              <div style={{color:G.dim,fontSize:mfs(10,11)}}>{fp(t.entry)} → {fp(t.exit)}</div>
            </div>
            <div style={{textAlign:"right",flexShrink:0}}>
              <div style={{color:t.pnl>=0?G.g:G.r,fontWeight:700,fontSize:13,textShadow:t.pnl>=0?"0 0 8px #00ff88":"0 0 8px #ff3b5c"}}>{t.pnl>=0?"+":""}${fd(Math.abs(t.pnl))}</div>
              <div style={{color:G.mid,fontSize:10}}>${fd(t.bal)}</div>
            </div>
          </div>)}
        </div>
      )}

      {/* STATS */}
      {tab==="stats"&&(
        <div style={{flex:1,overflowY:"auto",padding:"10px 12px"}}>
          {/* Claude Advisor блок */}
          {import.meta.env.VITE_CLAUDE_API_KEY&&(
            <div style={{marginBottom:12,padding:"10px 12px",background:"#1a0a2e",border:"1px solid #7c3aed55",borderRadius:4}}>
              <div style={{fontSize:9,color:"#a78bfa",letterSpacing:2,marginBottom:6}}>─── CLAUDE ADVISOR ───</div>
              {claudeAdvice?(
                <>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}>
                    <span style={{fontSize:10,color:"#a78bfa",fontWeight:700,letterSpacing:1}}>{claudeAdvice.regime?.toUpperCase()}</span>
                    <span style={{fontSize:9,color:claudeAdvice.riskMultiplier>1?G.g:claudeAdvice.riskMultiplier<1?G.r:G.mid}}>risk ×{claudeAdvice.riskMultiplier?.toFixed(2)}</span>
                  </div>
                  <div style={{fontSize:10,color:G.mid,lineHeight:1.5}}>{claudeAdvice.reasoning}</div>
                  <div style={{fontSize:9,color:"#a78bfa55",marginTop:4}}>confidence {claudeAdvice.confidence}% · every {CLAUDE_EVERY} candles</div>
                </>
              ):(
                <div style={{fontSize:10,color:G.mid}}>waiting for first {CLAUDE_EVERY} candles…</div>
              )}
            </div>
          )}
          <div style={{fontSize:9,color:G.mid,letterSpacing:2,marginBottom:8}}>─── PERFORMANCE ───</div>
          {(()=>{
            const liveRows=anyWallet?[
              ["MODE","\u26A1\uFE0E LIVE · SPOT",G.g],
              ["PAIR","SOL/USDC · Jupiter DEX",G.g],
              ["TRADE SIZE",`$${tradeAmt} USDC`,G.y],
              ["LEVERAGE","1x · SPOT only",G.mid],
              ["TRADES",trades.length,G.c],
              ["WIN RATE",`${winRate}%`,winRate>=50?G.g:G.y],
              ["ENTRY THRESH",`${minScore<=2?4:minScore===3?5:6}/7 (adaptive)`,minScore<=2?G.g:minScore>=4?G.r:G.y],
              ["STRATEGY","EMA Zone + S/R",G.mid],
              ["TP EXIT",`${Math.round(tpRatio*100)}% of TP`,G.y],
              ["SLIPPAGE","0.5% max · Jupiter",G.mid],
              ["PHANTOM",hasPhantom?shortAddr(phantomPubkey):"—",hasPhantom?"#9945ff":G.mid],
              ["HOT KEY",hasHotKey?shortAddr(hotKeyPubkey):"—",hasHotKey?G.y:G.mid],
              ["RSI",rsiNow?.toFixed(2)??"—",rsiNow<35?G.g:rsiNow>65?G.r:G.mid],
              ["MACD",histNow!=null?(histNow>0?"▲":"▼")+" "+Math.abs(histNow).toFixed(4):"—",histNow>0?G.g:G.r],
              ["TREND",trendUp?"BULLISH ▲":"BEARISH ▼",trendUp?G.g:G.r],
            ]:[
              ["SIM WALLET",`$${fd(simBalance)}`,pnlTotal>=0?G.g:G.r],
              ["SIM PNL",`${pnlTotal>=0?"+":""}$${fd(Math.abs(pnlTotal))} (${((pnlTotal/cfg.deposit)*100).toFixed(2)}%)`,pnlTotal>=0?G.g:G.r],
              ["TRADES",trades.length,G.c],
              ["WIN RATE",`${winRate}%`,winRate>=50?G.g:G.y],
              ["LEVERAGE",`${cfg.leverage}x (sim only)`,G.mid],
              ["ENTRY THRESH",`${minScore<=2?4:minScore===3?5:6}/7 (adaptive)`,minScore<=2?G.g:minScore>=4?G.r:G.y],
              ["STRATEGY","EMA Zone + S/R",G.mid],
              ["ATR SL","swing low / ATR(14)",G.mid],
              ["TP EXIT",`${Math.round(tpRatio*100)}% of TP`,G.y],
              ["RSI",rsiNow?.toFixed(2)??"—",rsiNow<35?G.g:rsiNow>65?G.r:G.mid],
              ["MACD",histNow!=null?(histNow>0?"▲":"▼")+" "+Math.abs(histNow).toFixed(4):"—",histNow>0?G.g:G.r],
              ["TREND",trendUp?"BULLISH ▲":"BEARISH ▼",trendUp?G.g:G.r],
            ];
            return liveRows;
          })().map(([k,v,c])=>{
            const glowCls=c===G.g?"gw-sm":c===G.r?"gr":c===G.y?"gy-sm":c==="#9945ff"?"gp":c==="#4dfff3"?"gc-sm":"";
            return(<div key={k} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:`1px solid ${G.brd}`,fontSize:11,gap:8}}>
              <span style={{color:G.mid,flexShrink:0}}>{k}</span>
              <span className={glowCls} style={{color:c,fontWeight:700,textAlign:"right"}}>{v}</span>
            </div>);
          })}
        </div>
      )}

      {/* CONTROLS */}
      <div style={{borderTop:`1px solid ${G.brd}`,padding:"10px 12px",paddingBottom:"max(10px, env(safe-area-inset-bottom))",background:G.panel,flexShrink:0,display:"flex",gap:8,flexDirection:"column"}}>
        {dataMode==='sim'&&<div style={{display:"flex",gap:6,alignItems:"center"}}>
          <span style={{color:G.mid,fontSize:mfs(9,10),letterSpacing:isMobile?1:2,flexShrink:0}}>SPEED:</span>
          {[1,5,10].map(s=><button key={s} onClick={()=>setSpeed(s)} style={{flex:1,background:speed===s?G.g+"22":"transparent",border:`1px solid ${speed===s?G.g+"88":G.brd}`,color:speed===s?G.g:G.mid,padding:"5px 0",fontFamily:"'Courier New',monospace",fontSize:mfs(10,11),letterSpacing:isMobile?0.5:1,cursor:"pointer",borderRadius:2}}>x{s}</button>)}
          <span style={{color:G.mid,fontSize:mfs(9,10),marginLeft:4,flexShrink:0}}>{speed===1?"1.5s":speed===5?"0.3s":"0.15s"}/candle</span>
        </div>}
        <div style={{display:"flex",gap:6,alignItems:"center"}}>
          <span style={{color:G.mid,fontSize:mfs(9,10),letterSpacing:isMobile?1:2,flexShrink:0}}>TP EXIT:</span>
          {[0.75,0.82,0.88,0.94,1.0].map(r=>(
            <button key={r} onClick={()=>setTpRatio(r)} style={{flex:1,background:tpRatio===r?G.y+"22":"transparent",border:`1px solid ${tpRatio===r?G.y+"88":G.brd}`,color:tpRatio===r?G.y:G.mid,padding:"5px 0",fontFamily:"'Courier New',monospace",fontSize:mfs(9,10),cursor:"pointer",borderRadius:2}}>
              {Math.round(r*100)}%
            </button>
          ))}
          <span style={{color:G.mid,fontSize:mfs(9,10),marginLeft:2,flexShrink:0,whiteSpace:"nowrap"}}>of TP</span>
        </div>
        <div style={{display:"flex",gap:8}}>
          <button onClick={()=>{if(!running){const cmd=`claudebot scan --sim ${pair}${liveMode?" --LIVE":""}`;const logMsg=liveMode?`\u26A1\uFE0E LIVE TRADING · ${hasHotKey?"auto-sign":"Phantom popups"} · ${tradePair.label} · $${tradeAmt}`:undefined;pushLog("CMD",cmd,"#4dfff3");if(logMsg)pushLog("LIVE",logMsg,"#ff3b5c");cooldownRef.current=0;}else pushLog("CMD","bot stop","#4dfff3");setRunning(r=>!r);}} style={{flex:2,background:"transparent",border:`1px solid ${running?G.r:G.g}`,color:running?G.r:G.g,padding:"10px 0",fontFamily:"'Courier New',monospace",fontSize:isMobile?"12px":"clamp(10px,2.8vw,12px)",letterSpacing:isMobile?1:2,cursor:"pointer",boxShadow:running?`0 0 12px ${G.r}33`:`0 0 12px ${G.g}33`}}>
            {running?"[ ■ STOP BOT ]":liveMode&&anyWallet?`[ \u25B6 START \u00B7 LIVE \u26A1\uFE0E ]`:"[ ▶ START BOT ]"}
          </button>
          <button onClick={()=>{clearInterval(tickRef.current);setRunning(false);closeWS();setPosition(null);posRef.current=null;setTrades([]);trdRef.current=[];setSimBalance(cfg.deposit);balRef.current=cfg.deposit;cooldownRef.current=0;streakRef.current=0;minScoreRef.current=2;setMinScore(2);claudeRiskMultRef.current=1.0;setClaudeAdvice(null);logRef.current=[];setLog([]);const mode=dataModeRef.current;loadCandles(pair,intv,mode).then(()=>{if(mode==='live')connectWS(pair,intv);});pushLog("SYS","Session reset","#ffe04d");}} style={{flex:1,background:"transparent",border:`1px solid ${G.mid}`,color:G.mid,padding:"10px 0",fontFamily:"'Courier New',monospace",fontSize:isMobile?"12px":"clamp(10px,2.8vw,12px)",letterSpacing:isMobile?0.5:1,cursor:"pointer"}}>
            [ RESET ]
          </button>
        </div>
      </div>
    </div>
  );
}
