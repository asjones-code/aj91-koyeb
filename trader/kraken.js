/**
 * Kraken access for the AI trader: pair metadata, spot-only market orders with
 * fill capture, fee tier, and OHLC-derived indicators.
 *
 * SAFETY: every order goes through buildSpotOrder(), which emits a fixed set of
 * parameters. It never sends `leverage`, `reduce_only`, `margin` or any other
 * field — so the trader can only buy with cash it has and sell coins it holds.
 */
import { UNIVERSE } from "./config.js";

const ALIAS = { BTC: "XBT", DOGE: "XDG" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createKraken({ krakenPrivatePost, krakenPublicGet, krakenUsdPrices, normalizeAsset }) {
	const json = async (resPromise) => (await resPromise).json();
	const priv = async (path, params) => {
		const data = await json(krakenPrivatePost(path, params));
		if (data.error?.length) throw new Error(`Kraken ${path}: ${data.error[0]}`);
		return data.result;
	};
	const pub = async (path, params) => {
		const data = await json(krakenPublicGet(path, params));
		if (data.error?.length) throw new Error(`Kraken ${path}: ${data.error[0]}`);
		return data.result;
	};

	// ── pair metadata (cached 6h) ─────────────────────────────────────────────
	const pairCache = new Map(); // asset -> { info, at }
	const altFor = (asset) => UNIVERSE[asset] || `${ALIAS[asset] || asset}USD`;
	const parsePair = (info) => ({
		pair: info.altname,
		lotDecimals: Number(info.lot_decimals ?? 8),
		ordermin: Number(info.ordermin ?? 0),
		costmin: Number(info.costmin ?? 0),
		priceDecimals: Number(info.pair_decimals ?? 5),
		online: !info.status || info.status === "online",
	});
	/** { asset: {pair, lotDecimals, ordermin, costmin, online} } for assets that have a USD pair. */
	async function pairInfo(assets) {
		const out = {};
		const need = [];
		for (const a of new Set(assets)) {
			const c = pairCache.get(a);
			if (c && Date.now() - c.at < 6 * 3600_000) out[a] = c.info; else need.push(a);
		}
		const ingest = (result, list) => {
			const byAlt = Object.fromEntries(Object.values(result || {}).map((i) => [i.altname, i]));
			for (const a of list) {
				const i = byAlt[altFor(a)];
				if (!i) continue;
				out[a] = parsePair(i);
				pairCache.set(a, { info: out[a], at: Date.now() });
			}
		};
		if (need.length) {
			try { ingest(await pub("/0/public/AssetPairs", { pair: need.map(altFor).join(",") }), need); }
			catch {
				// One unknown pair fails the whole batch — fall back to one call per asset.
				for (const a of need) {
					try { ingest(await pub("/0/public/AssetPairs", { pair: altFor(a) }), [a]); } catch { /* no USD pair */ }
				}
			}
		}
		return out;
	}

	const floorTo = (qty, decimals) => {
		const f = 10 ** decimals;
		return Math.floor(qty * f + 1e-9) / f;
	};

	// ── spot-only orders ──────────────────────────────────────────────────────
	const ALLOWED_KEYS = ["pair", "type", "ordertype", "volume", "oflags", "price"];
	/**
	 * The ONLY way an order is built. Fixed keys; no leverage/margin fields can exist.
	 * With `price` it's a post-only limit (maker) order: Kraken cancels it rather than let it take liquidity.
	 */
	function buildSpotOrder({ pair, side, volume, lotDecimals, price, priceDecimals }) {
		if (side !== "buy" && side !== "sell") throw new Error(`invalid side ${side}`);
		if (typeof pair !== "string" || !/^[A-Z0-9]{5,12}$/.test(pair)) throw new Error(`invalid pair ${pair}`);
		if (!(volume > 0) || !Number.isFinite(volume)) throw new Error(`invalid volume ${volume}`);
		const params = {
			pair,
			type: side,
			ordertype: price != null ? "limit" : "market",
			volume: volume.toFixed(lotDecimals ?? 8),
			// Charge the fee in USD on both sides so coin quantities stay exact.
			oflags: price != null ? "fciq,post" : "fciq",
		};
		if (price != null) {
			if (!(price > 0) || !Number.isFinite(price)) throw new Error(`invalid price ${price}`);
			params.price = price.toFixed(priceDecimals ?? 5);
		}
		if (Object.keys(params).some((k) => !ALLOWED_KEYS.includes(k))) throw new Error("order guard: unexpected field");
		return params;
	}

	const DONE = ["closed", "canceled", "expired"];
	const parseOrder = (o) => ({
		status: o.status,
		volExec: Number(o.vol_exec) || 0,
		cost: Number(o.cost) || 0,
		fee: Number(o.fee) || 0,
		avgPrice: Number(o.price) || 0,
	});
	const queryOrder = async (txid) => {
		const o = (await priv("/0/private/QueryOrders", { txid, trades: "false" }))?.[txid];
		return o ? parseOrder(o) : null;
	};

	/** Poll QueryOrders until closed; returns {status, volExec, cost, fee, avgPrice} or null. */
	async function getFill(txid, { tries = 8, delayMs = 1000 } = {}) {
		let last = null;
		for (let i = 0; i < tries; i++) {
			if (i) await sleep(delayMs);
			let f;
			try { f = await queryOrder(txid); }
			catch (e) { if (i === tries - 1) throw e; continue; }
			if (!f) continue;
			last = f;
			if (DONE.includes(f.status)) return last;
		}
		return last;
	}

	/** Place a spot market order and return the actual fill. */
	async function marketOrder({ pair, side, volume, lotDecimals }) {
		const params = buildSpotOrder({ pair, side, volume, lotDecimals });
		const result = await priv("/0/private/AddOrder", params);
		const txid = result?.txid?.[0];
		if (!txid) throw new Error("Kraken returned no txid");
		const fill = await getFill(txid);
		if (!fill) throw new Error(`order ${txid} sent but fill could not be read — reconcile manually`);
		return { txid, ...fill, market: true };
	}

	/** Best bid/ask from the public ticker. */
	async function bookTop(pair) {
		const t = Object.values(await pub("/0/public/Ticker", { pair }))[0];
		const bid = Number(t?.b?.[0]), ask = Number(t?.a?.[0]);
		if (!(bid > 0 && ask > 0)) throw new Error(`no book for ${pair}`);
		return { bid, ask };
	}

	/**
	 * Maker-first order: a post-only limit at the near side of the book (best bid to buy, best ask
	 * to sell), re-quoted up to `attempts` times, each resting `waitMs`. Whatever is left is filled
	 * at market when fallback is "market", or when a partial fill would sit below `minVolume`
	 * (Kraken's per-coin minimum, so the position can be sold later). Returns one combined fill.
	 */
	async function makerOrder({ pair, side, volume, lotDecimals, priceDecimals, minVolume = 0,
		attempts = 3, waitMs = 30_000, pollMs = 3_000, fallback = "none" }) {
		const fills = [];
		const filled = () => fills.reduce((s, f) => s + f.volExec, 0);
		const left = () => floorTo(volume - filled(), lotDecimals);
		for (let i = 0; i < attempts && left() > 0 && left() >= minVolume; i++) {
			const { bid, ask } = await bookTop(pair);
			const params = buildSpotOrder({ pair, side, volume: left(), lotDecimals, price: side === "buy" ? bid : ask, priceDecimals });
			const txid = (await priv("/0/private/AddOrder", params))?.txid?.[0];
			if (!txid) throw new Error("Kraken returned no txid");
			const deadline = Date.now() + waitMs;
			let f = null;
			while (Date.now() < deadline) {
				await sleep(pollMs);
				f = await queryOrder(txid).catch(() => f);
				if (f && DONE.includes(f.status)) break; // filled, or post-only cancelled because price moved through
			}
			if (!f || !DONE.includes(f.status)) {
				await priv("/0/private/CancelOrder", { txid }).catch(() => {}); // may have filled meanwhile
				f = await getFill(txid);
			}
			if (!f) throw new Error(`limit order ${txid} sent but its state could not be read — reconcile manually`);
			if (f.volExec > 0) fills.push({ txid, ...f });
		}
		const rest = left();
		const stranded = filled() > 0 && filled() < minVolume;
		if (rest > 0 && rest >= minVolume && (fallback === "market" || stranded)) {
			fills.push(await marketOrder({ pair, side, volume: rest, lotDecimals }));
		}
		const volExec = filled(), cost = fills.reduce((s, f) => s + f.cost, 0);
		return {
			txid: fills.map((f) => f.txid).join(",") || null,
			status: left() <= 0 ? "closed" : volExec > 0 ? "partial" : "unfilled",
			volExec, cost, fee: fills.reduce((s, f) => s + f.fee, 0),
			avgPrice: volExec > 0 ? cost / volExec : 0,
			maker_fills: fills.filter((f) => !f.market).length, market_fills: fills.filter((f) => f.market).length,
		};
	}

	async function balances() {
		const res = await priv("/0/private/Balance");
		const out = {};
		for (const [raw, v] of Object.entries(res || {})) {
			const a = normalizeAsset(raw);
			out[a] = (out[a] || 0) + Number(v);
		}
		return out;
	}

	/** {taker, maker} fees as fractions (e.g. 0.004). Fall back to Kraken Pro's base tier if unavailable. */
	let feeCache = null;
	async function fees() {
		if (feeCache && Date.now() - feeCache.at < 6 * 3600_000) return feeCache.fees;
		const out = { taker: 0.004, maker: 0.0025 };
		try {
			const r = await priv("/0/private/TradeVolume", { pair: "XBTUSD" });
			const t = Object.values(r?.fees || {})[0], m = Object.values(r?.fees_maker || {})[0];
			if (t?.fee) out.taker = Number(t.fee) / 100;
			out.maker = m?.fee ? Number(m.fee) / 100 : Math.min(out.maker, out.taker);
		} catch { /* keep defaults */ }
		feeCache = { fees: out, at: Date.now() };
		return out;
	}
	const takerFee = async () => (await fees()).taker;

	const prices = (assets) => krakenUsdPrices(assets);

	// ── indicators from hourly OHLC ───────────────────────────────────────────
	async function ohlcHourly(pair) {
		const res = await pub("/0/public/OHLC", { pair, interval: 60 });
		const key = Object.keys(res).find((k) => k !== "last");
		return (res[key] || []).map((b) => ({
			t: Number(b[0]), o: Number(b[1]), h: Number(b[2]), l: Number(b[3]), c: Number(b[4]), v: Number(b[6]),
		}));
	}

	// Last indicators per asset, refreshed by every marketData() call (decisions and
	// the 15-min monitor), so the public page can show them without extra Kraken calls.
	const marketCache = new Map(); // asset -> { data, at }

	async function marketData(assets) {
		const out = {};
		for (const a of assets) {
			try { out[a] = indicators(await ohlcHourly(UNIVERSE[a] || altFor(a))); }
			catch (e) { out[a] = { error: e.message }; }
			await sleep(350); // stay well under Kraken's public rate limit
		}
		const btc7 = out.BTC?.ret_7d_pct ?? marketCache.get("BTC")?.data?.ret_7d_pct;
		for (const a of Object.keys(out)) {
			if (out[a].ret_7d_pct != null && btc7 != null) out[a].rel_strength_vs_btc_7d_pct = round(out[a].ret_7d_pct - btc7, 2);
			if (!out[a].error) marketCache.set(a, { data: out[a], at: Date.now() });
		}
		return out;
	}

	/** Cached indicators for `assets`, fetching only those missing or older than maxAgeMs. */
	async function marketSnapshot(assets, maxAgeMs = 30 * 60_000) {
		const stale = assets.filter((a) => !(Date.now() - (marketCache.get(a)?.at || 0) < maxAgeMs));
		if (stale.length) await marketData(stale);
		return Object.fromEntries(assets.filter((a) => marketCache.has(a)).map((a) => [a, { ...marketCache.get(a).data, at: new Date(marketCache.get(a).at).toISOString() }]));
	}

	// ── whole-exchange discovery (public, no keys) ───────────────────────────
	let usdPairsCache = null;
	/** Every online USD-quoted spot pair: [{key, pair, asset}] (cached 6h). */
	async function usdPairs() {
		if (usdPairsCache && Date.now() - usdPairsCache.at < 6 * 3600_000) return usdPairsCache.list;
		const res = await pub("/0/public/AssetPairs");
		const UNALIAS = { XBT: "BTC", XDG: "DOGE" };
		const list = Object.entries(res || {})
			.filter(([, i]) => (i.quote === "ZUSD" || i.quote === "USD") && i.aclass_base === "currency" && (!i.status || i.status === "online") && i.wsname)
			.map(([key, i]) => { const base = i.wsname.split("/")[0]; return { key, pair: i.altname, asset: UNALIAS[base] || base, ordermin: Number(i.ordermin || 0) }; });
		usdPairsCache = { list, at: Date.now() };
		return list;
	}
	/** One call: ticker for every pair on Kraken, keyed by pair key. */
	const tickerAll = () => pub("/0/public/Ticker");
	/** OHLC bars for any pair. interval in minutes; since = unix seconds. */
	async function ohlc(pair, interval = 60, since) {
		const res = await pub("/0/public/OHLC", since ? { pair, interval, since } : { pair, interval });
		const key = Object.keys(res).find((k) => k !== "last");
		return (res[key] || []).map((b) => ({ t: Number(b[0]), o: Number(b[1]), h: Number(b[2]), l: Number(b[3]), c: Number(b[4]), v: Number(b[6]) }));
	}
	/** Same indicator set the main universe gets, for any pair; includes bar count (listing age proxy). */
	async function indicatorsFor(pair) {
		const bars = await ohlcHourly(pair);
		return { ...indicators(bars), hours_of_history: bars.length };
	}

	return { pairInfo, floorTo, buildSpotOrder, marketOrder, makerOrder, bookTop, getFill, balances, takerFee, fees, prices, marketData, marketSnapshot, usdPairs, tickerAll, ohlc, indicatorsFor, sleep };
}

// ── pure indicator math (exported for tests) ─────────────────────────────────
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const pct = (a, b) => (a > 0 && b > 0 ? (a / b - 1) * 100 : null);
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
function stdev(xs) { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); }
function sma(xs, n) { return xs.length >= n ? mean(xs.slice(-n)) : null; }
function rsi(closes, n = 14) {
	if (closes.length < n + 1) return null;
	let gain = 0, loss = 0;
	for (let i = closes.length - n; i < closes.length; i++) {
		const d = closes[i] - closes[i - 1];
		if (d >= 0) gain += d; else loss -= d;
	}
	if (loss === 0) return 100;
	const rs = gain / n / (loss / n);
	return 100 - 100 / (1 + rs);
}
/** Group hourly bars into N-hour bars, aligned to the most recent bar. */
function aggregate(bars, n) {
	const out = [];
	for (let end = bars.length; end - n >= 0; end -= n) {
		const g = bars.slice(end - n, end);
		out.unshift({ o: g[0].o, h: Math.max(...g.map((b) => b.h)), l: Math.min(...g.map((b) => b.l)), c: g[g.length - 1].c, v: g.reduce((s, b) => s + b.v, 0) });
	}
	return out;
}

export function indicators(bars) {
	if (!bars || bars.length < 48) return { error: "not enough history" };
	const closes = bars.map((b) => b.c);
	const last = closes[closes.length - 1];
	const at = (hoursAgo) => closes[Math.max(0, closes.length - 1 - hoursAgo)];
	const vol24 = bars.slice(-24).reduce((s, b) => s + b.v, 0);
	const prior = bars.slice(-24 * 8, -24);
	const avgDailyVolPrior = prior.length >= 24 ? prior.reduce((s, b) => s + b.v, 0) / (prior.length / 24) : null;
	const logRets = closes.slice(-169).map((c, i, arr) => (i ? Math.log(c / arr[i - 1]) : null)).filter((x) => x != null);
	const daily = aggregate(bars, 24);
	const atr = daily.length >= 15
		? mean(daily.slice(-14).map((d, i, arr) => {
			const prevC = i ? arr[i - 1].c : daily[daily.length - 15].c;
			return Math.max(d.h - d.l, Math.abs(d.h - prevC), Math.abs(d.l - prevC));
		}))
		: null;
	const h4 = aggregate(bars, 4).map((b) => b.c);
	const last7d = bars.slice(-168);
	const high7 = Math.max(...last7d.map((b) => b.h));
	const low7 = Math.min(...last7d.map((b) => b.l));
	return {
		price: last,
		ret_1h_pct: round(pct(last, at(1)), 2),
		ret_24h_pct: round(pct(last, at(24)), 2),
		ret_7d_pct: round(pct(last, at(168)), 2),
		ret_30d_pct: round(pct(last, closes[0]), 2),
		volume_24h_usd: round(vol24 * last, 0),
		volume_vs_7d_avg: avgDailyVolPrior ? round(vol24 / avgDailyVolPrior, 2) : null,
		realized_vol_daily_pct: round(stdev(logRets) * Math.sqrt(24) * 100, 2),
		atr_14d_pct: atr ? round((atr / last) * 100, 2) : null,
		rsi_14_1h: round(rsi(closes), 1),
		rsi_14_4h: round(rsi(h4), 1),
		vs_sma20_4h_pct: round(pct(last, sma(h4, 20)), 2),
		vs_sma50_4h_pct: round(pct(last, sma(h4, 50)), 2),
		high_7d: high7,
		low_7d: low7,
		from_7d_high_pct: round(pct(last, high7), 2),
		from_7d_low_pct: round(pct(last, low7), 2),
		structure_4h: priceStructure(bars),
	};
}

// ── price structure (Villahermosa, "Trading and Investing for Beginners", Part 4) ──
// Three tools on completed 4h bars: market structure from pivots, effort vs result
// (volume against price), and false breakouts of pivot levels (spring / upthrust) + test.

/** Pivot = bar whose high (low) is strictly beyond the `side` bars on each side. */
export function pivots(b, side = 2) {
	const highs = [], lows = [];
	for (let i = side; i < b.length - side; i++) {
		const around = [...b.slice(i - side, i), ...b.slice(i + 1, i + 1 + side)];
		if (around.every((x) => b[i].h > x.h)) highs.push({ i, price: b[i].h });
		if (around.every((x) => b[i].l < x.l)) lows.push({ i, price: b[i].l });
	}
	return { highs, lows };
}

export function priceStructure(hourly) {
	// Drop the still-forming hourly bar so the last 4h bar is complete.
	const b = aggregate(hourly.slice(0, -1), 4);
	if (b.length < 30) return { error: "not enough history" };
	const n = b.length, last = b[n - 1], price = last.c;
	const { highs, lows } = pivots(b);
	const r = (v) => round(v, 2);

	// 1. Market structure: last two swing highs and lows.
	const [h1, h2] = highs.slice(-2), [l1, l2] = lows.slice(-2);
	let trend = "range";
	if (h1 && h2 && l1 && l2) {
		if (h2.price > h1.price && l2.price > l1.price) trend = "up";
		else if (h2.price < h1.price && l2.price < l1.price) trend = "down";
	}
	// Reference pivot: in a downtrend the swing high before the latest low (its break = change
	// of character); in an uptrend the swing low before the latest high.
	let reference = null;
	if (trend === "down" && l2) {
		const ref = [...highs].reverse().find((h) => h.i < l2.i);
		if (ref) reference = { kind: "swing_high", price: ref.price, broken: b.slice(l2.i + 1).some((x) => x.c > ref.price) };
	} else if (trend === "up" && h2) {
		const ref = [...lows].reverse().find((l) => l.i < h2.i);
		if (ref) reference = { kind: "swing_low", price: ref.price, broken: b.slice(h2.i + 1).some((x) => x.c < ref.price) };
	}
	// Projection: is each impulse leg in the trend direction longer or shorter than the last?
	let impulses = null;
	if (trend === "down") {
		const legs = [h1 && l1 ? pct(l1.price, h1.price) : null, h2 && l2 ? pct(l2.price, h2.price) : null];
		if (legs.every((x) => x != null)) impulses = Math.abs(legs[1]) >= Math.abs(legs[0]) ? "expanding" : "contracting";
	} else if (trend === "up") {
		const legs = [l1 && h1 ? pct(h1.price, l1.price) : null, l2 && h2 ? pct(h2.price, l2.price) : null];
		if (legs.every((x) => x != null)) impulses = legs[1] >= legs[0] ? "expanding" : "contracting";
	}

	// 2. Effort vs result on the last completed 4h bar, against the prior 20 bars.
	const prior = b.slice(-21, -1);
	const avgVol = mean(prior.map((x) => x.v)), avgRange = mean(prior.map((x) => x.h - x.l));
	const range = last.h - last.l;
	const volRatio = avgVol ? last.v / avgVol : null, rangeRatio = avgRange ? range / avgRange : null;
	const closeLoc = range > 0 ? (last.c - last.l) / range : 0.5; // 0 = closed on the low, 1 = on the high
	const up = last.c >= last.o;
	let effort = "normal";
	if (volRatio >= 2 && rangeRatio >= 1.5) effort = up ? "buying_climax" : "selling_climax";
	else if (volRatio >= 1.5 && rangeRatio <= 0.7) effort = "effort_no_result";
	else if (volRatio <= 0.7 && rangeRatio <= 0.8) effort = up ? "no_demand" : "no_supply";
	// Wave volume over the last 12 bars (48h): volume on up bars vs down bars.
	const w = b.slice(-12);
	const upV = w.filter((x) => x.c >= x.o).reduce((s, x) => s + x.v, 0), dnV = w.filter((x) => x.c < x.o).reduce((s, x) => s + x.v, 0);

	// 3. False breakouts in the last 6 bars of a pivot formed earlier (within ~10 days).
	const recent = (list, j) => list.filter((p) => p.i < j - 2 && p.i >= j - 60);
	const falseBreak = (kind) => {
		for (let j = n - 1; j >= n - 6; j--) {
			const x = b[j];
			const levels = kind === "spring"
				? recent(lows, j).filter((p) => x.l < p.price && x.c > p.price)
				: recent(highs, j).filter((p) => x.h > p.price && x.c < p.price);
			if (!levels.length) continue;
			// The oldest qualifying pivot holds the most resting orders (the book's preference).
			const lvl = levels[0];
			const extreme = kind === "spring" ? x.l : x.h;
			const after = b.slice(j + 1);
			const held = kind === "spring" ? after.every((y) => y.l > extreme) : after.every((y) => y.h < extreme);
			// A test: a later bar back near the level on lower volume than the false break.
			const test = after.find((y) => (kind === "spring" ? y.l <= lvl.price * 1.01 : y.h >= lvl.price * 0.99) && y.v < x.v);
			return {
				bars_ago: n - 1 - j, level: lvl.price, extreme, depth_pct: r(Math.abs(pct(extreme, lvl.price))),
				// Unknown (null) until at least one bar has closed after the false break.
				volume_ratio: avgVol ? r(x.v / avgVol) : null, held: after.length ? held : null, tested_on_lower_volume: after.length ? Boolean(test) : null,
			};
		}
		return null;
	};

	return {
		trend, impulses,
		last_swing_high: h2?.price ?? null, last_swing_low: l2?.price ?? null,
		from_swing_high_pct: h2 ? r(pct(price, h2.price)) : null, from_swing_low_pct: l2 ? r(pct(price, l2.price)) : null,
		reference_pivot: reference && { ...reference, from_price_pct: r(pct(reference.price, price)) },
		last_bar: { effort, volume_ratio: r(volRatio), range_ratio: r(rangeRatio), close_location: r(closeLoc), up },
		up_vs_down_volume_48h: dnV ? r(upV / dnV) : null,
		spring: falseBreak("spring"),
		upthrust: falseBreak("upthrust"),
	};
}
