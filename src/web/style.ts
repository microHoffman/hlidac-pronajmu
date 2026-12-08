/** Dashboard stylesheet: one light/dark theme built on a few CSS variables. */
export const CSS = `
:root{
  --bg:#f6f6f3;--surface:#fff;--sunken:#f1f1ed;--fg:#1c1c1a;--mut:#6b6b66;--faint:#9a9a93;--bd:#e6e5e0;--bd2:#d9d8d2;
  --ac:#2f5d50;--ac-fg:#fff;--ac-soft:#e4eeea;--link:#2f5d50;
  --ok:#2f7a4a;--ok-bg:#e3f2e8;--warn:#8a6100;--warn-bg:#fbf0d4;--bad:#b4362e;--bad-bg:#fbe5e2;--neu:#6b6b66;--neu-bg:#efefea;
  --r:12px;--r-s:8px;--sh:0 1px 2px rgba(20,20,10,.04),0 1px 1px rgba(20,20,10,.03);
  color-scheme:light;
}
@media (prefers-color-scheme:dark){:root{
  --bg:#141413;--surface:#1c1c1a;--sunken:#232321;--fg:#ecebe6;--mut:#a3a29b;--faint:#74736d;--bd:#2c2c29;--bd2:#3a3a36;
  --ac:#7fb8a4;--ac-fg:#10201b;--ac-soft:#1f2e29;--link:#8fc6b2;
  --ok:#7cc795;--ok-bg:#1c2e22;--warn:#e2b54f;--warn-bg:#33291a;--bad:#f08a80;--bad-bg:#3a1f1c;--neu:#a3a29b;--neu-bg:#2a2a27;
  --sh:none;color-scheme:dark;
}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
h1,h2,h3,h4{margin:0;font-weight:600;letter-spacing:-.01em}
h1{font-size:24px;line-height:1.25}h2{font-size:15px}h3{font-size:13px;color:var(--mut);font-weight:600}
.num,td.n,.price,.stat b{font-variant-numeric:tabular-nums}
.mut{color:var(--mut)}.faint{color:var(--faint)}.sep{color:var(--faint);margin:0 6px}

/* top bar */
.top{position:sticky;top:0;z-index:1000;background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:saturate(1.4) blur(10px);-webkit-backdrop-filter:saturate(1.4) blur(10px);border-bottom:1px solid var(--bd)}
.top .in{max-width:1160px;margin:0 auto;padding:0 20px;height:56px;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:24px}
.brand{justify-self:start}
.brand{display:flex;align-items:center;gap:10px;color:var(--fg);white-space:nowrap}.brand:hover{text-decoration:none}
.brand svg{width:32px;height:32px;flex:none;border-radius:9px;box-shadow:0 1px 2px rgba(20,40,30,.18)}
.brand .name{display:flex;flex-direction:column;line-height:1.15}
.brand b{font-weight:680;font-size:15px;letter-spacing:-.015em}
.brand small{font-size:11.5px;color:var(--mut);font-weight:500}
.top nav{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none}.top nav::-webkit-scrollbar{display:none}
.top nav a{display:inline-flex;align-items:center;gap:7px;color:var(--mut);padding:7px 12px;border-radius:999px;white-space:nowrap;font-weight:550;transition:background .15s,color .15s}
.top nav a svg{width:16px;height:16px;flex:none;opacity:.85}
.top nav a:hover{color:var(--fg);background:var(--sunken);text-decoration:none}
.top nav a.on{color:var(--ac);background:var(--ac-soft)}.top nav a.on svg{opacity:1}
body{min-height:100vh;display:flex;flex-direction:column}
main{max-width:1160px;width:100%;margin:0 auto;padding:28px 20px 64px;flex:1}
/* footer: the bot's own pages */
.foot{border-top:1px solid var(--bd);font-size:13px}
.foot .in{max-width:1160px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.foot nav{display:flex;gap:4px}
.foot nav a{display:inline-flex;align-items:center;gap:6px;color:var(--mut);padding:5px 10px;border-radius:999px;font-weight:500}
.foot nav a svg{width:14px;height:14px;opacity:.85}
.foot nav a:hover{color:var(--fg);background:var(--sunken);text-decoration:none}
.foot nav a.on{color:var(--ac);background:var(--ac-soft)}
.ph{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:20px}
.ph p{margin:4px 0 0;color:var(--mut)}

/* surfaces */
.card{background:var(--surface);border:1px solid var(--bd);border-radius:var(--r);padding:18px 20px;box-shadow:var(--sh)}
.card+.card,.stack>*+*{margin-top:16px}
.card>h2,.card>h3{margin-bottom:12px}
.section-t{display:flex;align-items:baseline;justify-content:space-between;margin:32px 0 12px}

/* chips, pills, buttons */
.chip{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:12px;font-weight:550;line-height:20px;white-space:nowrap;background:var(--neu-bg);color:var(--neu)}
.chip::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.85}
.chip.plain::before{display:none}
.ok{--c:var(--ok);--cb:var(--ok-bg)}.warn{--c:var(--warn);--cb:var(--warn-bg)}.bad{--c:var(--bad);--cb:var(--bad-bg)}.neu{--c:var(--neu);--cb:var(--neu-bg)}
.chip.ok,.chip.warn,.chip.bad{background:var(--cb);color:var(--c)}
.score{display:inline-grid;place-items:center;min-width:34px;height:26px;padding:0 8px;border-radius:8px;font-weight:650;font-size:13px;background:var(--cb,var(--neu-bg));color:var(--c,var(--neu));font-variant-numeric:tabular-nums}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;padding:8px 14px;border-radius:var(--r-s);border:1px solid var(--bd2);background:var(--surface);color:var(--fg);font:inherit;font-weight:550;cursor:pointer;white-space:nowrap;text-decoration:none}
.btn:hover{background:var(--sunken);text-decoration:none}
.btn.pri{background:var(--ac);border-color:var(--ac);color:var(--ac-fg)}.btn.pri:hover{filter:brightness(1.08)}
.btn svg{width:15px;height:15px}
.btns{display:flex;gap:8px;flex-wrap:wrap}
.ico{width:14px;height:14px;vertical-align:-2px}

/* filters */
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:16px}
.seg{display:flex;gap:2px;padding:3px;background:var(--sunken);border:1px solid var(--bd);border-radius:10px;overflow-x:auto;max-width:100%;scrollbar-width:none}
.seg::-webkit-scrollbar{display:none}
.seg label{cursor:pointer}.seg input{position:absolute;opacity:0;pointer-events:none}
.seg span{display:block;padding:5px 11px;border-radius:7px;color:var(--mut);font-weight:550;white-space:nowrap}
.seg span em{font-style:normal;color:var(--faint);font-weight:500;margin-left:5px;font-variant-numeric:tabular-nums}
.seg input:checked+span{background:var(--surface);color:var(--fg);box-shadow:0 1px 2px rgba(0,0,0,.08)}
.seg input:focus-visible+span{outline:2px solid var(--ac)}
.field{position:relative;display:flex;align-items:center}
.field svg{position:absolute;left:10px;width:15px;height:15px;color:var(--faint);pointer-events:none}
input[type=text],input[type=search],input[type=datetime-local],input:not([type]),select{font:inherit;color:var(--fg);background:var(--surface);border:1px solid var(--bd2);border-radius:var(--r-s);padding:7px 10px;height:36px}
input:focus,select:focus{outline:2px solid color-mix(in srgb,var(--ac) 45%,transparent);outline-offset:0;border-color:var(--ac)}
.field input{padding-left:32px;width:240px}
select{appearance:none;-webkit-appearance:none;padding-right:30px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 10px center;cursor:pointer}
.check{display:inline-flex;align-items:center;gap:7px;color:var(--mut);cursor:pointer;user-select:none}
.check input{width:16px;height:16px;accent-color:var(--ac);margin:0}
.grow{flex:1}.br{flex-basis:100%;height:0}
.field.grow{max-width:420px;min-width:200px}.field.grow input{width:100%}

/* listing rows */
.list{display:flex;flex-direction:column;gap:10px}
.item{position:relative;display:grid;grid-template-columns:128px 1fr auto;gap:16px;align-items:center;padding:12px 16px 12px 12px;background:var(--surface);border:1px solid var(--bd);border-radius:var(--r);box-shadow:var(--sh);transition:border-color .15s,box-shadow .15s}
.item:hover{border-color:var(--bd2);box-shadow:0 4px 14px rgba(20,20,10,.06)}
.item.gone{opacity:.62}
.thumb{width:128px;height:92px;border-radius:var(--r-s);overflow:hidden;background:var(--sunken);display:grid;place-items:center;color:var(--faint)}
.thumb img{width:100%;height:100%;object-fit:cover;display:block}.thumb svg{width:28px;height:28px}
.item .body{min-width:0}
.item .t{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.item .t a{font-weight:650;font-size:15px;color:var(--fg)}
.item .t a::after{content:"";position:absolute;inset:0;border-radius:var(--r)}
.item .t a:hover{text-decoration:none}.item:hover .t a{color:var(--link)}
.item .loc{color:var(--mut)}
.item .trip{display:inline-flex;align-items:center;gap:4px;color:var(--mut);font-size:13px;font-variant-numeric:tabular-nums}
.item .trip svg{width:14px;height:14px;opacity:.8}
.item .hl{margin:3px 0 7px;color:var(--fg);opacity:.86;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.item .meta{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;color:var(--mut);font-size:12.5px}
.item .side{display:flex;align-items:center;gap:16px;text-align:right}
.item .price{font-weight:650;font-size:16px;white-space:nowrap}
.item .sub{color:var(--mut);font-size:12.5px;white-space:nowrap}
.item .ext{position:relative;z-index:1;display:grid;place-items:center;width:32px;height:32px;border-radius:8px;color:var(--mut)}
.item .ext:hover{background:var(--sunken);color:var(--fg)}.item .ext svg{width:16px;height:16px}
.more{display:flex;justify-content:center;padding:8px}
.empty{padding:48px 20px;text-align:center;color:var(--mut);background:var(--surface);border:1px dashed var(--bd2);border-radius:var(--r)}

/* detail */
.back{display:inline-flex;align-items:center;gap:6px;color:var(--mut);margin-bottom:14px;font-weight:500}.back:hover{color:var(--fg);text-decoration:none}
.hero{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;flex-wrap:wrap;margin-bottom:18px}
.hero .sub{margin-top:6px;color:var(--mut);display:flex;flex-wrap:wrap;align-items:center;gap:4px 0}
.hero .orig-t{margin-top:2px;color:var(--faint);font-size:13px}
.photos{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x proximity;padding-bottom:4px;margin-bottom:18px;scrollbar-width:thin}
.photos img{height:220px;border-radius:var(--r-s);flex:none;scroll-snap-align:start;background:var(--sunken)}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:18px}
.stat{background:var(--surface);border:1px solid var(--bd);border-radius:var(--r);padding:12px 14px;box-shadow:var(--sh)}
.stat span{display:block;font-size:12px;color:var(--mut);margin-bottom:2px}
.stat b{font-size:19px;font-weight:650;letter-spacing:-.01em}
.stat small{display:block;color:var(--mut);font-size:12px;margin-top:1px}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:16px;align-items:start}
dl.kv{display:grid;grid-template-columns:minmax(96px,max-content) 1fr;gap:8px 16px;margin:0}
dl.kv dt{color:var(--mut)}dl.kv dd{margin:0;min-width:0;overflow-wrap:anywhere}
.kv+h3,.list-plain+h3,.tags+h3{margin-top:18px}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:14px}
.tag{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:7px;font-size:12.5px;background:var(--sunken);color:var(--mut);border:1px solid var(--bd)}
.tag.yes{background:var(--ok-bg);color:var(--ok);border-color:transparent}
.tag.no{text-decoration:line-through;text-decoration-color:color-mix(in srgb,currentColor 50%,transparent)}
.tag svg{width:12px;height:12px}
.ai-head{display:flex;align-items:center;gap:12px;margin-bottom:10px}
.ai-head .score{height:32px;min-width:42px;font-size:15px}
.quote{font-size:15px;margin:0 0 14px}
.note{display:flex;gap:10px;padding:10px 12px;border-radius:var(--r-s);margin-bottom:10px;background:var(--cb);color:var(--fg)}
.note b{color:var(--c);white-space:nowrap}
.pc{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:14px}
.pc h3{margin-bottom:6px}
ul.list-plain{margin:0;padding:0;list-style:none}ul.list-plain li{padding:3px 0 3px 16px;position:relative}
ul.list-plain li::before{content:"";position:absolute;left:2px;top:11px;width:5px;height:5px;border-radius:50%;background:var(--c,var(--faint))}
.draft{white-space:pre-wrap;background:var(--sunken);border:1px solid var(--bd);border-radius:var(--r-s);padding:12px 14px;margin:0 0 12px;font:inherit}
.desc{white-space:pre-wrap;margin:0;overflow-wrap:anywhere}
.clip{max-height:260px;overflow:hidden;-webkit-mask-image:linear-gradient(#000 70%,transparent)}
.stops{margin:0;padding:0;list-style:none}.stops li{padding:8px 0;border-top:1px solid var(--bd)}.stops li:first-child{border-top:0;padding-top:0}
.stops b{font-weight:600}.stops div{color:var(--mut);font-size:13px}
.reasons{color:var(--mut);font-size:13px}

/* tables */
.tbl{background:var(--surface);border:1px solid var(--bd);border-radius:var(--r);box-shadow:var(--sh);overflow-x:auto}
table{width:100%;border-collapse:collapse}
th,td{padding:10px 14px;text-align:left;vertical-align:middle;border-top:1px solid var(--bd)}
thead th{border-top:0;font-size:12px;font-weight:550;color:var(--mut);background:var(--sunken);white-space:nowrap}
tbody tr:hover td{background:color-mix(in srgb,var(--sunken) 55%,transparent)}
td.n,th.n{text-align:right;white-space:nowrap}
td.zero{color:var(--faint)}td.hot{color:var(--bad);font-weight:600}
td.wrap{max-width:420px}

/* eval */
.progress{height:6px;border-radius:999px;background:var(--sunken);overflow:hidden;margin-top:10px}
.progress i{display:block;height:100%;background:var(--ac);border-radius:inherit}
.vote{display:grid;grid-template-columns:repeat(3,1fr) auto;gap:8px;margin-top:12px}
.vote .btn{padding:12px 16px;font-size:15px}
.vote .btn.ok{border-color:color-mix(in srgb,var(--ok) 45%,var(--bd2));color:var(--ok)}
.vote .btn.bad{border-color:color-mix(in srgb,var(--bad) 45%,var(--bd2));color:var(--bad)}
.vote .btn.ok:hover{background:var(--ok-bg)}.vote .btn.bad:hover{background:var(--bad-bg)}
.full{width:100%}

/* map */
#map{height:calc(100vh - 200px);min-height:420px;border-radius:var(--r);border:1px solid var(--bd)}
.legend{display:flex;gap:14px;color:var(--mut);font-size:13px}.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:-1px}

@media (max-width:900px){.cols{grid-template-columns:1fr}}
@media (max-width:640px){
  main{padding:18px 12px 48px}.top .in{padding:0 12px;gap:10px}.foot .in{padding:12px}.brand .name{display:none}
  .top nav a{padding:7px 10px;gap:6px}
  h1{font-size:20px}
  .item{grid-template-columns:84px 1fr;gap:12px;padding:10px}
  .thumb{width:84px;height:68px}
  .item .side{grid-column:2;justify-content:space-between;text-align:left;gap:10px}
  .item .ext{display:none}
  .field,.field input{width:100%}
  .photos img{height:170px}
  .pc{grid-template-columns:1fr}
  .vote{grid-template-columns:1fr 1fr 1fr}.vote .skip{grid-column:1/-1}
  .hide-s{display:none}
}
`;
