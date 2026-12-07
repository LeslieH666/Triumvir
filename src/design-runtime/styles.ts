/** 预览的基础样式：只使用 --ds-* 变量，组件风格由根节点上的 data-* 属性切换 */
export const BASE_CSS = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:var(--ds-color-bg,#111)}
.ds-root{min-height:100%;background:var(--ds-color-bg);color:var(--ds-color-text);font-family:var(--ds-font);font-size:var(--ds-fs);font-weight:var(--ds-w-regular);line-height:1.45;-webkit-font-smoothing:antialiased}
.ds-root h1,.ds-root h2,.ds-root h3,.ds-root p{margin:0}
.ds-h1{font-size:var(--ds-fs-h1);font-weight:var(--ds-w-bold);letter-spacing:-.01em}
.ds-text-h1{font-size:var(--ds-fs-h1);font-weight:var(--ds-w-bold)}
.ds-text-h2,.ds-section-title{font-size:var(--ds-fs-h2);font-weight:var(--ds-w-bold)}
.ds-text-h3{font-size:var(--ds-fs-h3);font-weight:var(--ds-w-bold)}
.ds-text-muted,.ds-muted{color:var(--ds-color-text-muted)}
.ds-muted{font-size:var(--ds-fs-sm)}
.ds-num{font-family:var(--ds-mono);font-variant-numeric:tabular-nums}
.ds-up{color:var(--ds-color-positive)}.ds-down{color:var(--ds-color-negative)}

/* 外壳 */
.ds-app{display:flex;min-height:100vh}
.ds-app[data-shell=topbar]{flex-direction:column}
.ds-nav{display:flex;gap:var(--ds-space);background:var(--ds-color-surface);border-color:var(--ds-color-border);border-style:solid;border-width:0;flex-shrink:0}
.ds-app[data-shell=sidebar] .ds-nav{flex-direction:column;width:208px;padding:var(--ds-pad);border-right-width:1px}
.ds-app[data-shell=rail] .ds-nav{flex-direction:column;align-items:center;width:60px;padding:var(--ds-pad) 6px;border-right-width:1px}
.ds-app[data-shell=topbar] .ds-nav{align-items:center;height:56px;padding:0 var(--ds-pad);border-bottom-width:1px}
.ds-brand{display:flex;align-items:center;gap:8px;font-weight:var(--ds-w-bold);padding:4px 6px;margin-bottom:var(--ds-space)}
.ds-app[data-shell=topbar] .ds-brand{margin:0 var(--ds-gap) 0 0}
.ds-logo{width:24px;height:24px;border-radius:var(--ds-radius-sm);background:linear-gradient(135deg,var(--ds-color-primary),var(--ds-color-accent));flex-shrink:0}
.ds-app[data-shell=rail] .ds-brand-text,.ds-app[data-shell=rail] .ds-nav-text{display:none}
.ds-nav-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:var(--ds-radius-sm);color:var(--ds-color-text-muted);cursor:pointer;white-space:nowrap}
.ds-nav-item:hover{background:var(--ds-color-surface-alt);color:var(--ds-color-text)}
.ds-nav-item.is-on{background:color-mix(in srgb,var(--ds-color-primary) 14%,transparent);color:var(--ds-color-primary);font-weight:var(--ds-w-bold)}
.ds-nav-icon{width:16px;height:16px;border-radius:4px;border:1.5px solid currentColor;flex-shrink:0;opacity:.8}
.ds-main{flex:1;min-width:0;padding:var(--ds-gap)}
.ds-content{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:var(--ds-gap);align-items:start}
.ds-content>.ds-block{grid-column:span var(--span,12)}
.ds-app[data-layout=split] .ds-content{grid-template-columns:minmax(0,2fr) minmax(260px,1fr)}
.ds-split-col{display:flex;flex-direction:column;gap:var(--ds-gap);min-width:0}

/* 区块与容器 */
.ds-block{min-width:0;position:relative}
.ds-surface{background:var(--ds-color-surface);border-radius:var(--ds-radius-md);padding:var(--ds-pad)}
[data-card=bordered] .ds-surface{border:1px solid var(--ds-color-border)}
[data-card=elevated] .ds-surface{box-shadow:var(--ds-shadow)}
[data-card=flat] .ds-surface{background:var(--ds-color-surface-alt)}
.ds-stack{display:flex;flex-direction:column;gap:var(--ds-gap)}
.ds-grid12{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:var(--ds-gap);align-items:start}
.ds-grid12>.ds-section-title{grid-column:1/-1}
.ds-grid12>.ds-block{grid-column:span var(--span,12)}
.ds-block-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:calc(var(--ds-space)*2)}
.ds-block-title{font-size:var(--ds-fs-h3);font-weight:var(--ds-w-bold)}
.ds-placeholder{padding:var(--ds-pad);border:1px dashed var(--ds-color-border);border-radius:var(--ds-radius-sm);color:var(--ds-color-text-muted);font-size:var(--ds-fs-sm);text-align:center}

/* 点选 */
[data-pickable] .ds-block:hover{outline:1.5px dashed color-mix(in srgb,var(--ds-color-primary) 70%,transparent);outline-offset:2px;cursor:crosshair}
[data-pickable] .ds-block:has(.ds-block:hover){outline:none}
.ds-block[data-picked]{outline:2px solid var(--ds-color-primary)!important;outline-offset:2px}
.ds-block[data-annotated]::after{content:'';position:absolute;top:-5px;right:-5px;width:10px;height:10px;border-radius:50%;background:var(--ds-color-warning);box-shadow:0 0 0 2px var(--ds-color-bg)}

/* header */
.ds-b-header{display:flex;align-items:center;justify-content:space-between;gap:var(--ds-gap);flex-wrap:wrap}
.ds-header-actions{display:flex;align-items:center;gap:var(--ds-space)}
.ds-search{display:inline-flex;align-items:center;min-width:180px;height:calc(var(--ds-row-h));padding:0 12px;border-radius:var(--ds-radius-sm);background:var(--ds-color-surface);border:1px solid var(--ds-color-border)}

/* 按钮 */
.ds-btn{font:inherit;font-weight:var(--ds-w-bold);height:var(--ds-row-h);padding:0 calc(var(--ds-space)*4);border-radius:var(--ds-radius-sm);border:1px solid transparent;cursor:pointer;white-space:nowrap}
[data-button=pill] .ds-btn{border-radius:999px}
.ds-btn-primary{background:var(--ds-color-primary);color:var(--ds-color-primary-text)}
.ds-btn-secondary{background:var(--ds-color-surface-alt);color:var(--ds-color-text)}
[data-button=outline] .ds-btn-primary{background:transparent;color:var(--ds-color-primary);border-color:var(--ds-color-primary)}
[data-button=outline] .ds-btn-secondary{background:transparent;border-color:var(--ds-color-border)}
[data-button=ghost] .ds-btn-primary{background:color-mix(in srgb,var(--ds-color-primary) 14%,transparent);color:var(--ds-color-primary)}
[data-button=ghost] .ds-btn-secondary{background:transparent}

/* KPI */
.ds-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:var(--ds-gap)}
.ds-kpi-value{font-size:var(--ds-fs-h2);font-weight:var(--ds-w-bold);margin:2px 0 4px}
.ds-kpi-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
.ds-delta{font-size:var(--ds-fs-sm);font-family:var(--ds-mono);font-weight:var(--ds-w-bold)}
.ds-delta.is-up{color:var(--ds-color-positive)}.ds-delta.is-down{color:var(--ds-color-negative)}

/* 图表 */
.ds-chart{display:flex;gap:8px}
.ds-chart-main{flex:1;min-width:0}
.ds-plot{position:relative}
.ds-svg{width:100%;height:100%;display:block;overflow:visible}
.ds-axis-y{display:flex;flex-direction:column;justify-content:space-between;font-size:10px;color:var(--ds-color-text-muted);font-family:var(--ds-mono);text-align:right;padding-bottom:18px;min-width:34px}
.ds-axis-y span{transform:translateY(-50%)}.ds-axis-y span:first-child{transform:none}.ds-axis-y span:last-child{transform:translateY(-100%)}
.ds-axis-x{display:flex;justify-content:space-between;font-size:10px;color:var(--ds-color-text-muted);margin-top:4px;height:14px}
.ds-grid line{stroke:var(--ds-color-border);stroke-width:1;vector-effect:non-scaling-stroke}
.ds-line{fill:none;stroke-width:2;vector-effect:non-scaling-stroke;stroke-linejoin:round;stroke-linecap:round}
.ds-area{opacity:.14}
.ds-hit{fill:transparent}
.ds-hit:hover{fill:color-mix(in srgb,var(--ds-color-text) 6%,transparent)}
.ds-bar{fill:var(--ds-color-primary)}.ds-bar.is-neg{fill:var(--ds-color-negative)}
.ds-bar:hover{opacity:.8}
.ds-candle line{stroke-width:1;vector-effect:non-scaling-stroke}
.ds-candle.is-up rect:not(.ds-hit){fill:var(--ds-color-positive)}.ds-candle.is-up line{stroke:var(--ds-color-positive)}
.ds-candle.is-down rect:not(.ds-hit){fill:var(--ds-color-negative)}.ds-candle.is-down line{stroke:var(--ds-color-negative)}
.ds-legend{display:flex;gap:12px;font-size:var(--ds-fs-sm);color:var(--ds-color-text-muted);margin-bottom:8px}
.ds-legend span,.ds-donut-legend li{display:inline-flex;align-items:center;gap:6px}
.ds-legend i,.ds-donut-legend i{width:8px;height:8px;border-radius:2px;display:inline-block}
.ds-donut{display:flex;align-items:center;gap:var(--ds-gap)}
.ds-donut-svg{width:132px;height:132px;flex-shrink:0}
.ds-seg:hover{opacity:.85}
.ds-donut-legend{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;flex:1;min-width:0}
.ds-donut-legend span{flex:1}
.ds-spark{width:80px;height:24px;flex-shrink:0}
.ds-spark-line{fill:none;stroke:currentColor;stroke-width:1.5;vector-effect:non-scaling-stroke}
.ds-spark-area{fill:currentColor;opacity:.15}
.ds-spark rect{fill:currentColor;opacity:.7}
.ds-spark.is-up{color:var(--ds-color-positive)}.ds-spark.is-down{color:var(--ds-color-negative)}.ds-spark.is-neutral{color:var(--ds-color-primary)}

/* 表格 */
.ds-table-wrap{overflow:auto}
.ds-table{width:100%;border-collapse:collapse;font-size:var(--ds-fs-sm)}
.ds-table th{text-align:left;font-weight:var(--ds-w-bold);color:var(--ds-color-text-muted);padding:0 10px;height:var(--ds-row-h);white-space:nowrap}
.ds-table td{padding:0 10px;height:var(--ds-row-h);white-space:nowrap}
.ds-table .is-num{text-align:right}
[data-table=lined] .ds-table td,[data-table=lined] .ds-table th{border-bottom:1px solid var(--ds-color-border)}
[data-table=striped] .ds-table tbody tr:nth-child(odd){background:var(--ds-color-surface-alt)}
[data-table=minimal] .ds-table thead th{border-bottom:1px solid var(--ds-color-border)}
.ds-table tbody tr:hover{background:color-mix(in srgb,var(--ds-color-primary) 7%,transparent)}

/* 自选 */
.ds-watch{list-style:none;margin:0;padding:0}
.ds-watch-row{display:grid;grid-template-columns:minmax(0,1fr) 80px auto;align-items:center;gap:12px;min-height:calc(var(--ds-row-h) + 8px);border-bottom:1px solid var(--ds-color-border)}
.ds-watch-row:last-child{border-bottom:0}
.ds-watch-name{display:flex;flex-direction:column;min-width:0}
.ds-watch-price{display:flex;flex-direction:column;align-items:flex-end}

/* 下单 */
.ds-b-order-form{display:flex;flex-direction:column;gap:calc(var(--ds-space)*3)}
.ds-seg{display:grid;grid-template-columns:1fr 1fr;background:var(--ds-color-surface-alt);border-radius:var(--ds-radius-sm);padding:3px}
.ds-seg-item{text-align:center;padding:6px;border-radius:calc(var(--ds-radius-sm) - 2px);font-weight:var(--ds-w-bold);color:var(--ds-color-text-muted)}
.ds-seg-item.is-buy.is-on{background:var(--ds-color-positive);color:#fff}
.ds-seg-item.is-sell.is-on{background:var(--ds-color-negative);color:#fff}
.ds-field{display:flex;flex-direction:column;gap:4px}
.ds-field-label{font-size:var(--ds-fs-sm);color:var(--ds-color-text-muted)}
.ds-input-wrap{display:flex;align-items:center;height:var(--ds-row-h);padding:0 10px;border-radius:var(--ds-radius-sm);border:1px solid var(--ds-color-border);background:var(--ds-color-bg)}
[data-input=filled] .ds-input-wrap{border-color:transparent;background:var(--ds-color-surface-alt)}
[data-input=underline] .ds-input-wrap{border-width:0 0 1px;border-radius:0;background:transparent;padding:0}
.ds-input{flex:1;min-width:0;border:0;background:transparent;color:inherit;font:inherit;font-family:var(--ds-mono);outline:none}
.ds-input-suffix{color:var(--ds-color-text-muted);font-size:var(--ds-fs-sm)}
.ds-order-quick{display:flex;gap:6px}
.ds-order-quick .ds-pill{flex:1;text-align:center}
.ds-order-total{display:flex;justify-content:space-between;align-items:baseline}
.ds-b-order-form .ds-btn{width:100%}
.ds-pills{display:flex;gap:6px;margin-bottom:8px}
.ds-pill{padding:3px 10px;border-radius:999px;font-size:var(--ds-fs-sm);background:var(--ds-color-surface-alt);color:var(--ds-color-text-muted)}
.ds-pill.is-on{background:color-mix(in srgb,var(--ds-color-primary) 16%,transparent);color:var(--ds-color-primary)}

/* 资讯 */
.ds-news{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.ds-news li{padding:calc(var(--ds-space)*2) 0;border-bottom:1px solid var(--ds-color-border)}
.ds-news li:last-child{border-bottom:0}
.ds-news-title{font-weight:var(--ds-w-bold);display:flex;gap:8px;align-items:baseline}
.ds-tag{font-size:10px;padding:1px 6px;border-radius:4px;background:color-mix(in srgb,var(--ds-color-accent) 16%,transparent);color:var(--ds-color-accent);flex-shrink:0;font-weight:var(--ds-w-regular)}
.ds-news-meta{margin-top:2px}

/* 标签页 */
.ds-tabs{display:flex;gap:calc(var(--ds-space)*4);border-bottom:1px solid var(--ds-color-border);margin-bottom:var(--ds-gap)}
.ds-tab{padding:8px 0;color:var(--ds-color-text-muted);border-bottom:2px solid transparent;margin-bottom:-1px}
.ds-tab.is-on{color:var(--ds-color-text);border-bottom-color:var(--ds-color-primary);font-weight:var(--ds-w-bold)}
.ds-tabs-body{display:flex;flex-direction:column;gap:var(--ds-gap)}
.ds-tabs-body>.ds-surface{padding:0;background:transparent;box-shadow:none;border:0}

/* 卡片网格 */
.ds-cards{display:grid;grid-template-columns:repeat(var(--cols,3),minmax(0,1fr));gap:var(--ds-gap)}
.ds-mini-title{font-weight:var(--ds-w-bold)}
.ds-mini-value{font-size:var(--ds-fs-h2);font-weight:var(--ds-w-bold);color:var(--ds-color-primary);margin:4px 0}
`;
