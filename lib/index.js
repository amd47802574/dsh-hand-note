// dsh-hand-note · host half
//
// Responsibilities:
//   1. own the on-disk note library (lib/store.js)
//   2. expose it to the browser half over a same-origin HTTP route
//
// Browser half -> `fetch('/_dsh/dsh-hand-note/<method>')`
// Host half   -> `ctx.webServer.register({ kind:'prefix', path })`
// (the channel dsh-bottom-info-bar uses; the official Remote namespace is the
// alternative, but this one needs no extra service and is proven in this build.)

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { NoteStore } from './store.js'
import { Writeback } from './writeback.js'
import { LOG_PATH, migrateLibrary, readConfig, writeConfig } from './config.js'
import {
  extractText, filesDir, isTextFile, openWithSystem, resolveAttachment, revealInExplorer, saveAttachment, stat
} from './attachments.js'

export const name = 'dsh-hand-note'

/** Cordis services this host half needs before it applies. */
export const inject = ['webServer', 'llm']

const BASE = '/_dsh/dsh-hand-note'
const TAG = '[kb-lite]'

/**
 * Static assets shipped with the plugin (currently the KaTeX runtime: script,
 * stylesheet and WOFF2 fonts). They live under `lib/assets` so the package
 * `files` entry publishes them, and are served from
 * `/_dsh/dsh-hand-note/asset/<path>`` because the official
 * `/plugins/<pkg>/assets/` channel only whitelists image media types — a
 * .js/.css/.woff2 request there is refused, which would leave the preview
 * unable to typeset math.
 */
const ASSET_DIR = join(dirname(fileURLToPath(import.meta.url)), 'assets')

/** Media type per asset extension; anything unknown is served as octets. */
const ASSET_MEDIA = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
  ['.ttf', 'font/ttf'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml']
])

const assetMediaType = (file) => ASSET_MEDIA.get(extname(file).toLowerCase()) ?? 'application/octet-stream'

/** Plugin version, read from package.json once at start; surfaced via rpc ping to the status bar. */
const PLUGIN_VERSION = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
    return String(JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '')
  } catch {
    return ''
  }
})()

/** Append one durable line: the desktop shell has no console we can read. */
function trace(line) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true })
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* evidence is best-effort; never break the plugin over it */
  }
}

export function apply(ctx, config) {
  console.log(`${TAG} host apply called; config =`, JSON.stringify(config ?? null))
  trace('host apply ok') // never the full config — the log sits in the user's home

  // The note root is user-configurable (config file outside the library, so
  // moving the library never moves the setting with it).
  let root = readConfig().root
  let store = new NoteStore({ root })
  let writeback = new Writeback(ctx, store)
  writeback.attach()
  ctx.effect(() => () => writeback.detach())

  /** Export a note to a temp .html page; returns the absolute file path. */
  const exportNoteHtml = async (note) => {
    const body = String(note.body ?? '')
    const title = String(note.title || 'note')
    const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const looksHtml = /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(body)
    const content = looksHtml
      ? body
      : `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
        '<style>body{font:14px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;max-width:860px;' +
        'margin:32px auto;padding:0 20px;color:#1f2328}pre{white-space:pre-wrap;word-break:break-word;' +
        'font:inherit}</style></head><body>' +
        `<h1>${escapeHtml(title)}</h1><pre>${escapeHtml(body)}</pre></body></html>`
    const dir = join(tmpdir(), 'dsh-kb-open')
    await mkdir(dir, { recursive: true })
    const safe = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'note'
    const file = join(dir, `${safe}-${Date.now()}.html`)
    await writeFile(file, content, 'utf8')
    return file
  }

  /** The single dispatch table; every method returns plain JSON data. */
  const methods = {
    ping: async () => ({ ok: true, at: new Date().toISOString(), version: PLUGIN_VERSION, stats: await store.stats() }),
    list: (args) => store.list(args ?? {}),
    tags: () => store.tags(),
    /** Custom tag registry: create ahead of use (comma separated = batch). */
    addTag: (args) => store.addTag(args?.name),
    /** Delete a tag from the registry and from every note carrying it. */
    removeTag: (args) => store.removeTag(args?.name),
    /** Rename a tag everywhere: registry + every note bound to it. */
    renameTag: (args) => store.renameTag(args?.from, args?.to),
    /** Client-side diagnostic channel: one line straight into the plugin trace log. */
    traceLog: (args) => { trace(`[client] ${String(args?.line ?? '')}`); return { ok: true } },
    get: (args) => store.get(args?.id),
    save: (args) => store.save(args ?? {}),
    rename: (args) => store.rename(args?.id, args?.title),
    remove: (args) => store.remove(args?.id),
    /** 手动排序：把 id 移到 beforeId 之前（beforeId 为空 = 移到末尾）。 */
    reorder: (args) => store.reorder(args ?? {}),
    /** 置顶 / 取消置顶：置顶笔记固定在列表最上方成组显示。 */
    setPinned: (args) => store.setPinned(args ?? {}),
    /** 一次性把所有笔记文件重命名为「标题.md」。 */
    syncFileNames: () => store.syncFileNames(),
    search: (args) => store.search(args?.query ?? '', args ?? {}),
    stats: () => store.stats(),
    /** 写作热力图：过去一年按天聚合的字数 / 保存 / 新建 / 更新。 */
    heatmap: (args) => store.heatmap(args ?? {}),

    /** 只读预览批注：独立 annotations.json，不写笔记正文。 */
    annotations: (args) => store.annotations(args?.id),
    annotationSave: (args) => store.saveAnnotation(args ?? {}),
    annotationRemove: (args) => store.removeAnnotation(args ?? {}),

    /** 回收站：列出（超 30 天自动清理）/ 恢复 / 彻底删除（空参 = 清空）。 */
    trashList: () => store.trashList(),
    trashRestore: (args) => store.trashRestore(args?.name),
    trashPurge: (args) => store.trashPurge(args?.name),

    /** Directories are real folders; the path is the source of truth. */
    listDirs: () => store.listDirs(),
    mkdirDir: async (args) => ({ dir: await store.mkdir(args?.dir) }),
    renameDir: async (args) => ({ dir: await store.renameDir(args?.from, args?.to) }),
    /** Refuses a non-empty directory unless `cascade` is set. */
    removeDir: (args) => store.removeDir(args?.dir, { cascade: args?.cascade === true }),
    moveNote: async (args) => {
      const moved = await store.move(args?.id, args?.dir ?? '')
      if (!moved) throw new Error('笔记不存在')
      return moved
    },

    /** One turn → note candidates (nothing is written until `save` confirms). */
    extract: (args) => writeback.extract(args ?? {}),
    /**
     * Whether a turn carried a user attachment. The browser half calls this to
     * hide the writeback button on plain text turns (attachment-scoped writeback).
     */
    'has-attachment': (args) => writeback.hasAttachment(args ?? {}),

    /**
     * Import a dropped file.
     *  - plain text goes into the body as-is;
     *  - OOXML (.docx/.xlsx/.pptx) is stored as an attachment AND extracted to
     *    Markdown/CSV so it becomes searchable and quotable;
     *  - everything else (PDF, images, archives, legacy .doc/.xls) is kept
     *    byte-for-byte and opened with the system program.
     * Attaches to `noteId` when given, otherwise creates its own note.
     */
    importFile: async (args) => {
      const name = String(args?.name ?? '').trim()
      if (name === '') throw new Error('缺少文件名')
      const base64 = String(args?.dataBase64 ?? '')
      if (base64 === '') throw new Error('文件内容为空')
      const buffer = Buffer.from(base64, 'base64')
      const targetId = args?.noteId || randomUUID()

      const extracted = isTextFile(name) ? null : extractText(name, buffer)
      const note = await store.get(targetId)
      const attachTo = note ? targetId : targetId
      const saved = await saveAttachment(root, attachTo, name, base64)

      const title = note?.title || name.replace(/\.[^.]+$/, '') || name
      const body = note?.body
        ? `${note.body}\n\n---\n\n## 附件：${saved.name}\n\n`
        : extracted
          ? `${extracted}\n\n---\n\n> 原文件：${saved.name}（${saved.size} 字节，双击附件可打开）`
          : `> ${saved.name}（${saved.size} 字节）\n>\n> 该格式不做文本抽取，需要时双击附件用系统程序打开。`

      const meta = await store.save({
        id: note ? targetId : undefined,
        title,
        body,
        tags: note?.tags ?? ['附件'],
        files: [saved.stored]
      })
      // A fresh note gets its own id; make sure the attachment prefix matches.
      if (!note && meta.id !== targetId) {
        await saveAttachment(root, meta.id, name, base64)
      }
      trace(`imported ${name} (${saved.size} bytes, extracted=${extracted ? extracted.length : 0})`)
      return { ...meta, attachment: { stored: saved.stored, name: saved.name, size: saved.size }, extracted: Boolean(extracted) }
    },

    /** Hand an attachment to the OS default program (Word, Excel, a PDF reader…). */
    openAttachment: async (args) => {
      const target = resolveAttachment(root, String(args?.stored ?? ''))
      try {
        await stat(target)
      } catch {
        throw new Error('附件文件不存在（可能已被移动或删除）')
      }
      const ok = await openWithSystem(target)
      if (!ok) throw new Error('系统没有关联该文件的默认打开方式')
      return { ok: true }
    },

    /** Absolute disk path of an attachment (client feeds it to dsh host.openPath). */
    attachmentPath: async (args) => {
      const target = resolveAttachment(root, String(args?.stored ?? ''))
      return { path: target }
    },

    /**
     * Open a note as an HTML page handed to the system default program
     * (.html → 默认浏览器). Markup notes are written verbatim; everything
     * else is wrapped in a minimal <pre> page so the browser always has
     * something to render.
     */
    openNoteExternal: async (args) => {
      const note = await store.get(String(args?.id ?? ''))
      if (!note) throw new Error('笔记不存在')
      const file = await exportNoteHtml(note)
      const ok = await openWithSystem(file)
      if (!ok) throw new Error('系统没有关联浏览器的默认打开方式')
      return { ok: true, file }
    },

    /** 打开于浏览器：导出临时 HTML 并交给默认浏览器打开。 */
    openNoteInBrowser: async (args) => {
      const note = await store.get(String(args?.id ?? ''))
      if (!note) throw new Error('笔记不存在')
      const file = await exportNoteHtml(note)
      const ok = await openWithSystem(file)
      if (!ok) throw new Error('系统没有关联浏览器的默认打开方式')
      return { ok: true, file }
    },

    /** 打开于资源管理器：在 Explorer 中定位这篇笔记的 .md 文件。 */
    revealNote: async (args) => {
      const note = await store.get(String(args?.id ?? ''))
      if (!note) throw new Error('笔记不存在')
      const target = store.notePath(note.id, note.dir ?? '')
      try {
        await stat(target)
      } catch {
        throw new Error('笔记文件不存在（可能已被移动或删除）')
      }
      await revealInExplorer(target)
      return { ok: true, path: target }
    },

    /** Select the attachment in Explorer. */
    revealAttachment: async (args) => {
      const target = resolveAttachment(root, String(args?.stored ?? ''))
      try {
        await stat(target)
      } catch {
        throw new Error('附件文件不存在（可能已被移动或删除）')
      }
      await revealInExplorer(target)
      return { ok: true }
    },
    /**
     * Point the library at another folder. Existing notes are copied first
     * (files keep their ids), then both store and writeback are rebuilt so the
     * change takes effect without restarting dsh.
     */
    configure: async (args) => {
      const next = String(args?.root ?? '').trim()
      if (next === '') throw new Error('新库位置不能为空')
      const previous = root
      let moved = null
      if (next !== previous) {
        if (args?.migrate !== false) {
          moved = await migrateLibrary(previous, next)
          // migrateLibrary carries notes/（递归）, files/ 与 .trash/；根目录下的
          // JSON 元数据（自定义标签、排序置顶、热力图、批注）不在目录约定里，
          // 逐个单独带走，换库位置时这些附加信息才不会丢。
          for (const name of ['tags.json', 'layout.json', 'activity.json', 'annotations.json']) {
            try {
              const text = await readFile(join(previous, name), 'utf8')
              await writeFile(join(next, name), text, 'utf8')
            } catch { /* 该项还没生成 — 没有可带走的 */ }
          }
        }
        await writeConfig(next)
        root = next
        writeback.detach()
        store = new NoteStore({ root })
        writeback = new Writeback(ctx, store)
        writeback.attach()
        trace(`library root changed: ${previous} -> ${next}${moved ? ` (copied ${moved.copied})` : ''}`)
      }
      return { ok: true, moved, stats: await store.stats() }
    }
  }

  const readJsonBody = async (req) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8').trim()
    return raw === '' ? {} : JSON.parse(raw)
  }

  /**
   * Route guard. A route registered on the web server is reachable by ANY local
   * process, so the browser half proves itself two ways:
   *   1. a per-start token, injected into the (auth-gated) index page and sent
   *      back as `x-dsh-kb-token` — compared in constant time;
   *   2. otherwise, a same-origin fallback (loopback http, or the desktop
   *      `dsh-app://` scheme), which still blocks a hostile web page from
   *      driving the library through the user's browser.
   */
  let sampled = false
  const isAuthorized = (req) => {
    const provided = req.headers['x-dsh-kb-token']
    // A token was sent: it must be the right one. Falling back to the origin
    // check here would let a wrong token through, which defeats the point.
    if (typeof provided === 'string' && provided !== '') {
      if (provided.length !== TOKEN.length) return false
      try {
        return timingSafeEqual(Buffer.from(provided), Buffer.from(TOKEN))
      } catch {
        return false
      }
    }

    // No token. In the web server the browser half always has one (tapIndex
    // injects it into the authenticated index page), so this branch only ever
    // runs for the desktop shell: Electron loads the UI from `dsh-app://app/…`,
    // which has no index page to inject into and whose fetch carries no usable
    // http Origin. Being strict here would break the desktop app outright, so
    // accept that shape and keep rejecting genuine cross-site web requests.
    if (!sampled) {
      sampled = true
      // Names only, never values: enough to know whether a session cookie
      // exists that a future stricter check could key on.
      const cookieNames = String(req.headers.cookie ?? '')
        .split(';')
        .map((part) => part.split('=')[0].trim())
        .filter(Boolean)
      trace(`request sample: origin=${JSON.stringify(req.headers.origin ?? null)} ` +
        `referer=${JSON.stringify(req.headers.referer ?? null)} ` +
        `cookies=${JSON.stringify(cookieNames)} ` +
        `ua=${JSON.stringify(String(req.headers['user-agent'] ?? '').slice(0, 60))}`)
    }

    const source = String(req.headers.origin || req.headers.referer || '')
    if (source === '' || source === 'null') return true
    if (source.startsWith('dsh-app://')) return true
    try {
      const { hostname } = new URL(source)
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
    } catch {
      return false
    }
  }

  // Per-start token. Injected into the index page (which the web server only
  // serves to an authenticated session) and echoed back by the browser half.
  const TOKEN = randomBytes(24).toString('base64url')
  try {
    if (typeof ctx.webServer.tapIndex === 'function') {
      ctx.webServer.tapIndex((html) =>
        html.includes('</head>')
          ? html.replace('</head>', `<script>window.__DSH_KB_TOKEN__=${JSON.stringify(TOKEN)};</script></head>`)
          : html
      )
      trace('access token injected into index')
    }
  } catch (err) {
    console.warn(`${TAG} tapIndex unavailable, falling back to origin checks:`, err?.message)
  }

  /**
   * Serve one file below `lib/assets`. Traversal-safe (the resolved path must
   * stay inside ASSET_DIR) and deliberately outside the token guard: these are
   * public third-party bytes (KaTeX), and a `<link>`/`<script>`/font request
   * cannot carry the custom header the RPC route relies on. No note data or
   * user path ever leaks through here — only files the package ships.
   */
  const serveAsset = async (req, res, relPath) => {
    const miss = () => {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end('not found')
    }
    let rel = String(relPath ?? '').replace(/^\/+/, '')
    try {
      rel = decodeURIComponent(rel)
    } catch {
      /* malformed escape: fall through with the raw text and likely 404 */
    }
    if (rel === '') { miss(); return }
    const abs = resolve(ASSET_DIR, rel)
    if (abs !== ASSET_DIR && !abs.startsWith(ASSET_DIR + sep)) { miss(); return }
    let bytes
    try {
      bytes = await readFile(abs)
    } catch {
      miss(); return
    }
    res.writeHead(200, {
      'content-type': assetMediaType(abs),
      'content-length': bytes.length,
      // Asset names carry no content hash, so keep the cache short and
      // revalidatable: a plugin update must take effect on the next switch.
      'cache-control': 'public, max-age=3600',
      'x-content-type-options': 'nosniff'
    })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  }

  const handler = async (req, res) => {
    const send = (code, payload) => {
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      })
      res.end(JSON.stringify(payload))
    }
    try {
      const rest = String(req.url ?? '').slice(BASE.length).split('?')[0]
      const clean = rest.replace(/^\/+|\/+$/g, '')
      // Static assets first: no token, no JSON envelope.
      if (clean === 'asset' || clean.startsWith('asset/')) {
        await serveAsset(req, res, clean.slice('asset'.length + 1))
        return
      }
      if (!isAuthorized(req)) {
        send(403, { ok: false, error: 'forbidden: 缺少或错误的随手笔记访问令牌' })
        return
      }
      const method = clean || 'ping'
      const fn = methods[method]
      if (typeof fn !== 'function') {
        send(404, { ok: false, error: `unknown method: ${method}` })
        return
      }
      const args = req.method === 'POST' ? await readJsonBody(req) : {}
      send(200, { ok: true, data: await fn(args) })
    } catch (err) {
      console.error(`${TAG} rpc failed:`, err)
      trace(`rpc error: ${err?.message}`)
      send(500, { ok: false, error: String(err?.message ?? err) })
    }
  }

  try {
    // dsh 0.3.0-rc.2: webServer routes default to auth:'required' (401 for anonymous).
    // This router does its own token/origin check in isAuthorized, so it opts out here.
    const dispose = ctx.webServer.register({ kind: 'prefix', path: BASE, handler, auth: 'anonymous' })
    trace(`rpc route registered at ${BASE}/*`)
    console.log(`${TAG} rpc route registered at ${BASE}/*`)
    // Let Cordis own disposal so a reload cannot leave a stale route behind.
    if (typeof ctx.effect === 'function') ctx.effect(() => dispose)
  } catch (err) {
    console.error(`${TAG} rpc route registration failed:`, err)
    trace(`rpc route FAILED: ${err?.message}`)
  }
}
