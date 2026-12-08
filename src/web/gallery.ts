/**
 * Full-screen photo viewer for the dashboard: click a photo in any `.photos` strip to open it; arrows, counter
 * and thumbnails; ← → and Esc on the keyboard, swipe on the phone, tap outside the photo to close.
 */
export const GALLERY_CSS = `
.photos img{cursor:zoom-in}
#gal{position:fixed;inset:0;z-index:3000;background:rgba(0,0,0,.92);display:none;flex-direction:column;user-select:none;-webkit-user-select:none}
#gal.open{display:flex}
#gal .stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;position:relative;touch-action:pan-y}
#gal .stage img{max-width:100%;max-height:100%;object-fit:contain}
#gal button{position:absolute;border:0;background:rgba(255,255,255,.14);color:#fff;font-size:30px;line-height:1;width:52px;height:52px;border-radius:50%;cursor:pointer}
#gal button:hover{background:rgba(255,255,255,.28)}
#gal .prev{left:12px;top:50%;transform:translateY(-50%)}#gal .next{right:12px;top:50%;transform:translateY(-50%)}
#gal .close{right:12px;top:12px;font-size:26px}
#gal .count{position:absolute;left:16px;top:20px;color:#ddd;font-size:14px}
#gal .orig{position:absolute;left:16px;bottom:12px;color:#bbb;font-size:13px}
#gal .thumbs{display:flex;gap:6px;overflow-x:auto;padding:8px 12px;justify-content:safe center}
#gal .thumbs img{height:56px;width:76px;object-fit:cover;border-radius:4px;opacity:.5;cursor:pointer;flex:none;border:2px solid transparent}
#gal .thumbs img.on{opacity:1;border-color:#fff}
@media (max-width:700px){#gal button.prev,#gal button.next{display:none}#gal .thumbs img{height:44px;width:60px}}
`;

export const GALLERY_HTML = `<div id="gal" role="dialog" aria-modal="true" aria-label="Fotky">
<div class="stage"><img alt=""><span class="count"></span><a class="orig" target="_blank" rel="noopener">otevřít originál ↗</a>
<button class="prev" aria-label="Předchozí">‹</button><button class="next" aria-label="Další">›</button><button class="close" aria-label="Zavřít">×</button></div>
<div class="thumbs"></div></div>`;

export const GALLERY_JS = `(() => {
  const g = document.getElementById("gal");
  const img = g.querySelector(".stage img");
  const count = g.querySelector(".count");
  const orig = g.querySelector(".orig");
  const thumbs = g.querySelector(".thumbs");
  let list = [], i = 0, lastFocus = null;
  const show = (n) => {
    i = (n + list.length) % list.length;
    img.src = list[i];
    orig.href = list[i];
    count.textContent = (i + 1) + " / " + list.length;
    thumbs.querySelectorAll("img").forEach((t, k) => t.classList.toggle("on", k === i));
    thumbs.children[i]?.scrollIntoView({ block: "nearest", inline: "center" });
    for (const k of [i + 1, i - 1]) if (list.length > 1) new Image().src = list[(k + list.length) % list.length];
  };
  const open = (srcs, n) => {
    list = srcs;
    lastFocus = document.activeElement;
    thumbs.replaceChildren(...srcs.map((s, k) => { const t = document.createElement("img"); t.src = s; t.loading = "lazy"; t.alt = ""; t.onclick = () => show(k); return t; }));
    thumbs.style.display = srcs.length > 1 ? "" : "none";
    g.querySelectorAll(".prev,.next").forEach((b) => (b.style.visibility = srcs.length > 1 ? "" : "hidden"));
    g.classList.add("open");
    document.body.style.overflow = "hidden";
    show(n);
    g.querySelector(".close").focus();
  };
  const close = () => {
    g.classList.remove("open");
    document.body.style.overflow = "";
    img.removeAttribute("src");
    lastFocus?.focus?.();
  };
  document.addEventListener("click", (e) => {
    const t = e.target;
    if (!(t instanceof HTMLImageElement)) return;
    const strip = t.closest(".photos");
    if (!strip) return;
    e.preventDefault();
    const imgs = [...strip.querySelectorAll("img")];
    open(imgs.map((x) => x.currentSrc || x.src), imgs.indexOf(t));
  });
  g.querySelector(".prev").onclick = (e) => { e.stopPropagation(); show(i - 1); };
  g.querySelector(".next").onclick = (e) => { e.stopPropagation(); show(i + 1); };
  g.querySelector(".close").onclick = close;
  g.querySelector(".stage").addEventListener("click", (e) => { if (e.target === e.currentTarget) close(); });
  img.addEventListener("click", () => { if (list.length > 1) show(i + 1); });
  document.addEventListener("keydown", (e) => {
    if (!g.classList.contains("open")) return;
    if (e.key === "Escape") close();
    else if (e.key === "ArrowLeft") show(i - 1);
    else if (e.key === "ArrowRight") show(i + 1);
  });
  let x0 = null, y0 = 0;
  g.addEventListener("touchstart", (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  g.addEventListener("touchend", (e) => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) show(i + (dx < 0 ? 1 : -1));
    else if (dy > 90 && Math.abs(dy) > Math.abs(dx)) close();
  });
})();`;
