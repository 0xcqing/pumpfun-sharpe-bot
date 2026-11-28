import * as readline from 'node:readline';

const SOL = 1_000_000_000;
const TARGET_BUY = 400_000_000n;
const MIN_BUY = 10_000_000n;
const MIN_RQ = 2_000_000_000n;
const SLIP = 500;
const WINDOW_SEC = 60;
const MAX_AGE_SLOTS = 200;
const MAX_CHASE = 1.5;
const PARTIAL_AT = 1.14;
const REST_AT = 1.2;
const STOP_AT = 0.94;
const TIME_STOP_SLOTS = 900;
const TIME_STOP_MIN = 1.02;

interface Trade {
  t: number;
  sol: number;
  buy: boolean;
}

interface MintState {
  createSlot: number | null;
  createPrice: number;
  lastPrice: number;
  rq: bigint;
  trades: Trade[];
  attempted: boolean;
}

interface Held {
  entryPrice: number;
  originalTokens: bigint;
  openedSlot: number;
}

interface Pending {
  mint: string;
  side: 'buy' | 'sell';
}

let maxOpen = 5;
let maxOrders = 16;
let txLamports = 105_000n;

const mints = new Map<string, MintState>();
const held = new Map<string, Held>();
const pending = new Map<string, Pending>();
let clientCounter = 0;
let lastTime = -Infinity;

const stats: { sentBuy: number; sentSell: number; filledBuy: number; filledSell: number; failed: number; harnessClose: number; rejected: Map<string, number> } = {
  sentBuy: 0,
  sentSell: 0,
  filledBuy: 0,
  filledSell: 0,
  failed: 0,
  harnessClose: 0,
  rejected: new Map<string, number>(),
};

function nextId(): string {
  clientCounter += 1;
  return 'c' + String(clientCounter).padStart(6, '0');
}

function num(v: unknown): number {
  return Number(v);
}

function priceOf(vq: unknown, vt: unknown): number {
  const q = num(vq);
  const t = num(vt);
  return t > 0 ? q / t : 0;
}

function eventTime(e: any): number {
  const bt = e.block_time;
  if (typeof bt === 'number') return bt;
  const ts = Number(e.timestamp);
  return Number.isFinite(ts) ? ts : lastTime;
}

function mintOf(mint: string): MintState {
  let m = mints.get(mint);
  if (m === undefined) {
    m = { createSlot: null, createPrice: 0, lastPrice: 0, rq: 0n, trades: [], attempted: false };
    mints.set(mint, m);
  }
  return m;
}

function onHello(msg: any): void {
  if (msg && msg.caps) {
    maxOpen = msg.caps.max_open_positions;
    maxOrders = msg.caps.max_orders_per_batch;
  }
  if (msg && msg.fees) {
    txLamports = BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
  }
}

function onBatch(batch: any): unknown[] {
  const now = batch.slot;
  const events: any[] = batch.events || [];
  const traded: string[] = [];
  const tradedSeen = new Set<string>();

  for (const e of events) {
    const t = eventTime(e);
    if (t > lastTime) lastTime = t;
    if (e.event === 'CreateEvent') {
      const m = mintOf(e.mint);
      m.createSlot = e.slot;
      m.createPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      m.lastPrice = m.createPrice;
      m.rq = 0n;
    } else if (e.event === 'TradeEvent') {
      const m = mintOf(e.mint);
      m.lastPrice = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      m.rq = BigInt(e.real_quote_reserves);
      m.trades.push({ t, sol: num(e.sol_amount) / SOL, buy: e.is_buy === true });
      if (!tradedSeen.has(e.mint)) {
        tradedSeen.add(e.mint);
        traded.push(e.mint);
      }
    }
  }

  const cutoff = lastTime - WINDOW_SEC;
  for (const mint of traded) {
    const m = mints.get(mint);
    if (m === undefined) continue;
    while (m.trades.length > 0 && m.trades[0].t < cutoff) m.trades.shift();
  }

  const marks = new Map<string, number>();
  for (const mk of batch.marks || []) {
    marks.set(mk.mint, priceOf(mk.virtual_quote_reserves, mk.virtual_token_reserves));
  }

  const account = batch.account;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  for (const p of account.positions || []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
  }

  for (const f of batch.fills || []) {
    pending.delete(f.client_id);
    if (f.status === 'rejected') {
      const reason = String(f.reason);
      stats.rejected.set(reason, (stats.rejected.get(reason) ?? 0) + 1);
      continue;
    }
    if (f.status === 'failed') {
      stats.failed += 1;
      continue;
    }
    if (typeof f.client_id === 'string' && f.client_id.startsWith('_')) {
      stats.harnessClose += 1;
      continue;
    }
    if (f.side === 'buy') stats.filledBuy += 1;
    else stats.filledSell += 1;
    if (f.side === 'buy') {
      const tokens = BigInt(f.token_amount);
      const mark = marks.get(f.mint);
      const costPrice = tokens > 0n ? num(f.quote_lamports) / Number(tokens) : 0;
      const entryPrice = mark !== undefined && mark > 0 ? mark : costPrice;
      held.set(f.mint, { entryPrice, originalTokens: tokens, openedSlot: f.slot });
    }
  }

  for (const mint of positions.keys()) {
    if (!held.has(mint)) {
      const mark = marks.get(mint);
      const p = positions.get(mint)!;
      const entryPrice = mark !== undefined && mark > 0 ? mark : 0;
      held.set(mint, { entryPrice, originalTokens: p.tokens, openedSlot: now });
    }
  }
  for (const mint of [...held.keys()]) {
    if (!positions.has(mint)) held.delete(mint);
  }

  const cash = BigInt(account.cash_lamports);
  const orders: any[] = [];

  const pendingMints = new Set<string>();
  let pendingBuys = 0;
  for (const p of pending.values()) {
    pendingMints.add(p.mint);
    if (p.side === 'buy') pendingBuys += 1;
  }

  for (const [mint, h] of held) {
    if (orders.length >= maxOrders) break;
    const pos = positions.get(mint);
    if (pos === undefined) continue;
    if (pendingMints.has(mint)) continue;
    const mark = marks.get(mint);
    if (mark === undefined || !(mark > 0) || !(h.entryPrice > 0)) continue;

    const partialDone = pos.tokens < (h.originalTokens * 9n) / 10n;
    let sellTokens = 0n;
    if (mark <= h.entryPrice * STOP_AT) {
      sellTokens = pos.tokens;
    } else if (mark >= h.entryPrice * REST_AT) {
      sellTokens = pos.tokens;
    } else if (mark >= h.entryPrice * PARTIAL_AT && !partialDone) {
      const part = (pos.tokens * 6n) / 10n;
      sellTokens = part > 0n ? part : pos.tokens;
    } else if (now - h.openedSlot > TIME_STOP_SLOTS && mark < h.entryPrice * TIME_STOP_MIN) {
      sellTokens = pos.tokens;
    }
    if (sellTokens <= 0n) continue;

    const id = nextId();
    orders.push({ side: 'sell', client_id: id, mint, token_amount: sellTokens.toString(), max_slippage_bps: SLIP });
    pending.set(id, { mint, side: 'sell' });
    stats.sentSell += 1;
    pendingMints.add(mint);
  }

  let openMints = positions.size + pendingBuys;
  for (const mint of traded) {
    if (orders.length >= maxOrders) break;
    if (openMints >= maxOpen) break;
    const m = mints.get(mint);
    if (m === undefined || m.createSlot === null) continue;
    if (m.attempted) continue;
    if (positions.has(mint) || pendingMints.has(mint)) continue;

    if (m.rq < MIN_RQ) continue;
    const age = now - m.createSlot;
    if (age < 0 || age >= MAX_AGE_SLOTS) continue;
    if (!(m.lastPrice > 0) || !(m.createPrice > 0)) continue;
    if (m.lastPrice >= m.createPrice * MAX_CHASE) continue;

    let buySol = 0;
    let sellSol = 0;
    for (const tr of m.trades) {
      if (tr.t < cutoff) continue;
      if (tr.buy) buySol += tr.sol;
      else sellSol += tr.sol;
    }
    if (buySol < 1 || buySol < 2 * sellSol) continue;

    let amount = m.rq / 100n;
    if (amount > TARGET_BUY) amount = TARGET_BUY;
    if (amount < MIN_BUY) continue;
    if (amount + txLamports > cash) continue;

    const id = nextId();
    orders.push({ side: 'buy', client_id: id, mint, quote_lamports: amount.toString(), max_slippage_bps: SLIP });
    pending.set(id, { mint, side: 'buy' });
    stats.sentBuy += 1;
    m.attempted = true;
    pendingMints.add(mint);
    openMints += 1;
  }

  return orders;
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (line === '') continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg === null || typeof msg !== 'object') continue;
    if (msg.type === 'hello') {
      onHello(msg);
    } else if (msg.type === 'done') {
      const rejected: Record<string, number> = {};
      for (const [k, v] of stats.rejected) rejected[k] = v;
      console.error('STATS ' + JSON.stringify({ ...stats, rejected }));
      break;
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    }
  }
  rl.close();
}

main();
