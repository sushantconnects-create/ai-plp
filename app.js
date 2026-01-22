let PRODUCTS = [];
let AI_MODE = false;
let LAST_AI_INTENT = null;

const els = {
  sortSelect: document.getElementById("sortSelect"),
  showSelect: document.getElementById("showSelect"),
  assistantBtn: document.getElementById("assistantBtn"),
  resetBtn: document.getElementById("resetBtn"),
  applyBtn: document.getElementById("applyBtn"),
  showJsonBtn: document.getElementById("showJsonBtn"),
  jsonOut: document.getElementById("jsonOut"),
  aiSummary: document.getElementById("aiSummary"),
  topPicks: document.getElementById("topPicks"),
  allResults: document.getElementById("allResults"),
  kpi: document.getElementById("kpi"),
  priority: document.getElementById("priority"),
  cancellable: document.getElementById("cancellable"),
  freeText: document.getElementById("freeText"),
   aiSearch: document.getElementById("aiSearch"),
  aiApply: document.getElementById("aiApply"),
  aiDebug: document.getElementById("aiDebug"),
};

function clamp01(x) { return Math.max(0, Math.min(1, x)); }

function minMaxNormalize(value, min, max, invert=false) {
  if (max === min) return 0.5;
  const n = (value - min) / (max - min);
  const v = invert ? (1 - n) : n;
  return clamp01(v);
}

function safeLogNorm(x, maxX) {
  // log-normalize [0..1] with smoothing
  const a = Math.log10(x + 1);
  const b = Math.log10(maxX + 1);
  if (b === 0) return 0;
  return clamp01(a / b);
}

/**
 * Build an "AI intent" object.
 * In a real prototype you can replace this with a call to an LLM that outputs the same JSON.
 */
function buildAiIntent() {
  const priority = els.priority.value;
  const cancellablePref = els.cancellable.value;
   // Use the new search bar as the free-text input (keeping old ID for compatibility)
  const text = (els.aiSearch?.value || els.freeText.value || "").toLowerCase();

  // Defaults
  let weights = { price: 0.30, transfer_time: 0.25, distance: 0.15, reviews: 0.30 };
  let hard_filters = {};
  let boosts = { type_MEET_GREET: 0, type_ON_AIRPORT: 0, type_PARK_RIDE: 0 };

  // Priority presets
  if (priority === "CHEAPEST") weights = { price: 0.55, transfer_time: 0.20, distance: 0.10, reviews: 0.15 };
  if (priority === "CLOSEST")  weights = { price: 0.15, transfer_time: 0.35, distance: 0.35, reviews: 0.15 };
  if (priority === "FASTEST")  weights = { price: 0.20, transfer_time: 0.55, distance: 0.10, reviews: 0.15 };
  if (priority === "MOST_TRUSTED") weights = { price: 0.15, transfer_time: 0.15, distance: 0.10, reviews: 0.60 };

  // Cancellation preference
  if (cancellablePref === "YES") hard_filters.cancellable = true;
  if (cancellablePref === "NO") hard_filters.cancellable = false;

  // Lightweight free-text mapping → small nudges
  // (This is a stand-in for an LLM. Keep it predictable for a demo.)
  if (text.includes("stress") || text.includes("hassle") || text.includes("easy") || text.includes("kids") || text.includes("luggage")) {
    // favour meet & greet and shorter transfer
    boosts.type_MEET_GREET += 0.08;
    weights.transfer_time = clamp01(weights.transfer_time + 0.10);
    weights.price = clamp01(weights.price - 0.05);
  }

  if (text.includes("early") || text.includes("5am") || text.includes("6am") || text.includes("late") || text.includes("night")) {
    // faster / closer is better at awkward times
    weights.transfer_time = clamp01(weights.transfer_time + 0.08);
    weights.distance = clamp01(weights.distance + 0.05);
    weights.price = clamp01(weights.price - 0.05);
  }

  if (text.includes("no shuttle") || text.includes("no bus") || text.includes("shuttle")) {
    boosts.type_ON_AIRPORT += 0.06;
    boosts.type_MEET_GREET += 0.06;
    boosts.type_PARK_RIDE -= 0.06;
  }

  // Normalise weights to sum to 1
  const sum = weights.price + weights.transfer_time + weights.distance + weights.reviews;
  weights = {
    price: weights.price / sum,
    transfer_time: weights.transfer_time / sum,
    distance: weights.distance / sum,
    reviews: weights.reviews / sum
  };

  const explanation = makeExplanation(priority, cancellablePref, text);

  return {
    weights,
    hard_filters,
    boosts,
    explanation,
    debug: { priority, cancellablePref, text }
  };
}

function makeExplanation(priority, cancellablePref, text) {
  const bits = [];
  if (priority === "CHEAPEST") bits.push("cheaper options");
  if (priority === "CLOSEST") bits.push("closer / lower hassle");
  if (priority === "FASTEST") bits.push("fast transfer times");
  if (priority === "MOST_TRUSTED") bits.push("strong reviews");
  if (priority === "BALANCED") bits.push("a balanced mix of price, convenience and trust");

  if (cancellablePref === "YES") bits.push("free cancellation");
  if (text.includes("kids") || text.includes("luggage") || text.includes("stress") || text.includes("easy")) bits.push("ease and low stress");

  return `Prioritised ${bits.join(", ")}.`;
}

function applyHardFilters(items, hardFilters) {
  let out = items.slice();
  if (typeof hardFilters.cancellable === "boolean") {
    out = out.filter(p => p.cancellable === hardFilters.cancellable);
  }
  return out;
}

function computeScores(items, intent) {
  // gather min/max for normalisation
  const prices = items.map(p => p.price_gbp);
  const distances = items.map(p => p.distance_km);
  const transfers = items.map(p => p.transfer_min);
  const maxReviews = Math.max(...items.map(p => p.reviews_count), 1);

  const minPrice = Math.min(...prices), maxPrice = Math.max(...prices);
  const minDist = Math.min(...distances), maxDist = Math.max(...distances);
  const minTran = Math.min(...transfers), maxTran = Math.max(...transfers);

  return items.map(p => {
    const price_score = minMaxNormalize(p.price_gbp, minPrice, maxPrice, true);        // low price = high score
    const dist_score  = minMaxNormalize(p.distance_km, minDist, maxDist, true);       // low distance = high score
    const tran_score  = minMaxNormalize(p.transfer_min, minTran, maxTran, true);      // low transfer = high score

    // rating confidence: rating (0..1) * log(review_count) normalised
    const rating01 = clamp01(p.rating / 5);
    const conf = safeLogNorm(p.reviews_count, maxReviews);
    const reviews_score = clamp01(rating01 * (0.6 + 0.4 * conf)); // confidence matters but doesn't erase rating

    let boost = 0;
    if (p.type === "MEET_GREET") boost += (intent.boosts.type_MEET_GREET || 0);
    if (p.type === "ON_AIRPORT") boost += (intent.boosts.type_ON_AIRPORT || 0);
    if (p.type === "PARK_RIDE")  boost += (intent.boosts.type_PARK_RIDE || 0);

    const w = intent.weights;
    const final_score =
      w.price * price_score +
      w.distance * dist_score +
      w.transfer_time * tran_score +
      w.reviews * reviews_score +
      boost;

    return { ...p, _scores: { price_score, dist_score, tran_score, reviews_score, boost, final_score } };
  });
}

function standardSort(items, mode) {
  const out = items.slice();
  if (mode === "PRICE_ASC") return out.sort((a,b) => a.price_gbp - b.price_gbp);
  if (mode === "TRANSFER_ASC") return out.sort((a,b) => a.transfer_min - b.transfer_min);
  if (mode === "RATING_DESC") return out.sort((a,b) => (b.rating - a.rating) || (b.reviews_count - a.reviews_count));

  // "Recommended" (standard) = blended heuristic (not AI)
  // This gives you a baseline for the demo.
  const baselineIntent = { weights: { price: 0.30, transfer_time: 0.25, distance: 0.15, reviews: 0.30 }, boosts: { type_MEET_GREET: 0, type_ON_AIRPORT: 0, type_PARK_RIDE: 0 } };
  const scored = computeScores(out, baselineIntent).sort((a,b) => b._scores.final_score - a._scores.final_score);
  return scored.map(({_scores, ...rest}) => ({...rest, _scores})); // keep scores for KPI display
}

function render(items) {
  // Decide what list we show: AI mode uses the scored order; else standard sort selection.
  const sortMode = els.sortSelect.value;
  const showMode = els.showSelect.value;

  let list;
  if (AI_MODE && LAST_AI_INTENT) {
    const filtered = applyHardFilters(PRODUCTS, LAST_AI_INTENT.hard_filters);
    const scored = computeScores(filtered, LAST_AI_INTENT).sort((a,b) => b._scores.final_score - a._scores.final_score);
    list = scored;
  } else {
    list = standardSort(PRODUCTS, sortMode);
  }

  // KPIs (simple demo metrics)
  const top = list.slice(0, 3);
  const avgPriceTop = top.reduce((s,p)=>s+p.price_gbp,0)/Math.max(top.length,1);
  const avgTransferTop = top.reduce((s,p)=>s+p.transfer_min,0)/Math.max(top.length,1);
  const avgRatingTop = top.reduce((s,p)=>s+p.rating,0)/Math.max(top.length,1);

  els.kpi.innerHTML = `
    <div class="box"><div class="small">Top 3 avg price</div><div class="n">£${avgPriceTop.toFixed(2)}</div></div>
    <div class="box"><div class="small">Top 3 avg transfer</div><div class="n">${avgTransferTop.toFixed(0)} min</div></div>
    <div class="box"><div class="small">Top 3 avg rating</div><div class="n">${avgRatingTop.toFixed(1)} ★</div></div>
  `;

  // Render top picks
  const topHtml = top.map((p, idx) => productCard(p, true, idx)).join("");
  const rest = list.slice(3);

  const allHtml = rest.map((p) => productCard(p, false, null)).join("");

  if (showMode === "TOP_ONLY") {
    els.topPicks.innerHTML = `<div class="notice" style="grid-column: 1 / -1;"><b>Top picks</b> (demo mode)</div>` + topHtml;
    els.allResults.innerHTML = "";
    return;
  }

  if (showMode === "ALL") {
    els.topPicks.innerHTML = "";
    els.allResults.innerHTML = allHtml ? `<div class="notice" style="grid-column: 1 / -1;"><b>All options</b></div>` + allHtml : "";
    return;
  }

  // TOP_AND_ALL
  els.topPicks.innerHTML = `<div class="notice" style="grid-column: 1 / -1;"><b>Top picks</b> ${AI_MODE ? "(AI recommended)" : "(standard recommended)"}</div>` + topHtml;
  els.allResults.innerHTML = allHtml ? `<div class="notice" style="grid-column: 1 / -1;"><b>All options</b></div>` + allHtml : "";
}

function productCard(p, isTop, idx) {
  const tags = [];
  if (isTop) tags.push(`<span class="tag ai">AI pick #${idx+1}</span>`);
  tags.push(`<span class="tag">${p.type.replace("_", " ")}</span>`);
  if (p.cancellable) tags.push(`<span class="tag">Free cancellation</span>`);
  if (typeof p.availability === "number" && p.availability <= 5) tags.push(`<span class="tag">Only ${p.availability} left</span>`);

  // “Why” chips (rule-based — reliable for demos)
  const why = [];
  if (p.transfer_min <= 7) why.push("Fast transfer");
  if (p.distance_km <= 1.0) why.push("Close to terminal");
  if (p.price_gbp <= 65) why.push("Good price");
  if (p.rating >= 4.6 && p.reviews_count >= 3000) why.push("Highly trusted");
  const whyText = why.length ? `• ${why.slice(0,2).join(" • ")}` : "";

  return `
    <div class="product ${isTop ? "top" : ""}">
      <div class="prod-top">
        <div>
          <div class="name">${p.name}</div>
          <div class="meta">
            <span class="tag">Transfer: <b>${p.transfer_min} min</b></span>
            <span class="tag">Distance: <b>${p.distance_km.toFixed(1)} km</b></span>
            <span class="tag">Rating: <b>${p.rating.toFixed(1)}</b> (${p.reviews_count.toLocaleString()})</span>
          </div>
          <div class="muted">${whyText}</div>
        </div>
        <div class="price">£${p.price_gbp.toFixed(2)}</div>
      </div>

      <div class="row">${tags.join("")}</div>

      <div class="cta">
        <div class="muted">${AI_MODE && p._scores ? `Score: ${p._scores.final_score.toFixed(3)}` : ""}</div>
        <button class="btn">Book</button>
      </div>
    </div>
  `;
}

async function loadData() {
  const res = await fetch("./products.json");
  PRODUCTS = await res.json();
  render(PRODUCTS);
}

function setAiSummary(text) {
  els.aiSummary.textContent = text;
}

function toggleJson(show) {
  els.jsonOut.style.display = show ? "block" : "none";
}

els.applyBtn.addEventListener("click", () => {
  LAST_AI_INTENT = buildAiIntent();
  AI_MODE = true;

  setAiSummary(`On — ${LAST_AI_INTENT.explanation}`);
  toggleJson(false);
  render(PRODUCTS);
});

els.showJsonBtn.addEventListener("click", () => {
  if (!LAST_AI_INTENT) LAST_AI_INTENT = buildAiIntent();
  els.jsonOut.textContent = JSON.stringify(LAST_AI_INTENT, null, 2);
  toggleJson(els.jsonOut.style.display === "none");
});

els.resetBtn.addEventListener("click", () => {
  AI_MODE = false;
  LAST_AI_INTENT = null;
    if (els.aiSearch) els.aiSearch.value = "";
  els.freeText.value = ""; // kept for compatibility
  els.priority.value = "BALANCED";
  els.cancellable.value = "NO_PREF";
  setAiSummary("Off (standard recommended ranking)");
  toggleJson(false);
  render(PRODUCTS);
});

els.sortSelect.addEventListener("change", () => {
  if (!AI_MODE) render(PRODUCTS);
});

els.showSelect.addEventListener("change", () => render(PRODUCTS));

els.assistantBtn.addEventListener("click", () => {
  // Simple “hint” to use assistant—no modal for speed.
  els.aiSearch.focus();
});

loadData().catch(err => {
  console.error(err);
  alert("Could not load products.json. If opening file directly fails, run a local server (instructions below).");
});
