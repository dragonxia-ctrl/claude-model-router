// Render the mathematical-model figures used by the READMEs.
// Static SVG, no dependencies. Run: node docs/model/render-figures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, 'assets');
fs.mkdirSync(outDir, { recursive: true });

const C = {
  surface: '#fcfcfb',
  border: '#e6e5e0',
  grid: '#e9e8e3',
  text: '#0b0b0b',
  secondary: '#52514e',
  muted: '#8a887f',
  deepseek: '#2a78d6',
  minimax: '#1baf7a',
  kimi: '#eb6834',
  write: '#d99a00',
  output: '#8a887f',
  miss: '#2a78d6',
  hit: '#1baf7a',
};
const FONT = "'Inter','ui-sans-serif','-apple-system','Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// USD per million tokens, captured 2026-12-08. DeepSeek uses off-peak here.
const PRICE = {
  deepseek: { miss: 0.15, hit: 0.003, write: 0, output: 0.60 },
  minimax: { miss: 0.80, hit: 0.05, write: 0, output: 3.10 },
  kimi: { miss: 2.00, hit: 0.20, write: 2.00, output: 10.00 },
};
const CONTEXT = 100_000;
const OUTPUT = 2_000;
const HYSTERESIS = 0.001;

function parts(model, context = CONTEXT, read = 0, output = OUTPUT) {
  const p = PRICE[model];
  return {
    miss: ((context - read) * p.miss) / 1e6,
    hit: (read * p.hit) / 1e6,
    write: ((context - read) * p.write) / 1e6,
    output: (output * p.output) / 1e6,
  };
}
const total = p => p.miss + p.hit + p.write + p.output;
const usd = v => `$${v.toFixed(v < 0.01 ? 4 : 3)}`;
const usd4 = v => `$${v.toFixed(4)}`;

function frame(width, height, title, desc) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title><desc id="d">${esc(desc)}</desc>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8" fill="${C.surface}" stroke="${C.border}"/>
<style>
text { font-family: ${FONT}; }
.t { font-size: 15px; font-weight: 600; fill: ${C.text}; }
.s { font-size: 12px; fill: ${C.secondary}; }
.a { font-size: 11px; fill: ${C.secondary}; font-variant-numeric: tabular-nums; }
.v { font-size: 11px; font-weight: 600; fill: ${C.text}; font-variant-numeric: tabular-nums; }
.l { font-size: 12px; fill: ${C.secondary}; }
.n { font-size: 11px; fill: ${C.muted}; }
</style>`;
}

function legend(x, y, items) {
  let cursor = x;
  const out = [];
  for (const [color, label] of items) {
    out.push(`<rect x="${cursor}" y="${y - 8}" width="10" height="10" rx="2" fill="${color}"/>`);
    out.push(`<text class="l" x="${cursor + 16}" y="${y + 1}">${esc(label)}</text>`);
    cursor += 16 + label.length * 6.5 + 20;
  }
  return out.join('\n');
}

function grid(x0, x1, y0, yTop, ticks, max, format = v => String(v)) {
  const out = [];
  for (const tick of ticks) {
    const y = y0 - (tick / max) * (y0 - yTop);
    out.push(`<line x1="${x0}" y1="${y}" x2="${x1}" y2="${y}" stroke="${C.grid}" stroke-width="1"/>`);
    out.push(`<text class="a" x="${x0 - 10}" y="${y + 4}" text-anchor="end">${format(tick)}</text>`);
  }
  return out.join('\n');
}

function xTicks(x0, x1, values, max, format = v => String(v)) {
  return values.map(value => {
    const x = x0 + ((value - values[0]) / (max - values[0])) * (x1 - x0);
    return `<line x1="${x}" y1="330" x2="${x}" y2="334" stroke="${C.border}"/>`
      + `<text class="a" x="${x}" y="350" text-anchor="middle">${format(value)}</text>`;
  }).join('\n');
}

// ---------------------------------------------------------------- Figure 1
function figureComponents() {
  const W = 880, H = 330;
  const panels = [
    { model: 'deepseek', label: 'DeepSeek', color: C.deepseek, max: 0.02 },
    { model: 'minimax', label: 'MiniMax', color: C.minimax, max: 0.10 },
    { model: 'kimi', label: 'Kimi', color: C.kimi, max: 0.45 },
  ];
  const out = [frame(W, H, 'Cost components of one request',
    'Stacked cost per 100k-token context and 2k output tokens, warm cache versus cold cache, DeepSeek off-peak list prices.')];
  out.push('<text class="t" x="32" y="32">One request: where the money goes</text>');
  out.push('<text class="s" x="32" y="52">100k context · 2k output · USD · DeepSeek off-peak · list prices 2026-12-08</text>');
  out.push(legend(32, 78, [[C.miss, 'Input miss'], [C.hit, 'Cache read'], [C.write, 'Cache write'], [C.output, 'Output']]));

  panels.forEach((panel, index) => {
    const left = 62 + index * 272;
    const width = 226;
    out.push(`<text class="v" x="${left}" y="116" fill="${panel.color}">${panel.label}</text>`);
    out.push(`<text class="n" x="${left}" y="131">scale 0–${usd(panel.max)}</text>`);
    for (let row = 0; row < 2; row += 1) {
      const read = row === 0 ? CONTEXT : 0;
      const cost = parts(panel.model, CONTEXT, read, OUTPUT);
      const barY = row === 0 ? 152 : 214;
      const scale = width / panel.max;
      let x = left;
      out.push(`<text class="a" x="${left - 10}" y="${barY + 16}" text-anchor="end">${row === 0 ? 'warm' : 'cold'}</text>`);
      for (const [key, color] of [['miss', C.miss], ['hit', C.hit], ['write', C.write], ['output', C.output]]) {
        const value = cost[key];
        if (value <= 0) continue;
        const w = value * scale;
        out.push(`<rect x="${x.toFixed(2)}" y="${barY}" width="${w.toFixed(2)}" height="24" fill="${color}"/>`);
        x += w;
      }
      out.push(`<text class="v" x="${(left + width * 0.5).toFixed(2) - 18}" y="${barY - 7}" text-anchor="middle">${usd4(total(cost))}</text>`);
      out.push(`<line x1="${left}" y1="${barY + 30}" x2="${left + width}" y2="${barY + 30}" stroke="${C.border}"/>`);
    }
  });
  out.push('<text class="n" x="32" y="304">q_j = [(ctx − r)·miss_j + r·hit_j + (ctx − r)·write_j + out·output_j] / 10^6, r = observed cache-read prefix</text>');
  out.push('</svg>');
  return out.join('\n');
}

// ---------------------------------------------------------------- Figure 2
function figureBreakEven() {
  const W = 880, H = 400;
  const x0 = 84, x1 = 826, y0 = 316, yTop = 110, yMax = 0.07;
  const xOf = n => x0 + ((n - 1) / 5) * (x1 - x0);
  const yOf = v => y0 - (v / yMax) * (y0 - yTop);
  const warmD = parts('deepseek', CONTEXT, CONTEXT, OUTPUT).output + CONTEXT * PRICE.deepseek.hit / 1e6;
  const coldD = total(parts('deepseek', CONTEXT, 0, OUTPUT));
  const warmM = total(parts('minimax', CONTEXT, CONTEXT, OUTPUT));
  const series = [
    { name: 'Keep warm MiniMax', color: C.minimax, value: n => n * warmM },
    { name: 'Switch to warm DeepSeek', color: C.deepseek, value: n => n * warmD },
    { name: 'Switch to cold DeepSeek', color: C.kimi, value: n => coldD + (n - 1) * warmD },
  ];
  const out = [frame(W, H, 'Break-even in remaining requests',
    'Cumulative expected cost for keeping a warm MiniMax cache versus switching to a warm or cold DeepSeek cache.')];
  out.push('<text class="t" x="32" y="32">When does switching pay back?</text>');
  out.push('<text class="s" x="32" y="52">100k context · 2k output per request · no context growth · DeepSeek off-peak</text>');
  out.push(legend(84, 82, series.map(s => [s.color, s.name])));
  out.push(grid(x0, x1, y0, yTop, [0, 0.02, 0.04, 0.06], yMax, v => usd(v)));
  out.push(xTicks(x0, x1, [1, 2, 3, 4, 5, 6], 6));
  for (const s of series) {
    const points = [];
    for (let n = 1; n <= 6; n += 1) points.push(`${xOf(n).toFixed(1)},${yOf(s.value(n)).toFixed(1)}`);
    out.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round"/>`);
    for (let n = 1; n <= 6; n += 1) {
      out.push(`<circle cx="${xOf(n).toFixed(1)}" cy="${yOf(s.value(n)).toFixed(1)}" r="3.2" fill="${s.color}"/>`);
    }
  }
  out.push(`<line x1="${xOf(2)}" y1="${yTop}" x2="${xOf(2)}" y2="${y0}" stroke="${C.muted}" stroke-width="1" stroke-dasharray="4 4"/>`);
  out.push(`<text class="a" x="${xOf(2) + 8}" y="${yTop + 14}">break-even N = 2</text>`);
  out.push(`<text class="v" x="${xOf(4) + 10}" y="${yOf(4 * warmM) - 9}" fill="${C.minimax}">keep · ${usd4(warmM)}/request</text>`);
  out.push(`<text class="v" x="${xOf(4) + 10}" y="${yOf(coldD + 3 * warmD) - 9}" fill="${C.kimi}">cold start · ${usd4(coldD)}</text>`);
  out.push(`<text class="n" x="84" y="374">S_j(N) = q_j(r_0) + Σ_{k=1}^{N−1} q_j(r_k), r_0 = known warm prefix, r_k = full context after the first request</text>`);
  out.push('</svg>');
  return out.join('\n');
}

// ---------------------------------------------------------------- Figure 3
function figureSwitchPenalty() {
  const W = 880, H = 400;
  const x0 = 84, x1 = 826, y0 = 316, yTop = 110, yMax = 0.9;
  const xMax = 200_000;
  const xOf = v => x0 + (v / xMax) * (x1 - x0);
  const yOf = v => y0 - (v / yMax) * (y0 - yTop);
  const series = [
    { name: 'DeepSeek', color: C.deepseek, rate: PRICE.deepseek.miss + PRICE.deepseek.write },
    { name: 'MiniMax', color: C.minimax, rate: PRICE.minimax.miss + PRICE.minimax.write },
    { name: 'Kimi (5m cache)', color: C.kimi, rate: PRICE.kimi.miss + PRICE.kimi.write },
  ];
  const out = [frame(W, H, 'One-off cache rebuild penalty',
    'Cost of rebuilding a context on another provider, ctx times input-miss plus cache-write price.')];
  out.push('<text class="t" x="32" y="32">What a switch costs before the first token</text>');
  out.push('<text class="s" x="32" y="52">One-off rebuild penalty · USD · list prices 2026-12-08</text>');
  out.push(legend(84, 82, series.map(s => [s.color, s.name])));
  out.push(grid(x0, x1, y0, yTop, [0, 0.2, 0.4, 0.6, 0.8], yMax, v => usd(v)));
  out.push(xTicks(x0, x1, [0, 50_000, 100_000, 150_000, 200_000], xMax, v => `${v / 1000}k`));
  for (const s of series) {
    out.push(`<line x1="${x0}" y1="${yOf(0)}" x2="${x1}" y2="${yOf((xMax * s.rate) / 1e6)}" stroke="${s.color}" stroke-width="2.2"/>`);
  }
  out.push(`<line x1="${xOf(100_000)}" y1="${yTop}" x2="${xOf(100_000)}" y2="${y0}" stroke="${C.muted}" stroke-width="1" stroke-dasharray="4 4"/>`);
  for (const s of series) {
    const value = (100_000 * s.rate) / 1e6;
    out.push(`<circle cx="${xOf(100_000)}" cy="${yOf(value)}" r="4" fill="${s.color}" stroke="${C.surface}" stroke-width="2"/>`);
    out.push(`<text class="v" x="${xOf(100_000) + 10}" y="${yOf(value) - 6}" fill="${s.color}">${usd4(value)}</text>`);
  }
  out.push(`<text class="a" x="${xOf(100_000) + 8}" y="${yTop + 14}">at 100k context</text>`);
  out.push(`<text class="n" x="84" y="374">P_j(ctx) = ctx · (miss_j + write_j) / 10^6</text>`);
  out.push('</svg>');
  return out.join('\n');
}

// ---------------------------------------------------------------- Figure 4
function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}
const Z80 = 0.8416212;
const Z95 = 1.6448536;
const ZPOWER = 0.8416212;
const DISCORDANCE = 0.30;
const powerAt = (n, delta, z) => normalCdf(delta * Math.sqrt(n / (DISCORDANCE - delta * delta)) - z);
const required = (delta, z) => Math.ceil((DISCORDANCE - delta * delta) * ((z + ZPOWER) / delta) ** 2);

function figurePower() {
  const W = 880, H = 410;
  const panels = [
    { delta: 0.05, left: 72, right: 430 },
    { delta: 0.10, left: 500, right: 842 },
  ];
  const y0 = 324, yTop = 126, yMax = 1;
  const nMax = 800;
  const yOf = v => y0 - (v / yMax) * (y0 - yTop);
  const xOf = (n, p) => p.left + (n / nMax) * (p.right - p.left);
  const out = [frame(W, H, 'Power of the paired acceptance test',
    'One-sided paired binary test, discordance rate 0.30, target power 0.80, for true differences 0.05 and 0.10.')];
  out.push('<text class="t" x="32" y="32">How many paired tasks does the result need?</text>');
  out.push('<text class="s" x="32" y="52">One-sided paired binary test · discordance 0.30 · target power 0.80</text>');
  out.push(legend(72, 80, [[C.deepseek, 'α = 0.05 (95% one-sided)'], [C.kimi, 'α = 0.20 (80% one-sided)']]));
  for (const p of panels) {
    out.push(`<text class="v" x="${p.left}" y="112">true Δ = ${p.delta.toFixed(2)}</text>`);
    out.push(`<line x1="${p.left}" y1="${y0}" x2="${p.right}" y2="${y0}" stroke="${C.border}"/>`);
    for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
      const y = yOf(tick);
      out.push(`<line x1="${p.left}" y1="${y}" x2="${p.right}" y2="${y}" stroke="${C.grid}" stroke-width="1"/>`);
      if (p.delta === 0.05) out.push(`<text class="a" x="${p.left - 10}" y="${y + 4}" text-anchor="end">${tick.toFixed(2)}</text>`);
    }
    for (const tick of [0, 200, 400, 600, 800]) {
      const x = xOf(tick, p);
      out.push(`<line x1="${x}" y1="${y0}" x2="${x}" y2="${y0 + 4}" stroke="${C.border}"/>`);
      out.push(`<text class="a" x="${x}" y="${y0 + 20}" text-anchor="middle">${tick}</text>`);
    }
    out.push(`<line x1="${p.left}" y1="${yOf(0.8)}" x2="${p.right}" y2="${yOf(0.8)}" stroke="${C.muted}" stroke-width="1" stroke-dasharray="4 4"/>`);
    for (const [z, color, label] of [[Z95, C.deepseek, '95%'], [Z80, C.kimi, '80%']]) {
      const points = [];
      for (let n = 1; n <= nMax; n += 4) points.push(`${xOf(n, p).toFixed(1)},${yOf(powerAt(n, p.delta, z)).toFixed(1)}`);
      out.push(`<polyline points="${points.join(' ')}" fill="none" stroke="${color}" stroke-width="2.2"/>`);
      const nReq = required(p.delta, z);
      out.push(`<circle cx="${xOf(nReq, p).toFixed(1)}" cy="${yOf(0.8)}" r="4" fill="${color}" stroke="${C.surface}" stroke-width="2"/>`);
      const labelY = yOf(0.8) + (z === Z95 ? 18 : -10);
      out.push(`<text class="v" x="${xOf(nReq, p).toFixed(1) + 7}" y="${labelY}" fill="${color}">${label}: n=${nReq}</text>`);
    }
  }
  out.push('<text class="n" x="72" y="382">power(n) = Φ(Δ·√(n / (d − Δ²)) − z_{1−α}), d = 0.30; n ≈ (d − Δ²)·((z_{1−α} + z_{0.80}) / Δ)²</text>');
  out.push('</svg>');
  return out.join('\n');
}

const figures = [
  ['cost-components.svg', figureComponents()],
  ['break-even.svg', figureBreakEven()],
  ['switch-penalty.svg', figureSwitchPenalty()],
  ['power.svg', figurePower()],
];
for (const [name, svg] of figures) {
  fs.writeFileSync(path.join(outDir, name), `${svg}\n`);
  console.log(path.relative(here, path.join(outDir, name)));
}
