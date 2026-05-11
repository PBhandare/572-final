// Interactive Raster Contaminant Simulator

//  Constants 
const GRID = 50;
const CELL = 10;
const SIZE = GRID * CELL;
const LAND_TOP_ROWS = 5;
const LAND_BOT_ROWS = 5;
const WATER_R0 = LAND_TOP_ROWS;
const WATER_R1 = GRID - LAND_BOT_ROWS;

const BASE_DT = 0.1;
const TICK_MS = 100;

const DIFF_RATE = 0.6;

const FISH_SIZE = 5;
const HOUSING_SIZE = 2;

const UPTAKE_RATE = 0.05;
const EXCRETION_RATE = 0.025;
const TROPHIC_TRANSFER = 0.6;
const REPRO_AGE = 12;
const REPRO_FACTOR = 1.05;
const CONSUME_PROB = 0.45;
const CONSUME_FRACTION = 0.08;
const CONSUME_GAIN = 0.25;

const HUMAN_UPTAKE = 0.015;
const HUMAN_EXCRETION = 0.006;
const HUMAN_FISH_CONS_DEFAULT = 1;
const HUMAN_FISH_CATCH_RATE = 0.001; // fraction of fish removed per (person × consumption × dt)

const SIR_A = 4;
const SIR_B = 18;
const SIR_K_LH = 0.25;
const SIR_K_HE = 0.10;
const SIR_K_HL = 0.20;

const HISTORY_MAX = 240;

const SPECIES = [
  { name: 'Plankton', color: '#ffee55' },
  { name: 'Sardine',  color: '#ffaa33' },
  { name: 'Tuna',     color: '#ff3333' },
];

//  State -
let state = null;
let playing = false;
let timer = null;
let selection = null;
let speedMult = 1;

//  DOM handles
const rasterCanvas = document.getElementById('raster');
const rctx = rasterCanvas.getContext('2d');
const svg = d3.select('#overlay');
const bgCatch = svg.append('rect').attr('id','bgcatch').attr('width', SIZE).attr('height', SIZE).attr('fill','transparent').attr('pointer-events','all');
const houseG = svg.append('g').attr('class','houses');
const fishG  = svg.append('g').attr('class','fish');
const selG   = svg.append('g').attr('class','sel').attr('pointer-events','none');

const tip = d3.select('#tooltip');
const selectionInfo = d3.select('#selection-info');

//  Initialization 
function readParams() {
  const get = (id) => +document.getElementById(id).value;
  return {
    plume: Math.max(0, get('param-plume')),
    pops:  [get('param-pop1'),  get('param-pop2'),  get('param-pop3')],
    ages:  [get('param-age1'),  get('param-age2'),  get('param-age3')],
    housingPop: Math.max(0, get('param-housing')),
    fishCons:   Math.max(0, get('param-fishcons')),
  };
}

function init() {
  const p = readParams();
  const grid = [];
  for (let r = 0; r < GRID; r++) {
    const row = [];
    for (let c = 0; c < GRID; c++) {
      const type = (r < WATER_R0 || r >= WATER_R1) ? 'land' : 'water';
      row.push({ type, conc: 0, history: [] });
    }
    grid.push(row);
  }
  placePlume(grid, p.plume);

  const fishStart = [
    [WATER_R0 + 2,  4 ],
    [WATER_R0 + 17, 23],
    [WATER_R0 + 10, 40],
  ];
  const fish = SPECIES.map((sp, i) => ({
    name: sp.name,
    color: sp.color,
    trophic: i + 1,
    pop: p.pops[i],
    age: p.ages[i],
    conc: 0,
    r: fishStart[i][0],
    c: fishStart[i][1],
    low: p.pops[i],
    high: 0,
    eliminated: 0,
    history: [],
  }));

  const housing = makeHousing(p.housingPop, p.fishCons);

  state = { grid, fish, housing, t: 0, params: p };
  selection = null;
  d3.select('#t').text('0.00');
  selectionInfo.html('Click any fish cluster, housing unit, or water cell to inspect.');
  clearChart('#chart-conc');
  clearChart('#chart-sir');
  drawHousesOnce();
  render();
}

function placePlume(grid, total) {
  const cx = Math.floor(GRID / 2);
  const cy = Math.floor(GRID / 2);
  const half = 4;
  const cells = [];
  let sum = 0;
  for (let r = cy - half; r < cy + half; r++) {
    for (let c = cx - half; c < cx + half; c++) {
      const dr = r - cy + 0.5, dc = c - cx + 0.5;
      const d2 = dr * dr + dc * dc;
      const v = Math.exp(-d2 / 6);
      cells.push({ r, c, v });
      sum += v;
    }
  }
  if (sum === 0) return;
  for (const { r, c, v } of cells) {
    if (r >= 0 && r < GRID && c >= 0 && c < GRID && grid[r][c].type === 'water') {
      grid[r][c].conc = (v / sum) * total;
    }
  }
}

function makeHousing(defaultPop, fishCons) {
  const houses = [];
  const rowStarts = [0, 2, WATER_R1 + 1, WATER_R1 + 3];
  for (const r of rowStarts) {
    for (let c = 0; c < GRID; c += HOUSING_SIZE) {
      houses.push({
        r, c,
        pop: defaultPop,
        fishConsumption: fishCons,
        fishConsumed: 0,
        conc: 0,
        low: defaultPop,
        high: 0,
        eliminated: 0,
        history: [],
      });
    }
  }
  return houses;
}

//  Simulation step 
function step() {
  const dt = BASE_DT * speedMult;
  diffuse(dt);
  moveFish();
  predation();
  ageAndReproduce(dt);
  bioaccumulateFish(dt);
  humanBioaccumulate(dt);
  updateSIR(dt);
  state.t += dt;
  recordAllHistories();
  render();
  d3.select('#t').text(state.t.toFixed(2));
  if (selection) {
    renderSelectionInfo();
    renderCharts();
  }
}

function diffuse(dt) {
  const g = state.grid;
  const next = new Float64Array(GRID * GRID);
  for (let r = 0; r < GRID; r++) {
    for (let c = 0; c < GRID; c++) {
      if (g[r][c].type !== 'water') { next[r * GRID + c] = g[r][c].conc; continue; }
      let sum = 0, n = 0;
      if (r > 0       && g[r - 1][c].type === 'water') { sum += g[r - 1][c].conc; n++; }
      if (r < GRID-1  && g[r + 1][c].type === 'water') { sum += g[r + 1][c].conc; n++; }
      if (c > 0       && g[r][c - 1].type === 'water') { sum += g[r][c - 1].conc; n++; }
      if (c < GRID-1  && g[r][c + 1].type === 'water') { sum += g[r][c + 1].conc; n++; }
      const avg = n > 0 ? sum / n : g[r][c].conc;
      const dv = DIFF_RATE * dt * (avg - g[r][c].conc);
      next[r * GRID + c] = Math.max(0, g[r][c].conc + dv);
    }
  }
  for (let r = 0; r < GRID; r++)
    for (let c = 0; c < GRID; c++)
      g[r][c].conc = next[r * GRID + c];
}

function moveFish() {
  const dirs = [[-1,0],[1,0],[0,-1],[0,1]];
  for (const f of state.fish) {
    if (f.pop < 0.5) continue;
    const d = dirs[(Math.random() * 4) | 0];
    const nr = f.r + d[0], nc = f.c + d[1];
    if (nr >= WATER_R0 && nr + FISH_SIZE <= WATER_R1 && nc >= 0 && nc + FISH_SIZE <= GRID) {
      f.r = nr; f.c = nc;
    }
  }
}

function overlaps(a, b) {
  return !(a.r + FISH_SIZE <= b.r || b.r + FISH_SIZE <= a.r
        || a.c + FISH_SIZE <= b.c || b.c + FISH_SIZE <= a.c);
}

function predation() {
  const pairs = [[0,1],[1,2]];
  for (const [pi, ri] of pairs) {
    const prey = state.fish[pi];
    const pred = state.fish[ri];
    if (prey.pop < 0.5 || pred.pop < 0.5) continue;
    if (overlaps(prey, pred) && Math.random() < CONSUME_PROB) {
      const consumed = Math.min(prey.pop * 0.95, prey.pop * CONSUME_FRACTION);
      const tot = prey.pop || 1;
      const fL = prey.low / tot, fH = prey.high / tot, fE = prey.eliminated / tot;
      prey.low        = Math.max(0, prey.low        - consumed * fL);
      prey.high       = Math.max(0, prey.high       - consumed * fH);
      prey.eliminated += consumed * fE; // counted as removed
      prey.pop = Math.max(0, prey.low + prey.high);

      const gain = consumed * CONSUME_GAIN;
      pred.pop  += gain;
      pred.low  += gain; // newly gained mass enters as low load
      // trophic transfer
      const predTot = Math.max(1, pred.pop);
      pred.conc = Math.max(0, pred.conc + TROPHIC_TRANSFER * prey.conc * (consumed / predTot));
    }
  }
}

function ageAndReproduce(dt) {
  for (const f of state.fish) {
    if (f.pop < 0.5) continue; // eliminated clusters cannot reproduce
    f.age += dt;
    if (f.age >= REPRO_AGE) {
      const newPop = f.pop * REPRO_FACTOR;
      const added  = newPop - f.pop;
      f.low += added; // young go into low load
      f.pop = newPop;
      f.age *= 0.4;   // mean age drops with young added
    }
  }
}

function bioaccumulateFish(dt) {
  for (const f of state.fish) {
    if (f.pop < 0.5) continue;
    let sum = 0, n = 0;
    for (let r = f.r; r < f.r + FISH_SIZE; r++) {
      for (let c = f.c; c < f.c + FISH_SIZE; c++) {
        const cell = state.grid[r] && state.grid[r][c];
        if (cell && cell.type === 'water') { sum += cell.conc; n++; }
      }
    }
    const wAvg = n > 0 ? sum / n : 0;
    const uptake    = UPTAKE_RATE   * wAvg   * dt;
    const excretion = EXCRETION_RATE * f.conc * dt;
    f.conc = Math.max(0, f.conc + uptake - excretion);
  }
}

function humanBioaccumulate(dt) {
  // only Sardine (T2) and Tuna (T3) are fishable
  const sardine = state.fish[1], tuna = state.fish[2];
  const sPop = sardine.pop >= 0.5 ? sardine.pop : 0;
  const tPop = tuna.pop    >= 0.5 ? tuna.pop    : 0;
  const eatablePop = sPop + tPop;
  const avgEatConc = eatablePop > 0
    ? (sPop * sardine.conc + tPop * tuna.conc) / eatablePop
    : 0;

  let totalDemand = 0;
  for (const h of state.housing) {
    const intake    = HUMAN_UPTAKE    * h.fishConsumption * avgEatConc * dt;
    const excretion = HUMAN_EXCRETION * h.conc * dt;
    h.conc = Math.max(0, h.conc + intake - excretion);
    const demand = h.pop * h.fishConsumption * HUMAN_FISH_CATCH_RATE * dt;
    if (eatablePop > 0) h.fishConsumed += demand;
    totalDemand += demand;
  }
  if (eatablePop > 0 && totalDemand > 0) {
    fishTaken(sardine, totalDemand * sPop / eatablePop);
    fishTaken(tuna,    totalDemand * tPop / eatablePop);
  }
}

function fishTaken(f, amount) {
  if (f.pop < 0.5 || amount <= 0) return;
  amount = Math.min(amount, f.pop);
  const active = f.low + f.high;
  if (active <= 0) return;
  const fL = f.low / active, fH = f.high / active;
  f.low  = Math.max(0, f.low  - amount * fL);
  f.high = Math.max(0, f.high - amount * fH);
  f.eliminated += amount;
  f.pop = f.low + f.high;
  if (f.pop < 0.5) { f.pop = 0; f.low = 0; f.high = 0; }
}

function updateSIR(dt) {
  for (const f of state.fish) sirTransition(f, f.conc, dt);
  for (const h of state.housing) sirTransition(h, h.conc, dt);
}

function sirTransition(e, conc, dt) {
  const drive = Math.max(0, conc - SIR_A) / Math.max(1, SIR_B - SIR_A);
  const kLH = Math.min(1, SIR_K_LH * drive * dt);
  const kHE = conc > SIR_B ? Math.min(1, SIR_K_HE * (conc - SIR_B) / SIR_B * dt) : 0;
  const kHL = conc < SIR_A ? Math.min(1, SIR_K_HL * (SIR_A - conc) / SIR_A * dt) : 0;

  const moveLH = e.low  * kLH;
  const moveHE = e.high * kHE;
  const moveHL = e.high * kHL;

  e.low         = Math.max(0, e.low        - moveLH + moveHL);
  e.high        = Math.max(0, e.high       + moveLH - moveHE - moveHL);
  e.eliminated  = Math.max(0, e.eliminated + moveHE);
}

//  History tracking (continuous, per-entity) 
function recordAllHistories() {
  for (const f of state.fish) {
    f.history.push({ t: state.t, conc: f.conc, low: f.low, high: f.high, elim: f.eliminated });
    if (f.history.length > HISTORY_MAX) f.history.shift();
  }
  for (const h of state.housing) {
    h.history.push({ t: state.t, conc: h.conc, low: h.low, high: h.high, elim: h.eliminated, fishConsumed: h.fishConsumed });
    if (h.history.length > HISTORY_MAX) h.history.shift();
  }
  for (let r = WATER_R0; r < WATER_R1; r++) {
    for (let c = 0; c < GRID; c++) {
      const cell = state.grid[r][c];
      cell.history.push({ t: state.t, conc: cell.conc });
      if (cell.history.length > HISTORY_MAX) cell.history.shift();
    }
  }
}

function getSelectionHistory() {
  if (!selection) return [];
  if (selection.type === 'fish')  return state.fish[selection.id].history;
  if (selection.type === 'house') return state.housing[selection.id].history;
  if (selection.type === 'cell') {
    const cell = state.grid[selection.r][selection.c];
    if (cell.type !== 'water') return [];
    return cell.history.map(d => ({
      t: d.t, conc: d.conc,
      low:  d.conc <  SIR_A ? 1 : 0,
      high: d.conc >= SIR_A && d.conc < SIR_B ? 1 : 0,
      elim: d.conc >= SIR_B ? 1 : 0,
    }));
  }
  return [];
}

//  Rendering 
function render() {
  renderRaster();
  renderFish();
  renderHouseColors();
  renderSelectionOutline();
}

function renderRaster() {
  // land
  rctx.fillStyle = '#3b6e22';
  rctx.fillRect(0, 0, SIZE, WATER_R0 * CELL);
  rctx.fillRect(0, WATER_R1 * CELL, SIZE, LAND_BOT_ROWS * CELL);

  // water + contaminant
  let maxC = 1;
  for (let r = WATER_R0; r < WATER_R1; r++)
    for (let c = 0; c < GRID; c++)
      if (state.grid[r][c].conc > maxC) maxC = state.grid[r][c].conc;
  const invMax = 1 / maxC;
  for (let r = WATER_R0; r < WATER_R1; r++) {
    for (let c = 0; c < GRID; c++) {
      const t = Math.min(1, state.grid[r][c].conc * invMax);
      const tt = Math.pow(t, 0.6);
      const R = (26  + (238 - 26)  * tt) | 0;
      const G = (64  + (85  - 64)  * tt) | 0;
      const B = (112 + (68  - 112) * tt) | 0;
      rctx.fillStyle = 'rgb(' + R + ',' + G + ',' + B + ')';
      rctx.fillRect(c * CELL, r * CELL, CELL, CELL);
    }
  }

  // subtle coastline
  rctx.fillStyle = 'rgba(255,255,255,0.05)';
  rctx.fillRect(0, WATER_R0 * CELL - 1, SIZE, 1);
  rctx.fillRect(0, WATER_R1 * CELL,     SIZE, 1);
}

function drawHousesOnce() {
  houseG.selectAll('*').remove();
  const sel = houseG.selectAll('rect.house').data(state.housing);
  sel.enter().append('rect').attr('class','house')
    .attr('x', d => d.c * CELL).attr('y', d => d.r * CELL)
    .attr('width',  HOUSING_SIZE * CELL)
    .attr('height', HOUSING_SIZE * CELL)
    .attr('stroke', '#2a1f10').attr('stroke-width', 0.5)
    .attr('fill', d => houseColor(d))
    .on('mouseover', (e, d) => showHouseTip(e, d))
    .on('mousemove', positionTip)
    .on('mouseout', hideTip)
    .on('click', (e, d) => { e.stopPropagation(); selectHouse(state.housing.indexOf(d)); });
}

function renderHouseColors() {
  houseG.selectAll('rect.house').attr('fill', d => houseColor(d));
}

function houseColor(h) {
  const t = Math.min(1, h.conc / 40);
  const R = (138 + (210 - 138) * t) | 0;
  const G = (110 + (50  - 110) * t) | 0;
  const B = (76  + (50  - 76)  * t) | 0;
  return 'rgb(' + R + ',' + G + ',' + B + ')';
}

function renderFish() {
  const alive = state.fish.filter(f => f.pop >= 0.5);
  const sel = fishG.selectAll('rect.fish').data(alive, d => d.name);
  sel.exit().remove();
  const enter = sel.enter().append('rect').attr('class','fish')
    .attr('width',  FISH_SIZE * CELL)
    .attr('height', FISH_SIZE * CELL)
    .attr('fill-opacity', 0.7)
    .attr('stroke', '#111').attr('stroke-width', 1.5)
    .on('mouseover', (e, d) => showFishTip(e, d))
    .on('mousemove', positionTip)
    .on('mouseout', hideTip)
    .on('click', (e, d) => { e.stopPropagation(); selectFish(state.fish.indexOf(d)); });
  enter.merge(sel)
    .attr('x', d => d.c * CELL)
    .attr('y', d => d.r * CELL)
    .attr('fill', d => d.color);
}

function renderSelectionOutline() {
  selG.selectAll('*').remove();
  if (!selection) return;
  let x, y, w, h;
  if (selection.type === 'fish') {
    const f = state.fish[selection.id];
    if (f.pop < 0.5) return; // no outline when cluster has been eliminated
    x = f.c * CELL; y = f.r * CELL; w = FISH_SIZE * CELL; h = FISH_SIZE * CELL;
  } else if (selection.type === 'house') {
    const ho = state.housing[selection.id];
    x = ho.c * CELL; y = ho.r * CELL; w = HOUSING_SIZE * CELL; h = HOUSING_SIZE * CELL;
  } else {
    x = selection.c * CELL; y = selection.r * CELL; w = CELL; h = CELL;
  }
  selG.append('rect').attr('x', x).attr('y', y).attr('width', w).attr('height', h)
    .attr('fill', 'none').attr('stroke', '#ffffff').attr('stroke-width', 2)
    .attr('stroke-dasharray', '4,2').style('filter', 'drop-shadow(0 0 3px rgba(255,255,255,0.7))');
}

//  Selection & tooltips 
function selectFish(i)  { selection = { type: 'fish',  id: i }; afterSelect(); }
function selectHouse(i) { selection = { type: 'house', id: i }; afterSelect(); }
function selectCell(r, c) {
  if (r < 0 || r >= GRID || c < 0 || c >= GRID) return;
  selection = { type: 'cell', r, c };
  afterSelect();
}

function afterSelect() {
  renderSelectionInfo();
  renderCharts();
  renderSelectionOutline();
}

function renderSelectionInfo() {
  if (!selection) return;
  if (selection.type === 'fish') {
    const f = state.fish[selection.id];
    const statusLine = f.pop < 0.5
      ? '<div style="color:#ff5544;font-weight:bold;margin:2px 0 4px">⚠ Cluster eliminated</div>'
      : '';
    selectionInfo.html(
      '<div><span class="badge" style="background:' + f.color + ';color:#222">T' + f.trophic + '</span><b>' + f.name + '</b> cluster</div>' +
      statusLine +
      '<div>Population: <b>' + f.pop.toFixed(0) + '</b></div>' +
      '<div>Avg age: <b>' + f.age.toFixed(2) + '</b></div>' +
      '<div>Contaminant: <b>' + f.conc.toFixed(3) + '</b></div>' +
      '<div>Low / High / Elim: <b>' + f.low.toFixed(0) + ' / ' + f.high.toFixed(0) + ' / ' + f.eliminated.toFixed(0) + '</b></div>' +
      '<div>Grid: r=' + f.r + ', c=' + f.c + '</div>'
    );
  } else if (selection.type === 'house') {
    const h = state.housing[selection.id];
    selectionInfo.html(
      '<div><b>Housing unit</b></div>' +
      '<div>Population: <b>' + h.pop.toFixed(0) + '</b></div>' +
      '<div>Fish consumed: <b>' + h.fishConsumed.toFixed(2) + '</b> <span style="color:#888;font-size:10px">(rate ' + h.fishConsumption + '/person)</span></div>' +
      '<div>Contaminant: <b>' + h.conc.toFixed(3) + '</b></div>' +
      '<div>Low / High / Elim: <b>' + h.low.toFixed(1) + ' / ' + h.high.toFixed(1) + ' / ' + h.eliminated.toFixed(1) + '</b></div>' +
      '<div>Grid: r=' + h.r + ', c=' + h.c + '</div>'
    );
  } else {
    const cell = state.grid[selection.r][selection.c];
    selectionInfo.html(
      '<div><b>Raster cell</b></div>' +
      '<div>Type: <b>' + cell.type + '</b></div>' +
      '<div>Grid: r=' + selection.r + ', c=' + selection.c + '</div>' +
      '<div>Contaminant: <b>' + cell.conc.toFixed(3) + '</b></div>' +
      '<div style="font-size:10px;color:#888;margin-top:4px">State partition treats this cell as a single-unit population proxy.</div>'
    );
  }
}

function showFishTip(e, d) {
  tip.style('display','block').html(
    '<b>' + d.name + '</b> (T' + d.trophic + ')<br>' +
    'Pop: ' + d.pop.toFixed(0) + '<br>' +
    'Age: ' + d.age.toFixed(2) + '<br>' +
    'Conc: ' + d.conc.toFixed(3)
  );
  positionTip(e);
}
function showHouseTip(e, d) {
  tip.style('display','block').html(
    '<b>Housing</b><br>' +
    'Pop: ' + d.pop.toFixed(0) + '<br>' +
    'Fish consumed: ' + d.fishConsumed.toFixed(2) + '<br>' +
    'Conc: ' + d.conc.toFixed(3)
  );
  positionTip(e);
}
function showCellTip(e, r, c) {
  const cell = state.grid[r][c];
  tip.style('display','block').html(
    '<b>Cell</b> r' + r + ',c' + c + '<br>' +
    cell.type + '<br>' +
    'Conc: ' + cell.conc.toFixed(3)
  );
  positionTip(e);
}
function positionTip(e) {
  tip.style('left', (e.clientX + 14) + 'px').style('top', (e.clientY + 14) + 'px');
}
function hideTip() { tip.style('display','none'); }

//  Background (cell) interaction 
bgCatch.on('mousemove', (e) => {
  const rect = rasterCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const c = Math.floor(x / CELL), r = Math.floor(y / CELL);
  if (r >= 0 && r < GRID && c >= 0 && c < GRID) showCellTip(e, r, c);
});
bgCatch.on('mouseleave', hideTip);
bgCatch.on('click', (e) => {
  const rect = rasterCanvas.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const c = Math.floor(x / CELL), r = Math.floor(y / CELL);
  selectCell(r, c);
});

//  Charts 
function clearChart(sel) { d3.select(sel).selectAll('*').remove(); }

function drawSeries(sel, hist, accessors, colors, w, h, opts) {
  const svgEl = d3.select(sel);
  svgEl.selectAll('*').remove();
  if (!hist || hist.length < 2) return;
  const m = { l: 32, r: 8, t: 6, b: 18 };
  const iw = w - m.l - m.r, ih = h - m.t - m.b;
  const xExt = d3.extent(hist, d => d.t);
  let yMax = 0;
  for (const d of hist) for (const a of accessors) yMax = Math.max(yMax, a(d));
  yMax = Math.max(yMax, 1e-3) * 1.1;
  const x = d3.scaleLinear().domain(xExt[0] === xExt[1] ? [xExt[0], xExt[0] + 1] : xExt).range([0, iw]);
  const y = d3.scaleLinear().domain([0, yMax]).range([ih, 0]);
  const g = svgEl.append('g').attr('transform', 'translate(' + m.l + ',' + m.t + ')');
  const xa = g.append('g').attr('transform', 'translate(0,' + ih + ')').call(d3.axisBottom(x).ticks(4).tickSize(-ih));
  const ya = g.append('g').call(d3.axisLeft(y).ticks(3).tickSize(-iw));
  [xa, ya].forEach(axis => {
    axis.selectAll('text').attr('fill', '#9aa').attr('font-size', 9);
    axis.selectAll('line').attr('stroke', '#2a2a35');
    axis.selectAll('path').attr('stroke', '#444');
  });
  for (let i = 0; i < accessors.length; i++) {
    const line = d3.line().x(d => x(d.t)).y(d => y(accessors[i](d))).curve(d3.curveMonotoneX);
    g.append('path').datum(hist).attr('fill','none').attr('stroke', colors[i]).attr('stroke-width', 1.7).attr('d', line);
  }
  if (opts && opts.label) {
    g.append('text').attr('x', iw - 2).attr('y', 10).attr('text-anchor','end').attr('fill','#666').attr('font-size', 9).text(opts.label);
  }
}

function renderCharts() {
  const fishBlock = document.getElementById('fish-consumed-block');
  const hist = getSelectionHistory();
  if (!hist || hist.length < 1) {
    clearChart('#chart-conc'); clearChart('#chart-sir'); clearChart('#chart-fish');
    if (fishBlock) fishBlock.style.display = 'none';
    return;
  }
  drawSeries('#chart-conc', hist, [d => d.conc], ['#e85a5a'], 360, 110, { label: 'concentration' });
  drawSeries('#chart-sir',  hist,
    [d => d.low, d => d.high, d => d.elim],
    ['#4dc88a', '#f5c33a', '#cc4444'],
    360, 150, { label: selection.type === 'cell' ? 'state (0/1)' : 'individuals' });
  if (selection.type === 'house') {
    if (fishBlock) fishBlock.style.display = '';
    drawSeries('#chart-fish', hist, [d => d.fishConsumed || 0], ['#7ab6ff'], 360, 110, { label: 'fish consumed (cumulative)' });
  } else {
    if (fishBlock) fishBlock.style.display = 'none';
    clearChart('#chart-fish');
  }
}

//  Controls 
function setRunningUI(p) {
  d3.selectAll('#left input[type=number]').property('disabled', p);
  d3.select('#play').property('disabled', p);
  d3.select('#pause').property('disabled', !p);
}

function play() {
  if (playing) return;
  playing = true;
  setRunningUI(true);
  timer = setInterval(step, TICK_MS);
}
function pause() {
  if (!playing) return;
  playing = false;
  setRunningUI(false);
  clearInterval(timer); timer = null;
}
function restart() {
  pause();
  init();
}

d3.select('#play').on('click', play);
d3.select('#pause').on('click', pause);
d3.select('#restart').on('click', restart);
d3.select('#speed').on('change', function () { speedMult = +this.value; });

//  Boot 
init();
