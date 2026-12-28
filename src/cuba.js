import data from "./cuba-data.json";

const PAPERS = {
	A: { name: "WSJ", icon: new URL("cuba-wsj.png", import.meta.url).href },
	B: { name: "NYT", icon: new URL("cuba-nyt.png", import.meta.url).href },
};

// Rows: i id, t text (names removed, shortened), k likes, w words in the full comment,
// s stance, o tone, h theme indexes, p parent id, x text withheld.
const { themes, rows } = data;
const $ = (s) => document.querySelector(s);
const TONES = { A: "Anger or condemnation", R: "Ridicule or sarcasm", D: "Demand for action", N: "Analytical", F: "Fear or alarm", G: "Grief or shame", H: "Hope or approval" };
// Analytical is stored as "N" because Anger already uses "A".
const STANCES = { C: "Critical", S: "Supportive or deflecting", M: "Mixed", N: "Neutral or off-topic" };
const LABELS = {
	"Cuba was no threat / false pretext": "Cuba was no threat",
	"Mental fitness / character attacks": "Mental fitness and character",
	"GOP / MAGA to blame (party + voters)": "GOP or MAGA to blame",
	"New wars / Iran and Venezuela pattern": "New wars, Iran, Venezuela",
	"Rubio / Hegseth / inner circle": "Rubio, Hegseth, inner circle",
	"Epstein / distraction": "Epstein or distraction",
	"Illegal / unconstitutional": "Illegal or unconstitutional",
	"Precedent for China / Russia": "Precedent for China and Russia",
	"National shame / rogue state": "National shame, rogue state",
	"Trump is the real threat / dictator": "Trump is the real threat",
	"Cuban people / embargo / hunger": "Cuban people, embargo, hunger",
	"Lying / zero credibility": "Lying, no credibility",
	"Media / comment-section meta": "The media and commenters",
	"Who is next? (Canada, Greenland…)": "Who is next?",
	"Military complicity / orders": "Military following orders",
	"Protest / citizen action": "Protest",
};
const name = (i) => LABELS[themes[i]] || themes[i];
const src = (r) => r.i[0];
const byId = new Map(rows.map((r) => [r.i, r]));
const kids = new Map();
for (const r of rows) if (r.p) kids.set(r.p, [...(kids.get(r.p) || []), r]);

const state = { measure: "pct", level: "all", allThemes: false, shown: 15 };
const form = $("#cu-filters");
const el = (tag, cls, text) => {
	const n = document.createElement(tag);
	if (cls) n.className = cls;
	if (text !== undefined) n.textContent = text;
	return n;
};

/* ---- charts ---- */
const pool = (s) => rows.filter((r) => src(r) === s && (state.level === "all" || !r.p));
function rate(s, test, measure) {
	const p = pool(s);
	const n = p.filter(test).length;
	const den = measure === "w" ? p.reduce((a, r) => a + r.w, 0) / 1000 : p.length / 100;
	return { n, total: p.length, v: n / den };
}
const fmt = (v, m) => (m === "w" ? v.toFixed(1) : `${Math.round(v)}%`);

function chart(host, items, measure, field) {
	const max = Math.max(...items.flatMap((d) => [d.a.v, d.b.v]));
	const focused = document.activeElement?.dataset?.key;
	host.replaceChildren(
		...items.map((d) => {
			const b = el("button", "cu-row");
			b.type = "button";
			b.dataset.key = `${field}${d.key}`;
			b.setAttribute("aria-pressed", String(form.elements[field].value === String(d.key)));
			const line = (s, x) => `${PAPERS[s].name}: ${fmt(x.v, measure)}${measure === "w" ? " per 1,000 words" : ""} (${x.n} of ${x.total} comments)`;
			const tip = `${line("A", d.a)}\n${line("B", d.b)}`;
			b.setAttribute("aria-label", `${d.label}. ${tip.replace("\n", ". ")}. Show these comments.`);
			b.append(el("span", "", d.label));
			const bars = el("span", "cu-bars");
			for (const [k, x] of [["a", d.a], ["b", d.b]]) {
				const row = el("span", `cu-bar ${k}`);
				const i = el("i");
				i.style.width = `${(x.v / max) * 86}%`;
				row.append(i, el("span", "", fmt(x.v, measure)));
				bars.append(row);
			}
			b.append(bars);
			b.addEventListener("click", () => {
				const on = form.elements[field].value === String(d.key);
				form.elements[field].value = on ? "" : String(d.key);
				state.shown = 15;
				hideTip();
				render();
				if (!on) $("#read").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
			});
			b.addEventListener("pointermove", (e) => e.pointerType === "mouse" && showTip(tip, e.clientX, e.clientY));
			b.addEventListener("pointerleave", hideTip);
			return b;
		}),
	);
	if (focused) [...host.children].find((c) => c.dataset.key === focused)?.focus({ preventScroll: true });
}
const tipEl = $("#cu-tip");
function showTip(text, x, y) {
	tipEl.textContent = text;
	tipEl.hidden = false;
	const r = tipEl.getBoundingClientRect();
	tipEl.style.left = `${Math.min(x + 14, innerWidth - r.width - 8)}px`;
	tipEl.style.top = `${y + 18 + r.height > innerHeight ? y - r.height - 12 : y + 18}px`;
}
function hideTip() { tipEl.hidden = true; }

function renderCharts() {
	const items = themes.map((_, i) => ({
		key: i, label: name(i),
		a: rate("A", (r) => r.h.includes(i), state.measure),
		b: rate("B", (r) => r.h.includes(i), state.measure),
	}));
	chart($("#cu-themes"), state.allThemes ? items : items.slice(0, 10), state.measure, "th");
	const imp = items[0];
	$("#cu-note").textContent = state.measure === "pct"
		? "The NYT's comments are about twice as long, so they have more chances to hit a theme. Switch to “Per 1,000 words” to adjust for that."
		: `Adjusted for length, the NYT's lead on impeachment nearly disappears (${fmt(imp.b.v, "w")} against ${fmt(imp.a.v, "w")}). Its lead on the law and Rubio holds, and so does the WSJ's on mental fitness.`;
	const t = el("table");
	const unit = state.measure === "w" ? "per 1,000 words" : "% of comments";
	const row = (cells, tag) => {
		const tr = el("tr");
		cells.forEach((c, i) => tr.append(el(i === 0 || tag === "th" ? "th" : "td", "", c)));
		return tr;
	};
	const head = el("thead"), body = el("tbody");
	head.append(row(["Theme", `WSJ, ${unit}`, `NYT, ${unit}`, "WSJ, count", "NYT, count"], "th"));
	for (const d of items) body.append(row([d.label, fmt(d.a.v, state.measure), fmt(d.b.v, state.measure), String(d.a.n), String(d.b.n)]));
	t.append(head, body);
	$("#cu-table").replaceChildren(t);
	const tones = Object.entries(TONES).map(([k, label]) => ({
		key: k, label, a: rate("A", (r) => r.o === k, "pct"), b: rate("B", (r) => r.o === k, "pct"),
	})).sort((x, y) => y.a.n + y.b.n - x.a.n - x.b.n);
	chart($("#cu-tones"), tones, "pct", "to");
}

/* ---- comments ---- */
function body(r) {
	return r.x ? el("p", "held", "Not shown. See Privacy, below.") : el("p", "", r.t);
}
function item(r, inThread) {
	const li = el("li", "cu-item");
	if (r.p && !inThread) {
		const p = byId.get(r.p);
		const s = p.x ? "a comment that isn't shown" : `“${p.t.length > 110 ? `${p.t.slice(0, 110).replace(/\s+\S*$/, "")}…` : p.t}”`;
		li.append(el("div", "cu-ctx", `Reply to ${s}`));
	}
	li.append(body(r));
	const meta = el("div", "cu-meta");
	const icon = el("img", "cu-ico");
	icon.src = PAPERS[src(r)].icon;
	icon.alt = "";
	icon.width = icon.height = 20;
	meta.append(icon, `${PAPERS[src(r)].name}, ${r.k} ${r.k === 1 ? "like" : "likes"}, ${TONES[r.o].toLowerCase()}`);
	li.append(meta);
	const ks = kids.get(r.i);
	if (ks) {
		const ul = el("ul", "cu-kids");
		ul.append(...ks.map((k) => item(k, true)));
		if (inThread) li.append(ul);
		else {
			const b = el("button", "cu-link");
			const word = ks.length === 1 ? "reply" : "replies";
			const set = (open) => { ul.hidden = !open; b.setAttribute("aria-expanded", String(open)); b.textContent = open ? `Hide ${word}` : `Show ${ks.length} ${word}`; };
			b.type = "button";
			set(false);
			b.addEventListener("click", () => set(ul.hidden));
			li.append(b, ul);
		}
	}
	return li;
}
function renderList() {
	const f = Object.fromEntries(new FormData(form));
	const q = f.q.trim().toLowerCase();
	const filtered = Boolean(q || f.src || f.th || f.to || f.st);
	let list = rows.filter((r) =>
		(!f.src || src(r) === f.src) && (!f.th || r.h.includes(Number(f.th))) && (!f.to || r.o === f.to) &&
		(!f.st || r.s === f.st) && (!q || r.t.toLowerCase().replace(/’/g, "'").includes(q.replace(/’/g, "'"))));
	const total = list.length;
	// Unfiltered, replies stay folded under their parent. Filtered, each match stands alone.
	if (!filtered) list = list.filter((r) => !r.p);
	if (f.so === "likes") list = [...list].sort((x, y) => y.k - x.k);
	$("#cu-count").textContent = filtered ? `${total} ${total === 1 ? "comment matches" : "comments match"}` : `${total} comments, ${total - list.length} of them folded as replies`;
	$("#cu-clear").hidden = !filtered;
	$("#cu-list").replaceChildren(...list.slice(0, state.shown).map((r) => item(r, false)));
	if (!total) $("#cu-list").append(el("li", "cu-item cu-ctx", "Nothing matches. Try fewer filters. Search covers only the text shown here, and long comments are shortened."));
	$("#cu-more").hidden = list.length <= state.shown;
}
function render() { renderCharts(); renderList(); }

/* ---- wiring ---- */
themes.forEach((_, i) => form.elements.th.append(new Option(name(i), i)));
Object.entries(TONES).forEach(([k, v]) => form.elements.to.append(new Option(v, k)));
Object.entries(STANCES).forEach(([k, v]) => form.elements.st.append(new Option(v, k)));
document.querySelectorAll('input[name="m"]').forEach((i) => i.addEventListener("change", () => { state.measure = i.value; renderCharts(); }));
document.querySelectorAll('input[name="l"]').forEach((i) => i.addEventListener("change", () => { state.level = i.value; renderCharts(); }));
form.addEventListener("submit", (e) => e.preventDefault());
form.addEventListener("input", () => { state.shown = 15; render(); });
$("#cu-clear").addEventListener("click", () => { form.reset(); state.shown = 15; render(); form.elements.q.focus(); });
$("#cu-more").addEventListener("click", () => { state.shown += 25; renderList(); });
$("#cu-more-themes").addEventListener("click", (e) => {
	state.allThemes = !state.allThemes;
	e.target.setAttribute("aria-expanded", String(state.allThemes));
	e.target.textContent = state.allThemes ? "Show the top 10 themes" : "Show all 19 themes";
	renderCharts();
});
render();
