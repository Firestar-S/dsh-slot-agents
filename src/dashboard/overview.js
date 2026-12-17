import { h } from './react.js';
import { CALL_LANES, callLane } from './workbench-model.js';

// Shared visual vocabulary for the dashboard. Status is expressed with one
// tone per meaning (blue = running, amber = waiting for a person, red = broken,
// green = settled, violet = review/creation, gray = inactive) so a person can
// scan the page without reading every sentence.

const ICONS = {
  network: 'M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6M18 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6M9 6h6M9 18h6M6 9v6M18 9v6',
  board: 'M4 5h5v14H4zM11 5h5v9h-5zM18 5h2v6h-2z',
  doc: 'M6 3h8l4 4v14H6zM14 3v5h5',
  handoff: 'M4 8h13l-3-3M20 16H7l3 3',
  send: 'M3 11l18-8-8 18-2-8z',
  refresh: 'M20 11a8 8 0 1 0-2.4 6.4M20 4v7h-7',
  alert: 'M12 3l9 17H3zM12 9v5M12 17v.5',
  pause: 'M9 5v14M15 5v14',
  play: 'M8 5l11 7-11 7z',
  link: 'M9 15l6-6M8 17H6a4 4 0 0 1 0-8h3M16 7h2a4 4 0 0 1 0 8h-3',
  plus: 'M12 5v14M5 12h14',
  check: 'M4 12l5 5L20 6',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2',
  inbox: 'M4 5h16v9h-5l-3 4-3-4H4z',
  people: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6M2 20a6 6 0 0 1 12 0M17 11a2.5 2.5 0 1 0 0-5M14 20a5 5 0 0 1 8 0',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5',
};
export function Icon({ name, size = 14 }) {
  return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
    strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
  h('path', { d: ICONS[name] || ICONS.doc }));
}
export function StatusPill({ tone = 'gray', label, dot = true, title }) {
  return h('span', { className: `sa-pill sa-pill-${tone}`, ...(title ? { title } : {}) },
    dot ? h('i', { className: `sa-dot sa-dot-${tone}`, 'aria-hidden': 'true' }) : null,
    label == null || label === '' ? '未知' : label);
}
export function Stat({ label, value, sub, tone }) {
  return h('div', { className: 'sa-stat', 'data-tone': tone },
    h('span', { className: 'sa-stat-label' }, label),
    h('strong', { className: 'sa-stat-value' }, String(value)),
    sub ? h('span', { className: 'sa-stat-sub' }, sub) : null);
}
export function CardHead({ icon = 'doc', title, sub, right, accent }) {
  return h('div', { className: 'sa-card-head', 'data-accent': accent },
    h('span', { className: 'sa-icon' }, h(Icon, { name: icon, size: 15 })),
    h('div', { className: 'sa-card-heading' },
      h('h2', { className: 'sa-card-title' }, title),
      sub ? h('p', { className: 'sa-card-sub' }, sub) : null),
    right ? h('div', { className: 'sa-card-right' }, right) : null);
}
export function Empty({ icon = 'doc', title, children }) {
  return h('div', { className: 'sa-empty-box' },
    h(Icon, { name: icon, size: 20 }),
    title ? h('strong', null, title) : null,
    children ? h('span', null, children) : null);
}
export function shortId(value) {
  if (!value) return '—';
  const raw = String(value);
  const tail = raw.startsWith('session-') ? raw.slice(8) : raw;
  return tail.length > 8 ? `${tail.slice(0, 8)}…` : tail;
}
export function formatTokens(value) {
  if (!Number.isFinite(value)) return '—';
  if (value >= 1000000) return `${(value / 1000000).toFixed(1)}m`;
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(Math.round(value));
}
// Context usage is advisory Host telemetry: unknown stays unknown and is never
// rendered as 0%.
export function ContextMeter({ usage }) {
  const title = usage
    ? `当前会话上下文约 ${formatTokens(usage.usedTokens)} / ${formatTokens(usage.contextWindow)}`
    : '当前会话上下文占用暂不可用';
  return h('div', { className: 'sa-context', title },
    h('span', { className: 'sa-context-label' }, '上下文'),
    h('span', { className: 'sa-context-track', 'data-tone': usage && usage.percent >= 80 ? 'high' : undefined },
      usage ? h('i', { style: { width: `${usage.percent}%` } }) : null),
    h('span', { className: 'sa-context-value' }, usage ? `${usage.percent}%` : '—'));
}
export function Legend() {
  return h('div', { className: 'sa-legend', 'aria-label': '状态图例' },
    ...CALL_LANES.map(lane => h('span', { key: lane.id, className: 'sa-legend-item' },
      h('i', { className: `sa-dot sa-dot-${lane.tone}`, 'aria-hidden': 'true' }), lane.title)));
}
// Four lanes make failure visually separate from "finished": a merge of both
// used to hide broken work at the bottom of a long list.
export function CallBoard({ calls, renderCall }) {
  const groups = new Map();
  for (const call of calls) {
    const lane = callLane(call);
    groups.set(lane, [...(groups.get(lane) ?? []), call]);
  }
  return h('div', { className: 'sa-board' },
    ...CALL_LANES.map(lane => {
      const list = groups.get(lane.id) ?? [];
      return h('section', { key: lane.id, className: 'sa-lane', 'data-lane': lane.id, 'aria-label': `调用分组：${lane.title}` },
        h('div', { className: 'sa-lane-head' },
          h('i', { className: `sa-lane-dot sa-dot-${lane.tone}`, 'aria-hidden': 'true' }),
          h('span', { className: 'sa-lane-title' }, lane.title),
          h('span', { className: 'sa-lane-count' }, String(list.length))),
        h('div', { className: 'sa-lane-body' },
          list.length ? list.map(renderCall) : h('div', { className: 'sa-lane-empty' }, lane.empty)));
    }));
}

export const OVERVIEW_STYLE = [
  '.sa-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 16px}',
  '.sa-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--sa-muted);cursor:pointer;user-select:none}',
  '.sa-check input{accent-color:var(--sa-blue);width:14px;height:14px;margin:0}',
  '.sa-tag{display:inline-flex;align-items:center;gap:3px;padding:1px 6px;border-radius:5px;background:#f1f4f7;color:#5d6873;font-size:9.5px;font-weight:600;white-space:nowrap}',
  '.sa-section-gap{margin-top:14px}',
  '.sa-call .sa-btn{white-space:nowrap}',
  '.sa-hero-main{min-width:0}',
  '.sa-eyebrow{display:flex;align-items:center;gap:7px;font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#6b5bd2;margin-bottom:6px}',
  '.sa-eyebrow i{width:14px;height:1px;background:#b9aaff;display:inline-block}',
  '.sa-hero-title{font-size:23px;line-height:1.22;letter-spacing:-.01em;font-weight:700;color:#1b1a2e;margin:0}',
  '.sa-hero-sub{margin-top:6px;font-size:12px;color:var(--sa-muted);max-width:60em;line-height:1.55}',
  '.sa-hero{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"hero-main hero-stats" "hero-actions hero-stats";align-items:start;gap:12px 28px;padding:20px 22px;border-radius:16px;margin-bottom:16px;border:1px solid transparent;background:linear-gradient(180deg,#fcfbff 0%,#f8fbff 60%,#f6fdf9 100%) padding-box,linear-gradient(120deg,#ddd3ff 0%,#c4dcff 45%,#bdebd2 100%) border-box;box-shadow:0 1px 2px rgba(16,24,40,.04),0 8px 24px -16px rgba(91,63,214,.25)}',
  '.sa-hero.is-paused{box-shadow:0 0 0 1px #f0d48a,0 8px 24px -16px rgba(91,63,214,.25)}',
  '.sa-hero-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}',
  '.sa-meta-chip{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 9px;border-radius:999px;border:1px solid rgba(120,110,150,.16);background:rgba(255,255,255,.7);font-size:11px;color:var(--sa-muted);max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.sa-meta-chip.sa-mono{font-size:10.5px}',
  '.sa-hero-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;grid-area:hero-actions}',
  '.sa-hero-stats{display:grid;grid-template-columns:repeat(5,minmax(82px,1fr));grid-area:hero-stats;align-self:start;border:1px solid rgba(120,110,150,.14);background:rgba(255,255,255,.68);border-radius:12px;overflow:hidden}',
  '.sa-hero-stats .sa-stat{border-left:1px solid rgba(120,110,150,.12)}',
  '.sa-hero-stats .sa-stat:first-child{border-left:0}',
  '.sa-stat[data-tone=purple] .sa-stat-value{color:var(--sa-purple)}',
  '.sa-stat[data-tone=blue] .sa-stat-value{color:var(--sa-blue)}',
  '.sa-stat[data-tone=amber] .sa-stat-value{color:var(--sa-amber)}',
  '.sa-stat[data-tone=red] .sa-stat-value{color:var(--sa-red)}',
  '.sa-stat[data-tone=green] .sa-stat-value{color:var(--sa-green)}',
  '.sa-stat[data-tone=violet] .sa-stat-value{color:#6b4ce6}',
  '.sa-summary-line{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:10px;font-size:11.5px;color:#4b5560}',
  '.sa-summary-line b{font-weight:700}',
  '.sa-pill{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;font-weight:600;border-radius:999px;padding:2px 8px;background:#f1f4f7;color:#5d6873;white-space:nowrap;flex:none}',
  '.sa-pill-blue{background:#e7f2ff;color:#0b5bc4}',
  '.sa-pill-violet{background:#efeaff;color:#5b3fd6}',
  '.sa-pill-amber{background:#fff4db;color:#8a5a00}',
  '.sa-pill-green{background:#e9f8ee;color:#176c32}',
  '.sa-pill-red{background:#ffefef;color:#b42318}',
  '.sa-pill-gray{background:#f1f4f7;color:#5d6873}',
  '.sa-dot-blue{background:#2f7cf6}',
  '.sa-dot-violet{background:#7c5cff}',
  '.sa-dot-amber{background:#d9a11a}',
  '.sa-dot-green{background:#2da44e}',
  '.sa-dot-red{background:#cf222e}',
  '.sa-dot-gray{background:#8b949e}',
  '.sa-legend{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:10.5px;color:var(--sa-muted)}',
  '.sa-legend-item{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}',
  '.sa-icon{width:28px;height:28px;border-radius:8px;display:grid;place-items:center;flex:none;background:#f2f5f9;color:#4f5b67;border:1px solid #e7ecf1}',
  '.sa-card-head[data-accent=purple] .sa-icon{background:#f3efff;color:#6b4ce6;border-color:#e3d9ff}',
  '.sa-task-board{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}',
  '.sa-task-lane{border:1px solid var(--sa-border);border-radius:10px;background:var(--sa-surface-2);padding:9px;min-width:0;min-height:150px;display:flex;flex-direction:column}',
  '.sa-task-lane[data-lane=working]{background:#f7fbff}',
  '.sa-task-lane[data-lane=confirm]{background:#fffdf5}',
  '.sa-task-lane[data-lane=cancelled]{background:#fafafa}',
  '.sa-task-lane-head{display:flex;align-items:center;gap:6px;padding:0 2px 8px}',
  '.sa-task-lane-title{font-size:11.5px;font-weight:700;letter-spacing:.02em}',
  '.sa-task-lane-count{margin-left:auto;min-width:20px;height:18px;padding:0 6px;border-radius:999px;background:#e9edf1;color:#5d6873;font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}',
  '.sa-task-lane-body{display:flex;flex-direction:column;gap:7px;flex:1}',
  '.sa-task-card{display:block;border:1px solid #e1e6eb;background:#fff;border-radius:8px;padding:9px 10px;min-width:0;border-left:3px solid #b9c2cb}',
  '.sa-task-card[data-tone=blue]{border-left-color:#2f7cf6}',
  '.sa-task-card[data-tone=amber]{border-left-color:#d9a11a}',
  '.sa-task-card[data-tone=gray]{opacity:.86}',
  '.sa-task-card{cursor:pointer}',
  '.sa-task-card:focus-visible{outline:2px solid #2f7cf6;outline-offset:2px}',
  '.sa-task-card-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
  '.sa-task-id{margin-left:auto;font-size:9.5px;color:#8a929b}',
  '.sa-task-title{margin-top:4px;font-size:12px;font-weight:700;line-height:1.45;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
  '.sa-task-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:10px;color:#7b858f;overflow-wrap:anywhere}',
  '.sa-task-note{margin-top:4px;font-size:10px;color:#8a5a00;line-height:1.45;overflow-wrap:anywhere}',
  '.sa-task-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:6px}',
  '.sa-task-actions .sa-btn{padding:4px 7px;font-size:10.5px;border-radius:6px}',
  '.sa-board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
  '.sa-lane{border:1px solid var(--sa-border);border-radius:10px;background:var(--sa-surface-2);padding:9px;min-width:0;min-height:150px;display:flex;flex-direction:column}',
  '.sa-lane[data-lane=active]{background:#f7fbff}',
  '.sa-lane[data-lane=accept]{background:#fffdf5}',
  '.sa-lane[data-lane=error]{background:#fffafa}',
  '.sa-lane-head{display:flex;align-items:center;gap:6px;padding:0 2px 8px}',
  '.sa-lane-dot{width:7px;height:7px;border-radius:2px;flex:none}',
  '.sa-lane-title{font-size:11.5px;font-weight:700;letter-spacing:.02em}',
  '.sa-lane-count{margin-left:auto;min-width:20px;height:18px;padding:0 6px;border-radius:999px;background:#e9edf1;color:#5d6873;font-size:10px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}',
  '.sa-lane-body{display:flex;flex-direction:column;gap:7px;flex:1}',
  '.sa-lane-empty{border:1px dashed #d8dee4;border-radius:8px;display:grid;place-items:center;min-height:54px;font-size:10.5px;color:#9aa3ad;text-align:center;padding:6px}',
  '.sa-call{display:block;border:1px solid #e1e6eb;background:#fff;border-radius:8px;padding:8px 9px;min-width:0;border-left:3px solid #b9c2cb}',
  '.sa-call[data-tone=blue]{border-left-color:#2f7cf6}',
  '.sa-call[data-tone=violet]{border-left-color:#7c5cff}',
  '.sa-call[data-tone=amber]{border-left-color:#d9a11a}',
  '.sa-call[data-tone=green]{border-left-color:#2da44e}',
  '.sa-call[data-tone=red]{border-left-color:#cf222e}',
  '.sa-call-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap}',
  '.sa-call-id{margin-left:auto;font-size:9.5px;color:#8a929b}',
  '.sa-call-title{margin-top:4px;font-size:11.5px;font-weight:600;line-height:1.45;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}',
  '.sa-call-meta{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:4px;font-size:10px;color:#7b858f;overflow-wrap:anywhere}',
  '.sa-call-decisions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:6px;min-height:20px}',
  '.sa-call-hint{font-size:9.5px;color:#8a929b;line-height:1.4}',
  '.sa-call-links{display:flex;align-items:center;gap:2px;flex-wrap:wrap;margin-top:2px}',
  '.sa-call-links .sa-btn{border-color:transparent;background:transparent;color:#5d6873;padding:3px 5px;font-size:9.5px}',
  '.sa-call-links .sa-btn:hover:enabled{background:#f1f4f7}',
  '.sa-call-advanced{margin-top:4px;border-top:1px dashed #edf0f3;padding-top:3px}',
  '.sa-call-advanced>summary,.sa-instance-advanced>summary{cursor:pointer;font-size:9.5px;color:#8a929b;list-style:none}',
  '.sa-call-advanced>summary::-webkit-details-marker,.sa-instance-advanced>summary::-webkit-details-marker{display:none}',
  '.sa-call-advanced>summary::before,.sa-instance-advanced>summary::before{content:"▸ "}',
  '.sa-call-advanced[open]>summary::before,.sa-instance-advanced[open]>summary::before{content:"▾ "}',
  '.sa-call-note,.sa-instance-note{margin:3px 0;font-size:9.5px;color:#8a929b;line-height:1.45}',
  '.sa-instance-advanced{margin-top:2px}',
  '.sa-call-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:6px}',
  '.sa-call-actions .sa-btn{padding:4px 6px;font-size:10px;border-radius:6px}',
  '.sa-call-note{margin-top:4px;font-size:10px;color:#8a929b}',
  '.sa-instance{border:1px solid #e1e6eb;border-left:3px solid #b9c2cb;border-radius:9px;background:#fff;padding:8px 10px;margin:6px 0 8px;min-width:0}',
  '.sa-instance[data-tone=blue]{border-left-color:#2f7cf6;background:#f8fbff}',
  '.sa-instance[data-tone=green]{border-left-color:#2da44e}',
  '.sa-instance[data-tone=violet]{border-left-color:#7c5cff;background:#fbf9ff}',
  '.sa-instance[data-tone=gray]{opacity:.82}',
  '.sa-instance-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}',
  '.sa-instance-name{font-size:12.5px;font-weight:700;overflow-wrap:anywhere}',
  '.sa-instance-id{margin-left:auto;font-size:9.5px;color:#8a929b}',
  '.sa-instance-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:3px;font-size:10.5px;color:#7b858f;overflow-wrap:anywhere}',
  '.sa-instance-taskmap{border-top:1px dashed #e7ebf0;padding-top:4px;margin-top:2px}',
  '.sa-instance-group{color:#6e6a80;font-weight:600}',
  '.sa-instance-tasks{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:34em}',
  '.sa-instance-queue{color:#6b4ce6;font-weight:600}',
  '.sa-call-queue{color:#6b4ce6;font-weight:600}',
  '.sa-call[data-phase=queued]{border-left-color:#8b6cf0;background:#fbf9ff}',
  '.sa-instance-actions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:6px}',
  '.sa-instance-actions .sa-btn{padding:4px 6px;font-size:10px;border-radius:6px}',
  '.sa-member[data-tone=violet]{border-left-color:#8b6cf0}',
  '.sa-member[data-tone=blue]{border-left-color:#4f7cff}',
  '.sa-member[data-tone=amber]{border-left-color:#d9a11a}',
  '.sa-member[data-tone=teal]{border-left-color:#12a594}',
  '.sa-member[data-tone=green]{border-left-color:#2da44e}',
  '.sa-member{border:1px solid #e1e6eb;border-left:3px solid #b9c2cb;background:#fff;border-radius:9px;padding:8px 9px 8px 11px;min-width:0;overflow:hidden}',
  '.sa-member-head{display:flex;align-items:center;gap:7px;min-width:0}',
  '.sa-member-head strong{font-size:12px;font-weight:700;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.sa-member-head .sa-pill{margin-left:auto}',
  '.sa-member-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:3px;font-size:10.5px;color:#7b858f;min-width:0}',
  '.sa-member button{margin-top:6px}',
  '.sa-context{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:10px;color:#7b858f}',
  '.sa-context-label{flex:none}',
  '.sa-context-track{flex:1;height:3px;background:#ecebf2;border-radius:99px;overflow:hidden;min-width:36px}',
  '.sa-context-track i{display:block;height:100%;background:#7c6cf0;border-radius:inherit}',
  '.sa-context-track[data-tone="high"] i{background:#d39b31}',
  '.sa-context-value{flex:none;font-variant-numeric:tabular-nums;color:#5f5a70}',
  '.sa-fold{border:1px solid var(--sa-border);border-radius:12px;background:var(--sa-surface);padding:0 14px;margin-top:16px}',
  '.sa-fold>summary{cursor:pointer;padding:12px 2px;font-size:12.5px;font-weight:700;color:#4b5560;list-style:none;display:flex;align-items:center;gap:8px}',
  '.sa-fold>summary::-webkit-details-marker{display:none}',
  '.sa-fold>summary::before{content:"";width:0;height:0;border-left:5px solid #7b858f;border-top:4px solid transparent;border-bottom:4px solid transparent;transition:transform .12s;flex:none}',
  '.sa-fold[open]>summary::before{transform:rotate(90deg)}',
  '.sa-fold-body{display:flex;flex-direction:column;gap:14px;padding:0 0 14px}',
  '.sa-fold-body>.sa-card{border:0;box-shadow:none;padding:0 0 4px;border-radius:0;border-bottom:1px dashed var(--sa-border)}',
  '.sa-fold-body>.sa-card:last-child{border-bottom:0}',
  '.sa-empty-box{padding:18px 14px;text-align:center;color:#7b858f;font-size:11.5px;line-height:1.6;border:1px dashed #d8dee4;border-radius:9px;background:#fbfcfe;display:flex;flex-direction:column;align-items:center;gap:4px}',
  '.sa-empty-box svg{color:#a8b0b8}',
  '.sa-empty-box strong{font-size:12px;color:#4b5560}',
  '.sa-alert-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px}',
  '.sa-attention{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 14px;padding:9px 12px;border:1px solid #f0d48a;border-radius:10px;background:#fffdf5;font-size:11.5px;color:#6b4a00}',
  '.sa-attention b{font-weight:700}',
  '.sa-raw-fold{border:1px solid var(--sa-border);border-radius:12px;background:var(--sa-surface);padding:0 14px;margin-top:16px}',
  '.sa-raw-fold>summary{cursor:pointer;padding:11px 2px;font-size:12px;font-weight:600;color:#56606a;list-style:none}',
  '.sa-raw-fold>summary::-webkit-details-marker{display:none}',
  '@media(max-width:1100px){.sa-hero{grid-template-columns:minmax(0,1fr);grid-template-areas:"hero-main" "hero-stats" "hero-actions"}.sa-hero-stats{grid-template-columns:repeat(5,minmax(0,1fr))}.sa-board{grid-template-columns:repeat(2,minmax(0,1fr))}}',
  '@media(max-width:760px){.sa-hero-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.sa-stat:nth-child(odd){border-left:0}.sa-board,.sa-task-board{grid-template-columns:1fr}}',
].join('');
