// dsh-hand-note · browser half
//
// Static bundle form required by DSH: the web shell installs a
// `window.__ModuleLoader__` facade and every plugin ships as CJS-in-a-factory.
//
//   window.__ModuleLoader__.load({ id, factory(require) => exports })
//
// Two things the guard facade enforces (both learned the hard way):
//   1. the returned plugin MUST declare `inject` — services are unreachable otherwise
//   2. slots can be declared AFTER we apply, so registration waits for them
//
// Panel model (option A: the library takes over the centre column):
//   `main` is a keyed slot; the shell renders the entry whose key equals the
//   active panel id, and the Conversation when that id is null. So we register
//   a keyed `main` entry plus sidebar entry points, and switch with
//   `layout.selectPanel(id)` / `selectPanel(null)`.

window.__ModuleLoader__.load({
  id: 'dsh-hand-note',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useLayoutEffect, useRef } = React

    const TAG = '[kb-lite]'
    const PANEL_ID = 'hand-note'
    const API = '/_dsh/dsh-hand-note'
    /** 笔记行拖拽专用 MIME：与「把文件拖进窗口导入」互不误判。 */
    const KB_NOTE_MIME = 'application/x-kb-note'

    /* ------------------------------------------------------------------ */
    /* 本机偏好（密度 / 字号）与标签配色                              */
    /* ------------------------------------------------------------------ */

    const DENSITY_KEY = 'hand-note.density'
    const FONT_KEY = 'hand-note.font'
    const SIDEBAR_KEY = 'hand-note.sideWidth'
    const ANN_COLOR_KEY = 'hand-note.annColor'
    const ANN_COLOR_DEFAULT = '#ffb6c1'
    /** 左栏（笔记列表）宽度上下限与默认值（px）。 */
    const SIDEBAR_MIN = 180
    const SIDEBAR_MAX = 560
    const SIDEBAR_DEFAULT = 300
    const loadSidebarWidth = () => {
      const n = parseInt(loadPref(SIDEBAR_KEY, ''), 10)
      return Number.isFinite(n) ? Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, n)) : SIDEBAR_DEFAULT
    }

    const loadPref = (key, fallback) => {
      try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
    }
    const savePref = (key, value) => {
      try { localStorage.setItem(key, value) } catch { /* 隐私模式等场景忽略 */ }
    }

    /** 批注色统一存 #rrggbb；手输的 #rgb 也补齐，非法值回退默认浅粉。 */
    function normalizeAnnColor(value) {
      const raw = String(value ?? '').trim().toLowerCase()
      if (/^#[0-9a-f]{6}$/.test(raw)) return raw
      if (/^#[0-9a-f]{3}$/.test(raw)) return '#' + raw.slice(1).split('').map((c) => c + c).join('')
      return ANN_COLOR_DEFAULT
    }

    /** 把 #rrggbb 拆成 CSS 变量用的 "r,g,b"，供 rgba(var(...), alpha) 复用。 */
    function annRgb(color) {
      const hex = normalizeAnnColor(color).slice(1)
      return `${parseInt(hex.slice(0, 2), 16)},${parseInt(hex.slice(2, 4), 16)},${parseInt(hex.slice(4, 6), 16)}`
    }

    /** 同名标签永远同一色相：djb2 哈希到一组预设 hue（避开accent紫邻近区）。 */
    const TAG_HUES = [4, 26, 46, 92, 142, 172, 205, 236, 262, 292, 322]
    function tagHue(name) {
      const s = String(name ?? '')
      let hash = 5381
      for (let i = 0; i < s.length; i += 1) hash = ((hash << 5) + hash + s.charCodeAt(i)) >>> 0
      return TAG_HUES[hash % TAG_HUES.length]
    }

    /* ------------------------------------------------------------------ */
    /* styles — injected once; .kb- prefixed, host CSS variables only      */
    /* ------------------------------------------------------------------ */

    /* restyle v2 — workspace card look; tokens scoped to plugin surfaces,
       accent follows the host theme var(--accent) with a fixed fallback   */
    const CSS = `
.kb-panel,.kb-menu{
  /* accent 跟宿主主题走：--accent → --primary → 兜底紫，换主题自动融合 */
  --kb-accent:var(--accent,var(--primary,#6d5ef2));
  --kb-accent-ink:var(--accent-contrast,#fff);
  --kb-veil-1:rgba(127,127,140,.06);
  --kb-veil-2:rgba(127,127,140,.11);
  --kb-veil-3:rgba(127,127,140,.18);
  --kb-line:var(--border,rgba(127,127,140,.22));
  --kb-line-strong:var(--border,rgba(127,127,140,.34));
  --kb-danger:#e5484d;
  --kb-radius:12px;
  --kb-shadow:0 12px 32px rgba(15,18,34,.16),0 2px 8px rgba(15,18,34,.08);
  --kb-mono:ui-monospace,'Cascadia Code',SFMono-Regular,Menlo,Consolas,monospace;
}
.kb-panel{display:flex;flex-direction:column;height:100%;min-height:0;min-width:0;max-width:100%;color:var(--text,inherit);font:var(--font-ui,inherit);background:inherit}

/* ---- header ---- */
.kb-header{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px 14px 8px;flex:0 0 auto}
.kb-back{display:inline-flex;align-items:center;gap:4px;padding:5px 12px 5px 5px;border:0;border-radius:999px;background:transparent;color:var(--text,inherit);font:inherit;font-size:13px;font-weight:500;cursor:pointer;flex:0 0 auto;opacity:.85;transition:background 140ms ease,opacity 140ms ease}
.kb-back:hover{background:var(--kb-veil-2);opacity:1}
.kb-back-ico{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--kb-veil-2);font-size:14px;line-height:1}
.kb-search{position:relative;display:flex;align-items:center;flex:1 1 240px;min-width:160px;max-width:520px}
.kb-search>svg{position:absolute;left:11px;width:14px;height:14px;opacity:.5;pointer-events:none}
.kb-search-input{width:100%;padding:7px 30px 7px 32px;border-radius:999px;background:var(--kb-veil-1);color:inherit;font:inherit;font-size:13px;border:1px solid transparent;outline:none;transition:border-color 140ms ease,background 140ms ease,box-shadow 140ms ease}
.kb-search-input:focus{background:var(--surface,transparent);border-color:var(--kb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--kb-accent) 18%,transparent)}
.kb-search-clear{position:absolute;right:6px;width:20px;height:20px;display:flex;align-items:center;justify-content:center;border:0;border-radius:50%;background:transparent;color:inherit;font-size:14px;line-height:1;cursor:pointer;opacity:.55}
.kb-search-clear:hover{opacity:1;background:var(--kb-veil-2)}
.kb-actions{display:flex;gap:6px;align-items:center;margin-left:auto;flex:0 0 auto;flex-wrap:wrap;justify-content:flex-end}

/* ---- buttons ---- */
.kb-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 12px;border-radius:999px;border:1px solid var(--kb-line-strong);background:transparent;color:inherit;font:inherit;font-size:12.5px;font-weight:500;line-height:1.2;cursor:pointer;white-space:nowrap;transition:background 140ms ease,border-color 140ms ease,color 140ms ease,transform 80ms ease,box-shadow 140ms ease}
.kb-btn:hover{background:var(--kb-veil-1);border-color:var(--kb-accent)}
.kb-btn:active{transform:translateY(1px)}
.kb-btn:disabled{opacity:.45;cursor:default;transform:none}
.kb-btn.kb-primary{background:var(--kb-accent);border-color:transparent;color:var(--kb-accent-ink);box-shadow:0 2px 10px color-mix(in srgb,var(--kb-accent) 35%,transparent)}
.kb-btn.kb-primary:hover{background:color-mix(in srgb,var(--kb-accent) 86%,#fff);border-color:transparent}
.kb-btn svg{width:13px;height:13px;flex:0 0 auto}

/* ---- tag bar ---- */
.kb-tagbar{display:flex;gap:6px;align-items:center;padding:2px 14px 10px;flex:0 0 auto;overflow-x:auto;scrollbar-width:none}
.kb-tagbar::-webkit-scrollbar{display:none}
.kb-tagbar-label{font-size:10.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;opacity:.45;flex:0 0 auto;margin-right:2px}
.kb-chip{display:inline-flex;align-items:center;gap:5px;padding:3px 11px;border-radius:999px;border:1px solid var(--kb-line-strong);background:transparent;color:inherit;font:inherit;font-size:12px;line-height:1.5;cursor:pointer;white-space:nowrap;flex:0 0 auto;transition:all 140ms ease}
.kb-chip:hover{border-color:var(--kb-accent);background:var(--kb-veil-1)}
/* 同名标签永远同色：hue 由 JS 按标签名哈希注入 --tag-h，色点 + 轻着色底 */
.kb-chip:not(.kb-chip-on):not(.kb-chip-add){border-color:hsl(var(--tag-h,258) 42% 58% / .42);background:hsl(var(--tag-h,258) 62% 50% / .1)}
.kb-dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:hsl(var(--tag-h,258) 68% 55%);flex:0 0 auto}
.kb-chip-on{background:var(--kb-accent);border-color:transparent;color:var(--kb-accent-ink)}
.kb-chip-on .kb-dot{background:var(--kb-accent-ink)}
.kb-chip-on:hover{background:var(--kb-accent);opacity:.9}
.kb-chip-count{font-size:10.5px;opacity:.65;font-variant-numeric:tabular-nums}
.kb-chip-clear{border:0;background:transparent;color:var(--kb-accent);font:inherit;font-size:12px;cursor:pointer;flex:0 0 auto;padding:3px 6px;white-space:nowrap}
.kb-chip-clear:hover{text-decoration:underline}
.kb-chip-add{border-style:dashed;opacity:.75}
.kb-chip-add:hover{opacity:1;border-style:solid;background:var(--kb-veil-1)}

/* ---- body: sidebar + editor ---- */
.kb-body{display:flex;flex:1;min-height:0;padding:0 14px 10px;gap:12px}
.kb-side{display:flex;flex-direction:column;flex:0 1 auto;width:300px;min-width:180px;max-width:560px;min-height:0;border:1px solid var(--kb-line);border-radius:var(--kb-radius);background:var(--kb-veil-1);overflow:hidden}
/* ---- sidebar resizer ---- */
.kb-resizer{flex:0 0 7px;margin:0 -4px;cursor:col-resize;position:relative;z-index:5;touch-action:none}
.kb-resizer::after{content:'';position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:3px;height:34px;border-radius:99px;background:var(--kb-veil-3);opacity:0;transition:opacity 140ms ease,height 140ms ease,background 140ms ease}
.kb-resizer:hover::after{opacity:1;height:52px;background:var(--kb-accent)}
body.kb-resizing{cursor:col-resize}
body.kb-resizing *{cursor:col-resize!important;user-select:none!important}
.kb-list{flex:1;min-height:0;overflow-y:auto;padding:6px}
.kb-list::-webkit-scrollbar,.kb-md::-webkit-scrollbar,.kb-ta::-webkit-scrollbar{width:8px;height:8px}
.kb-list::-webkit-scrollbar-thumb,.kb-md::-webkit-scrollbar-thumb,.kb-ta::-webkit-scrollbar-thumb{background:var(--kb-veil-3);border-radius:99px;border:2px solid transparent;background-clip:padding-box}
.kb-list::-webkit-scrollbar-track,.kb-md::-webkit-scrollbar-track,.kb-ta::-webkit-scrollbar-track{background:transparent}

/* ---- directory tree ---- */
.kb-tree-row{display:flex;align-items:center;gap:6px;padding:6px 8px;margin:1px 0;border-radius:8px;cursor:pointer;font-size:12.5px;transition:background 140ms ease;user-select:none}
.kb-tree-row:hover{background:var(--kb-veil-2)}
.kb-tree-root{font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;opacity:.75;margin:2px 2px 6px}
.kb-tree-root:hover{background:transparent;opacity:.9}
.kb-tree-caret{width:12px;flex:0 0 auto;opacity:.45;font-size:9px;line-height:1;text-align:center}
.kb-tree-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.kb-tree-count{font-size:10.5px;line-height:1;padding:3px 8px;border-radius:999px;background:var(--kb-veil-2);opacity:.8;flex:0 0 auto;font-variant-numeric:tabular-nums}
.kb-tree-row.kb-drop-target{outline:1.5px dashed var(--kb-accent);outline-offset:-2px;background:color-mix(in srgb,var(--kb-accent) 10%,transparent)}

/* ---- note cards ---- */
.kb-item{position:relative;padding:9px 11px;margin:2px 0;cursor:pointer;border-radius:10px;border:1px solid transparent;transition:background 140ms ease,border-color 140ms ease,box-shadow 140ms ease}
.kb-item:hover{background:var(--surface,var(--kb-veil-1));border-color:var(--kb-line)}
.kb-item.kb-selected{background:var(--surface,var(--kb-veil-2));border-color:color-mix(in srgb,var(--kb-accent) 45%,transparent);box-shadow:0 1px 6px rgba(15,18,34,.06)}
.kb-item.kb-selected::before{content:'';position:absolute;left:-1px;top:9px;bottom:9px;width:3px;border-radius:99px;background:var(--kb-accent)}
.kb-item-top{display:flex;align-items:baseline;gap:8px}
.kb-item-title{flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-item.kb-selected .kb-item-title{color:var(--kb-accent)}
.kb-item-excerpt{font-size:11.5px;opacity:.6;margin-top:3px;line-height:1.5;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.kb-item-meta{display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin-top:6px}
.kb-tag{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;line-height:1;padding:3px 8px;border-radius:999px;border:1px solid hsl(var(--tag-h,258) 42% 58% / .32);background:hsl(var(--tag-h,258) 62% 50% / .1);white-space:nowrap}
.kb-tag .kb-dot{width:5px;height:5px}
.kb-item-badge{font-size:10.5px;line-height:1;padding:3px 8px;border-radius:999px;border:1px solid var(--kb-line-strong);opacity:.7;white-space:nowrap}
.kb-time{font-size:10.5px;opacity:.45;flex:0 0 auto;white-space:nowrap;font-variant-numeric:tabular-nums}
/* ---- manual order & pinning ---- */
.kb-item.kb-pinned{background:var(--kb-veil-1)}
.kb-pin{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;flex:0 0 auto;border:0;border-radius:5px;background:transparent;color:inherit;cursor:pointer;opacity:0;transition:opacity 120ms ease,background 120ms ease,color 120ms ease}
.kb-item:hover .kb-pin{opacity:.5}
.kb-pin:hover{opacity:1;background:var(--kb-veil-2);color:var(--kb-accent)}
.kb-item.kb-pinned .kb-pin{opacity:1;color:var(--kb-accent)}
.kb-item.kb-pinned .kb-pin:hover{background:rgba(229,72,77,.12);color:var(--kb-danger)}
.kb-pin-ico{font-size:12px;line-height:1;display:block;filter:grayscale(1);opacity:.9;transition:filter 120ms ease,opacity 120ms ease}
.kb-pin:hover .kb-pin-ico,.kb-item.kb-pinned .kb-pin-ico{filter:none;opacity:1}
.kb-pin-sep{display:flex;align-items:center;gap:6px;margin:8px 6px 4px;color:var(--kb-accent);opacity:.6;font-size:10px;font-weight:700;letter-spacing:.08em;user-select:none}
.kb-pin-sep::before,.kb-pin-sep::after{content:'';flex:1;height:1px;background:color-mix(in srgb,var(--kb-accent) 35%,transparent)}
.kb-item.kb-dragging{opacity:.4}
.kb-item.kb-drop-above{box-shadow:0 -2px 0 0 var(--kb-accent)}
.kb-item.kb-drop-below{box-shadow:0 2px 0 0 var(--kb-accent)}

/* ---- batch selection ---- */
.kb-selectbar{display:flex;gap:8px;align-items:center;padding:4px 14px 10px;flex:0 0 auto;flex-wrap:wrap}
.kb-selectbar-count{font-size:12.5px;font-weight:600;color:var(--kb-accent)}
.kb-item-check{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;margin-right:1px;border-radius:5px;border:1.5px solid var(--kb-line-strong);font-size:11px;line-height:1;flex:0 0 auto;color:transparent;transition:all 140ms ease}
.kb-item-check-on{background:var(--kb-accent);border-color:var(--kb-accent);color:var(--kb-accent-ink)}
.kb-item.kb-checked{border-color:color-mix(in srgb,var(--kb-accent) 55%,transparent);background:color-mix(in srgb,var(--kb-accent) 8%,transparent)}
.kb-btn.kb-danger{color:var(--kb-danger);border-color:rgba(229,72,77,.5)}
.kb-btn.kb-danger:hover{background:rgba(229,72,77,.1);border-color:var(--kb-danger)}

/* ---- editor card ---- */
.kb-editor{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;border:1px solid var(--kb-line);border-radius:var(--kb-radius);background:var(--surface,transparent);overflow:hidden}
.kb-titleinput{box-sizing:border-box;flex:0 0 auto;padding:14px 24px 4px 18px;background:transparent;color:inherit;font:inherit;font-size:19px;font-weight:700;border:0;outline:none;letter-spacing:.01em}
.kb-titleinput::placeholder,.kb-ta::placeholder,.kb-input::placeholder{opacity:.4}
.kb-editor-meta{display:flex;gap:8px;align-items:center;padding:6px 18px 10px;border-bottom:1px solid var(--kb-line);flex-wrap:wrap;flex:0 0 auto}
.kb-input{background:transparent;color:inherit;font:inherit;border:1px solid var(--kb-line-strong);border-radius:8px;outline:none;transition:border-color 140ms ease,box-shadow 140ms ease;flex:1;min-width:120px;padding:5px 10px;font-size:12.5px}
.kb-input:focus{border-color:var(--kb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--kb-accent) 16%,transparent)}
.kb-addtag{flex:0 0 auto}
.kb-tagchip{display:inline-flex;align-items:center;gap:5px;padding:3px 5px 3px 10px;border-radius:999px;border:1px solid hsl(var(--tag-h,258) 42% 58% / .36);background:hsl(var(--tag-h,258) 62% 50% / .1);font-size:12px;line-height:1.5;white-space:nowrap}
.kb-tagchip .kb-dot{width:6px;height:6px}
.kb-tagchip-x{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;border-radius:50%;font-size:12px;line-height:1;opacity:.5;cursor:pointer}
.kb-tagchip-x:hover{opacity:1;background:var(--kb-veil-3)}
.kb-menu-list{display:flex;flex-direction:column;gap:1px;max-height:240px;overflow:auto}
.kb-menu-note{font-size:12px;opacity:.55;padding:7px 11px}
.kb-seg{display:inline-flex;flex:0 0 auto;border:1px solid var(--kb-line-strong);border-radius:999px;padding:2px;gap:2px;background:var(--kb-veil-1)}
.kb-seg-btn{padding:3px 14px;border:0;border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:12px;font-weight:500;cursor:pointer;opacity:.7;transition:all 140ms ease}
.kb-seg-btn:hover{opacity:1}
.kb-seg-btn.kb-seg-on{background:var(--surface,#fff);color:var(--kb-accent);font-weight:600;opacity:1;box-shadow:0 1px 4px rgba(15,18,34,.14)}
.kb-ta{box-sizing:border-box;flex:1;min-height:0;padding:16px 28px 16px 18px;line-height:1.75;font-size:13.5px;resize:none;background:transparent;color:inherit;font-family:var(--kb-mono);border:0;outline:none}
.kb-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.kb-status{font-size:11.5px;opacity:.7;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-status.kb-err{color:var(--kb-danger);opacity:1;font-weight:500}
.kb-editor-meta .kb-status{flex:0 1 auto;max-width:260px;margin-left:2px}

/* ---- read-only annotations ---- */
.kb-read{flex:1;display:flex;min-height:0;min-width:0;position:relative}
.kb-readmain{flex:1;min-width:0;min-height:0;display:flex}
.kb-annpanel{width:260px;flex:0 0 260px;display:flex;flex-direction:column;min-height:0;border-left:1px solid var(--kb-line);background:var(--kb-veil-1)}
.kb-annpanel-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--kb-line);flex:0 0 auto}
.kb-annpanel-title{font-size:12.5px;font-weight:700;letter-spacing:.02em}
.kb-annpanel-count{font-size:11px;opacity:.55;border:1px solid var(--kb-line-strong);border-radius:999px;padding:0 7px;line-height:1.6}
.kb-annpanel-close{margin-left:auto;border:0;background:transparent;color:inherit;font-size:16px;line-height:1;cursor:pointer;opacity:.55;padding:2px 4px;border-radius:6px}
.kb-annpanel-close:hover{opacity:1;background:var(--kb-veil-2)}
.kb-annpanel-body{flex:1;min-height:0;overflow:auto;padding:9px 10px 14px;display:flex;flex-direction:column;gap:8px}
.kb-annempty{font-size:12px;line-height:1.75;opacity:.55;padding:12px 8px;border:1px dashed var(--kb-line-strong);border-radius:10px;text-align:center}
.kb-anncard{border:1px solid var(--kb-line);border-radius:10px;background:var(--surface,transparent);padding:8px 10px;cursor:pointer;transition:border-color 140ms ease,box-shadow 140ms ease,background 140ms ease}
.kb-anncard:hover{border-color:color-mix(in srgb,var(--kb-accent) 50%,var(--kb-line))}
.kb-anncard.kb-anncard-active{border-color:var(--kb-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--kb-accent) 18%,transparent);background:color-mix(in srgb,var(--kb-accent) 5%,var(--surface,transparent))}
.kb-anncard-quote{font-size:11.5px;line-height:1.5;opacity:.72;border-left:2px solid color-mix(in srgb,var(--kb-accent) 55%,transparent);padding-left:7px;margin-bottom:6px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.kb-anncard-text{font-size:12.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word}
.kb-anncard-meta{display:flex;align-items:center;gap:8px;margin-top:6px;font-size:10.5px;opacity:.5}
.kb-anncard-actions{display:flex;gap:6px;margin-top:7px}
.kb-anncard-actions .kb-btn{padding:2px 8px;font-size:11px;line-height:1.5}
.kb-annedit{box-sizing:border-box;width:100%;min-height:64px;resize:vertical;border:1px solid var(--kb-line-strong);border-radius:8px;background:var(--surface,transparent);color:inherit;font:inherit;font-size:12.5px;line-height:1.6;padding:6px 8px;outline:none}
.kb-annedit:focus{border-color:var(--kb-accent)}
.kb-anncompose{margin:9px 10px 0;padding:9px 10px;border:1px solid color-mix(in srgb,var(--kb-accent) 45%,var(--kb-line));border-radius:10px;background:color-mix(in srgb,var(--kb-accent) 6%,var(--surface,transparent));flex:0 0 auto}
.kb-anncompose-quote{font-size:11.5px;line-height:1.5;opacity:.7;margin-bottom:6px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.kb-anncompose-ta{box-sizing:border-box;width:100%;min-height:72px;resize:vertical;border:1px solid var(--kb-line-strong);border-radius:8px;background:var(--surface,transparent);color:inherit;font:inherit;font-size:12.5px;line-height:1.6;padding:6px 8px;outline:none}
.kb-anncompose-ta:focus{border-color:var(--kb-accent)}
.kb-anncompose-actions{display:flex;gap:6px;justify-content:flex-end;margin-top:7px}
.kb-anncompose-actions .kb-btn{padding:3px 10px;font-size:11.5px}
.kb-md::highlight(kb-ann){background-color:rgba(var(--kb-ann-rgb,255,182,193),.55)}
.kb-md::highlight(kb-ann-active){background-color:rgba(var(--kb-ann-rgb,255,182,193),.75)}
.kb-ann-layer{position:absolute;inset:0;pointer-events:none;z-index:1;overflow:visible}
.kb-ann-mark{position:absolute;background:rgba(var(--kb-ann-rgb,255,182,193),.55);border-radius:2px;pointer-events:none}
.kb-ann-mark.kb-ann-mark-active{background:rgba(var(--kb-ann-rgb,255,182,193),.75);box-shadow:0 0 0 1px rgba(var(--kb-ann-rgb,255,182,193),.55)}
.kb-md.kb-ann-margin{padding-right:240px}
.kb-ann-lines{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.kb-ann-line{fill:none;stroke:rgba(190,74,74,.58);stroke-width:1;stroke-dasharray:3 3}
.kb-ann-line.kb-ann-line-active{stroke:rgba(190,74,74,.9);stroke-dasharray:3 2}
.kb-ann-bubble{position:absolute;z-index:2;box-sizing:border-box;padding:7px 9px 8px;border:1px solid rgba(190,74,74,.36);border-left:3px solid rgba(190,74,74,.72);border-radius:8px;background:var(--surface,#fff);color:inherit;font:inherit;font-size:11.5px;line-height:1.5;box-shadow:0 4px 12px rgba(30,30,50,.10);cursor:pointer;pointer-events:auto;transition:border-color 120ms ease,box-shadow 120ms ease}
.kb-ann-bubble:hover{border-color:rgba(190,74,74,.7);box-shadow:0 6px 16px rgba(30,30,50,.16)}
.kb-ann-bubble.kb-ann-bubble-active{border-color:rgba(190,74,74,.9);box-shadow:0 0 0 2px rgba(190,74,74,.14),0 6px 16px rgba(30,30,50,.16)}
.kb-ann-bubble-head{display:flex;align-items:center;gap:5px;margin-bottom:4px;color:rgba(150,60,60,.9);font-size:10.5px;font-weight:700}
.kb-ann-bubble-dot{width:7px;height:7px;border-radius:50%;background:rgba(190,74,74,.75);flex:0 0 auto}
.kb-ann-bubble-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-ann-bubble-text{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}
.kb-ann-bubble-editing{cursor:default}
.kb-ann-bubble-ta{box-sizing:border-box;display:block;width:100%;min-height:64px;max-height:180px;resize:vertical;border:1px solid var(--kb-line-strong);border-radius:6px;background:var(--surface,transparent);color:inherit;font:inherit;font-size:12px;line-height:1.5;padding:5px 7px;outline:none}
.kb-ann-bubble-ta:focus{border-color:var(--kb-accent)}
.kb-ann-bubble-actions{display:flex;gap:4px;justify-content:flex-end;margin-top:6px}
.kb-ann-bubble-btn{padding:2px 7px;font-size:10.5px}
.kb-ann-bubble-danger{color:var(--kb-danger)}
.kb-ann-compose-float{position:fixed;z-index:80;width:300px;margin:0;background:var(--surface,#fff);box-shadow:0 10px 30px rgba(15,18,34,.18);border-radius:10px}
.kb-ann-compose-float .kb-anncompose-ta{min-height:80px}

/* ---- attachments ---- */
.kb-files{display:flex;flex-direction:column;gap:6px;margin:0 18px 12px;padding:10px 12px;border:1px dashed var(--kb-line-strong);border-radius:10px;background:var(--kb-veil-1);flex:0 0 auto}
.kb-file{display:flex;align-items:center;gap:8px;font-size:12px}
.kb-file::before{content:'📎';font-size:11px;opacity:.85;flex:0 0 auto}
.kb-file-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-file .kb-btn{padding:3px 10px;font-size:11.5px}
.kb-file-badge{font-size:11px;opacity:.65;border:1px solid var(--kb-line-strong);border-radius:999px;padding:0 6px;white-space:nowrap}

/* ---- status bar ---- */
.kb-statusbar{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:6px 16px;border-top:1px solid var(--kb-line);flex:0 0 auto;background:var(--kb-veil-1);min-height:32px}
.kb-root{display:inline-flex;align-items:center;gap:6px;padding:3px 12px;border-radius:999px;border:1px solid var(--kb-line-strong);background:transparent;color:inherit;font:inherit;font-size:11.5px;cursor:pointer;flex:0 0 auto;max-width:340px;transition:all 140ms ease}
.kb-root:hover{border-color:var(--kb-accent);background:var(--kb-veil-1);color:var(--kb-accent)}
.kb-root svg{width:12px;height:12px;flex:0 0 auto}
.kb-root-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-root-input{font-size:12px;padding:3px 9px;max-width:360px;flex:0 1 360px}
.kb-ann-color{position:relative;overflow:hidden}
.kb-ann-color:focus-within{border-color:var(--kb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--kb-accent) 16%,transparent)}
.kb-ann-color-dot{width:11px;height:11px;border-radius:50%;flex:0 0 auto;border:1px solid rgba(0,0,0,.18);box-shadow:inset 0 0 0 1px rgba(255,255,255,.28)}
.kb-ann-color-input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer;border:0;padding:0;margin:0}
.kb-statusbar-spacer{flex:1;height:1px}

/* ---- empty states ---- */
.kb-empty{padding:26px 18px;text-align:center;opacity:.65;font-size:12.5px;line-height:1.8;white-space:pre-line}
.kb-empty-editor{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;opacity:.85;padding:30px}
.kb-empty-editor svg{width:44px;height:44px;opacity:.3;margin-bottom:8px}
.kb-empty-title{font-size:14.5px;font-weight:600;opacity:.9}
.kb-empty-sub{font-size:12px;opacity:.6;max-width:430px;white-space:normal;line-height:1.7}
.kb-empty-hint{font-size:11.5px;opacity:.55;margin-top:10px;padding:5px 13px;border:1px dashed var(--kb-line-strong);border-radius:999px}

/* ---- drag & drop ---- */
.kb-drop-active{outline:2px dashed var(--kb-accent);outline-offset:-8px}
.kb-drop-hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(127,127,140,.12);font-size:14px;font-weight:600;pointer-events:none;z-index:6}

/* ---- sidebar icon / chat chip ---- */
.kb-icon{display:flex;align-items:center;justify-content:center;width:100%;height:100%;cursor:pointer;color:inherit}

/* ---- writeback tail ---- */
.kb-tail-btn{font-size:12px;padding:3px 10px;opacity:.85}
.kb-tail-status{font-size:12px;opacity:.7}
.kb-tail{margin:4px 0 10px;border:1px solid var(--kb-line);border-radius:var(--kb-radius);padding:12px 14px;display:flex;flex-direction:column;gap:10px;background:var(--kb-veil-1)}
.kb-tail-title{font-size:12px;font-weight:600;opacity:.85}
.kb-tail-item{display:flex;gap:9px;align-items:flex-start}
.kb-tail-check{display:flex;align-items:center;margin-top:6px;cursor:pointer;accent-color:var(--kb-accent)}
.kb-tail-fields{flex:1;display:flex;flex-direction:column;gap:5px;min-width:0}
.kb-tail-fields .kb-input{font-size:12px;padding:4px 9px}
.kb-tail-tags{opacity:.85}
.kb-tail-md{flex:0 0 auto;border:0;padding:2px 0;margin:0;font-size:12px;line-height:1.55;opacity:.8;max-height:140px;overflow:auto}
.kb-tail-route{font-size:11px;opacity:.5}

/* ---- context menu ---- */
.kb-menu{position:fixed;z-index:10000;min-width:190px;background:var(--surface,Canvas);color:var(--text,inherit);border:1px solid var(--kb-line);border-radius:12px;box-shadow:var(--kb-shadow);padding:5px;display:flex;flex-direction:column;gap:1px;animation:kb-pop 120ms ease}
.kb-menu.kb-ann-menu{min-width:104px}
.kb-menu-item{padding:7px 11px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12.5px;text-align:left;cursor:pointer;white-space:nowrap;width:100%;transition:background 100ms ease}
.kb-menu-item:hover{background:var(--kb-veil-2)}
.kb-menu-item.kb-menu-danger{color:var(--kb-danger)}
.kb-menu-item.kb-menu-danger:hover{background:rgba(229,72,77,.1)}
.kb-menu-sep{height:1px;margin:4px 6px;background:var(--kb-line)}
.kb-menu-input{box-sizing:border-box;width:auto;align-self:stretch;margin:2px 0;padding:6px 9px;border:1px solid var(--kb-line-strong);border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:12.5px;outline:none}
.kb-menu-input:focus{border-color:var(--kb-accent)}

/* ---- markdown article ---- */
.kb-md{box-sizing:border-box;flex:1;min-height:0;overflow:auto;padding:16px 28px 16px 20px;font-size:13.5px;line-height:1.75;word-break:break-word;overflow-wrap:anywhere;position:relative}
.kb-md.kb-md-empty{opacity:.5}
.kb-md>*:first-child{margin-top:0}
.kb-md>*:last-child{margin-bottom:0}
.kb-md-h1,.kb-md-h2,.kb-md-h3,.kb-md-h4,.kb-md-h5,.kb-md-h6{line-height:1.4;margin:1.1em 0 .45em;font-weight:700;letter-spacing:.01em}
.kb-md-h1{font-size:1.45em;padding-bottom:.25em;border-bottom:1px solid var(--kb-line)}
.kb-md-h2{font-size:1.25em}
.kb-md-h3{font-size:1.1em}
.kb-md-h4,.kb-md-h5,.kb-md-h6{font-size:1em}
.kb-md-p{margin:.5em 0}
.kb-md-ul,.kb-md-ol{margin:.5em 0;padding-left:1.5em}
.kb-md-li{margin:.2em 0}
.kb-md-li::marker{color:var(--kb-accent)}
.kb-md-check{margin-right:.4em;vertical-align:-1px;accent-color:var(--kb-accent)}
.kb-md-quote{margin:.6em 0;padding:.2em 1em;border-left:3px solid var(--kb-accent);background:var(--kb-veil-1);border-radius:0 8px 8px 0;opacity:.92}
.kb-md-quote .kb-md-p{margin:.3em 0}
.kb-md-pre{margin:.6em 0;padding:.85em 1em;background:var(--kb-veil-2);border:1px solid var(--kb-line);border-radius:10px;overflow:auto;font-family:var(--kb-mono);font-size:12.5px;line-height:1.6}
.kb-md-pre .kb-md-lang{display:block;font-size:10.5px;letter-spacing:.06em;text-transform:uppercase;opacity:.5;margin-bottom:.35em}
.kb-md-pre code{background:transparent;border:0;padding:0;font-size:inherit;white-space:pre;display:block}
.kb-md-code{font-family:var(--kb-mono);font-size:.9em;background:var(--kb-veil-2);border-radius:5px;padding:.1em .4em}
.kb-md-table{border-collapse:collapse;margin:.6em 0;font-size:.95em;display:block;overflow:auto;max-width:100%}
.kb-md-table tr:nth-child(2n){background:var(--kb-veil-1)}
.kb-md-th,.kb-md-td{border:1px solid var(--kb-line);padding:.35em .7em;text-align:left}
.kb-md-th{font-weight:600;background:var(--kb-veil-2)}
.kb-md-hr{border:0;border-top:1px solid var(--kb-line);margin:1em 0}
.kb-md a{color:var(--kb-accent);text-decoration:underline;text-underline-offset:2px;word-break:break-all}

/* ---- trash view ---- */
.kb-trashview{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;border:1px solid var(--kb-line);border-radius:var(--kb-radius);background:var(--kb-veil-1);overflow:hidden}
.kb-trashbar{display:flex;gap:10px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--kb-line);flex:0 0 auto;flex-wrap:wrap}
.kb-trashbar-title{font-size:13.5px;font-weight:700}
.kb-trashbar-note{font-size:11.5px;opacity:.55}
.kb-trash{flex:1;min-height:0;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:6px}
.kb-trash::-webkit-scrollbar{width:8px}
.kb-trash::-webkit-scrollbar-thumb{background:var(--kb-veil-3);border-radius:99px;border:2px solid transparent;background-clip:padding-box}
.kb-trash-row{display:flex;gap:10px;align-items:center;padding:10px 14px;border:1px solid var(--kb-line);border-radius:10px;background:var(--surface,transparent);transition:border-color 140ms ease,background 140ms ease}
.kb-trash-row:hover{border-color:var(--kb-line-strong);background:var(--kb-veil-1)}
.kb-trash-main{flex:1;min-width:0}
.kb-trash-title{font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-trash-sub{font-size:11px;opacity:.5;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kb-trash-row .kb-btn{padding:3px 10px;font-size:11.5px;flex:0 0 auto}

/* ---- writing heatmap（写作热力图：一年的字数格子） ---- */
.kb-heatview{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;border:1px solid var(--kb-line);border-radius:var(--kb-radius);background:var(--kb-veil-1);overflow:hidden}
.kb-heatbar{display:flex;gap:10px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--kb-line);flex:0 0 auto;flex-wrap:wrap}
.kb-heatbar-title{font-size:13.5px;font-weight:700}
.kb-heatbar-note{font-size:11.5px;opacity:.55}
.kb-heatscroll{flex:1;min-height:0;overflow:auto;padding:16px 18px 20px;display:flex;flex-direction:column;gap:16px}
.kb-heatstats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.kb-heatstat{padding:12px 14px;border:1px solid var(--kb-line);border-radius:10px;background:var(--surface,transparent)}
.kb-heatstat-label{font-size:11px;opacity:.55;letter-spacing:.02em}
.kb-heatstat-value{font-size:20px;font-weight:700;line-height:1.3;margin-top:3px;font-variant-numeric:tabular-nums}
.kb-heatstat-value small{font-size:11px;font-weight:500;opacity:.55;margin-left:3px}
.kb-heatcal{display:flex;flex-direction:column;gap:6px;min-width:max-content}
.kb-heatmonths{display:flex;gap:3px;margin-left:26px;height:14px;font-size:10px;opacity:.55;white-space:nowrap}
.kb-heatmonth{width:11px;flex:0 0 11px;overflow:visible}
.kb-heatgrid-wrap{display:flex;gap:6px}
.kb-heatweekdays{display:flex;flex-direction:column;gap:3px;width:20px;flex:0 0 20px;font-size:9.5px;opacity:.5}
.kb-heatweekday{height:11px;line-height:11px}
.kb-heatgrid{display:flex;gap:3px}
.kb-heatweek{display:flex;flex-direction:column;gap:3px}
.kb-heat-cell{width:11px;height:11px;border-radius:2.5px;background:var(--kb-veil-2);flex:0 0 auto}
.kb-heat-cell.kb-heat-empty{background:transparent}
.kb-heat-l0{background:var(--kb-veil-2)}
.kb-heat-l1{background:color-mix(in srgb,var(--kb-accent) 22%,var(--kb-veil-2))}
.kb-heat-l2{background:color-mix(in srgb,var(--kb-accent) 42%,var(--kb-veil-2))}
.kb-heat-l3{background:color-mix(in srgb,var(--kb-accent) 64%,var(--kb-veil-2))}
.kb-heat-l4{background:color-mix(in srgb,var(--kb-accent) 88%,var(--kb-veil-2))}
.kb-heat-legend{display:flex;align-items:center;gap:4px;justify-content:flex-end;font-size:10.5px;opacity:.6;margin-top:2px}
.kb-heat-legend .kb-heat-cell{width:10px;height:10px;border-radius:2px}
.kb-root.kb-heat-active{border-color:var(--kb-accent);color:var(--kb-accent);background:color-mix(in srgb,var(--kb-accent) 10%,transparent)}
@media (max-width:720px){.kb-heatstats{grid-template-columns:repeat(2,minmax(0,1fr))}}

/* ---- compact density（紧凑模式：只留标题+时间，一屏翻倍） ---- */
.kb-list.kb-compact .kb-item{padding:4px 10px;margin:1px 0}
.kb-list.kb-compact .kb-item-excerpt,.kb-list.kb-compact .kb-item-meta{display:none}
.kb-list.kb-compact .kb-item-top{gap:6px}

/* ---- empty-state guide cards ---- */
.kb-guides{display:flex;flex-direction:column;gap:8px;padding:14px 12px;overflow-y:auto}
.kb-guide{display:flex;gap:11px;align-items:flex-start;padding:12px 14px;border:1px solid var(--kb-line);border-radius:12px;background:var(--surface,transparent);color:inherit;font:inherit;cursor:pointer;text-align:left;transition:border-color 140ms ease,background 140ms ease,transform 140ms ease}
.kb-guide:hover{border-color:var(--kb-accent);background:var(--kb-veil-1);transform:translateY(-1px)}
.kb-guide-ico{font-size:18px;line-height:1.3;flex:0 0 auto}
.kb-guide-main{min-width:0}
.kb-guide-title{font-size:13px;font-weight:600}
.kb-guide-sub{font-size:11.5px;opacity:.6;margin-top:2px;line-height:1.6}

/* ---- reading settings: font size ---- */
.kb-panel.kb-font-s .kb-md,.kb-panel.kb-font-s .kb-ta{font-size:12.5px}
.kb-panel.kb-font-l .kb-md,.kb-panel.kb-font-l .kb-ta{font-size:15px}

/* ---- math (KaTeX)：只在公式出现时才注入，字体随 katex.min.css 一起发 ---- */
.kb-md .katex{font-size:1.06em}
.kb-md .katex-display{margin:.55em 0;padding:0;overflow-x:auto;overflow-y:hidden;max-width:100%}
.kb-md .kb-md-math-display{display:block}
.kb-md .katex-error{color:var(--kb-danger);font-family:var(--kb-mono);font-size:.92em}
.kb-md .kb-md-math-pending{font-family:var(--kb-mono);font-size:.92em;background:var(--kb-veil-1);border-radius:4px;padding:0 .25em}
.kb-md .kb-md-mathblock>.katex-display:first-child{margin-top:0}
.kb-md .kb-md-mathblock>.katex-display:last-child{margin-bottom:0}

@keyframes kb-pop{from{opacity:0;transform:translateY(4px) scale(.98)}to{opacity:1;transform:none}}
`

    let stylesInstalled = false
    function installStyles() {
      if (stylesInstalled || typeof document === 'undefined') return
      stylesInstalled = true
      const el = document.createElement('style')
      el.setAttribute('data-plugin', 'dsh-hand-note')
      el.textContent = CSS
      document.head.appendChild(el)
    }

    /* ------------------------------------------------------------------ */
    /* host RPC + tiny observable store                                    */
    /* ------------------------------------------------------------------ */

    // Injected by the host half into the auth-gated index page. Absent in the
    // desktop shell, where the origin check is the fallback.
    const ACCESS_TOKEN = typeof window !== 'undefined' && typeof window.__DSH_KB_TOKEN__ === 'string'
      ? window.__DSH_KB_TOKEN__
      : ''

    const rpc = async (method, args) => {
      const headers = { 'content-type': 'application/json' }
      if (ACCESS_TOKEN) headers['x-dsh-kb-token'] = ACCESS_TOKEN
      const res = await fetch(`${API}/${method}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(args ?? {})
      })
      const payload = await res.json().catch(() => null)
      if (!res.ok || !payload || payload.ok !== true) {
        throw new Error(payload?.error || `HTTP ${res.status}`)
      }
      return payload.data
    }

    /**
     * Mirror of the host's text/binary split. Text files become the note body;
     * everything else goes through `importFile`, which stores the bytes and
     * extracts OOXML text server-side.
     */
    const TEXT_EXT = new Set([
      '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml',
      '.ini', '.toml', '.conf', '.xml', '.html', '.htm', '.css', '.js', '.mjs',
      '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rb', '.go', '.rs', '.java', '.c',
      '.h', '.cpp', '.hpp', '.cs', '.sh', '.bat', '.ps1', '.sql', '.env'
    ])
    const isTextName = (name) => {
      const ext = /\.([^.]+)$/.exec(String(name ?? '').toLowerCase())
      return ext ? TEXT_EXT.has(ext[0]) : false
    }
    /** `storedName` is `<id>--<original>`; show only the original. */
    const displayName = (stored) => String(stored ?? '').split('--').slice(1).join('--') || String(stored ?? '')

    const fileToBase64 = (file) => new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
      reader.onload = () => {
        const result = String(reader.result ?? '')
        resolve(result.slice(result.indexOf(',') + 1))
      }
      reader.readAsDataURL(file)
    })

    async function importDroppedFiles(files) {
      S.busy = true
      S.error = ''
      emit()
      let saved = 0
      let extracted = 0
      for (const file of files) {
        try {
          if (isTextName(file.name)) {
            const text = await file.text()
            const capped = text.length > 400000 ? `${text.slice(0, 400000)}\n\n…（内容过长已截断）` : text
            await rpc('save', {
              title: file.name.replace(/\.[^.]+$/, '') || file.name,
              body: capped,
              tags: ['导入'],
              source: 'import'
            })
          } else {
            const base64 = await fileToBase64(file)
            const result = await rpc('importFile', {
              name: file.name,
              dataBase64: base64,
              // Attach to the open note when there is one, else make its own.
              noteId: S.current?.id
            })
            if (result?.extracted) extracted += 1
            if (result?.id) {
              const full = await rpc('get', { id: result.id })
              if (full) S.current = { id: full.id, title: full.title, body: full.body, tags: full.tags, files: full.files, updated: full.updated }
            }
          }
          saved += 1
        } catch (err) {
          S.error = `${file.name}：${err?.message ?? err}`
        }
      }
      S.busy = false
      S.status = saved > 0
        ? `已导入 ${saved} 个文件${extracted > 0 ? `（${extracted} 个已抽取文本，可搜索引用）` : ''}`
        : S.status
      // The import RPC already wrote through to disk; adopt that as baseline.
      markClean()
      await Promise.all([reloadList(), reloadTags()])
      emit()
    }

    /* ------------------------------------------------------------------ */
    /* note context menu (plain DOM, same skin as the cite overlay)         */
    /* ------------------------------------------------------------------ */

    let noteMenu = null

    function closeNoteMenu() {
      if (noteMenu) {
        // Chromium 在 blur 触发的焦点恢复过程中可能再次关闭菜单——对已分离节点
        // 再调 remove() 会抛 NotFoundError，异常会沿 blur → commit 栈吃掉整个提交，
        // 所以这里必须幂等且异常安全。
        try { if (noteMenu.isConnected) noteMenu.remove() } catch { /* already detached */ }
      }
      noteMenu = null
    }

    async function copyToClipboard(text) {
      try {
        await navigator.clipboard.writeText(text)
        S.status = '已复制到剪贴板'
      } catch (err) {
        console.log(`${TAG} clipboard write failed:`, err?.message)
        S.status = '复制失败：浏览器拒绝了剪贴板访问'
      }
      emit()
    }

    async function noteFullText(note) {
      const full = await rpc('get', { id: note.id })
      const body = full?.body ?? note.excerpt ?? ''
      return `# ${full?.title || note.title}\n\n${body}\n`
    }

    /** 置顶/取消置顶一篇笔记（布局写 layout.json，不碰笔记文件与 updated）。 */
    async function togglePinned(note) {
      const next = !note.pinned
      S.busy = true
      S.error = ''
      emit()
      try {
        await rpc('setPinned', { id: note.id, pinned: next })
        S.status = next ? `已置顶「${note.title}」` : `已取消置顶「${note.title}」`
        await reloadList()
      } catch (err) {
        S.error = `${next ? '置顶' : '取消置顶'}失败：${err?.message ?? err}`
      } finally {
        S.busy = false
        emit()
      }
    }

    /** 拖拽落点：把被拖笔记移到目标笔记之前/之后（普通列表内的手动排序）。 */
    async function reorderNotes(dragId, targetId, place) {
      if (!dragId || !targetId || dragId === targetId) return
      S.busy = true
      S.error = ''
      emit()
      try {
        // after 目标 = 移到「目标的下一篇」之前；目标是末篇时 beforeId 为空（= 排到末尾）
        const visible = visibleNoteIds()
        const target = S.notes.find((n) => n.id === targetId)
        const byId = new Map(S.notes.map((n) => [n.id, n]))
        let anchor = ''
        let pinHint
        if (place === 'after') {
          const at = visible.indexOf(targetId)
          anchor = at >= 0 && at + 1 < visible.length ? visible[at + 1] : ''
          // 拖到最后一个置顶行的下方：视觉落点在分隔条之上 = 置顶组末尾，
          // 显式提示置顶（锚点推导会误判成普通区顶部）。
          if (target?.pinned) {
            const next = anchor !== '' ? byId.get(anchor) : null
            if (!next || !next.pinned) pinHint = true
          }
        } else {
          anchor = targetId
        }
        await rpc('reorder', {
          id: dragId,
          beforeId: anchor,
          ...(pinHint === true ? { pinned: true } : {})
        })
        await reloadList()
      } catch (err) {
        S.error = `排序失败：${err?.message ?? err}`
      } finally {
        S.busy = false
        emit()
      }
    }

    /** 当前可见列表的笔记 id 序列（列表 / 搜索视图各自正确）。 */
    function visibleNoteIds() {
      return S.notes.map((n) => n.id)
    }

    async function removeNoteById(id) {
      const gone = await run(() => rpc('remove', { id }), '已移入回收站（30 天内可恢复）')
      if (gone !== undefined) {
        if (S.current?.id === id) S.current = null
        await Promise.all([reloadList(), reloadTags()])
        if (S.trashOpen) await reloadTrash()
      }
      emit()
    }

    function openNoteMenu(note, x, y) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'

      /**
       * `keepOpen` items reuse this very element to swap in a prompt (rename
       * input, delete confirmation) — closing first would null the container
       * out from under them.
       */
      const addItem = (label, onClick, cls, keepOpen) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = cls ? `kb-menu-item ${cls}` : 'kb-menu-item'
        btn.textContent = label
        btn.addEventListener('click', () => {
          if (!keepOpen) closeNoteMenu()
          onClick()
        })
        noteMenu.appendChild(btn)
        return btn
      }
      const addSep = () => {
        const sep = document.createElement('div')
        sep.className = 'kb-menu-sep'
        noteMenu.appendChild(sep)
      }
      /** Swap the menu contents in place (rename prompt, delete confirmation). */
      const replaceMenu = (build) => {
        noteMenu.innerHTML = ''
        build()
      }

      addItem(note.pinned ? '取消置顶' : '置顶', () => togglePinned(note))
      addItem('重命名', () => {
        replaceMenu(() => {
          const input = document.createElement('input')
          input.className = 'kb-menu-input'
          input.value = note.title
          input.addEventListener('keydown', (ev) => {
            ev.stopPropagation()
            if (ev.key === 'Enter') commit()
            else if (ev.key === 'Escape') closeNoteMenu()
          })
          const commit = async () => {
            const next = input.value.trim()
            console.log(`${TAG} rename commit: "${note.title}" -> "${next}"`)
            closeNoteMenu()
            if (next === '' || next === note.title) {
              console.log(`${TAG} rename skipped (empty or unchanged)`)
              return
            }
            try {
              const done = await rpc('rename', { id: note.id, title: next })
              console.log(`${TAG} rename rpc returned:`, JSON.stringify(done))
              S.status = '已重命名'
              if (S.current?.id === note.id) S.current = { ...S.current, id: done?.id ?? note.id, title: done?.title ?? next }
              await Promise.all([reloadList(), reloadTags()])
            } catch (err) {
              console.log(`${TAG} rename FAILED:`, err?.message ?? err)
              S.error = `重命名失败：${err?.message ?? err}`
            }
            emit()
          }
          input.addEventListener('blur', closeNoteMenu, { once: true })
          noteMenu.appendChild(input)
          input.focus()
          input.select()
        })
      }, null, true)
      addItem('打开于浏览器', async () => {
        try {
          await rpc('openNoteInBrowser', { id: note.id })
          S.status = `已在浏览器中打开「${note.title}」`
        } catch (err) {
          S.error = `浏览器打开失败：${err?.message ?? err}`
        }
        emit()
      })
      addItem('打开于资源管理器', async () => {
        try {
          await rpc('revealNote', { id: note.id })
          S.status = `已在资源管理器中定位「${note.title}」`
        } catch (err) {
          S.error = `定位失败：${err?.message ?? err}`
        }
        emit()
      })
      addSep()
      addItem('删除（移入回收站）', () => removeNoteById(note.id), 'kb-menu-danger')

      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
    }

    /** Right-click on a directory: new subdirectory, rename, delete. */
    function openDirMenu(path, x, y) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'
      const addItem = (label, onClick, cls, keepOpen) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = cls ? `kb-menu-item ${cls}` : 'kb-menu-item'
        btn.textContent = label
        btn.addEventListener('click', () => {
          if (!keepOpen) closeNoteMenu()
          onClick()
        })
        noteMenu.appendChild(btn)
        return btn
      }
      const addSep = () => {
        const sep = document.createElement('div')
        sep.className = 'kb-menu-sep'
        noteMenu.appendChild(sep)
      }
      const askText = (initial, onCommit) => {
        noteMenu.innerHTML = ''
        const input = document.createElement('input')
        input.className = 'kb-menu-input'
        input.value = initial
        input.addEventListener('keydown', (ev) => {
          ev.stopPropagation()
          if (ev.key === 'Enter') {
            const value = input.value
            closeNoteMenu()
            onCommit(value)
          } else if (ev.key === 'Escape') closeNoteMenu()
        })
        noteMenu.appendChild(input)
        input.focus()
        input.select()
      }

      const total = notesUnder(path).length
      addItem('新建子目录', () => askText('', (name) => createSubDir(path, name)), null, true)

      if (path !== '') {
        addItem('重命名', () => askText(dirLeaf(path), async (next) => {
          const clean = String(next ?? '').trim()
          if (clean === '' || clean === dirLeaf(path)) return
          const parent = path.split('/').slice(0, -1).join('/')
          try {
            await rpc('renameDir', { from: path, to: parent === '' ? clean : `${parent}/${clean}` })
            S.status = '目录已重命名'
            await Promise.all([reloadDirs(), reloadList()])
          } catch (err) {
            S.error = `重命名失败：${err?.message ?? err}`
          }
          emit()
        }), null, true)
        addSep()
        addItem(`删除（连带 ${total} 篇笔记，移入回收站）`, async () => {
          S.busy = true
          emit()
          try {
            const res = await rpc('removeDir', { dir: path, cascade: true })
            S.status = `目录已删除，连带 ${res?.removed ?? 0} 篇笔记移入回收站`
            S.expanded.delete(path)
            await Promise.all([reloadDirs(), reloadList(), reloadTags()])
          } catch (err) {
            S.error = `删除目录失败：${err?.message ?? err}`
          } finally {
            S.busy = false
            emit()
          }
        }, 'kb-menu-danger')
      }

      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
    }

    /** Right-click an attachment: open with the OS default program, or reveal in Explorer. */
    function openAttachmentMenu(stored, x, y) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'
      const addItem = (label, onClick, cls, keepOpen) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = cls ? `kb-menu-item ${cls}` : 'kb-menu-item'
        btn.textContent = label
        btn.addEventListener('click', () => {
          if (!keepOpen) closeNoteMenu()
          onClick()
        })
        noteMenu.appendChild(btn)
        return btn
      }
      addItem('打开', () => openStored(stored))
      addItem('定位', () => revealStored(stored))
      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
    }

    /** Right-click selected preview text: offer annotation. */
    function openAnnotationMenu(x, y, onAnnotate) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu kb-ann-menu'
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'kb-menu-item'
      btn.textContent = '批注'
      btn.addEventListener('click', () => {
        closeNoteMenu()
        onAnnotate()
      })
      noteMenu.appendChild(btn)
      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
    }

    const S = {
      ready: false,
      notes: [],
      dirs: [],
      expanded: new Set(['']),
      selecting: false,
      selected: new Set(),
      query: '',
      tagFilter: [],
      pluginVersion: '',
      tags: [],
      current: null,
      root: '',
      // 阅读偏好：列表密度 / 正文字号，全部本机记忆
      density: loadPref(DENSITY_KEY, 'cozy') === 'compact' ? 'compact' : 'cozy',
      font: ['s', 'm', 'l'].includes(loadPref(FONT_KEY, 'm')) ? loadPref(FONT_KEY, 'm') : 'm',
      // 批注高亮色：默认浅粉红，可在状态栏用取色器自定义并本机记住
      annColor: normalizeAnnColor(loadPref(ANN_COLOR_KEY, ANN_COLOR_DEFAULT)),
      // 左栏（笔记列表）宽度：拖右缘分隔条调节，本机记忆
      sideWidth: loadSidebarWidth(),
      // 回收站视图：打开时整块替换列表+编辑区，Esc 或「返回笔记」关闭
      trashOpen: false,
      trash: [],
      // 写作热力图视图：同样整块替换列表+编辑区
      heatOpen: false,
      heat: null,
      // Reading is the common case: open notes pre-rendered; 新建 switches to edit.
      view: 'preview',
      status: '',
      error: '',
      busy: false,
      dirty: false,
      saving: false,
      subs: new Set()
    }
    const emit = () => { for (const fn of S.subs) fn() }
    function subscribe(fn) {
      S.subs.add(fn)
      return () => S.subs.delete(fn)
    }
    /** Re-render this component on any store change. */
    function useStore() {
      const [, bump] = useState(0)
      useEffect(() => subscribe(() => bump((n) => n + 1)), [])
      return S
    }

    async function run(fn, okMessage) {
      S.busy = true
      S.error = ''
      emit()
      try {
        const result = await fn()
        if (okMessage) S.status = okMessage
        return result
      } catch (err) {
        S.error = String(err?.message ?? err)
        return undefined
      } finally {
        S.busy = false
        emit()
      }
    }

    /** 曾静默失败且不 emit，标签栏首屏会一直空着（0.3.3 修复）。 */
    let tagsRetried = false
    async function reloadTags() {
      try {
        S.tags = await rpc('tags')
        tagsRetried = false
        emit()
      } catch {
        // 启动竞态（宿主路由尚未就绪）时重试一次，仍失败就放弃——不无限循环
        if (!tagsRetried) {
          tagsRetried = true
          setTimeout(() => { void reloadTags() }, 1500)
        }
      }
    }

    async function reloadDirs() {
      try {
        S.dirs = await rpc('listDirs')
        emit()
      } catch {
        S.dirs = []
      }
    }

    /**
     * The tree is derived on every render from two flat lists — directories
     * that exist on disk (including empty ones) and notes with their `dir`.
     * Directories are the source of truth; a folder holding no note still shows.
     */
    function childDirsOf(path) {
      const prefix = path === '' ? '' : `${path}/`
      return S.dirs.filter((d) => {
        if (prefix === '') return !d.includes('/')
        if (!d.startsWith(prefix)) return false
        return !d.slice(prefix.length).includes('/')
      })
    }
    const notesIn = (path) => S.notes.filter((n) => (n.dir || '') === path)
    const dirName = (path) => (path === '' ? '全部笔记' : path.split('/').pop())
    const dirLeaf = (path) => (path === '' ? '' : path.split('/').pop())

    function toggleDir(path) {
      if (S.expanded.has(path)) {
        // Collapsing the root would hide the library entirely.
        if (path !== '') S.expanded.delete(path)
      } else {
        S.expanded.add(path)
      }
      emit()
    }

    /** Notes directly inside a directory (root: everything). */
    function notesUnder(path) {
      if (path === '') return S.notes
      const prefix = `${path}/`
      return S.notes.filter((n) => (n.dir || '') === path || (n.dir || '').startsWith(prefix))
    }

    async function reloadList() {
      const data = await run(() =>
        S.query.trim() === ''
          ? rpc('list', { tags: S.tagFilter })
          : rpc('search', { query: S.query, tags: S.tagFilter })
      )
      if (Array.isArray(data)) S.notes = data
      return data
    }

    async function openNote(id) {
      // Leaving a dirty note: persist it before loading the next one.
      if (dirtySince !== 0) await flushSave()
      const note = await run(() => rpc('get', { id }))
      if (note) {
        S.current = { id: note.id, title: note.title, body: note.body, tags: note.tags, files: note.files ?? [], updated: note.updated }
        markClean()
        S.status = ''
      }
      emit()
    }

    /** 多选模式下勾选/取消一篇笔记。 */
    function toggleSelect(id) {
      if (S.selected.has(id)) S.selected.delete(id)
      else S.selected.add(id)
      emit()
    }

    /** 批量删除：即点即删（进回收站）；逐篇调用 remove，单篇失败不影响其余。 */
    async function batchDeleteSelected() {
      const ids = [...S.selected]
      if (ids.length === 0) return
      S.busy = true
      S.error = ''
      emit()
      let done = 0
      const failures = []
      for (const id of ids) {
        try {
          await rpc('remove', { id })
          done += 1
        } catch (err) {
          failures.push(String(err?.message ?? err))
        }
      }
      if (S.current && ids.includes(S.current.id)) S.current = null
      S.selected.clear()
      S.selecting = false
      S.status = `已移入回收站 ${done} 篇笔记${failures.length ? `（${failures.length} 篇失败：${failures[0]}）` : ''}`
      S.busy = false
      await reloadList()
      emit()
    }

    /* 回收站：删除是可逆的 —— 列表 / 恢复 / 彻底删除 / 清空 ----------------- */

    async function reloadTrash() {
      const data = await run(() => rpc('trashList', {}))
      if (Array.isArray(data)) S.trash = data
      return data
    }

    function openTrash() {
      S.trashOpen = true
      S.heatOpen = false
      S.selecting = false
      S.selected.clear()
      S.trash = []
      emit()
      reloadTrash()
    }

    function closeTrash() {
      S.trashOpen = false
      emit()
    }

    /* 写作热力图：过去一年每天写下的字数 ---------------------------------- */

    async function reloadHeat() {
      const data = await run(() => rpc('heatmap', { weeks: 53 }))
      if (data && Array.isArray(data.days)) S.heat = data
      emit()
    }

    function openHeat() {
      S.heatOpen = true
      S.trashOpen = false
      S.selecting = false
      S.selected.clear()
      S.heat = null
      emit()
      reloadHeat()
    }

    function closeHeat() {
      S.heatOpen = false
      emit()
    }

    /** 恢复一条：回到删除前的目录；原 id 已被占用时宿主侧自动换新 id。 */
    async function restoreTrashed(item) {
      await run(() => rpc('trashRestore', { name: item.trashName }), `已恢复「${item.title}」`)
      await Promise.all([reloadTrash(), reloadList(), reloadTags()])
      emit()
    }

    async function purgeTrashed(item) {
      await run(() => rpc('trashPurge', { name: item.trashName }), '已彻底删除')
      await reloadTrash()
      emit()
    }

    async function emptyTrash() {
      await run(() => rpc('trashPurge', {}), '回收站已清空')
      await reloadTrash()
      emit()
    }

    async function openStored(stored) {
      try {
        /** 首选 dsh 内建 host.openPath（Electron shell，at-file 同款，能真正拉起默认程序）；
         *  拿不到 connection 时退回宿主 cmd start。 */
        let connection = null
        try { connection = kbCtx?.get?.('connection') ?? null } catch { connection = null }
        if (connection?.api?.host?.openPath) {
          const pathRes = await rpc('attachmentPath', { stored })
          const path = pathRes?.path
          if (!path) throw new Error('无法解析附件磁盘路径')
          const res = await connection.api.host.openPath({ path })
          if (!res?.result?.ok) throw new Error(res?.result?.error?.message ?? 'host.openPath 失败')
        } else {
          const res = await rpc('openAttachment', { stored })
          if (!res?.ok) throw new Error(res?.error ?? '未知原因')
        }
        S.status = `已用系统默认程序打开「${displayName(stored)}」`
      } catch (err) {
        S.error = `打开失败：${err?.message ?? err}`
      }
      emit()
    }

    async function revealStored(stored) {
      try {
        let connection = null
        try { connection = kbCtx?.get?.('connection') ?? null } catch { connection = null }
        if (connection?.api?.host?.showItemInFolder) {
          const pathRes = await rpc('attachmentPath', { stored })
          if (pathRes?.path) {
            await connection.api.host.showItemInFolder({ path: pathRes.path })
            S.status = `已在资源管理器中定位「${displayName(stored)}」`
            emit()
            return
          }
        }
        await rpc('revealAttachment', { stored })
        S.status = `已在资源管理器中定位「${displayName(stored)}」`
      } catch (err) {
        S.error = `定位失败：${err?.message ?? err}`
      }
      emit()
    }

    /* autosave:begin ---------------------------------------------------- */
    /**
     * Auto-save: every edit marks the store dirty and a debounce (see touch)
     * flushes it to disk; switching notes, closing the panel and window
     * teardown flush as well. The manual 保存 button / Ctrl+S remain as an
     * explicit flush. Snapshot-based: a flush whose content already matches
     * the last persisted state is a no-op.
     */
    let saveTimer = null
    let saveInFlight = false
    let saveQueued = false
    let saveQueuedManual = false
    let dirtySince = 0
    let lastSnapshot = ''
    let saveFailures = 0

    const snapshotOf = (c) => JSON.stringify([
      c?.id ?? '', c?.title ?? '', c?.body ?? '', c?.tags ?? [], c?.files ?? []
    ])

    function markClean() {
      dirtySince = 0
      S.dirty = false
      if (S.current) lastSnapshot = snapshotOf(S.current)
    }

    function markDirty() {
      if (dirtySince === 0) dirtySince = Date.now()
      S.dirty = true
    }

    function scheduleSave(delay = 900) {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => { saveTimer = null; void flushSave() }, delay)
    }

    /** Persist pending edits now (note switch, panel close, teardown). */
    async function flushSave() {
      if (!S.current || dirtySince === 0) return
      // Wait out an in-flight save first so nothing is captured half-saved.
      while (saveInFlight) await new Promise((resolve) => setTimeout(resolve, 40))
      if (snapshotOf(S.current) === lastSnapshot) {
        dirtySince = 0
        S.dirty = false
        return
      }
      await saveNote()
    }

    async function saveNote(opts = {}) {
      const manual = opts?.manual === true
      const cur = S.current
      if (!cur) return
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
      if (saveInFlight) {
        saveQueued = true
        // a manual request upgrades the queued rerun (status text + no shortcut)
        saveQueuedManual = saveQueuedManual || manual
        return
      }
      if (!manual && snapshotOf(cur) === lastSnapshot) {
        dirtySince = 0
        S.dirty = false
        return
      }
      saveInFlight = true
      S.saving = true
      S.error = ''
      emit()
      try {
        const saved = await rpc('save', {
          id: cur.id || undefined,
          title: cur.title,
          body: cur.body,
          tags: cur.tags,
          files: cur.files
        })
        // Edits made while the request was in flight must win over the
        // snapshot that was just written.
        const live = S.current
        const sameNote = Boolean(live && (live === cur || (cur.id !== '' && live.id === cur.id)))
        lastSnapshot = snapshotOf({ ...cur, id: saved.id, files: saved.files ?? cur.files })
        if (sameNote) {
          S.current = { ...live, id: saved.id, files: saved.files ?? live.files, updated: saved.updated }
          const stillDirty = snapshotOf(S.current) !== lastSnapshot
          dirtySince = stillDirty ? Date.now() : 0
          S.dirty = stillDirty
          if (stillDirty) scheduleSave(400)  // trailing flush for mid-flight edits
        }
        const d = new Date()
        const pad = (n) => String(n).padStart(2, '0')
        S.status = manual
          ? '已保存'
          : `已自动保存 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
        saveFailures = 0
      } catch (err) {
        saveFailures += 1
        S.error = `保存失败：${err?.message ?? err}`
        // A few quiet retries for autosave; manual saves surface as-is and
        // any further edit re-arms the timer regardless.
        if (!manual && saveFailures < 3) scheduleSave(5000)
      } finally {
        saveInFlight = false
        S.saving = false
        emit()
      }
      if (saveQueued) {
        saveQueued = false
        const queuedManual = saveQueuedManual
        saveQueuedManual = false
        await saveNote({ manual: queuedManual })
      }
      await Promise.all([reloadList(), reloadTags()])
      emit()
    }
    /* autosave:end ------------------------------------------------------ */

    async function newNote() {
      // Persist the previous note before abandoning it.
      if (S.current && dirtySince !== 0) await flushSave()
      // 正在按某个标签筛选时，新笔记默认带上这个标签——
      // 在该标签视图下点「新建笔记」，写完保存即归入当前分类。
      const seedTags = S.tagFilter.length > 0 ? [...S.tagFilter] : []
      S.current = { id: '', title: '', body: '', tags: seedTags }
      S.view = 'edit'
      markClean()
      S.status = seedTags.length > 0
        ? `新建笔记：已默认挂上标签「${seedTags.join('、')}」`
        : '新建笔记：填好标题后保存'
      emit()
    }

    /**
     * 标签筛选单选：选中一个；再点同一个取消，点另一个则切换到它。
     * 选中标签时默认打开该标签列表最上方的笔记（置顶笔记优先，正好是
     * 用户排到最前面、最想看的那篇）；取消筛选则保持当前笔记不动。
     */
    function toggleTag(tag) {
      const wasOn = S.tagFilter.includes(tag)
      S.tagFilter = wasOn ? [] : [tag]
      emit()
      void reloadList().then((data) => {
        if (wasOn) return
        const list = Array.isArray(data) ? data : S.notes
        const top = list[0]
        // 列表为空或顶部已是当前笔记时无需动作
        if (top && top.id !== S.current?.id) void openNote(top.id)
      })
    }

    /* 阅读偏好切换：密度 / 字号 -------------------------------------------- */

    function toggleDensity() {
      S.density = S.density === 'cozy' ? 'compact' : 'cozy'
      savePref(DENSITY_KEY, S.density)
      emit()
    }

    function cycleFont() {
      S.font = S.font === 's' ? 'm' : S.font === 'm' ? 'l' : 's'
      savePref(FONT_KEY, S.font)
      emit()
    }

    const fontLabel = () => (S.font === 's' ? '小' : S.font === 'l' ? '大' : '中')

    function setAnnColor(value) {
      const color = normalizeAnnColor(value)
      if (color === S.annColor) return
      S.annColor = color
      savePref(ANN_COLOR_KEY, color)
      emit()
    }

    const hostHint = (err) =>
      /unknown method/i.test(String(err?.message ?? err))
        ? '（宿主侧未加载新接口 —— 完全退出并重启 dsh 后可用）'
        : ''

    /** 小浮层输入：自定义新标签（可提前建好，之后随时加进笔记）。 */
    function promptAddTag(x, y) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'
      const input = document.createElement('input')
      input.className = 'kb-menu-input'
      input.placeholder = '逗号可批量添加'
      input.addEventListener('keydown', async (ev) => {
        ev.stopPropagation()
        if (ev.key === 'Escape') { closeNoteMenu(); return }
        if (ev.key !== 'Enter') return
        const name = input.value.trim()
        if (name === '') return
        closeNoteMenu()
        try {
          const res = await rpc('addTag', { name })
          const added = res?.added ?? []
          S.status = added.length > 0 ? `已添加标签：${added.join('、')}` : '标签已存在'
          await reloadTags()
        } catch (err) {
          S.error = `添加标签失败：${err?.message ?? err}${hostHint(err)}`
        }
        emit()
      })
      noteMenu.appendChild(input)
      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
      input.focus()
    }

    /** 删除标签：即点即删，从标签栏与所有笔记中一并移除。 */
    async function removeTagEverywhere(tag) {
      telog('rte remove enter: ' + tag)
      S.busy = true
      emit()
      try {
        const res = await rpc('removeTag', { name: tag })
        S.status = `已删除标签「${tag}」${res?.removedFromNotes ? `（${res.removedFromNotes} 篇笔记已更新）` : ''}`
        if (S.tagFilter.includes(tag)) S.tagFilter = S.tagFilter.filter((t) => t !== tag)
        await Promise.all([reloadTags(), reloadList()])
      } catch (err) {
        S.error = `删除标签失败：${err?.message ?? err}${hostHint(err)}`
      } finally {
        S.busy = false
        emit()
      }
    }

    /** 重命名标签：注册表与所有绑定笔记一次性同步到新名字。 */
    async function renameTagEverywhere(from, to) {
      telog('rte enter: ' + JSON.stringify(from) + ' -> ' + JSON.stringify(to))
      S.busy = true
      telog('rte busy set')
      try { emit(); telog('rte emit ok') } catch (err) {
        telog('rte EMIT THREW: ' + ((err && err.stack) || (err?.message ?? err)))
      }
      try {
        telog('rename rpc: ' + JSON.stringify(from) + ' -> ' + JSON.stringify(to))
        const res = await rpc('renameTag', { from, to })
        telog('rename rpc ok n=' + (res?.renamedInNotes ?? 0))
        const n = res?.renamedInNotes ?? 0
        S.status = `标签「${from}」已重命名为「${to}」${n > 0 ? `（${n} 篇笔记已同步）` : ''}`
        if (S.tagFilter.some((t) => t.toLowerCase() === from.toLowerCase())) S.tagFilter = [to]
        if (S.current && (S.current.tags ?? []).some((t) => t.toLowerCase() === from.toLowerCase())) {
          S.current = { ...S.current, tags: (S.current.tags ?? []).map((t) => (t.toLowerCase() === from.toLowerCase() ? to : t)) }
        }
        await Promise.all([reloadTags(), reloadList()])
      } catch (err) {
        telog('rename rpc FAIL: ' + (err?.message ?? err))
        console.log(`${TAG} tag rename FAILED:`, err?.message ?? err)
        S.error = `重命名标签失败：${err?.message ?? err}${hostHint(err)}`
      } finally {
        S.busy = false
        emit()
      }
    }

    /** Fire-and-forget diagnostic line to the host trace log (desktop shell has no readable console). */
    const telog = (line) => {
      try {
        const p = rpc('traceLog', { line })
        if (p && typeof p.catch === 'function') p.catch(() => {})
      } catch { /* diagnostics never break the flow */ }
    }

    /** 右键标签：重命名 / 删除（删除即从标签栏与所有笔记一并移除）。 */
    function openTagMenu(tag, x, y) {
      telog('tag menu open: ' + tag)
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'
      const addItem = (label, onClick, cls, keepOpen) => {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = cls ? `kb-menu-item ${cls}` : 'kb-menu-item'
        btn.textContent = label
        btn.addEventListener('click', () => {
          if (!keepOpen) closeNoteMenu()
          onClick()
        })
        noteMenu.appendChild(btn)
        return btn
      }
      const addSep = () => {
        const sep = document.createElement('div')
        sep.className = 'kb-menu-sep'
        noteMenu.appendChild(sep)
      }
      /** Swap the menu contents in place (rename prompt). */
      const replaceMenu = (build) => {
        noteMenu.innerHTML = ''
        build()
      }
      addItem('重命名', () => {
        telog('rename item clicked: ' + tag)
        try {
          replaceMenu(() => {
            const input = document.createElement('input')
            input.className = 'kb-menu-input'
            input.value = tag
            let cancelled = false
            let done = false
            const commit = async () => {
              if (done) return
              done = true
              const next = input.value.trim()
              telog('commit: ' + JSON.stringify(tag) + ' -> ' + JSON.stringify(next))
              closeNoteMenu()
              if (next === '' || next === tag) return
              await renameTagEverywhere(tag, next)
            }
            input.addEventListener('keydown', (ev) => {
              ev.stopPropagation()
              if (ev.key === 'Enter' || ev.key === 'Escape') telog(`keydown key=${ev.key} composing=${ev.isComposing} kc=${ev.keyCode}`)
              // IME 组合中的 Enter 是确认候选词，不当作提交
              if (ev.isComposing || ev.keyCode === 229) return
              if (ev.key === 'Enter') Promise.resolve(commit()).catch((err) => telog('commit THREW: ' + ((err && err.stack) || (err?.message ?? err))))
              else if (ev.key === 'Escape') { cancelled = true; closeNoteMenu() }
            })
            // 点到菜单外：改了名字视作确认提交，没改就收起
            input.addEventListener('blur', () => {
              telog(`blur value=${JSON.stringify(input.value)} done=${done} cancelled=${cancelled}`)
              if (cancelled || done) { closeNoteMenu(); return }
              if (input.value.trim() !== tag) Promise.resolve(commit()).catch((err) => telog('commit(blur) THREW: ' + ((err && err.stack) || (err?.message ?? err))))
              else closeNoteMenu()
            }, { once: true })
            const hint = document.createElement('div')
            hint.className = 'kb-menu-note'
            hint.textContent = '回车确认 · Esc 取消'
            noteMenu.appendChild(input)
            noteMenu.appendChild(hint)
            input.focus()
            input.select()
            telog('rename prompt opened focused=' + (document.activeElement === input))
          })
        } catch (err) {
          telog('rename prompt ERROR: ' + (err?.message ?? err))
          closeNoteMenu()
        }
      }, null, true)
      addSep()
      addItem('删除标签（从所有笔记移除）', () => { telog('remove item clicked: ' + tag); removeTagEverywhere(tag) }, 'kb-menu-danger')

      document.body.appendChild(noteMenu)
      const rect = noteMenu.getBoundingClientRect()
      noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
      noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
    }

    /**
     * 标签选择面板：列出标签栏里的全部标签（本篇已有的除外）点选即加；
     * 顶部输入框可搜可选，输入新名字回车直接创建并挂到当前笔记上。
     */
    function openTagPicker(x, y) {
      closeNoteMenu()
      noteMenu = document.createElement('div')
      noteMenu.className = 'kb-menu'
      noteMenu.style.width = '260px'
      const have = new Set((S.current?.tags ?? []).map((t) => t.toLowerCase()))
      const input = document.createElement('input')
      input.className = 'kb-menu-input'
      input.placeholder = '搜索或新建标签'
      const listWrap = document.createElement('div')
      listWrap.className = 'kb-menu-list'
      const applyTag = async (name) => {
        if (!S.current) return
        touch({ tags: [...new Set([...(S.current.tags ?? []), name])] })
        try { await rpc('addTag', { name }) } catch { /* 已存在或宿主未更新时忽略，笔记照常打标 */ }
      }
      const renderList = (q) => {
        listWrap.innerHTML = ''
        const all = S.tags.map((t) => t.tag).filter((t) => !have.has(t.toLowerCase()))
        const items = (q ? all.filter((t) => t.toLowerCase().includes(q.toLowerCase())) : all).slice(0, 12)
        if (items.length === 0) {
          const empty = document.createElement('div')
          empty.className = 'kb-menu-note'
          empty.textContent = q ? `回车创建「${q}」` : '标签列表里的标签都已在本文'
          listWrap.appendChild(empty)
        }
        for (const t of items) {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'kb-menu-item'
          btn.textContent = t
          btn.addEventListener('click', () => { applyTag(t); closeNoteMenu() })
          listWrap.appendChild(btn)
        }
      }
      input.addEventListener('keydown', (ev) => {
        ev.stopPropagation()
        if (ev.key === 'Escape') { closeNoteMenu(); return }
        if (ev.key !== 'Enter') return
        const name = input.value.trim()
        if (name === '') return
        applyTag(name)
        closeNoteMenu()
      })
      const place = () => {
        if (!noteMenu) return
        const rect = noteMenu.getBoundingClientRect()
        noteMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`
        noteMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`
      }
      input.addEventListener('input', () => { renderList(input.value.trim()); place() })
      noteMenu.append(input, listWrap)
      document.body.appendChild(noteMenu)
      renderList('')
      place()
      reloadTags().then(() => { if (noteMenu) { renderList(input.value.trim()); place() } })
      input.focus()
    }

    function touch(patch) {
      S.current = { ...S.current, ...patch }
      markDirty()
      scheduleSave()
      emit()
    }

    /* ------------------------------------------------------------------ */
    /* math assets — KaTeX, fetched only when a note actually has a formula */
    /* 公式不是每篇笔记都有，所以脚本与样式按需加载：宿主从 lib/assets 同源发  */
    /* 出（/_dsh/dsh-hand-note/asset/…），字体随 katex.min.css 一并提供。   */
    /* ------------------------------------------------------------------ */

    const KATEX_JS_URL = API + '/asset/katex/katex.min.js'
    const KATEX_CSS_URL = API + '/asset/katex/katex.min.css'

    /** 0 未开始 · 1 加载中 · 2 可用 · 3 失败（按源码降级，内容不丢）。 */
    let katexState = (typeof window !== 'undefined' && window.katex && typeof window.katex.renderToString === 'function') ? 2 : 0
    let katexWaiters = []
    const katexLib = () => (typeof window === 'undefined' ? undefined : window.katex)
    const katexReady = () => !!katexLib() && typeof katexLib().renderToString === 'function'

    function katexNotify() {
      const list = katexWaiters
      katexWaiters = []
      list.forEach((fn) => {
        try { fn() } catch { /* 订阅方自身异常不影响其它组件 */ }
      })
    }

    function ensureKatex() {
      if (typeof document === 'undefined' || katexState !== 0) return
      katexState = 1
      const finish = (ok) => {
        katexState = ok && katexReady() ? 2 : 3
        katexNotify()
      }
      if (!document.querySelector('link[data-plugin="dsh-hand-note-katex"]')) {
        const link = document.createElement('link')
        link.setAttribute('data-plugin', 'dsh-hand-note-katex')
        link.rel = 'stylesheet'
        link.href = KATEX_CSS_URL
        document.head.appendChild(link)
      }
      if (katexReady()) { finish(true); return }
      const existing = document.querySelector('script[data-plugin="dsh-hand-note-katex"]')
      const script = existing ?? document.createElement('script')
      if (!existing) {
        script.setAttribute('data-plugin', 'dsh-hand-note-katex')
        script.src = KATEX_JS_URL
        script.async = true
      }
      script.addEventListener('load', () => finish(true), { once: true })
      script.addEventListener('error', () => finish(false), { once: true })
      if (!existing) document.head.appendChild(script)
    }

    /**
     * 组件侧订阅：KaTeX 落地后重渲染一次，并把当前状态交给 memo 当依赖。
     * needed=false 的笔记永远不触发下载。
     */
    function useKatex(needed) {
      const [, setTick] = useState(0)
      useEffect(() => {
        if (!needed || katexState === 2 || katexState === 3) return undefined
        const bump = () => setTick((n) => n + 1)
        katexWaiters.push(bump)
        ensureKatex()
        return () => { katexWaiters = katexWaiters.filter((fn) => fn !== bump) }
      }, [needed])
      return katexState
    }

    /** 粗判正文里有没有公式：只决定要不要下载 KaTeX。 */
    function mdHasMath(src) {
      const s = String(src ?? '')
      if (s.indexOf('\\(') !== -1 || s.indexOf('\\[') !== -1) return true
      // 单个 $ 也可能只是货币；成对、且两端不贴空白，才算公式
      return /\$[^\s$][^$\n]*\$/.test(s)
    }

    /**
     * 一个公式节点。KaTeX 就绪时输出它自己的 HTML（trust:false，公式命令带不进
     * markup）；未就绪或渲染失败时显示 TeX 源码占位，加载完再替换。
     */
    function mdMathNode(tex, displayMode, key) {
      const source = String(tex ?? '').replace(/^\s+|\s+$/g, '')
      const lib = katexState === 2 ? katexLib() : undefined
      if (source !== '' && lib && typeof lib.renderToString === 'function') {
        try {
          const html = lib.renderToString(source, {
            displayMode: !!displayMode,
            throwOnError: false,
            strict: false,
            trust: false,
            output: 'htmlAndMathml'
          })
          return h('span', {
            key,
            className: displayMode ? 'kb-md-math kb-md-math-display' : 'kb-md-math',
            dangerouslySetInnerHTML: { __html: html }
          })
        } catch { /* 退回源码占位 */ }
      }
      return h('code', { key, className: 'kb-md-math-pending', title: 'LaTeX' }, source)
    }

    /** 行内 $…$ → { tex, end }，不成立就返回 null 让 $ 当普通字符。 */
    function mdInlineDollar(s, start) {
      const next = s[start + 1]
      // 开 $ 后必须紧跟非空白；"$$" 的开头留给块级公式。
      if (next === undefined || next === '$' || /\s/.test(next)) return null
      let i = start + 1
      while (i < s.length) {
        const ch = s[i]
        if (ch === '\\') { i += 2; continue }
        if (ch === '`') return null
        if (ch === '$') {
          if (/\s/.test(s[i - 1] ?? '')) return null
          if (/[0-9]/.test(s[i + 1] ?? '')) return null
          return { tex: s.slice(start + 1, i), end: i + 1 }
        }
        i += 1
      }
      return null
    }

    /** 块级公式：$$…$$ 或 \[…\]，单行与跨行都收。 */
    function mdBlockMathAt(lines, start) {
      const first = String(lines[start] ?? '')
      const isDollar = /^\s*\$\$/.test(first)
      const isBracket = /^\s*\\\[/.test(first)
      if (!isDollar && !isBracket) return null
      const open = isDollar ? '$$' : '\\['
      const close = isDollar ? '$$' : '\\]'
      const afterOpen = first.slice(first.indexOf(open) + open.length)
      const sameLine = afterOpen.indexOf(close)
      if (sameLine !== -1) {
        return { tex: afterOpen.slice(0, sameLine), end: start + 1, rest: afterOpen.slice(sameLine + close.length) }
      }
      const buf = [afterOpen]
      let i = start + 1
      while (i < lines.length) {
        const line = String(lines[i] ?? '')
        const at = line.indexOf(close)
        if (at !== -1) {
          buf.push(line.slice(0, at))
          return { tex: buf.join('\n'), end: i + 1, rest: line.slice(at + close.length) }
        }
        buf.push(line)
        i += 1
      }
      return null
    }

    /* ------------------------------------------------------------------ */
    /* markdown — zero-dependency renderer producing React elements        */
    /* (no innerHTML anywhere except the KaTeX node above: every token     */
    /*  becomes a real element, so note content cannot inject markup)      */
    /* md:begin                                                           */
    /* ------------------------------------------------------------------ */

    const MD_FENCE_RE = /^\s*(`{3,}|~{3,})\s*(\S*)\s*$/
    const MD_HEADING_RE = /^(#{1,6})\s+(.+)$/
    const MD_HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/
    const MD_LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
    const MD_TASK_RE = /^\[([ xX])\]\s*/

    const mdIndentOf = (line) => (/^\s*/.exec(line)[0] ?? '').length

    /** Strip the smallest common leading indent (nested list content). */
    function mdDedent(lines) {
      let min = Infinity
      for (const l of lines) {
        if (!/^\s*$/.test(l)) min = Math.min(min, mdIndentOf(l))
      }
      if (!Number.isFinite(min)) min = 0
      return lines.map((l) => l.slice(Math.min(min, mdIndentOf(l))))
    }

    /** Split a table row into trimmed cells, honouring `\|`. */
    function mdSplitRow(line) {
      let s = String(line).trim()
      if (s.startsWith('|')) s = s.slice(1)
      if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
      const cells = []
      let cur = ''
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === '\\' && s[i + 1] === '|') { cur += '|'; i += 1; continue }
        if (s[i] === '|') { cells.push(cur.trim()); cur = ''; continue }
        cur += s[i]
      }
      cells.push(cur.trim())
      return cells
    }

    function mdIsTableSep(line) {
      if (!line || !line.includes('-') || !line.includes('|')) return false
      const cells = mdSplitRow(line)
      return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c))
    }

    /** Inline markdown → array of React nodes / strings. */
    function mdInline(src) {
      const nodes = []
      let text = ''
      const flush = () => { if (text !== '') { nodes.push(text); text = '' } }
      const s = String(src ?? '')
      let i = 0
      while (i < s.length) {
        const ch = s[i]
        if (ch === '`') {
          const run = (/`+/.exec(s.slice(i)) ?? ['`'])[0]
          const end = s.indexOf(run, i + run.length)
          if (end !== -1) {
            flush()
            nodes.push(h('code', { className: 'kb-md-code', key: `c${nodes.length}` },
              s.slice(i + run.length, end).replace(/^ | $/g, '')))
            i = end + run.length
            continue
          }
          text += ch; i += 1; continue
        }
        if (ch === '\\') {
          if (s[i + 1] === '(') {
            const close = s.indexOf('\\)', i + 2)
            if (close !== -1) {
              flush()
              nodes.push(mdMathNode(s.slice(i + 2, close), false, 'm' + nodes.length))
              i = close + 2
              continue
            }
          }
          // 其余反斜杠转义：\$ 是美元符号、\_ 是下划线，别让它们变成公式
          if ('$*_~`[]()\\'.includes(s[i + 1] ?? '')) { text += s[i + 1]; i += 2; continue }
          text += ch; i += 1; continue
        }
        if (ch === '$') {
          const inlineMath = mdInlineDollar(s, i)
          if (inlineMath) {
            flush()
            nodes.push(mdMathNode(inlineMath.tex, false, 'm' + nodes.length))
            i = inlineMath.end
            continue
          }
          text += ch; i += 1; continue
        }
        if (ch === '*') {
          if (s[i + 1] === '*') {
            const end = s.indexOf('**', i + 2)
            if (end > i + 2) {
              flush()
              nodes.push(h('strong', { key: `b${nodes.length}` }, ...mdInline(s.slice(i + 2, end))))
              i = end + 2
              continue
            }
            text += '**'; i += 2; continue
          }
          const end = s.indexOf('*', i + 1)
          if (end > i + 1 && s[i + 1] !== ' ' && s[end - 1] !== ' ') {
            flush()
            nodes.push(h('em', { key: `i${nodes.length}` }, ...mdInline(s.slice(i + 1, end))))
            i = end + 1
            continue
          }
          text += ch; i += 1; continue
        }
        if (ch === '~' && s[i + 1] === '~') {
          const end = s.indexOf('~~', i + 2)
          if (end > i + 2) {
            flush()
            nodes.push(h('del', { key: `d${nodes.length}` }, ...mdInline(s.slice(i + 2, end))))
            i = end + 2
            continue
          }
          text += ch; i += 1; continue
        }
        if (ch === '!' && s[i + 1] === '[') {
          const close = s.indexOf(']', i + 2)
          if (close !== -1 && s[close + 1] === '(') {
            const closeP = s.indexOf(')', close + 2)
            if (closeP !== -1) {
              const url = s.slice(close + 2, closeP).trim().split(/\s+/)[0]
              const alt = s.slice(i + 2, close)
              flush()
              nodes.push(h('a', {
                className: 'kb-md-a', key: `img${nodes.length}`,
                href: url, target: '_blank', rel: 'noreferrer noopener', title: alt
              }, `🖼 ${alt || url}`))
              i = closeP + 1
              continue
            }
          }
          text += ch; i += 1; continue
        }
        if (ch === '[') {
          const close = s.indexOf(']', i + 1)
          if (close !== -1 && s[close + 1] === '(') {
            const closeP = s.indexOf(')', close + 2)
            if (closeP !== -1) {
              const url = s.slice(close + 2, closeP).trim().split(/\s+/)[0]
              const label = s.slice(i + 1, close)
              flush()
              nodes.push(h('a', {
                className: 'kb-md-a', key: `a${nodes.length}`,
                href: url, target: '_blank', rel: 'noreferrer noopener'
              }, ...(label ? mdInline(label) : [url])))
              i = closeP + 1
              continue
            }
          }
          text += ch; i += 1; continue
        }
        if (ch === 'h' && (i === 0 || /[\s(]/.test(s[i - 1]))) {
          const m = (/^https?:\/\/[^\s<>"'）)\]]+/.exec(s.slice(i)) ?? [])[0]
          if (m) {
            const url = m.replace(/[.,;:!?)\]」』】。，；！？、]+$/, '')
            flush()
            nodes.push(h('a', {
              className: 'kb-md-a', key: `l${nodes.length}`,
              href: url, target: '_blank', rel: 'noreferrer noopener'
            }, url))
            i += url.length
            continue
          }
        }
        text += ch; i += 1
      }
      flush()
      return nodes
    }

    /** One paragraph = several source lines joined with <br/>. */
    function mdInlineLines(lines, keyBase) {
      const out = []
      lines.forEach((line, idx) => {
        if (idx > 0) out.push(h('br', { key: `${keyBase}br${idx}` }))
        out.push(...mdInline(line))
      })
      return out
    }

    function mdTaskItem(text) {
      const m = MD_TASK_RE.exec(text)
      if (!m) return null
      return { done: m[1] !== ' ', rest: text.slice(m[0].length) }
    }

    /** Block-level parse: line array → React nodes. */
    function mdBlocks(lines, keyBase = 'b') {
      const out = []
      let i = 0
      const n = lines.length
      const key = () => `${keyBase}${out.length}`
      while (i < n) {
        const line = lines[i]
        if (/^\s*$/.test(line)) { i += 1; continue }

        const fenceM = MD_FENCE_RE.exec(line)
        if (fenceM) {
          const openCh = fenceM[1][0]
          const openLen = fenceM[1].length
          const closeRe = new RegExp(`^\\s*\\${openCh}{${openLen},}\\s*$`)
          const buf = []
          i += 1
          while (i < n && !closeRe.test(lines[i])) { buf.push(lines[i]); i += 1 }
          i += 1 // consume the closing fence (or run past EOF)
          while (buf.length > 0 && /^\s*$/.test(buf[buf.length - 1])) buf.pop()
          out.push(h('pre', { className: 'kb-md-pre', key: key() },
            fenceM[2] ? h('span', { className: 'kb-md-lang', key: 'lang' }, fenceM[2]) : null,
            h('code', { key: 'code' }, buf.join('\n'))
          ))
          continue
        }

        const blockMath = mdBlockMathAt(lines, i)
        if (blockMath) {
          out.push(h('div', { className: 'kb-md-mathblock', key: key() },
            mdMathNode(blockMath.tex, true, 'k')))
          // 闭括号后面同一行还有正文时别丢掉，单独成段
          const rest = String(blockMath.rest ?? '').trim()
          if (rest !== '') out.push(h('p', { className: 'kb-md-p', key: key() }, ...mdInline(rest)))
          i = blockMath.end
          continue
        }

        const headM = MD_HEADING_RE.exec(line)
        if (headM) {
          const lvl = headM[1].length
          const textH = headM[2].replace(/\s+#+\s*$/, '')
          out.push(h(`h${lvl}`, { className: `kb-md-h${lvl}`, key: key() }, ...mdInline(textH)))
          i += 1
          continue
        }

        if (MD_HR_RE.test(line)) {
          out.push(h('hr', { className: 'kb-md-hr', key: key() }))
          i += 1
          continue
        }

        if (/^\s*>/.test(line)) {
          const buf = []
          while (i < n && /^\s*>/.test(lines[i])) {
            buf.push(lines[i].replace(/^\s*>\s?/, ''))
            i += 1
          }
          out.push(h('blockquote', { className: 'kb-md-quote', key: key() },
            ...mdBlocks(buf, `${key}q`)))
          continue
        }

        if (line.includes('|') && i + 1 < n && mdIsTableSep(lines[i + 1])) {
          const header = mdSplitRow(line)
          const aligns = mdSplitRow(lines[i + 1]).map((c) => {
            const left = c.startsWith(':')
            const right = c.endsWith(':')
            return left && right ? 'center' : right ? 'right' : 'left'
          })
          i += 2
          const rows = []
          while (i < n && lines[i].includes('|') && !/^\s*$/.test(lines[i]) && !MD_FENCE_RE.test(lines[i])) {
            rows.push(mdSplitRow(lines[i]))
            i += 1
          }
          const cell = (txt, ci, Tag, cls, rk) => h(Tag, {
            className: cls, key: `${rk}c${ci}`,
            style: { textAlign: aligns[ci] ?? 'left' }
          }, ...mdInline(txt))
          out.push(h('table', { className: 'kb-md-table', key: key() },
            h('thead', { key: 'th' },
              h('tr', { key: 'thr' }, ...header.map((c, ci) => cell(c, ci, 'th', 'kb-md-th', 'th')))),
            h('tbody', { key: 'tb' },
              ...rows.map((r, ri) => h('tr', { key: `tr${ri}` },
                ...header.map((_, ci) => cell(r[ci] ?? '', ci, 'td', 'kb-md-td', `tr${ri}`)))))
          ))
          continue
        }

        const listM = MD_LIST_RE.exec(line)
        if (listM) {
          const baseIndent = listM[1].length
          // A list keeps one marker family: "- a" then "1. b" starts a NEW list.
          const listOrdered = /\d/.test(listM[2][0])
          const items = []
          while (i < n) {
            const cur = lines[i]
            if (/^\s*$/.test(cur)) {
              const nxt = lines[i + 1] ?? ''
              const nm = MD_LIST_RE.exec(nxt)
              if (nm && mdIndentOf(nxt) >= baseIndent && /\d/.test(nm[2][0]) === listOrdered) { i += 1; continue }
              break
            }
            const m = MD_LIST_RE.exec(cur)
            if (m) {
              if (m[1].length < baseIndent) break
              if (m[1].length === baseIndent) {
                if (/\d/.test(m[2][0]) !== listOrdered) break
                items.push({ ordered: listOrdered, text: m[3], cont: [] })
                i += 1
                continue
              }
              // deeper indent: nested list / item continuation
              items[items.length - 1].cont.push(cur)
              i += 1
              continue
            }
            if (items.length === 0) break
            items[items.length - 1].cont.push(cur)
            i += 1
          }
          out.push(h(listOrdered ? 'ol' : 'ul',
            { className: listOrdered ? 'kb-md-ol' : 'kb-md-ul', key: key() },
            ...items.map((it, idx) => {
              const kids = []
              const task = mdTaskItem(it.text)
              if (task) {
                kids.push(h('input', {
                  className: 'kb-md-check', key: 'chk', type: 'checkbox',
                  checked: task.done, disabled: true
                }))
              }
              const body = task ? task.rest : it.text
              if (body !== '') kids.push(...mdInline(body))
              if (it.cont.length > 0) {
                kids.push(...mdBlocks(mdDedent(it.cont), `${key}L${idx}`))
              }
              return h('li', { className: 'kb-md-li', key: `li${idx}` }, ...kids)
            })
          ))
          continue
        }

        // paragraph: gather until a blank line or another block starter
        const buf = [line]
        i += 1
        while (i < n) {
          const cur = lines[i]
          if (/^\s*$/.test(cur) || MD_FENCE_RE.test(cur) || MD_HEADING_RE.test(cur)
            || MD_HR_RE.test(cur) || /^\s*>/.test(cur) || MD_LIST_RE.test(cur)
            || mdBlockMathAt(lines, i)
            || (cur.includes('|') && i + 1 < n && mdIsTableSep(lines[i + 1]))) break
          buf.push(cur)
          i += 1
        }
        out.push(h('p', { className: 'kb-md-p', key: key() }, ...mdInlineLines(buf, `${key}p`)))
      }
      return out
    }

    /* ---- annotations: text ranges over rendered markdown ---------------- */

    const ANN_HIGHLIGHT = 'kb-ann'
    const ANN_HIGHLIGHT_ACTIVE = 'kb-ann-active'

    function annHighlightSupported() {
      return typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function'
    }

    /** 把渲染后的 Markdown 展平成 textContent + 每个文本节点的起始偏移。 */
    function annTextIndex(container) {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          const parent = node.parentElement
          if (!parent || !node.nodeValue) return NodeFilter.FILTER_REJECT
          if (parent.closest('.katex-mathml,script,style')) return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_ACCEPT
        }
      })
      const nodes = []
      let text = ''
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push({ node, start: text.length })
        text += node.nodeValue
      }
      return { text, nodes }
    }

    /** 文本节点内 offset → 容器 textContent 偏移。 */
    function annOffsetOf(container, node, offset) {
      if (!node || node.nodeType !== 3) return -1
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
        acceptNode(current) {
          const parent = current.parentElement
          if (!parent || !current.nodeValue) return NodeFilter.FILTER_REJECT
          if (parent.closest('.katex-mathml,script,style')) return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_ACCEPT
        }
      })
      let total = 0
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current === node) return total + Math.min(offset, current.nodeValue.length)
        total += current.nodeValue.length
      }
      return -1
    }

    function annRangeAt(index, start, end) {
      let first = null
      let last = null
      for (const item of index.nodes) {
        const len = item.node.nodeValue.length
        if (!first && start <= item.start + len) first = { node: item.node, offset: Math.max(0, start - item.start) }
        if (!last && end <= item.start + len) last = { node: item.node, offset: Math.max(0, end - item.start) }
      }
      if (!first || !last) return null
      const range = document.createRange()
      try {
        range.setStart(first.node, Math.min(first.offset, first.node.nodeValue.length))
        range.setEnd(last.node, Math.min(last.offset, last.node.nodeValue.length))
      } catch {
        return null
      }
      return range
    }

    /** 在整段纯文本里找 quote：上下文匹配优先，其次离保存位置最近。 */
    function annSpotOf(text, ann) {
      const quote = String(ann.quote ?? '')
      if (quote === '') return null
      let best = null
      let bestScore = Infinity
      let from = 0
      while (from <= text.length - quote.length) {
        const at = text.indexOf(quote, from)
        if (at === -1) break
        let score = Math.min(5, Math.abs(at - Number(ann.start || 0)) / 200)
        if (ann.prefix && !text.slice(Math.max(0, at - ann.prefix.length), at).endsWith(ann.prefix)) score += 8
        if (ann.suffix && !text.slice(at + quote.length, at + quote.length + ann.suffix.length).startsWith(ann.suffix)) score += 8
        if (score < bestScore) { bestScore = score; best = at }
        from = at + 1
      }
      return best === null ? null : { start: best, end: best + quote.length }
    }

    /** 在正文上覆盖 WPS 风格高亮，并在右侧留白画虚线批注气泡。 */
    function annPaintMarks(container, layer, annotations, activeId, options = {}) {
      if (!layer) return
      if (layer.__kbAnnOutside) {
        document.removeEventListener('mousedown', layer.__kbAnnOutside, true)
        layer.__kbAnnOutside = null
      }
      while (layer.firstChild) layer.removeChild(layer.firstChild)
      layer.style.height = ''
      layer.style.width = ''
      if (!container) return
      const list = Array.isArray(annotations) ? annotations : []
      const index = annTextIndex(container)
      const base = container.getBoundingClientRect()
      const showMargin = options.showMargin === true
      const items = []
      for (const ann of list) {
        const spot = annSpotOf(index.text, ann)
        if (!spot) continue
        const range = annRangeAt(index, spot.start, spot.end)
        if (!range) continue
        let rects = []
        try { rects = Array.from(range.getClientRects()) } catch { rects = [] }
        const visible = rects.filter((rect) => rect && rect.width > 0 && rect.height > 0)
        if (visible.length === 0) continue
        for (const rect of visible) {
          const mark = document.createElement('div')
          mark.className = 'kb-ann-mark' + (ann.id === activeId ? ' kb-ann-mark-active' : '')
          mark.style.left = (rect.left - base.left + container.scrollLeft) + 'px'
          mark.style.top = (rect.top - base.top + container.scrollTop) + 'px'
          mark.style.width = rect.width + 'px'
          mark.style.height = rect.height + 'px'
          mark.dataset.annId = ann.id
          layer.appendChild(mark)
        }
        if (showMargin) {
          const first = visible[0]
          items.push({
            ann,
            x: first.right - base.left + container.scrollLeft,
            y: first.top - base.top + container.scrollTop + Math.min(first.height / 2, 10)
          })
        }
      }
      if (!showMargin || items.length === 0) return
      const width = container.clientWidth
      const height = Math.max(container.scrollHeight, container.clientHeight)
      layer.style.width = width + 'px'
      layer.style.height = height + 'px'
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('class', 'kb-ann-lines')
      svg.setAttribute('width', String(width))
      svg.setAttribute('height', String(height))
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height)
      layer.appendChild(svg)
      items.sort((a, b) => a.y - b.y)
      const cardWidth = Math.max(168, Math.min(210, Math.round(width * 0.3)))
      let cursor = 4
      let maxBottom = height
      const editingId = typeof options.editingId === 'string' ? options.editingId : ''
      for (const item of items) {
        const editing = item.ann.id === editingId
        const card = document.createElement('div')
        card.className = 'kb-ann-bubble' + (item.ann.id === activeId ? ' kb-ann-bubble-active' : '') + (editing ? ' kb-ann-bubble-editing' : '')
        card.dataset.annId = item.ann.id
        card.style.width = cardWidth + 'px'
        card.style.right = '10px'
        card.addEventListener('mousedown', (ev) => ev.stopPropagation())
        card.addEventListener('mouseup', (ev) => ev.stopPropagation())
        if (editing) {
          const ta = document.createElement('textarea')
          ta.className = 'kb-ann-bubble-ta'
          ta.value = String(item.ann.comment || '')
          ta.placeholder = '写批注…'
          ta.addEventListener('click', (ev) => ev.stopPropagation())
          card.appendChild(ta)
          const actions = document.createElement('div')
          actions.className = 'kb-ann-bubble-actions'
          const cancel = document.createElement('button')
          cancel.type = 'button'
          cancel.className = 'kb-btn kb-ann-bubble-btn'
          cancel.textContent = '取消'
          cancel.addEventListener('click', (ev) => {
            ev.stopPropagation()
            if (typeof options.onCancelEdit === 'function') options.onCancelEdit()
          })
          const save = document.createElement('button')
          save.type = 'button'
          save.className = 'kb-btn kb-primary kb-ann-bubble-btn'
          save.textContent = '保存'
          save.addEventListener('click', (ev) => {
            ev.stopPropagation()
            if (typeof options.onSaveEdit === 'function') options.onSaveEdit(item.ann.id, ta.value)
          })
          const remove = document.createElement('button')
          remove.type = 'button'
          remove.className = 'kb-btn kb-ann-bubble-btn kb-ann-bubble-danger'
          remove.textContent = '删除'
          remove.addEventListener('click', (ev) => {
            ev.stopPropagation()
            if (typeof options.onDelete === 'function') options.onDelete(item.ann.id)
          })
          actions.appendChild(remove)
          actions.appendChild(cancel)
          actions.appendChild(save)
          card.appendChild(actions)
          const saveOutside = (ev) => {
            if (!card.isConnected) {
              document.removeEventListener('mousedown', saveOutside, true)
              return
            }
            if (card.contains(ev.target)) return
            const nextText = String(ta.value ?? '').trim()
            const currentText = String(item.ann.comment ?? '').trim()
            if (nextText === '') return
            document.removeEventListener('mousedown', saveOutside, true)
            if (layer.__kbAnnOutside === saveOutside) layer.__kbAnnOutside = null
            if (nextText === currentText) {
              if (typeof options.onCancelEdit === 'function') options.onCancelEdit()
              return
            }
            if (typeof options.onSaveEdit === 'function') options.onSaveEdit(item.ann.id, nextText)
          }
          document.addEventListener('mousedown', saveOutside, true)
          layer.__kbAnnOutside = saveOutside
          window.requestAnimationFrame(() => { try { ta.focus() } catch (err) { /* ignore */ } })
        } else {
          const body = document.createElement('div')
          body.className = 'kb-ann-bubble-text'
          body.textContent = String(item.ann.comment || item.ann.quote || '')
          card.appendChild(body)
          card.addEventListener('click', (ev) => {
            ev.stopPropagation()
            if (typeof options.onEdit === 'function') options.onEdit(item.ann.id)
          })
        }
        layer.appendChild(card)
        const cardHeight = card.offsetHeight || 48
        const wanted = Math.max(4, item.y - Math.min(cardHeight / 2, 18))
        const top = Math.max(wanted, cursor)
        card.style.top = top + 'px'
        cursor = top + cardHeight + 8
        maxBottom = Math.max(maxBottom, top + cardHeight + 10)
        const left = width - cardWidth - 10
        const lineY = top + Math.min(cardHeight / 2, 18)
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
        path.setAttribute('d', 'M ' + (item.x + 2) + ' ' + item.y + ' L ' + (left - 8) + ' ' + lineY)
        path.setAttribute('class', 'kb-ann-line' + (item.ann.id === activeId ? ' kb-ann-line-active' : ''))
        svg.appendChild(path)
      }
      if (maxBottom > height) {
        layer.style.height = maxBottom + 'px'
        svg.setAttribute('height', String(maxBottom))
        svg.setAttribute('viewBox', '0 0 ' + width + ' ' + maxBottom)
      }
    }

    /** 兼容旧版辅助：用 CSS Custom Highlight API 高亮；不改 React 生成的 DOM。 */
    function annApplyHighlights(container, annotations, activeId) {
      if (!container || !annHighlightSupported()) return
      CSS.highlights.delete(ANN_HIGHLIGHT)
      CSS.highlights.delete(ANN_HIGHLIGHT_ACTIVE)
      const index = annTextIndex(container)
      const normal = []
      const active = []
      for (const ann of annotations || []) {
        const spot = annSpotOf(index.text, ann)
        if (!spot) continue
        const range = annRangeAt(index, spot.start, spot.end)
        if (!range) continue
        if (ann.id === activeId) active.push(range)
        else normal.push(range)
      }
      if (normal.length) CSS.highlights.set(ANN_HIGHLIGHT, new Highlight(...normal))
      if (active.length) CSS.highlights.set(ANN_HIGHLIGHT_ACTIVE, new Highlight(...active))
    }

    /** 当前选区 → 批注锚点（quote + 前后文 + 渲染文本偏移）。 */
    function annSelection(container) {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) return null
      let start = annOffsetOf(container, range.startContainer, range.startOffset)
      let end = annOffsetOf(container, range.endContainer, range.endOffset)
      if (start < 0 || end < 0 || end <= start) return null
      const index = annTextIndex(container)
      let quote = index.text.slice(start, end)
      const lead = quote.length - quote.trimStart().length
      const trail = quote.length - quote.trimEnd().length
      start += lead
      end -= trail
      quote = index.text.slice(start, end)
      if (quote.trim() === '' || quote.length > 2000) return null
      return {
        quote,
        prefix: index.text.slice(Math.max(0, start - 40), start),
        suffix: index.text.slice(end, Math.min(index.text.length, end + 40)),
        start,
        end
      }
    }

    function annAtPoint(container, annotations, x, y) {
      let node = null
      let offset = 0
      if (typeof document.caretRangeFromPoint === 'function') {
        const range = document.caretRangeFromPoint(x, y)
        if (range) { node = range.startContainer; offset = range.startOffset }
      } else if (typeof document.caretPositionFromPoint === 'function') {
        const pos = document.caretPositionFromPoint(x, y)
        if (pos) { node = pos.offsetNode; offset = pos.offset }
      }
      if (!node || !container.contains(node)) return null
      const at = annOffsetOf(container, node, offset)
      if (at < 0) return null
      const index = annTextIndex(container)
      for (const ann of annotations || []) {
        const spot = annSpotOf(index.text, ann)
        if (spot && at >= spot.start && at <= spot.end) return ann
      }
      return null
    }

    function annScrollTo(container, ann) {
      if (!container || !ann) return
      const index = annTextIndex(container)
      const spot = annSpotOf(index.text, ann)
      if (!spot) return
      const range = annRangeAt(index, spot.start, spot.end)
      if (!range) return
      const rect = range.getBoundingClientRect()
      const box = container.getBoundingClientRect()
      container.scrollTop = Math.max(0, container.scrollTop + rect.top - box.top - Math.max(24, container.clientHeight / 2))
    }

    /** Rendered note body; falls back to raw <pre> if parsing ever throws. */
    function MarkdownView(props) {
      const body = String(props.body ?? '')
      // 公式要等 KaTeX 下载完才能排版：状态变化 → 依赖变化 → 重算一次
      const mathState = useKatex(mdHasMath(body))
      const boxRef = useRef(null)
      const annLayerRef = useRef(null)
      const onPickRef = useRef(props.onPickAnnotation)
      onPickRef.current = props.onPickAnnotation
      const annHandlersRef = useRef({})
      annHandlersRef.current = {
        onEdit: props.onEditAnnotation,
        onCancelEdit: props.onCancelEditAnnotation,
        onSaveEdit: props.onSaveAnnotation,
        onDelete: props.onDeleteAnnotation
      }
      const annotationList = React.useMemo(() => (Array.isArray(props.annotations) ? props.annotations : []), [props.annotations])
      const setBoxRef = (node) => {
        boxRef.current = node
        const external = props.containerRef
        if (typeof external === 'function') external(node)
        else if (external) external.current = node
      }
      const nodes = React.useMemo(() => {
        const lines = body.replace(/\r\n?/g, '\n').split('\n')
        try {
          return mdBlocks(lines, 'md')
        } catch (err) {
          console.warn('[kb-lite] markdown render failed, showing raw', err?.message)
          return [h('pre', { className: 'kb-md-pre', key: 'raw' }, body)]
        }
      }, [body, mathState])

      useLayoutEffect(() => {
        const container = boxRef.current
        const layer = annLayerRef.current
        if (!container || !layer) return undefined
        const paint = () => {
          if (props.showAnnotations === false) {
            while (layer.firstChild) layer.removeChild(layer.firstChild)
            if (layer.__kbAnnOutside) {
              document.removeEventListener('mousedown', layer.__kbAnnOutside, true)
              layer.__kbAnnOutside = null
            }
            return
          }
          annPaintMarks(container, layer, annotationList, props.activeAnnId, {
            showMargin: props.showAnnotations !== false,
            editingId: props.editingAnnId,
            onEdit: (id) => { const fn = annHandlersRef.current.onEdit; if (typeof fn === 'function') fn(id) },
            onCancelEdit: () => { const fn = annHandlersRef.current.onCancelEdit; if (typeof fn === 'function') fn() },
            onSaveEdit: (id, text) => { const fn = annHandlersRef.current.onSaveEdit; if (typeof fn === 'function') fn(id, text) },
            onDelete: (id) => { const fn = annHandlersRef.current.onDelete; if (typeof fn === 'function') fn(id) }
          })
        }
        paint()
        let observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(paint)
          observer.observe(container)
        }
        window.addEventListener('resize', paint)
        return () => {
          if (observer) observer.disconnect()
          window.removeEventListener('resize', paint)
          while (layer.firstChild) layer.removeChild(layer.firstChild)
          if (layer.__kbAnnOutside) {
            document.removeEventListener('mousedown', layer.__kbAnnOutside, true)
            layer.__kbAnnOutside = null
          }
        }
      }, [body, mathState, annotationList, props.activeAnnId, props.showAnnotations, props.editingAnnId])

      const onContextMenu = (ev) => {
        if (!props.onAnnotateSelection) return
        if (ev.target?.closest?.('.kb-ann-layer')) return
        const container = boxRef.current
        if (!container) return
        const selection = window.getSelection()
        if (!selection || selection.isCollapsed) return
        const anchor = annSelection(container)
        if (!anchor) return
        ev.preventDefault()
        props.onAnnotateSelection({ ...anchor, x: ev.clientX, y: ev.clientY })
      }
      const onClick = (ev) => {
        if (!props.onPickAnnotation) return
        const selection = window.getSelection()
        if (selection && !selection.isCollapsed) return
        const hit = annAtPoint(boxRef.current, annotationList, ev.clientX, ev.clientY)
        if (hit) props.onPickAnnotation(hit.id)
      }

      const classes = ['kb-md']
      if (props.className) classes.push(props.className)
      if (annotationList.length > 0 && props.showAnnotations !== false) classes.push('kb-ann-margin')
      return h('div', {
        ref: setBoxRef,
        className: classes.join(' '),
        onContextMenu,
        onClick
      }, ...nodes, h('div', { className: 'kb-ann-layer', ref: annLayerRef }))
    }

    /* md:end ------------------------------------------------------------ */

    /* ------------------------------------------------------------------ */
    /* components                                                          */
    /* ------------------------------------------------------------------ */

    function formatTime(iso) {
      if (!iso) return ''
      const d = new Date(iso)
      if (Number.isNaN(d.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    /** Compact relative time for list rows; the full stamp stays in the tooltip. */
    function humanTime(iso) {
      if (!iso) return ''
      const t = new Date(iso).getTime()
      if (Number.isNaN(t)) return ''
      const min = Math.floor((Date.now() - t) / 60000)
      if (min < 1) return '刚刚'
      if (min < 60) return `${min} 分钟前`
      const hr = Math.floor(min / 60)
      if (hr < 24) return `${hr} 小时前`
      const day = Math.floor(hr / 24)
      if (day === 1) return '昨天'
      if (day < 7) return `${day} 天前`
      const d = new Date(iso)
      const pad = (n) => String(n).padStart(2, '0')
      const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`
      return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }

    /** Tiny stroke icon set (currentColor, 24-grid). */
    const Ico = {
      search: () => h('svg', {
        viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round'
      }, h('circle', { cx: 11, cy: 11, r: 7 }), h('path', { d: 'm20 20-3.5-3.5' })),
      plus: () => h('svg', {
        viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2.2, strokeLinecap: 'round'
      }, h('path', { d: 'M12 5v14M5 12h14' })),
      folder: () => h('svg', {
        viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round'
      }, h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }))
    }

    /** 置顶图标：直接用 📌 emoji（未置顶灰阶、悬停或已置顶恢复彩色）。 */
    const PinIco = () => h('span', { className: 'kb-pin-ico', 'aria-hidden': true }, '📌')

    /** 光标在行的上/下半边决定落点在目标之前/之后。 */
    function dropPlaceOf(ev, el) {
      const rect = el.getBoundingClientRect()
      return ev.clientY < rect.top + rect.height / 2 ? 'above' : 'below'
    }

    function NoteRow(props) {
      const note = props.note
      const fileCount = (note.files ?? []).length
      const draggable = !props.selecting && !props.noDrag
      return h('div', {
        className: `kb-item${props.selected ? ' kb-selected' : ''}${props.checked ? ' kb-checked' : ''}${note.pinned ? ' kb-pinned' : ''}${props.dragState ? ` kb-${props.dragState}` : ''}`,
        style: { marginLeft: `${(props.depth ?? 0) * 10}px` },
        onClick: props.onClick,
        draggable,
        onDragStart: (ev) => {
          if (!draggable) return
          ev.stopPropagation()
          ev.dataTransfer.setData(KB_NOTE_MIME, note.id)
          // text/plain 兜底：目录树 drop 逻辑读的是这个
          ev.dataTransfer.setData('text/plain', note.id)
          ev.dataTransfer.effectAllowed = 'move'
          props.onDragState?.('dragging')
        },
        onDragEnd: () => props.onDragState?.(null),
        onDragOver: (ev) => {
          if (!draggable || !props.reorderable) return
          // 只有本插件发起的笔记拖拽才进入排序（外部文件拖拽走导入）
          if (!ev.dataTransfer.types.includes(KB_NOTE_MIME)) return
          ev.preventDefault()
          ev.stopPropagation()
          ev.dataTransfer.dropEffect = 'move'
          const place = dropPlaceOf(ev, ev.currentTarget)
          props.onDragState?.(place === 'above' ? 'drop-above' : 'drop-below')
        },
        onDragLeave: () => { if (props.dragState === 'drop-above' || props.dragState === 'drop-below') props.onDragState?.(null) },
        onDrop: (ev) => {
          if (!draggable || !props.reorderable) return
          if (!ev.dataTransfer.types.includes(KB_NOTE_MIME)) return
          ev.preventDefault()
          ev.stopPropagation()
          const dragId = ev.dataTransfer.getData(KB_NOTE_MIME)
          const place = dropPlaceOf(ev, ev.currentTarget)
          props.onDragState?.(null)
          void reorderNotes(dragId, note.id, place)
        },
        onContextMenu: (ev) => {
          ev.preventDefault()
          openNoteMenu(props.note, ev.clientX, ev.clientY)
        }
      },
        h('div', { className: 'kb-item-top' },
          props.selecting
            ? h('span', { className: `kb-item-check${props.checked ? ' kb-item-check-on' : ''}` }, '✓')
            : null,
          h('div', { className: 'kb-item-title', title: note.title || '未命名笔记' },
            note.title || '未命名笔记'),
          !props.selecting
            ? h('button', {
                className: 'kb-pin',
                title: note.pinned ? '取消置顶' : '置顶到列表最上方',
                onClick: (ev) => { ev.stopPropagation(); togglePinned(note) }
              }, PinIco())
            : null,
          h('span', { className: 'kb-time', title: formatTime(note.updated) }, humanTime(note.updated))
        ),
        note.excerpt ? h('div', { className: 'kb-item-excerpt' }, note.excerpt) : null,
        ((note.tags ?? []).length > 0 || fileCount > 0)
          ? h('div', { className: 'kb-item-meta' },
              ...(note.tags ?? []).slice(0, 4).map((t) =>
                h('span', { key: t, className: 'kb-tag', style: { '--tag-h': String(tagHue(t)) } },
                  h('i', { className: 'kb-dot' }),
                  t)),
              fileCount > 0 ? h('span', { className: 'kb-item-badge' }, `${fileCount} 附件`) : null
            )
          : null
      )
    }

        /**
     * One directory row plus, when expanded, its sub-directories and notes.
     * Dropping a note row onto a directory row moves it there.
     */
    function DirNode(props) {
      const s = useStore()
      const path = props.path
      const depth = props.depth ?? 0
      const open = s.expanded.has(path)
      const kids = childDirsOf(path)
      const notes = notesIn(path)
      const total = notesUnder(path).length

      return h('div', null,
        h('div', {
          className: `kb-tree-row${path === '' ? ' kb-tree-root' : ''}`,
          style: { paddingLeft: `${8 + depth * 14}px` },
          title: path === '' ? '根目录' : path,
          onClick: () => toggleDir(path),
          onDragOver: (ev) => {
            ev.preventDefault()
            ev.dataTransfer.dropEffect = 'move'
            ev.currentTarget.classList.add('kb-drop-target')
          },
          onDragLeave: (ev) => ev.currentTarget.classList.remove('kb-drop-target'),
          onDrop: async (ev) => {
            ev.preventDefault()
            ev.currentTarget.classList.remove('kb-drop-target')
            const id = ev.dataTransfer.getData('text/plain')
            if (!id || notes.some((n) => n.id === id)) return
            S.busy = true
            emit()
            try {
              await rpc('moveNote', { id, dir: path })
              S.status = `已移动到「${dirName(path)}」`
              S.expanded.add(path)
              await Promise.all([reloadList(), reloadDirs(), reloadTags()])
            } catch (err) {
              S.error = `移动失败：${err?.message ?? err}`
            } finally {
              S.busy = false
              emit()
            }
          },
          onContextMenu: (ev) => {
            ev.preventDefault()
            openDirMenu(path, ev.clientX, ev.clientY)
          }
        },
          h('span', { className: 'kb-tree-caret' }, kids.length + notes.length > 0 ? (open ? '▾' : '▸') : '·'),
          h('span', { className: 'kb-tree-name' }, dirName(path)),
          h('span', { className: 'kb-tree-count' }, String(total))
        ),
        open
          ? h('div', null,
              ...kids.map((k) => h(DirNode, { key: k, path: k, depth: depth + 1 })),
              ...notes.map((n) =>
                h(NoteRow, {
                  key: n.id,
                  note: n,
                  depth: depth + 1,
                  selected: s.current?.id === n.id,
                  onClick: () => openNote(n.id)
                })
              )
            )
          : null
      )
    }

    /** Create a subdirectory of `parent`; empty name becomes 新目录, deduped. */
    async function createSubDir(parent, name) {
      const base = String(name ?? '').trim() || '新目录'
      const scope = S.dirs.filter((d) => (parent === '' ? true : d.startsWith(`${parent}/`)))
      const taken = new Set(scope.map((d) => d.split('/').pop()))
      let finalName = base
      let counter = 2
      while (taken.has(finalName)) finalName = `${base} ${counter++}`
      const target = parent === '' ? finalName : `${parent}/${finalName}`
      try {
        await rpc('mkdirDir', { dir: target })
        S.expanded.add(parent)
        S.status = `已创建目录「${finalName}」`
        await reloadDirs()
      } catch (err) {
        S.error = `创建目录失败：${err?.message ?? err}`
      }
      emit()
    }

    /** 右侧批注卡片：点击定位、原地编辑、删除。 */
    function AnnotationCard(props) {
      const ann = props.ann
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState('')
      const startEdit = (ev) => {
        ev.stopPropagation()
        setDraft(String(ann.comment ?? ''))
        setEditing(true)
      }
      const saveEdit = async (ev) => {
        ev.stopPropagation()
        const text = draft.trim()
        if (text === '') return
        const ok = await props.onUpdate(ann.id, text)
        if (ok !== false) setEditing(false)
      }
      return h('div', {
        className: 'kb-anncard' + (props.active ? ' kb-anncard-active' : ''),
        onClick: () => props.onSelect(ann.id)
      },
        h('div', { className: 'kb-anncard-quote', title: ann.quote }, ann.quote),
        editing
          ? h('div', null,
              h('textarea', {
                className: 'kb-annedit',
                value: draft,
                autoFocus: true,
                onClick: (ev) => ev.stopPropagation(),
                onChange: (ev) => setDraft(ev.target.value)
              }),
              h('div', { className: 'kb-anncard-actions' },
                h('button', {
                  className: 'kb-btn',
                  onClick: (ev) => { ev.stopPropagation(); setEditing(false) }
                }, '取消'),
                h('button', {
                  className: 'kb-btn kb-primary',
                  disabled: props.busy || draft.trim() === '',
                  onClick: saveEdit
                }, '保存')
              )
            )
          : h('div', { className: 'kb-anncard-text' }, ann.comment),
        !editing
          ? h('div', { className: 'kb-anncard-meta' },
              h('span', null, formatTime(ann.updated || ann.created)),
              h('span', { className: 'kb-anncard-actions' },
                h('button', { className: 'kb-btn', onClick: startEdit }, '编辑'),
                h('button', {
                  className: 'kb-btn kb-danger',
                  disabled: props.busy,
                  onClick: (ev) => { ev.stopPropagation(); props.onDelete(ann.id) }
                }, '删除')
              )
            )
          : null
      )
    }

    function Editor() {
      const s = useStore()
      const cur = s.current
      // 'edit' shows the raw textarea, 'preview' renders the body as markdown.
      // The choice lives on the store so it survives switching notes.
      const view = s.view === 'preview' ? 'preview' : 'edit'
      const [annotations, setAnnotations] = useState([])
      const [annActive, setAnnActive] = useState('')
      const [annEditId, setAnnEditId] = useState('')
      const [annDraft, setAnnDraft] = useState(null)
      const [annBusy, setAnnBusy] = useState(false)
      const mdRef = useRef(null)
      const curId = cur?.id ?? ''

      useEffect(() => {
        let alive = true
        setAnnotations([])
        setAnnActive('')
        setAnnEditId('')
        setAnnDraft(null)
        if (curId === '') return () => { alive = false }
        rpc('annotations', { id: curId }).then((list) => {
          if (alive && Array.isArray(list)) setAnnotations(list)
        }).catch((err) => {
          if (alive) {
            S.error = '读取批注失败：' + String(err?.message ?? err)
            emit()
          }
        })
        return () => { alive = false }
      }, [curId])

      useEffect(() => {
        if (view === 'preview') return
        setAnnActive('')
        setAnnEditId('')
        setAnnDraft(null)
      }, [view])

      useEffect(() => {
        const onKey = (ev) => {
          if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 's') {
            ev.preventDefault()
            saveNote({ manual: true })
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])

      useEffect(() => {
        const onKey = (ev) => {
          if (ev.key !== 'Escape') return
          if (annDraft) {
            setAnnDraft(null)
            return
          }
          if (annEditId) {
            setAnnEditId('')
            return
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [annEditId, !!annDraft])

      async function reloadAnnotations() {
        const id = cur?.id
        if (!id) return
        try {
          const list = await rpc('annotations', { id })
          if (Array.isArray(list) && S.current?.id === id) setAnnotations(list)
        } catch (err) {
          S.error = '读取批注失败：' + String(err?.message ?? err)
          emit()
        }
      }

      async function saveAnnDraft() {
        if (!cur?.id || !annDraft || annBusy) return
        const comment = String(annDraft.comment ?? '').trim()
        if (comment === '') {
          S.error = '批注内容不能为空'
          emit()
          return
        }
        setAnnBusy(true)
        try {
          await rpc('annotationSave', {
            noteId: cur.id,
            quote: annDraft.quote,
            prefix: annDraft.prefix,
            suffix: annDraft.suffix,
            start: annDraft.start,
            end: annDraft.end,
            comment
          })
          await reloadAnnotations()
          setAnnDraft(null)
          setAnnActive('')
          S.status = '批注已保存'
          window.getSelection()?.removeAllRanges()
        } catch (err) {
          S.error = '保存批注失败：' + String(err?.message ?? err)
        } finally {
          setAnnBusy(false)
          emit()
        }
      }

      async function updateAnn(id, comment) {
        const old = annotations.find((item) => item.id === id)
        if (!cur?.id || !old) return false
        const text = String(comment ?? '').trim()
        if (text === '') return false
        setAnnBusy(true)
        try {
          await rpc('annotationSave', {
            noteId: cur.id,
            id,
            quote: old.quote,
            prefix: old.prefix,
            suffix: old.suffix,
            start: old.start,
            end: old.end,
            comment: text
          })
          await reloadAnnotations()
          S.status = '批注已更新'
          return true
        } catch (err) {
          S.error = '更新批注失败：' + String(err?.message ?? err)
          return false
        } finally {
          setAnnBusy(false)
          emit()
        }
      }

      async function deleteAnn(id) {
        if (!cur?.id) return
        setAnnBusy(true)
        try {
          await rpc('annotationRemove', { noteId: cur.id, id })
          await reloadAnnotations()
          if (annActive === id) setAnnActive('')
          setAnnEditId((current) => (current === id ? '' : current))
          S.status = '批注已删除'
        } catch (err) {
          S.error = '删除批注失败：' + String(err?.message ?? err)
        } finally {
          setAnnBusy(false)
          emit()
        }
      }

      function focusAnn(id) {
        setAnnActive(id)
        const ann = annotations.find((item) => item.id === id)
        if (ann) annScrollTo(mdRef.current, ann)
      }

      function pickAnnotation(id) {
        setAnnEditId(id)
        setAnnDraft(null)
        focusAnn(id)
      }

      async function saveAnnEdit(id, comment) {
        const ok = await updateAnn(id, comment)
        if (ok !== false) setAnnEditId('')
      }

      function cancelAnnEdit() {
        setAnnEditId('')
      }

      async function deleteAnnFromBubble(id) {
        await deleteAnn(id)
      }


      if (!cur) {
        return h('div', { className: 'kb-empty kb-empty-editor' },
          h('svg', {
            viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round'
          },
            h('path', { d: 'M6 2h8l4 4v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z' }),
            h('path', { d: 'M14 2v4h4' }),
            h('path', { d: 'M8.5 12.5h7M8.5 16h5' })
          ),
          h('div', { className: 'kb-empty-title' }, '从左侧选一篇笔记，或点右上「新建笔记」'),
          h('div', { className: 'kb-empty-sub' },
            `库位置 ${s.root || '…'} —— 每篇一个 .md，可直接用外部编辑器改`),
          h('div', { className: 'kb-empty-hint' }, '把文件拖进窗口即可导入')
        )
      }

      return h('div', { className: 'kb-editor' },
        h('input', {
          className: 'kb-titleinput',
          placeholder: '标题',
          value: cur.title,
          onChange: (ev) => touch({ title: ev.target.value })
        }),
        h('div', { className: 'kb-editor-meta' },
          h('button', {
            className: 'kb-btn kb-addtag',
            title: '从标签列表点选添加；输入新名字回车即可创建并挂上',
            onClick: (ev) => openTagPicker(ev.clientX, ev.clientY)
          }, '＋ 标签'),
          ...((cur.tags ?? []).length > 0
            ? (cur.tags ?? []).map((t) =>
                h('span', { key: t, className: 'kb-tagchip', style: { '--tag-h': String(tagHue(t)) } },
                  h('i', { className: 'kb-dot' }),
                  t,
                  h('span', {
                    className: 'kb-tagchip-x',
                    title: '从这篇笔记移除该标签',
                    onClick: (ev) => {
                      ev.stopPropagation()
                      touch({ tags: (cur.tags ?? []).filter((x) => x !== t) })
                    }
                  }, '×')
                ))
            : [h('span', { className: 'kb-status' }, '还没有标签')]),
          h('button', {
            className: 'kb-btn kb-primary kb-save',
            title: '立即保存（平时停笔约 1 秒自动保存，Ctrl+S 随时可用）',
            onClick: () => saveNote({ manual: true }),
            disabled: s.busy
          }, cur.id ? '保存' : '创建'),
          h('div', { className: 'kb-seg' },
            h('button', {
              className: `kb-seg-btn${view === 'edit' ? ' kb-seg-on' : ''}`,
              title: '编辑 Markdown 源文',
              onClick: () => { S.view = 'edit'; emit() }
            }, '编辑'),
            h('button', {
              className: `kb-seg-btn${view === 'preview' ? ' kb-seg-on' : ''}`,
              title: '渲染 Markdown 预览',
              onClick: () => { S.view = 'preview'; emit() }
            }, '预览')
          ),
          h('span', { className: `kb-status${s.error ? ' kb-err' : ''}` },
            s.error
              || (s.saving ? '保存中…' : s.dirty ? '改动将自动保存' : '')
              || s.status
              || (cur.id ? `已保存 ${formatTime(cur.updated)}` : '尚未保存'))
        ),
        view === 'preview'
          ? h('div', { className: 'kb-read' },
              h('div', { className: 'kb-readmain' },
                String(cur.body ?? '').trim() !== ''
                  ? h(MarkdownView, {
                      body: cur.body,
                      annotations,
                      activeAnnId: annActive,
                      editingAnnId: annEditId,
                      onAnnotateSelection: (anchor) => {
                        openAnnotationMenu(anchor.x, anchor.y, () => {
                          setAnnDraft({ ...anchor, comment: '' })
                          setAnnEditId('')
                          setAnnActive('')
                        })
                      },
                      onPickAnnotation: pickAnnotation,
                      onEditAnnotation: pickAnnotation,
                      onSaveAnnotation: saveAnnEdit,
                      onCancelEditAnnotation: cancelAnnEdit,
                      onDeleteAnnotation: deleteAnnFromBubble,
                      containerRef: mdRef
                    })
                  : h('div', { className: 'kb-md kb-md-empty' }, '（正文为空 —— 点「编辑」写点什么）')
              )
            )
          : h('textarea', {
              className: 'kb-ta',
              placeholder: '正文（Markdown）',
              value: cur.body,
              onChange: (ev) => touch({ body: ev.target.value })
            }),
        annDraft
          ? h('div', {
              className: 'kb-anncompose kb-ann-compose-float',
              style: {
                left: Math.max(8, Math.min((annDraft.x || 0) + 12, window.innerWidth - 320)) + 'px',
                top: Math.max(8, Math.min((annDraft.y || 0) + 14, window.innerHeight - 280)) + 'px'
              }
            },
              h('div', { className: 'kb-anncompose-quote', title: annDraft.quote }, annDraft.quote),
              h('textarea', {
                className: 'kb-anncompose-ta',
                autoFocus: true,
                placeholder: '写批注…',
                value: annDraft.comment,
                onChange: (ev) => setAnnDraft({ ...annDraft, comment: ev.target.value })
              }),
              h('div', { className: 'kb-anncompose-actions' },
                h('button', {
                  className: 'kb-btn',
                  disabled: annBusy,
                  onClick: () => { setAnnDraft(null) }
                }, '取消'),
                h('button', {
                  className: 'kb-btn kb-primary',
                  disabled: annBusy,
                  onClick: saveAnnDraft
                }, '保存批注')
              )
            )
          : null,
        (cur.files ?? []).length > 0
          ? h('div', { className: 'kb-files' },
              ...cur.files.map((stored) =>
                h('div', {
                  className: 'kb-file',
                  key: stored,
                  onContextMenu: (ev) => { ev.preventDefault(); openAttachmentMenu(stored, ev.clientX, ev.clientY) }
                },
                  h('span', { className: 'kb-file-name', title: displayName(stored) }, displayName(stored)),
                  h('button', {
                    className: 'kb-btn',
                    title: '用系统默认程序打开（Word / Excel / PDF 阅读器…），也可右键此文件选择「打开」',
                    onClick: () => openStored(stored)
                  }, '打开'),
                  h('button', {
                    className: 'kb-btn',
                    title: '在资源管理器中定位',
                    onClick: () => revealStored(stored)
                  }, '定位')
                )
              )
            )
          : null
      )
    }

    /**
     * 平铺笔记列表（无目录库 / 根目录视图）：置顶组在前并加分隔条；
     * 拖拽排序状态用每行一个 useState 槽位记录（drop-above / drop-below /
     * dragging），落点即插入位置。搜索中禁用手动排序（结果按相关度排，
     * 顺序是临时的），只显示置顶标记。
     */
    function NoteRowSortable(props) {
      const [dragState, setDragState] = useState(null)
      return h(NoteRow, { ...props, dragState, onDragState: setDragState })
    }

    function renderFlatNotes(s) {
      const searching = S.query.trim() !== ''
      const pinned = s.notes.filter((n) => n.pinned)
      const plain = s.notes.filter((n) => !n.pinned)
      const row = (n) => h(NoteRowSortable, {
        key: n.id,
        note: n,
        depth: 0,
        selected: !S.selecting && s.current?.id === n.id,
        selecting: S.selecting,
        checked: S.selecting && S.selected.has(n.id),
        reorderable: !searching && !S.selecting && !S.trashOpen,
        noDrag: searching || S.selecting,
        onClick: () => (S.selecting ? toggleSelect(n.id) : openNote(n.id))
      })
      const out = []
      if (pinned.length > 0 && plain.length > 0) out.push(h('div', { key: 'pin-sep', className: 'kb-pin-sep' }, '置顶'))
      for (const n of pinned) out.push(row(n))
      if (pinned.length > 0 && plain.length > 0) out.push(h('div', { key: 'pin-sep-end', className: 'kb-pin-sep' }, '笔记'))
      for (const n of plain) out.push(row(n))
      return out
    }

    /** 写作热力图：GitHub 贡献格风格的一年写作日历。 */
    function HeatView(props) {
      const data = props?.data
      const onBack = props?.onBack
      const header = h('div', { className: 'kb-heatbar' },
        h('button', { className: 'kb-back', title: '回到笔记列表', onClick: onBack },
          h('span', { className: 'kb-back-ico' }, '‹'),
          '返回笔记'
        ),
        h('span', { className: 'kb-heatbar-title' }, '写作热力图'),
        h('span', { className: 'kb-heatbar-note' }, '过去一年 · 格子的颜色越深，当天写下的字越多'),
        h('span', { className: 'kb-statusbar-spacer' }),
        data ? h('span', { className: 'kb-heatbar-note' }, `${data.start} ~ ${data.end}`) : null
      )
      let content
      if (!data) {
        content = h('div', { className: 'kb-heatscroll' }, h('div', { className: 'kb-empty' }, '正在统计写作记录…'))
      } else {
        const days = Array.isArray(data.days) ? data.days : []
        const weeks = []
        let week = []
        for (const day of days) {
          const weekday = (new Date(`${day.date}T00:00:00`).getDay() + 6) % 7
          if (weekday === 0 && week.length > 0) { weeks.push(week); week = [] }
          if (weeks.length === 0 && week.length === 0 && weekday > 0) {
            for (let i = 0; i < weekday; i += 1) week.push(null)
          }
          week.push(day)
        }
        if (week.length > 0) {
          while (week.length < 7) week.push(null)
          weeks.push(week)
        }

        let lastMonth = ''
        const monthLabels = weeks.map((col, index) => {
          const first = col.find(Boolean)
          if (!first) return h('span', { key: index, className: 'kb-heatmonth' }, '')
          const month = first.date.slice(0, 7)
          if (month === lastMonth) return h('span', { key: index, className: 'kb-heatmonth' }, '')
          lastMonth = month
          return h('span', { key: index, className: 'kb-heatmonth' }, `${Number(first.date.slice(5, 7))}月`)
        })

        const positive = days.map((day) => day.chars).filter((chars) => chars > 0).sort((a, b) => a - b)
        const pick = (ratio) => positive.length > 0 ? Math.max(1, positive[Math.floor((positive.length - 1) * ratio)]) : 1
        const thresholds = [pick(.25), pick(.5), pick(.75)]
        const levelOf = (chars) => {
          if (!chars || chars <= 0) return 0
          if (chars <= thresholds[0]) return 1
          if (chars <= thresholds[1]) return 2
          if (chars <= thresholds[2]) return 3
          return 4
        }
        const cellTitle = (day) => {
          const bits = [day.date]
          bits.push(day.chars > 0 ? `${day.chars.toLocaleString('zh-CN')} 字` : '没有写字')
          if (day.saves > 0) bits.push(`保存 ${day.saves} 次`)
          if (day.created > 0) bits.push(`新建 ${day.created} 篇`)
          if (day.updated > 0) bits.push(`更新 ${day.updated} 篇`)
          if (day.saves === 0 && day.updated > 0) bits.push('按笔记最后更新时间回填')
          return bits.join(' · ')
        }

        const totals = data.totals ?? {}
        const compact = (value) => {
          const n = Number(value) || 0
          if (n >= 100000000) return `${(n / 100000000).toFixed(1).replace(/\.0$/, '')} 亿`
          if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')} 万`
          return n.toLocaleString('zh-CN')
        }
        const stat = (label, value, unit, title) => h('div', { className: 'kb-heatstat', title },
          h('div', { className: 'kb-heatstat-label' }, label),
          h('div', { className: 'kb-heatstat-value' }, value, unit ? h('small', null, unit) : null)
        )

        content = h('div', { className: 'kb-heatscroll' },
          h('div', { className: 'kb-heatstats' },
            stat('累计写字', compact(totals.totalChars), '字', '当前热力图范围内写下的总字数'),
            stat('活跃天数', compact(totals.activeDays), '天', '有写字、保存或新建/更新记录的天数'),
            stat('当前连续', compact(totals.currentStreak), '天', '从今天（或昨天）往前连续有写作的天数'),
            stat('最长连续', compact(totals.longestStreak), '天', '过去一年里连续写作的最长纪录')
          ),
          positive.length === 0
            ? h('div', { className: 'kb-empty' }, '还没有写作记录\n写下第一篇笔记，这里就会亮起来')
            : null,
          h('div', { className: 'kb-heatcal' },
            h('div', { className: 'kb-heatmonths' }, monthLabels),
            h('div', { className: 'kb-heatgrid-wrap' },
              h('div', { className: 'kb-heatweekdays' },
                ['一', '', '三', '', '五', '', '日'].map((label, index) =>
                  h('span', { key: index, className: 'kb-heatweekday' }, label))
              ),
              h('div', { className: 'kb-heatgrid' },
                weeks.map((col, weekIndex) =>
                  h('div', { key: weekIndex, className: 'kb-heatweek' },
                    col.map((day, dayIndex) => day
                      ? h('div', {
                          key: day.date,
                          className: `kb-heat-cell kb-heat-l${levelOf(day.chars)}`,
                          title: cellTitle(day)
                        })
                      : h('div', { key: `e${weekIndex}-${dayIndex}`, className: 'kb-heat-cell kb-heat-empty' })
                    )
                  )
                )
              )
            ),
            h('div', { className: 'kb-heat-legend' },
              h('span', null, '少'),
              [0, 1, 2, 3, 4].map((level) => h('span', { key: level, className: `kb-heat-cell kb-heat-l${level}` })),
              h('span', null, '多')
            )
          )
        )
      }
      return h('div', { className: 'kb-body' }, h('div', { className: 'kb-heatview' }, header, content))
    }

    /** 状态栏的库位置胶囊只显示最后一段文件夹名，完整路径放悬停提示。 */
    function rootNameOf(root) {
      const r = String(root ?? '').replace(/[\\/]+$/, '')
      return r.split(/[\\/]/).pop() || '库位置'
    }

    function KBPanel(props) {
      const s = useStore()
      const [dragging, setDragging] = useState(false)
      const [rootEditing, setRootEditing] = useState(false)
      const [rootDraft, setRootDraft] = useState('')
      const sideRef = useRef(null)
      const sideDragW = useRef(null)
      /**
       * 拖拽调节左栏宽度：拖动过程直接改 DOM（不触发 React 重渲染，避免逐帧卡顿）；
       * 松手才写入状态与偏好。中途若发生重渲染（如自动保存状态变化），
       * sideDragW 保证内联样式拿到的是当前拖拽宽度，不会闪回旧值。
       */
      const startSideResize = (ev) => {
        if (ev.button !== 0) return
        ev.preventDefault()
        const side = sideRef.current
        if (!side) return
        const startX = ev.clientX
        const startW = sideDragW.current ?? S.sideWidth
        document.body.classList.add('kb-resizing')
        const onMove = (e) => {
          const w = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, startW + (e.clientX - startX)))
          sideDragW.current = w
          side.style.width = `${w}px`
          side.style.flexBasis = `${w}px`
        }
        const onUp = () => {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          document.body.classList.remove('kb-resizing')
          const w = sideDragW.current
          sideDragW.current = null
          if (w != null && w !== S.sideWidth) {
            S.sideWidth = w
            savePref(SIDEBAR_KEY, String(w))
          }
          emit()
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      }
      const resetSideWidth = () => {
        sideDragW.current = null
        S.sideWidth = SIDEBAR_DEFAULT
        savePref(SIDEBAR_KEY, String(SIDEBAR_DEFAULT))
        emit()
      }

      useEffect(() => {
        if (S.ready) return
        S.ready = true
        rpc('ping', {})
          .then((d) => { S.root = d?.stats?.root ?? ''; S.pluginVersion = d?.version ?? ''; emit() })
          .catch(() => {})
        // 三路并行：标签串行在列表之后会拖慢首屏，还放大过「标签栏不渲染」的竞态
        reloadDirs()
        reloadList()
        reloadTags()
      }, [])

      /** Drop any file(s) onto the library: text inlines, binaries attach. */
      const onDrop = async (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        setDragging(false)
        // 笔记排序拖拽（无 Files 载荷）落在卡片间隙/空白处时只吞掉事件，绝不走导入
        if (!ev.dataTransfer?.types?.includes('Files')) return
        const files = [...(ev.dataTransfer?.files ?? [])]
        if (files.length === 0) return
        await importDroppedFiles(files)
      }

      /** 应用新的库位置（迁移旧笔记）。 */
      const applyRootPath = async (next) => {
        const target = String(next ?? '').trim()
        if (target === '') return
        setRootEditing(false)
        S.busy = true
        emit()
        try {
          const data = await rpc('configure', { root: target, migrate: true })
          S.root = data?.stats?.root ?? target
          S.status = `库位置已改为 ${S.root}，旧笔记已复制过去`
          S.current = null
          await Promise.all([reloadList(), reloadTags()])
        } catch (err) {
          S.error = String(err?.message ?? err)
        } finally {
          S.busy = false
          emit()
        }
      }

      /**
       * 点击库位置：弹宿主原生文件夹选择窗口（桌面壳经
       * __DSH_DIRECTORY_PICKER__ 桥接 Electron dialog，网页端走
       * uiWorkspace.pickDirectory）；都不支持时退回手动输入。
       */
      const pickRoot = async () => {
        if (rootEditing) return
        try {
          const desktop = globalThis.__DSH_DIRECTORY_PICKER__
          if (desktop && typeof desktop.pick === 'function') {
            const picked = await desktop.pick()
            if (picked) await applyRootPath(picked)
            return
          }
        } catch (err) {
          S.error = `选择文件夹失败：${err?.message ?? err}`
          emit()
          return
        }
        try {
          const ui = kbCtx?.get?.('uiWorkspace') ?? kbCtx?.uiWorkspace ?? null
          if (ui && typeof ui.pickDirectory === 'function') {
            const picked = await ui.pickDirectory()
            if (picked) await applyRootPath(picked)
            return
          }
        } catch (err) {
          S.error = `选择文件夹失败：${err?.message ?? err}`
          emit()
          return
        }
        setRootDraft(S.root || '')
        setRootEditing(true)
      }

      return h('div', {
        className: `kb-panel${dragging ? ' kb-drop-active' : ''}`
          + (s.font === 's' ? ' kb-font-s' : s.font === 'l' ? ' kb-font-l' : ''),
        style: { '--kb-ann-rgb': annRgb(s.annColor) },
        onDragOver: (ev) => {
          ev.preventDefault()
          // 只有真正带文件的拖拽（资源管理器/桌面拖入）才亮导入浮层；
          // 列表内的笔记排序拖拽没有 Files 载荷，不该出现「松手即导入」
          if (!dragging && ev.dataTransfer?.types?.includes('Files')) setDragging(true)
        },
        onDragLeave: (ev) => { if (ev.currentTarget === ev.target) setDragging(false) },
        onDrop
      },
        h('div', { className: 'kb-header' },
          h('button', {
            className: 'kb-back',
            title: '回到聊天',
            onClick: () => props?.onClose?.()
          },
            h('span', { className: 'kb-back-ico' }, '‹'),
            '聊天'
          ),
          h('div', { className: 'kb-search' },
            Ico.search(),
            h('input', {
              className: 'kb-search-input',
              placeholder: '搜索标题 / 正文 / 标签…',
              value: s.query,
              onChange: (ev) => { S.query = ev.target.value; emit() },
              onKeyDown: (ev) => { if (ev.key === 'Enter') reloadList() }
            }),
            s.query
              ? h('button', {
                  className: 'kb-search-clear',
                  title: '清空搜索',
                  onClick: () => { S.query = ''; emit(); reloadList() }
                }, '×')
              : null
          ),
          h('div', { className: 'kb-actions' },
            !s.trashOpen
              ? h('button', {
                  className: 'kb-btn',
                  title: '切换列表密度：紧凑只显示标题和时间，一屏多放一倍',
                  onClick: toggleDensity
                }, s.density === 'compact' ? '舒适' : '紧凑')
              : null,
            h('button', {
              className: `kb-btn${s.trashOpen ? ' kb-primary' : ''}`,
              title: '已删除的笔记在这里保留 30 天，可恢复或彻底删除',
              onClick: openTrash
            }, '回收站'),
            !s.trashOpen
              ? h('button', {
                  className: `kb-btn${s.selecting ? ' kb-danger' : ''}`,
                  title: s.selecting ? '退出批量选择' : '批量选择并删除笔记',
                  onClick: () => { S.selecting = !S.selecting; S.selected.clear(); emit() }
                }, s.selecting ? '退出多选' : '批量删除')
              : null,
            !s.trashOpen
              ? h('button', {
                  className: 'kb-btn',
                  title: '清空搜索与标签筛选',
                  onClick: () => { S.query = ''; S.tagFilter = []; emit(); reloadList() }
                }, '清空')
              : null,
            !s.trashOpen
              ? h('button', {
                  className: 'kb-btn kb-primary',
                  title: '新建一篇笔记',
                  onClick: newNote
                }, Ico.plus(), '新建笔记')
              : null
          )
        ),
        s.tags.length > 0 && !s.trashOpen
          ? h('div', { className: 'kb-tagbar' },
              h('span', { className: 'kb-tagbar-label' }, '标签'),
              ...s.tags.slice(0, 18).map((t) =>
                h('button', {
                  key: t.tag,
                  className: `kb-chip${s.tagFilter.includes(t.tag) ? ' kb-chip-on' : ''}`,
                  style: { '--tag-h': String(tagHue(t.tag)) },
                  title: `按「${t.tag}」筛选 · 右键重命名或删除`,
                  onClick: () => toggleTag(t.tag),
                  onContextMenu: (ev) => {
                    ev.preventDefault()
                    ev.stopPropagation()
                    telog('chip ctxmenu: ' + t.tag)
                    openTagMenu(t.tag, ev.clientX, ev.clientY)
                  }
                },
                  h('i', { className: 'kb-dot' }),
                  t.tag,
                  t.count > 0 ? h('span', { className: 'kb-chip-count' }, String(t.count)) : null
                )
              ),
              h('button', {
                className: 'kb-chip kb-chip-add',
                title: '自定义新标签：可提前建好，之后随时加进笔记',
                onClick: (ev) => promptAddTag(ev.clientX, ev.clientY)
              }, '＋ 标签'),
              s.tagFilter.length > 0
                ? h('button', {
                    className: 'kb-chip-clear',
                    title: '清除全部筛选',
                    onClick: () => { S.tagFilter = []; emit(); reloadList() }
                  }, '清除筛选')
                : null
            )
          : null,
        s.selecting && !s.trashOpen
          ? h('div', { className: 'kb-selectbar' },
              h('span', { className: 'kb-selectbar-count' }, `已选 ${S.selected.size} 篇`),
              h('button', {
                className: 'kb-btn',
                onClick: () => {
                  if (s.notes.length > 0 && S.selected.size >= s.notes.length) S.selected.clear()
                  else s.notes.forEach((n) => S.selected.add(n.id))
                  emit()
                }
              }, s.notes.length > 0 && S.selected.size >= s.notes.length ? '全不选' : '全选'),
              h('button', {
                className: 'kb-btn kb-danger',
                disabled: S.selected.size === 0 || s.busy,
                title: '删除所有勾选的笔记',
                onClick: batchDeleteSelected
              }, '删除所选'),
              h('span', { className: 'kb-status' }, '点击卡片勾选/取消，完成后点「删除所选」')
            )
          : null,
        s.trashOpen
          ? h('div', { className: 'kb-body' },
              h('div', { className: 'kb-trashview' },
                h('div', { className: 'kb-trashbar' },
                  h('button', {
                    className: 'kb-back',
                    title: '回到笔记列表',
                    onClick: closeTrash
                  },
                    h('span', { className: 'kb-back-ico' }, '‹'),
                    '返回笔记'
                  ),
                  h('span', { className: 'kb-trashbar-title' }, `回收站 · ${s.trash.length} 篇`),
                  h('span', { className: 'kb-trashbar-note' }, '删除的笔记保留 30 天，超期自动清理'),
                  h('span', { className: 'kb-statusbar-spacer' }),
                  h('button', {
                    className: 'kb-btn kb-danger',
                    disabled: s.trash.length === 0 || s.busy,
                    title: '彻底删除回收站里的全部笔记与附件，不可恢复',
                    onClick: emptyTrash
                  }, '清空回收站')
                ),
                h('div', { className: 'kb-trash' },
                  s.trash.length === 0
                    ? h('div', { className: 'kb-empty' },
                        s.busy ? '加载中…' : '回收站是空的\n删除的笔记会先到这里，保留 30 天')
                    : s.trash.map((item) =>
                        h('div', { className: 'kb-trash-row', key: item.trashName },
                          h('div', { className: 'kb-trash-main' },
                            h('div', { className: 'kb-trash-title', title: item.title }, item.title),
                            h('div', { className: 'kb-trash-sub', title: item.excerpt },
                              `删除于 ${formatTime(item.deletedAt) || '未知时间'}`,
                              ` · 原位置 ${item.deletedFrom || '根目录'}`,
                              (item.files ?? []).length > 0 ? ` · ${(item.files).length} 个附件` : ''
                            )
                          ),
                          h('button', {
                            className: 'kb-btn',
                            disabled: s.busy,
                            title: '恢复到删除前的位置',
                            onClick: () => restoreTrashed(item)
                          }, '恢复'),
                          h('button', {
                            className: 'kb-btn kb-danger',
                            disabled: s.busy,
                            title: '彻底删除这篇笔记及其附件，不可恢复',
                            onClick: () => purgeTrashed(item)
                          }, '彻底删除')
                        )
                      )
                )
              )
            )
          : s.heatOpen
            ? h(HeatView, { data: s.heat, onBack: closeHeat })
            : h('div', { className: 'kb-body' },
          h('div', {
            className: 'kb-side',
            ref: sideRef,
            style: {
              width: `${sideDragW.current ?? s.sideWidth}px`,
              flexBasis: `${sideDragW.current ?? s.sideWidth}px`
            }
          },
            h('div', { className: `kb-list${s.density === 'compact' ? ' kb-compact' : ''}` },
              s.dirs.length === 0 && s.notes.length === 0
                ? (s.busy
                    ? h('div', { className: 'kb-empty' }, '加载中…')
                    : h('div', { className: 'kb-guides' },
                        h('button', {
                          className: 'kb-guide',
                          title: '新建一篇空白笔记',
                          onClick: newNote
                        },
                          h('span', { className: 'kb-guide-ico' }, '📝'),
                          h('span', { className: 'kb-guide-main' },
                            h('div', { className: 'kb-guide-title' }, '新建一篇笔记'),
                            h('div', { className: 'kb-guide-sub' }, 'Markdown 随写随存，停笔约 1 秒自动保存'))),
                        h('div', {
                          className: 'kb-guide',
                          title: '导入支持哪些格式？点我看说明',
                          onClick: () => { S.status = '拖拽导入：文本类直接进正文；Word / Excel / PPT 零依赖抽取；PDF / 图片原样保存，双击打开'; emit() }
                        },
                          h('span', { className: 'kb-guide-ico' }, '📄'),
                          h('span', { className: 'kb-guide-main' },
                            h('div', { className: 'kb-guide-title' }, '把文件拖进窗口'),
                            h('div', { className: 'kb-guide-sub' }, '.txt/.md 直接进正文，.docx/.xlsx/.pptx 自动抽取，其余原样保存'))),
                        h('button', {
                          className: 'kb-guide',
                          title: '回到聊天，在带文档的对话轮次末尾点「存入随手笔记」',
                          onClick: () => props?.onClose?.()
                        },
                          h('span', { className: 'kb-guide-ico' }, '💬'),
                          h('span', { className: 'kb-guide-main' },
                            h('div', { className: 'kb-guide-title' }, '存下对话里的知识点'),
                            h('div', { className: 'kb-guide-sub' }, '回聊天点对话末尾「存入随手笔记」，AI 抽取候选后勾选写入')))
                      )
                )
                : renderFlatNotes(s)
            )
          ),
          h('div', {
            className: 'kb-resizer',
            title: '拖动调节列表宽度 · 双击复位',
            onPointerDown: startSideResize,
            onDoubleClick: resetSideWidth
          }),
          h(Editor, null)
        ),
        h('div', { className: 'kb-statusbar' },
          rootEditing
            ? h('span', { className: 'kb-status' }, '新位置：')
            : h('span', { className: 'kb-status' }, '把文件拖进窗口即可导入'),
          rootEditing
            ? h('input', {
                className: 'kb-input kb-root-input',
                value: rootDraft,
                placeholder: '例如 D:/我的笔记',
                onChange: (ev) => setRootDraft(ev.target.value),
                onKeyDown: (ev) => { if (ev.key === 'Enter') applyRootPath(rootDraft) }
              })
            : null,
          rootEditing
            ? h('button', { className: 'kb-btn kb-primary', onClick: () => applyRootPath(rootDraft), disabled: s.busy }, '保存并迁移')
            : null,
          rootEditing
            ? h('button', { className: 'kb-btn', onClick: () => setRootEditing(false) }, '取消')
            : null,
          s.error ? h('span', { className: 'kb-status kb-err' }, s.error) : null,
          !rootEditing && !s.error && s.status ? h('span', { className: 'kb-status' }, s.status) : null,
          h('span', { className: 'kb-statusbar-spacer' }),
          s.busy ? h('span', { className: 'kb-status' }, '处理中…') : null,
          s.pluginVersion
            ? h('span', {
                className: 'kb-status',
                style: { opacity: .45 },
                title: '随手笔记插件版本——更新插件后若这里没变，说明页面还在跑旧脚本，重启 dsh 即可刷新'
              }, 'v' + s.pluginVersion)
            : null,
          !rootEditing
            ? h('button', {
                className: `kb-root${s.heatOpen ? ' kb-heat-active' : ''}`,
                title: '过去一年每天写下的字数，一目了然',
                onClick: s.heatOpen ? closeHeat : openHeat
              }, '🔥 热力图')
            : null,
          !rootEditing
            ? h('label', {
                className: 'kb-root kb-ann-color',
                title: `批注高亮颜色：${s.annColor}\n点击选任意颜色，选中即生效并自动记住`,
              },
                h('span', { className: 'kb-ann-color-dot', style: { background: s.annColor } }),
                '批注色',
                h('input', {
                  className: 'kb-ann-color-input',
                  type: 'color',
                  value: s.annColor,
                  'aria-label': '选择批注高亮颜色',
                  onChange: (ev) => setAnnColor(ev.target.value)
                })
              )
            : null,
          !rootEditing
            ? h('button', {
                className: 'kb-root',
                title: '正文与编辑区字号：小 / 中 / 大 循环切换，自动记住',
                onClick: cycleFont
              }, `字号 ${fontLabel()}`)
            : null,
          rootEditing
            ? null
            : h('button', {
                className: 'kb-root',
                title: `${s.root || '尚未设置'}\n点击弹出文件夹选择窗口更换库位置`,
                onClick: pickRoot
              },
                Ico.folder(),
                h('span', { className: 'kb-root-text' }, rootNameOf(s.root))
              )
        ),
        dragging ? h('div', { className: 'kb-drop-hint' }, '松手即可导入为笔记') : null
      )
    }

    function KBIcon(props) {
      const size = props?.size ?? 16
      return h('div', { className: 'kb-icon', title: '随手笔记' },
        h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
          strokeLinejoin: 'round'
        },
          h('path', { d: 'M2.5 3.2c0-.5.4-.9.9-.9h4.2c.5 0 .9.4.9.9v9.6c0 .5-.4.9-.9.9H3.4c-.5 0-.9-.4-.9-.9z' }),
          h('path', { d: 'M9.5 3.2c0-.5.4-.9.9-.9h2.2c.5 0 .9.4.9.9v9.6c0 .5-.4.9-.9.9h-2.2c-.5 0-.9-.4-.9-.9z' })
        )
      )
    }

    /**
     * Turn-tail occupant: one button per finished turn. Clicking runs the host
     * extraction (nothing is written), then offers an editable checklist and
     * only `save`s what the user kept checked.
     * phase: idle → loading → review | empty → writing → done
     */
    function WritebackTail(props) {
      const [phase, setPhase] = useState('idle')
      const [candidates, setCandidates] = useState([])
      const [edits, setEdits] = useState({})
      const [route, setRoute] = useState('')
      const [error, setError] = useState('')
      const [written, setWritten] = useState(0)
      // Attachment-scoped writeback: ask the host whether this turn carried a
      // user attachment. Until we know, render nothing; a plain text turn never
      // shows the button, so it cannot trigger a writeback at all.
      const [visible, setVisible] = useState(null)
      useEffect(() => {
        let alive = true
        rpc('has-attachment', { turn: props?.turn, seq: props?.seq })
          .then((val) => { if (alive) setVisible(val !== false) })
          .catch(() => { if (alive) setVisible(true) }) // fail open — never hide a real one
        return () => { alive = false }
      }, [props?.turn, props?.seq])

      if (visible === false) return null

      const run = async () => {
        setPhase('loading')
        setError('')
        try {
          const data = await rpc('extract', { turn: props?.turn, seq: props?.seq })
          if (!Array.isArray(data?.candidates) || data.candidates.length === 0) {
            setError(data?.skipped ? '本轮没有附件，无需回写' : '')
            setPhase('empty')
            return
          }
          const init = {}
          data.candidates.forEach((c, i) => {
            init[i] = { checked: true, title: c.title, tags: (c.tags ?? []).join(', ') }
          })
          setCandidates(data.candidates)
          setEdits(init)
          setRoute(`${data.route?.provider ?? ''}/${data.route?.model ?? ''}`)
          setPhase('review')
        } catch (err) {
          setError(String(err?.message ?? err))
          setPhase('idle')
        }
      }

      const confirm = async () => {
        setPhase('writing')
        let count = 0
        for (let i = 0; i < candidates.length; i += 1) {
          const edit = edits[i]
          if (!edit?.checked) continue
          try {
            await rpc('save', {
              title: edit.title,
              body: candidates[i].body,
              tags: edit.tags,
              source: 'conversation'
            })
            count += 1
          } catch (err) {
            setError(`第 ${i + 1} 条写入失败：${err?.message ?? err}`)
          }
        }
        setWritten(count)
        setPhase('done')
      }

      const patch = (i, part) => setEdits({ ...edits, [i]: { ...edits[i], ...part } })

      if (phase === 'idle') {
        return h('button', {
          className: 'kb-btn kb-tail-btn',
          title: '用 AI 从这一轮抽取可复用的知识点，确认后存入随手笔记',
          onClick: run
        }, error ? `重试抽取${error ? `（${error.slice(0, 60)}）` : ''}` : '存入随手笔记')
      }
      if (phase === 'loading') return h('span', { className: 'kb-tail-status' }, 'AI 抽取中…')
      if (phase === 'empty') return h('span', { className: 'kb-tail-status' }, error || '这一轮没有值得保存的知识点')
      if (phase === 'writing') return h('span', { className: 'kb-tail-status' }, '写入中…')
      if (phase === 'done') {
        return h('span', { className: 'kb-tail-status' },
          `已写入 ${written} 条` + (error ? `（${error}）` : '') + ' — 打开左栏「随手笔记」查看')
      }

      return h('div', { className: 'kb-tail' },
        h('div', { className: 'kb-tail-title' }, `AI 找到 ${candidates.length} 条候选：`),
        ...candidates.map((c, i) =>
          h('div', { className: 'kb-tail-item', key: i },
            h('label', { className: 'kb-tail-check' },
              h('input', {
                type: 'checkbox',
                checked: edits[i]?.checked ?? false,
                onChange: (ev) => patch(i, { checked: ev.target.checked })
              })
            ),
            h('div', { className: 'kb-tail-fields' },
              h('input', {
                className: 'kb-input',
                value: edits[i]?.title ?? '',
                placeholder: '标题',
                onChange: (ev) => patch(i, { title: ev.target.value })
              }),
              h('input', {
                className: 'kb-input kb-tail-tags',
                value: edits[i]?.tags ?? '',
                placeholder: '标签（逗号分隔）',
                onChange: (ev) => patch(i, { tags: ev.target.value })
              }),
              h(MarkdownView, { body: c.body, className: 'kb-tail-md' })
            )
          )
        ),
        h('div', { className: 'kb-row' },
          h('button', { className: 'kb-btn kb-primary', onClick: confirm }, '写入选中的'),
          h('button', { className: 'kb-btn', onClick: () => setPhase('idle') }, '取消'),
          h('span', { className: 'kb-tail-route' }, route)
        )
      )
    }

    /* ------------------------------------------------------------------ */
    /* plugin                                                              */
    /* ------------------------------------------------------------------ */

    exports.name = 'dsh-hand-note'
    /** Captured in apply(); lets helpers reach dsh services (connection…). */
    let kbCtx = null
    // Cordis service declaration — `ctx.slots` / `ctx.layout` are unreachable
    // without it (the guard facade whitelists nothing else).
    exports.inject = ['slots', 'layout', 'connection']

    exports.apply = (ctx) => {
      kbCtx = ctx
      installStyles()
      // Dismiss the note menu the way every desktop app does.
      window.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape') {
          if (S.trashOpen) { S.trashOpen = false; emit() }
          if (S.heatOpen) { S.heatOpen = false; emit() }
          closeNoteMenu()
        }
      })
      document.addEventListener('mousedown', (ev) => {
        if (noteMenu && !noteMenu.contains(ev.target)) closeNoteMenu()
      })
      // Best-effort persist on teardown (app quit / page reload): the debounce
      // timer may never fire again, so beacon the dirty state to the RPC route.
      window.addEventListener('beforeunload', () => {
        if (!S.current || dirtySince === 0 || snapshotOf(S.current) === lastSnapshot) return
        try {
          const c = S.current
          const blob = new Blob([JSON.stringify({
            id: c.id || undefined, title: c.title, body: c.body, tags: c.tags, files: c.files
          })], { type: 'application/json' })
          navigator.sendBeacon(`${API}/save`, blob)
        } catch { /* best effort only */ }
      })

      const pick = (name) => ctx?.[name] ?? (typeof ctx?.get === 'function' ? ctx.get(name) : null)
      const slots = pick('slots')
      const layout = pick('layout')
      if (!slots || typeof slots.register !== 'function') {
        console.warn(`${TAG} no slots service — cannot mount`)
        return
      }
      console.log(`${TAG} apply; layout =`, Boolean(layout))

      const closePanel = () => {
        // Switching back to chat: persist pending edits before the panel unmounts.
        void flushSave()
        try {
          if (layout && typeof layout.selectPanel === 'function') {
            layout.selectPanel(null)
            return
          }
        } catch (err) {
          console.warn(`${TAG} selectPanel(null) failed`, err)
        }
        S.status = '无法返回聊天：layout 服务不可用'
        emit()
      }

      /**
       * Register into `name` once it is declared. The shell declares the
       * sidebar/conversation seats after plugins apply, so a direct register
       * throws "not declared"; `subscribe` is documented to accept subscriptions
       * ahead of declaration, and a short poll covers the gap around it.
       *
       * `optionVariants` is tried in order: the published 0.2.0-rc.2 types and
       * the running shell disagree about `conversation.chat.turnTail`
       * (types say chain-with-select, the shell validates it as a list needing
       * an id), so we carry both shapes rather than betting on one.
       */
      const registerWhenReady = (name, optionVariants, component) => {
        let done = false
        let lastError = null
        const attempt = () => {
          if (done) return true
          for (const options of optionVariants) {
            try {
              slots.register({ name, ...options }, component)
              done = true
              console.log(`${TAG} registered ${name}`)
              return true
            } catch (err) {
              lastError = err
            }
          }
          return false
        }
        if (attempt()) return
        if (typeof slots.subscribe === 'function') {
          const off = slots.subscribe(name, () => {
            if (attempt() && typeof off === 'function') off()
          })
        }
        let tries = 0
        const timer = window.setInterval(() => {
          tries += 1
          if (attempt()) {
            window.clearInterval(timer)
            return
          }
          if (tries >= 25) {
            window.clearInterval(timer)
            // Surface why: a malformed option shape would otherwise fail
            // silently forever.
            console.log(`${TAG} GIVE UP registering ${name} after ${tries} polls; last error:`, lastError?.message ?? lastError)
          }
        }, 400)
      }

      // 1. the library itself, as a centre-column panel
      registerWhenReady('main', [{ key: PANEL_ID }], () => h(KBPanel, { onClose: closePanel }))
      // 2. ONE sidebar entry, rendered by the shell exactly like its other
      //    panel rows (icon + label, full width). A second launcher at the
      //    sidebar foot was redundant and rendered as a cramped vertical chip,
      //    so it is gone.
      registerWhenReady('sidebar.panellist', [{ id: PANEL_ID, order: 40, label: '随手笔记' }], KBIcon)
      // 4. per-turn extraction entry at the end of each completed turn.
      //    `conversation.chat.turnTail` is a CHAIN slot, so it needs `select`;
      //    returning a truthy match claims every turn (we render our own
      //    single button rather than composing into someone else's selector).
      registerWhenReady('conversation.chat.turnTail', [
        { id: 'kb-writeback', select: () => true, priority: 5 },
        { select: () => true, priority: 5 },
        { id: 'kb-writeback', priority: 5 }
      ], WritebackTail)

      // Warm the channel so the first open feels instant.
      rpc('ping', {})
        .then((data) => console.log(`${TAG} rpc ok; notes =`, data?.stats?.count))
        .catch((err) => console.log(`${TAG} rpc FAILED: ${err?.message}`))
    }

    return exports
  }
})
