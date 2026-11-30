/**
 * dsh-hand-note · note store (host half)
 *
 * A zero-dependency Markdown note library on disk. One note = one
 * `<uuid>.md` file with a small frontmatter header, so the whole library stays
 * readable and editable outside dsh (any editor, file manager, git, sync tool).
 *
 * Layout — directories are real folders, not a field in the header:
 *   <root>/                    ← ~/dsh随手笔记 by default, user-changeable
 *     notes/
 *       随手记.md                ← root level (no directory)
 *       工作/
 *         项目A.md
 *         复盘/
 *           2026-10.md
 *     files/
 *       <uuid>--<original name>  ← binary attachments
 *     .trash/
 *       <stamp>-<uuid>-<rand>.md ← deleted notes, kept for 30 days
 *     tags.json                   ← custom tags registered ahead of use
 *     layout.json                 ← manual list order + pinned ids
 *
 * A note's directory is derived from its path, never stored in the
 * frontmatter: moving a file by hand in Explorer must not desync anything.
 * (Trash files are the one exception — they carry `deletedFrom` so a restore
 * knows where to put the note back.)
 *
 * Design notes:
 * - No YAML library. The frontmatter dialect is a deliberate subset:
 *   `key: scalar`, `key: "quoted scalar"`, `key: [a, b]`. Parsing takes the
 *   first colon only, so bare values may contain colons.
 * - Files dropped in by hand (no frontmatter) are still readable: the file
 *   name becomes the id and title until the note is saved once.
 * - Writes are atomic (temp file + rename) to survive a crash mid-save.
 * - An mtime-keyed cache keeps repeated list/search calls off the disk.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DEFAULT_ROOT } from './config.js'
import { resolveAttachment } from './attachments.js'

// Single source of truth lives in config.js (user-overridable); re-exported
// here so callers that already import the store keep working.
export { DEFAULT_ROOT }

export const NOTES_SUBDIR = 'notes'
export const FILE_EXT = '.md'
export const TRASH_SUBDIR = '.trash'
/** 删除的笔记在回收站保留的天数，超期在下次查看回收站时自动清理。 */
export const TRASH_KEEP_DAYS = 30
/** 写作活动日志（热力图数据源）在库根目录的文件名。 */
const ACTIVITY_FILE = 'activity.json'
/** 活动日志保留天数：够画一年热力图即可，文件不会无限膨胀。 */
const ACTIVITY_KEEP_DAYS = 400
/** 批注数据文件（独立于 Markdown 正文，不污染笔记本身）。 */
const ANNOTATIONS_FILE = 'annotations.json'
const ANNOTATION_MAX_QUOTE = 2000
const ANNOTATION_MAX_COMMENT = 5000
const FENCE = '---'
const UNTITLED = '未命名笔记'
const SORTS = new Set(['updated', 'created', 'title'])
const ILLEGAL_DIR_CHARS = /[<>:"|?*-]/

/* ------------------------------------------------------------------ */
/* directory helpers                                                   */
/* ------------------------------------------------------------------ */

/**
 * Normalise a user-supplied directory: '' is the library root, backslashes
 * become slashes, and traversal / illegal characters are rejected outright
 * rather than silently rewritten (a silent rewrite is how libraries end up
 * writing notes somewhere the user did not choose).
 */
export function normalizeDir(dir) {
  const raw = String(dir ?? '').trim().replace(/\\/g, '/')
  if (raw === '' || raw === '/') return ''
  const parts = raw.split('/').filter((part) => part !== '' && part !== '.')
  for (const part of parts) {
    if (part === '..') throw new Error('目录路径不能包含 “..”')
    if (ILLEGAL_DIR_CHARS.test(part)) throw new Error(`目录名含非法字符：${part}`)
  }
  return parts.join('/')
}

/** Ancestor chain of a normalised dir, root first: 'a/b' → ['', 'a', 'a/b']. */
export function dirChain(dir) {
  const norm = normalizeDir(dir)
  if (norm === '') return ['']
  const out = ['']
  let acc = ''
  for (const part of norm.split('/')) {
    acc = acc === '' ? part : `${acc}/${part}`
    out.push(acc)
  }
  return out
}

/** Ancestors of `dir` that do not exist on disk, deepest first. */
function missingAncestors(present, dir) {
  const chain = dirChain(dir)
  const out = []
  for (let i = chain.length - 1; i > 0; i -= 1) {
    if (!present.has(chain[i])) out.push(chain[i])
  }
  return out
}

/* ------------------------------------------------------------------ */
/* frontmatter                                                         */
/* ------------------------------------------------------------------ */

/** Quote a scalar only when leaving it bare would read back ambiguously. */
function quoteScalar(value) {
  const s = String(value ?? '')
  if (s === '') return '""'
  const risky =
    /^[-?*&!|>%@`[\]{}"',#\s]/.test(s) ||
    /[[\]{},]/.test(s) ||
    s.includes('#') ||
    s.includes(': ') ||
    /\s$/.test(s)
  if (!risky) return s
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function unquoteScalar(raw) {
  const s = String(raw ?? '').trim()
  if (s.length >= 2 && s[0] === '"' && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (s.length >= 2 && s[0] === "'" && s.endsWith("'")) {
    return s.slice(1, -1)
  }
  return s
}

/** `[a, b]` → ['a','b']; anything else → null (caller decides the fallback). */
function parseStringList(raw) {
  const s = String(raw ?? '').trim()
  if (!s.startsWith('[') || !s.endsWith(']')) return null
  const inner = s.slice(1, -1).trim()
  if (inner === '') return []
  return inner
    .split(',')
    .map((item) => unquoteScalar(item))
    .filter((item) => item !== '')
}

/**
 * Split a note file into metadata + body.
 * @param {string} rawText file contents
 * @param {string} fallbackId id derived from the file name
 */
export function parseNote(rawText, fallbackId) {
  const text = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
  const meta = {
    id: fallbackId,
    title: '',
    tags: [],
    files: [],
    created: '',
    updated: '',
    source: 'manual',
    // 回收站专用字段：只有 `<root>/.trash/` 里的文件会带（原目录 / 删除时间），
    // 正常笔记永远不写这两行 —— 目录仍以文件路径为唯一事实来源。
    deletedFrom: '',
    deletedAt: ''
  }
  let body = text

  if (text.startsWith(`${FENCE}\n`)) {
    const end = text.indexOf(`\n${FENCE}`, FENCE.length)
    if (end !== -1) {
      const block = text.slice(FENCE.length + 1, end)
      for (const line of block.split('\n')) {
        const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
        if (!m) continue
        const key = m[1]
        const raw = m[2]
        if (key === 'tags' || key === 'files') {
          const list = parseStringList(raw)
          meta[key] = list ?? (raw.trim() === '' ? [] : [unquoteScalar(raw)])
        } else if (Object.prototype.hasOwnProperty.call(meta, key)) {
          meta[key] = unquoteScalar(raw)
        }
      }
      body = text.slice(end + FENCE.length + 1)
    }
  }

  // Normalize only the outer edges so parse(serialize(n)) is idempotent:
  // leading blank lines and the single trailing newline are framing, not content.
  let out = body.replace(/^\n+/, '')
  if (out.endsWith('\n')) out = out.slice(0, -1)
  return { meta, body: out }
}

/** Serialize metadata + body back into the on-disk dialect. */
export function serializeNote(meta, body) {
  const lines = [
    FENCE,
    `id: ${quoteScalar(meta.id)}`,
    `title: ${quoteScalar(meta.title)}`,
    `tags: [${(meta.tags ?? []).map(quoteScalar).join(', ')}]`
  ]
  if (Array.isArray(meta.files) && meta.files.length > 0) {
    lines.push(`files: [${meta.files.map(quoteScalar).join(', ')}]`)
  }
  if (meta.deletedFrom) lines.push(`deletedFrom: ${quoteScalar(meta.deletedFrom)}`)
  if (meta.deletedAt) lines.push(`deletedAt: ${quoteScalar(meta.deletedAt)}`)
  lines.push(
    `created: ${quoteScalar(meta.created)}`,
    `updated: ${quoteScalar(meta.updated)}`,
    `source: ${quoteScalar(meta.source)}`,
    FENCE
  )
  const text = String(body ?? '').replace(/\s+$/, '')
  return `${lines.join('\n')}\n\n${text}${text === '' ? '' : '\n'}`
}

/** Trim, drop empties, de-duplicate case-insensitively, keep first spelling. */
export function normalizeTags(tags) {
  const out = []
  const seen = new Set()
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(',')
  for (const raw of list) {
    const tag = String(raw ?? '').trim()
    if (tag === '') continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(tag)
  }
  return out
}

/**
 * 标题 → 合法文件名主干（Windows/macOS/Linux 通吃）：非法字符换空格、压缩空白、
 * 去掉结尾的点/空格、限长 80、避开 Windows 保留设备名。清洗后为空时由调用方兜底。
 */
export function sanitizeStem(title) {
  let s = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  s = s.replace(/[. ]+$/, '')
  if (s.length > 80) s = s.slice(0, 80).replace(/\s+$/, '').replace(/[. ]+$/, '')
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`
  return s
}

/** 本地时区 YYYY-MM-DD：热力图按用户所在时区的「今天」归档，而不是 UTC 日期。 */
function localDateKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 校验并规范化一条批注；坏数据直接丢弃，不让它拖垮整份文件。 */
function cleanAnnotation(raw) {
  if (!raw || typeof raw !== 'object') return null
  const quote = String(raw.quote ?? '').slice(0, ANNOTATION_MAX_QUOTE)
  if (quote.trim() === '') return null
  const toInt = (v, fallback = 0) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback
  }
  const start = toInt(raw.start)
  const end = Math.max(start, toInt(raw.end, start + quote.length))
  const now = new Date().toISOString()
  return {
    id: String(raw.id ?? '').trim() || randomUUID(),
    quote,
    prefix: String(raw.prefix ?? '').slice(-80),
    suffix: String(raw.suffix ?? '').slice(0, 80),
    start,
    end,
    comment: String(raw.comment ?? '').slice(0, ANNOTATION_MAX_COMMENT),
    created: String(raw.created ?? '').trim() || now,
    updated: String(raw.updated ?? '').trim() || now
  }
}

/* ------------------------------------------------------------------ */
/* store                                                               */
/* ------------------------------------------------------------------ */

export class NoteStore {
  constructor(options = {}) {
    this.root = options.root || DEFAULT_ROOT
    this.notesDir = join(this.root, options.subdir || NOTES_SUBDIR)
    this.trashDir = join(this.root, TRASH_SUBDIR)
    /** @type {Map<string, {meta: object, body: string, mtimeMs: number, dir: string}>} */
    this.cache = new Map()
    this.ready = false
    /** 写作活动日志（热力图数据源）：懒加载，按天累计。 */
    this.activityCache = null
    /** 串行化 activity.json 的读改写，避免并发保存互相覆盖。 */
    this.activityQueue = Promise.resolve()
  }

  async init() {
    if (!this.ready) {
      await mkdir(this.notesDir, { recursive: true })
      this.ready = true
    }
    return this
  }

  /** Absolute path of a note file inside a (normalised) directory. */
  notePath(id, dir = '') {
    const rel = normalizeDir(dir)
    return rel === '' ? join(this.notesDir, `${id}${FILE_EXT}`) : join(this.notesDir, ...rel.split('/'), `${id}${FILE_EXT}`)
  }

  /** Absolute path of a directory (normalised). */
  dirPath(dir = '') {
    const rel = normalizeDir(dir)
    return rel === '' ? this.notesDir : join(this.notesDir, ...rel.split('/'))
  }

  /** Recursive walk of every note file: `{id, dir, file, mtimeMs}`. */
  async #scan() {
    const found = []
    const walk = async (rel) => {
      const abs = rel === '' ? this.notesDir : join(this.notesDir, ...rel.split('/'))
      let items
      try {
        items = await readdir(abs, { withFileTypes: true })
      } catch {
        return
      }
      for (const item of items) {
        if (item.isDirectory()) {
          await walk(rel === '' ? item.name : `${rel}/${item.name}`)
          continue
        }
        if (!item.isFile() || !item.name.endsWith(FILE_EXT)) continue
        const id = basename(item.name, FILE_EXT)
        const file = join(abs, item.name)
        let info
        try {
          info = await stat(file)
        } catch {
          continue
        }
        found.push({ id, dir: rel, file, mtimeMs: info.mtimeMs })
      }
    }
    await walk('')
    return found
  }

  /** Every directory that exists on disk, including empty ones. */
  async listDirs() {
    await this.init()
    const dirs = new Set()
    const walk = async (rel) => {
      const abs = rel === '' ? this.notesDir : join(this.notesDir, ...rel.split('/'))
      let items
      try {
        items = await readdir(abs, { withFileTypes: true })
      } catch {
        return
      }
      for (const item of items) {
        if (!item.isDirectory()) continue
        const next = rel === '' ? item.name : `${rel}/${item.name}`
        dirs.add(next)
        await walk(next)
      }
    }
    await walk('')
    return [...dirs].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'))
  }

  /** Read (or reuse cached) every note file. */
  async loadAll() {
    await this.init()
    const live = new Set()
    const out = []

    for (const found of await this.#scan()) {
      live.add(found.id)
      const hit = this.cache.get(found.id)
      // A note can move between directories; the path is part of identity.
      if (hit && hit.mtimeMs === found.mtimeMs && hit.dir === found.dir) {
        out.push(hit)
        continue
      }
      let text
      try {
        text = await readFile(found.file, 'utf8')
      } catch {
        continue
      }
      const { meta, body } = parseNote(text, found.id)
      const entry = {
        meta: {
          ...meta,
          id: found.id,
          dir: found.dir,
          title: meta.title || found.id,
          tags: normalizeTags(meta.tags)
        },
        body,
        mtimeMs: found.mtimeMs,
        dir: found.dir
      }
      this.cache.set(found.id, entry)
      out.push(entry)
    }

    for (const id of [...this.cache.keys()]) {
      if (!live.has(id)) this.cache.delete(id)
    }
    return out
  }

  /** Metadata only, optionally filtered by directory / tags, sorted. */
  async list({ dir, tags = [], sort = 'updated' } = {}) {
    const wanted = normalizeTags(tags)
    let entries = await this.loadAll()
    if (dir !== undefined && dir !== null) {
      const only = normalizeDir(dir)
      entries = entries.filter((e) => e.meta.dir === only)
    }
    if (wanted.length > 0) {
      entries = entries.filter((e) => wanted.every((t) => e.meta.tags.includes(t)))
    }
    const key = SORTS.has(sort) ? sort : 'updated'
    // 手动顺序 + 置顶分组（layout.json）。没有布局文件时所有笔记都是
    // “未排名”，按 sortKey 排 —— 与历史行为完全一致。
    const layout = await this.#readLayout()
    const pinSet = new Set(layout.pinned)
    entries = applyLayout(entries, layout, key)
    return entries.map((e) => ({ ...e.meta, pinned: pinSet.has(e.meta.id), excerpt: excerptOf(e.body, '') }))
  }

  /**
   * Full-text search over title / tags / body. An empty query lists every note
   * (newest first), so the panel always agrees with list() — they read
   * the same root and the same mtime cache.
   */
  async search(query = '', { limit = 50, dir, tags = [] } = {}) {
    const q = String(query ?? '').trim().toLowerCase()
    let entries = await this.loadAll()
    if (dir !== undefined && dir !== null) {
      const only = normalizeDir(dir)
      entries = entries.filter((e) => e.meta.dir === only)
    }
    const wanted = normalizeTags(tags)
    if (wanted.length > 0) {
      entries = entries.filter((e) => wanted.every((t) => e.meta.tags.includes(t)))
    }
    if (q !== '') {
      entries = entries.filter((e) =>
        e.meta.title.toLowerCase().includes(q) ||
        e.meta.tags.some((t) => t.toLowerCase().includes(q)) ||
        e.body.toLowerCase().includes(q)
      )
      // Title-prefix hits first, then newest first.
      entries.sort((a, b) => {
        const at = a.meta.title.toLowerCase().startsWith(q) ? 0 : 1
        const bt = b.meta.title.toLowerCase().startsWith(q) ? 0 : 1
        return at - bt || (b.meta.updated || '').localeCompare(a.meta.updated || '')
      })
    } else {
      entries = [...entries].sort((a, b) => (b.meta.updated || '').localeCompare(a.meta.updated || ''))
    }
    // 搜索结果按相关度排，不套手动顺序；只带上置顶标记供 UI 显示。
    const pinSet = new Set((await this.#readLayout()).pinned)
    return entries
      .slice(0, Math.max(1, Number(limit) || 50))
      .map((e) => ({ ...e.meta, pinned: pinSet.has(e.meta.id), excerpt: excerptOf(e.body, q) }))
  }

  /* -- custom tag registry ------------------------------------------------
     Tags are otherwise derived from note front matter, so a tag nobody has
     used yet would vanish. `tags.json` next to the library registers tags
     ahead of use; `removeTag` strips a tag from the registry AND every note. */

  tagsFilePath() {
    return join(this.root, 'tags.json')
  }

  async #readCustomTags() {
    try {
      const parsed = JSON.parse(await readFile(this.tagsFilePath(), 'utf8'))
      if (Array.isArray(parsed)) return normalizeTags(parsed)
      if (Array.isArray(parsed?.tags)) return normalizeTags(parsed.tags)
      return []
    } catch {
      return []
    }
  }

  async #writeCustomTags(list) {
    await mkdir(this.root, { recursive: true })
    const tmp = `${this.tagsFilePath()}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, `${JSON.stringify(list, null, 2)}\n`, 'utf8')
    await rename(tmp, this.tagsFilePath())
  }

  /** Register one or more tags (comma separated) before any note uses them. */
  async addTag(name) {
    const wanted = normalizeTags(name)
    if (wanted.length === 0) throw new Error('标签名不能为空')
    const list = await this.#readCustomTags()
    const added = []
    for (const tag of wanted) {
      if (!list.includes(tag)) {
        list.push(tag)
        added.push(tag)
      }
    }
    if (added.length > 0) await this.#writeCustomTags(list)
    return { added, tags: list }
  }

  /** Delete a tag everywhere: drop it from the registry and from every note. */
  async removeTag(name) {
    const tag = normalizeTags(name)[0]
    if (!tag) throw new Error('标签名不能为空')
    const list = (await this.#readCustomTags()).filter((t) => t !== tag)
    await this.#writeCustomTags(list)
    let touched = 0
    for (const e of await this.loadAll()) {
      if (!e.meta.tags.includes(tag)) continue
      await this.save({
        id: e.meta.id,
        title: e.meta.title,
        body: e.body,
        tags: e.meta.tags.filter((t) => t !== tag),
        files: e.meta.files,
        dir: e.meta.dir
      })
      touched += 1
    }
    return { tag, removedFromNotes: touched, tags: list }
  }

  /**
   * Rename a tag everywhere: swap it in the custom registry AND in every
   * note's front matter, so notes bound to it follow the new name at once.
   * Old name matches case-insensitively; refuses to clobber another tag.
   */
  async renameTag(from, to) {
    const oldTag = normalizeTags(from)[0]
    const [newTag] = normalizeTags(to)
    if (!oldTag) throw new Error('原标签名不能为空')
    if (!newTag) throw new Error('新标签名不能为空')
    const hit = (t) => t.toLowerCase() === oldTag.toLowerCase()
    if (newTag !== oldTag && newTag.toLowerCase() !== oldTag.toLowerCase()) {
      const clash = (await this.tags()).some((t) => t.tag.toLowerCase() === newTag.toLowerCase())
      if (clash) throw new Error(`标签「${newTag}」已存在，请换一个名字`)
    }
    let list = await this.#readCustomTags()
    if (list.some(hit)) {
      const seen = new Set()
      list = list
        .map((t) => (hit(t) ? newTag : t))
        .filter((t) => {
          const key = t.toLowerCase()
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
      await this.#writeCustomTags(list)
    }
    if (newTag === oldTag) return { from: oldTag, to: newTag, renamedInNotes: 0, tags: list }
    let touched = 0
    for (const e of await this.loadAll()) {
      if (!e.meta.tags.some(hit)) continue
      await this.save({
        id: e.meta.id,
        title: e.meta.title,
        body: e.body,
        tags: e.meta.tags.map((t) => (hit(t) ? newTag : t)),
        files: e.meta.files,
        dir: e.meta.dir,
      })
      touched += 1
    }
    return { from: oldTag, to: newTag, renamedInNotes: touched, tags: list }
  }

  /** All distinct tags (derived + custom registry) with usage counts. */
  async tags() {
    const counts = new Map()
    for (const e of await this.loadAll()) {
      for (const tag of e.meta.tags) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1)
      }
    }
    for (const tag of await this.#readCustomTags()) {
      if (!counts.has(tag)) counts.set(tag, 0)
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-Hans-CN'))
  }

  /* -- manual order & pinning ---------------------------------------------
     The order the user arranges by dragging, and the pinned set, live in
     `<root>/layout.json` next to the tag registry — never in note front
     matter, so reordering never touches a note file or its `updated` stamp.
     Ids that no longer resolve are ignored on read and drop out on the next
     write (the order array is re-snapshotted from the live library). */

  layoutFilePath() {
    return join(this.root, 'layout.json')
  }

  async #readLayout() {
    try {
      const parsed = JSON.parse(await readFile(this.layoutFilePath(), 'utf8'))
      const clean = (list) => [...new Set((Array.isArray(list) ? list : [])
        .filter((x) => typeof x === 'string' && x !== ''))]
      return { order: clean(parsed?.order), pinned: clean(parsed?.pinned) }
    } catch {
      return { order: [], pinned: [] }
    }
  }

  async #writeLayout(layout) {
    await mkdir(this.root, { recursive: true })
    const tmp = `${this.layoutFilePath()}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, `${JSON.stringify({ order: layout.order, pinned: layout.pinned }, null, 2)}\n`, 'utf8')
    await rename(tmp, this.layoutFilePath())
  }

  /**
   * Move `id` to just before `beforeId` in the displayed list (empty
   * `beforeId` = to the very end). The drag target's group decides the
   * dragged note's group: dropping before a pinned note pins it, dropping
   * anywhere in the plain area (including the end) unpins it. Both arrays are
   * re-snapshotted from the live library on every call, so notes created since
   * the last drag land exactly where they were dropped, and ids that no longer
   * exist drop out on their own.
   */
  async reorder({ id, beforeId, pinned } = {}) {
    const noteId = String(id ?? '').trim()
    if (noteId === '') throw new Error('缺少笔记 id')
    const entries = await this.loadAll()
    if (!entries.some((e) => e.meta.id === noteId)) throw new Error('笔记不存在')
    const layout = await this.#readLayout()
    const pinSet = new Set(layout.pinned)
    // 当前展示序列：置顶组（pinned 序）在前，普通组（手动序）在后
    const seq = applyLayout(entries, layout)
      .map((e) => e.meta.id)
      .filter((x) => x !== noteId)
    let anchor = String(beforeId ?? '').trim()
    if (anchor === '' || !seq.includes(anchor)) anchor = ''
    const at = anchor === '' ? seq.length : seq.indexOf(anchor)
    seq.splice(at, 0, noteId)
    // 落点定分组：锚点是置顶笔记 → 被拖笔记进置顶组；否则（含末尾）回普通组。
    // `pinned` 是客户端给的显式提示（拖到最后一个置顶行下方 = 置顶组末尾），
    // 优先于锚点推导。
    const anchorPinned = anchor !== '' && pinSet.has(anchor)
    const dragPinned = pinned === true ? true : pinned === false ? false : anchorPinned
    const nextPinSet = new Set(seq.filter((x) => pinSet.has(x) || (x === noteId && dragPinned)))
    const merged = {
      pinned: seq.filter((x) => nextPinSet.has(x)),
      order: seq.filter((x) => !nextPinSet.has(x))
    }
    await this.#writeLayout(merged)
    return merged
  }

  /**
   * Pin / unpin a note. Pinned notes render as a group above the rest, newest
   * pin first; unpinning returns the note to the top of the plain group (as a
   * fresh, unranked note) so it stays in sight right below the separator.
   */
  async setPinned({ id, pinned } = {}) {
    const noteId = String(id ?? '').trim()
    if (noteId === '') throw new Error('缺少笔记 id')
    const entries = await this.loadAll()
    if (!entries.some((e) => e.meta.id === noteId)) throw new Error('笔记不存在')
    const layout = await this.#readLayout()
    const pinnedList = pinned === true
      ? [...new Set([noteId, ...layout.pinned])]
      : layout.pinned.filter((x) => x !== noteId)
    // 置顶/取消置顶都从普通序里摘掉：置顶组的顺序只看 pinned 序；取消置顶
    // 后它是“未排名”笔记，显示在普通区最上方。
    const order = layout.order.filter((x) => x !== noteId)
    const merged = { order, pinned: pinnedList }
    await this.#writeLayout(merged)
    return merged
  }

  /** Best-effort id migration in layout.json (title-driven file renames). */
  async #migrateLayoutIds(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return
    try {
      const layout = await this.#readLayout()
      const map = new Map(pairs)
      let touched = false
      const swap = (id) => {
        const to = map.get(id)
        if (to) touched = true
        return to ?? id
      }
      layout.order = layout.order.map(swap)
      layout.pinned = layout.pinned.map(swap)
      if (touched) await this.#writeLayout(layout)
    } catch {
      /* 排序是附加信息：layout.json 出问题不该连累保存/删除 */
    }
  }

  /** Drop an id from layout.json (note deleted / moved to trash). */
  async #forgetLayoutId(id) {
    try {
      const layout = await this.#readLayout()
      const order = layout.order.filter((x) => x !== id)
      const pinned = layout.pinned.filter((x) => x !== id)
      if (order.length === layout.order.length && pinned.length === layout.pinned.length) return
      await this.#writeLayout({ order, pinned })
    } catch { /* cosmetic */ }
  }

  /* -- annotations --------------------------------------------------------
     批注独立存放在 <root>/annotations.json，按笔记 id 分组；笔记正文仍是纯
     Markdown，导出、同步、外部编辑都不受批注影响。锚点保存 quote +
     prefix/suffix + 渲染文本偏移，正文编辑后优先按上下文重新定位。 */

  annotationsFilePath() {
    return join(this.root, ANNOTATIONS_FILE)
  }

  async #readAnnotations() {
    let parsed
    try {
      parsed = JSON.parse(await readFile(this.annotationsFilePath(), 'utf8'))
    } catch {
      return { version: 1, notes: {} }
    }
    const notes = {}
    if (parsed && typeof parsed.notes === 'object' && !Array.isArray(parsed.notes)) {
      for (const [noteId, list] of Object.entries(parsed.notes)) {
        if (!Array.isArray(list)) continue
        const clean = list.map(cleanAnnotation).filter(Boolean)
        if (clean.length > 0) notes[String(noteId)] = clean
      }
    }
    return { version: 1, notes }
  }

  async #writeAnnotations(data) {
    await mkdir(this.root, { recursive: true })
    const tmp = this.annotationsFilePath() + '.tmp-' + randomUUID().slice(0, 8)
    const payload = { version: 1, notes: data?.notes ?? {} }
    await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    await rename(tmp, this.annotationsFilePath())
  }

  /** 某篇笔记的全部批注，按创建时间正序。 */
  async annotations(noteId) {
    const key = String(noteId ?? '').trim()
    if (key === '') return []
    const data = await this.#readAnnotations()
    return (data.notes[key] ?? []).slice().sort((a, b) => String(a.created).localeCompare(String(b.created)))
  }

  /** 新建或修改一条批注；comment 为空视为删除前的误操作，直接拒绝。 */
  async saveAnnotation({ noteId, id, quote, prefix, suffix, start, end, comment } = {}) {
    const key = String(noteId ?? '').trim()
    if (key === '') throw new Error('缺少笔记 id')
    const text = String(comment ?? '').trim()
    if (text === '') throw new Error('批注内容不能为空')
    const cleanQuote = String(quote ?? '').slice(0, ANNOTATION_MAX_QUOTE)
    if (cleanQuote.trim() === '') throw new Error('批注位置无效')
    const toInt = (v, fallback = 0) => {
      const n = Number(v)
      return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback
    }
    const data = await this.#readAnnotations()
    const list = data.notes[key] ?? []
    const annId = String(id ?? '').trim()
    const now = new Date().toISOString()
    let target = annId === '' ? null : list.find((item) => item.id === annId)
    if (annId !== '' && !target) throw new Error('批注不存在')
    if (target) {
      target.quote = cleanQuote
      target.prefix = String(prefix ?? '').slice(-80)
      target.suffix = String(suffix ?? '').slice(0, 80)
      target.start = toInt(start)
      target.end = Math.max(target.start, toInt(end, target.start + cleanQuote.length))
      target.comment = text.slice(0, ANNOTATION_MAX_COMMENT)
      target.updated = now
    } else {
      target = {
        id: randomUUID(),
        quote: cleanQuote,
        prefix: String(prefix ?? '').slice(-80),
        suffix: String(suffix ?? '').slice(0, 80),
        start: toInt(start),
        end: Math.max(toInt(start), toInt(end, toInt(start) + cleanQuote.length)),
        comment: text.slice(0, ANNOTATION_MAX_COMMENT),
        created: now,
        updated: now
      }
      list.push(target)
    }
    data.notes[key] = list
    await this.#writeAnnotations(data)
    return { ...target }
  }

  async removeAnnotation({ noteId, id } = {}) {
    const key = String(noteId ?? '').trim()
    const annId = String(id ?? '').trim()
    if (key === '' || annId === '') throw new Error('缺少批注标识')
    const data = await this.#readAnnotations()
    const before = data.notes[key] ?? []
    const after = before.filter((item) => item.id !== annId)
    if (after.length === before.length) return { removed: false }
    if (after.length === 0) delete data.notes[key]
    else data.notes[key] = after
    await this.#writeAnnotations(data)
    return { removed: true }
  }

  /** 标题改名导致笔记 id 变化时，把批注跟着迁到新 id。 */
  async #migrateAnnotationIds(pairs) {
    if (!Array.isArray(pairs) || pairs.length === 0) return
    try {
      const data = await this.#readAnnotations()
      let touched = false
      for (const [from, to] of pairs) {
        if (!from || !to || from === to || !data.notes[from]) continue
        const merged = [...(data.notes[to] ?? []), ...data.notes[from]]
        data.notes[to] = merged.filter((item, index) => merged.findIndex((x) => x.id === item.id) === index)
        delete data.notes[from]
        touched = true
      }
      if (touched) await this.#writeAnnotations(data)
    } catch { /* 批注是附加信息：迁移失败不该连累保存正文 */ }
  }

  /** 笔记被永久删除时清掉它的批注。 */
  async #forgetAnnotationId(id) {
    const key = String(id ?? '').trim()
    if (key === '') return
    try {
      const data = await this.#readAnnotations()
      if (!data.notes[key]) return
      delete data.notes[key]
      await this.#writeAnnotations(data)
    } catch { /* cosmetic */ }
  }

  /** One note with its body. */
  async get(id) {
    if (!id) return null
    const found = (await this.#scan()).find((f) => f.id === id)
    if (!found) return null
    let text
    try {
      text = await readFile(found.file, 'utf8')
    } catch {
      return null
    }
    const { meta, body } = parseNote(text, id)
    return {
      ...meta,
      id,
      dir: found.dir,
      title: meta.title || id,
      tags: normalizeTags(meta.tags),
      body
    }
  }

  /**
   * Create or update a note. Omit `id` to create; pass an existing id to update
   * in place. `files` accumulates — attachments are added, never dropped.
   * `dir` places a new note, or moves an existing one.
   */
  async save({ id, title, body = '', tags = [], source = 'manual', files, dir } = {}) {
    await this.init()
    const now = new Date().toISOString()
    const previous = id ? await this.#readEntry(id) : null
    const noteId = id || randomUUID()
    // 热力图只统计「真正写字」：改名 / 移动 / 只改标签都会走 save()，但正文没变，不能记账。
    const nextBody = String(body ?? '')
    const previousBody = previous ? String(previous.body ?? '') : ''
    const bodyChanged = previous ? nextBody !== previousBody : nextBody.length > 0
    const gainedChars = Math.max(0, nextBody.length - previousBody.length)

    const targetDir = dir === undefined || dir === null ? (previous?.meta.dir ?? '') : normalizeDir(dir)
    // 文件名以标题为准：标题清洗后的主干与当前文件名不同，就把文件一起改名
    //（目标名被占用时自动加 " (2)" 序号；标题清洗后为空则保留原文件名）。
    const stem = sanitizeStem(String(title ?? '').trim() || previous?.meta.title || UNTITLED)
    const fileStem = stem === '' || stem === noteId
      ? noteId
      : await this.#freeStem(stem, targetDir, noteId)

    const sourcePath = previous ? this.notePath(noteId, previous.meta.dir) : null
    const target = this.notePath(fileStem, targetDir)
    await mkdir(dirname(target), { recursive: true })

    const mergedFiles = Array.isArray(files)
      ? [...new Set([...(previous?.meta.files ?? []), ...files])]
      : [...(previous?.meta.files ?? [])]

    const meta = {
      id: fileStem,
      dir: targetDir,
      title: String(title ?? '').trim() || previous?.meta.title || UNTITLED,
      tags: normalizeTags(tags),
      files: mergedFiles,
      created: previous?.meta.created || now,
      updated: now,
      source: previous?.meta.source || source
    }

    const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, serializeNote(meta, body), 'utf8')
    if (sourcePath && sourcePath !== target) await rm(sourcePath, { force: true })
    await rename(tmp, target)
    if (sourcePath && sourcePath !== target) {
      await this.#pruneEmptyDirs(previous.meta.dir)
    }

    const info = await stat(target)
    if (fileStem !== noteId) {
      this.cache.delete(noteId)
      // 文件名（=id）随标题改了：手动排序 / 置顶登记 / 批注都迁到新 id
      await this.#migrateLayoutIds([[noteId, fileStem]])
      await this.#migrateAnnotationIds([[noteId, fileStem]])
    }
    this.cache.set(fileStem, { meta, body: String(body ?? ''), mtimeMs: info.mtimeMs, dir: targetDir })
    if (bodyChanged) await this.#recordActivity({ noteId: fileStem, chars: gainedChars })
    return { ...meta, excerpt: excerptOf(body, '') }
  }

  /** Rename a note without touching its body or tags. */
  async rename(id, title) {
    const entry = await this.#readEntry(id)
    if (!entry) return null
    const next = String(title ?? '').trim()
    if (next === '' || next === entry.meta.title) return { ...entry.meta }
    return this.save({
      id,
      title: next,
      body: entry.body,
      tags: entry.meta.tags,
      files: entry.meta.files,
      dir: entry.meta.dir
    })
  }

  /** Move a note into another directory (created when missing). */
  async move(id, dir) {
    const entry = await this.#readEntry(id)
    if (!entry) return null
    return this.save({
      id,
      title: entry.meta.title,
      body: entry.body,
      tags: entry.meta.tags,
      files: entry.meta.files,
      dir
    })
  }

  /** Create a directory, including any missing ancestor. */
  async mkdir(dir) {
    await this.init()
    const rel = normalizeDir(dir)
    if (rel === '') throw new Error('目录名不能为空')
    const missing = missingAncestors(new Set(await this.listDirs()), rel)
    for (const one of missing.reverse()) {
      await mkdir(join(this.notesDir, ...one.split('/')))
    }
    return rel
  }

  /** Rename a directory; refuses when the target already exists. */
  async renameDir(from, to) {
    const source = normalizeDir(from)
    const target = normalizeDir(to)
    if (source === '') throw new Error('根目录不能重命名')
    if (target === '') throw new Error('新目录名不能为空')
    if (source === target) return target
    if ((await this.listDirs()).includes(target)) throw new Error(`目标目录已存在：${target}`)
    await mkdir(dirname(join(this.notesDir, ...target.split('/'))), { recursive: true })
    await rename(join(this.notesDir, ...source.split('/')), join(this.notesDir, ...target.split('/')))
    this.cache.clear()
    return target
  }

  /**
   * Delete a directory. Without `cascade` it must already be empty; with it,
   * every note underneath goes too.
   */
  async removeDir(dir, { cascade = false } = {}) {
    const rel = normalizeDir(dir)
    if (rel === '') throw new Error('根目录不能删除')
    const prefix = `${rel}/`
    const entries = await this.loadAll()
    const inside = entries.filter((e) => e.meta.dir === rel || e.meta.dir.startsWith(prefix))
    if (inside.length > 0 && !cascade) {
      throw new Error(`目录「${rel}」不为空，里面还有 ${inside.length} 篇笔记`)
    }
    for (const entry of inside) {
      await this.remove(entry.meta.id)
    }
    // `remove` prunes the branch, so the directory may already be gone.
    await rm(join(this.notesDir, ...rel.split('/')), { recursive: true, force: true })
    this.cache.clear()
    return { removed: inside.length }
  }

  /**
   * Delete a note: the .md moves into `<root>/.trash/` (front matter records
   * the original directory in `deletedFrom`), and its attachments stay in
   * files/ untouched — so a restore is lossless. Only `trashPurge` actually
   * deletes the bytes.
   */
  async remove(id) {
    if (!id) return false
    // Read first: the cache may not hold this note. A null read means it is
    // gone already, so do not go looking for it a second time.
    const entry = this.cache.get(id) ?? (await this.#readEntry(id))
    if (!entry) return false
    const noteDir = entry.meta?.dir ?? ''
    const target = this.notePath(id, noteDir)
    await this.#trashFile(entry, noteDir)
    try {
      await unlink(target)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    this.cache.delete(id)
    await this.#forgetLayoutId(id)
    await this.#pruneEmptyDirs(noteDir)
    return true
  }

  /* -- trash ---------------------------------------------------------------
     Deleted notes rest in `<root>/.trash/<stamp>-<id>-<rand>.md` for
     TRASH_KEEP_DAYS days. `deletedFrom` in the front matter remembers where
     the note lived, so restore puts it back exactly; attachments were never
     dropped, so they come back too. */

  /** Move a note entry into the trash directory (never overwrites). */
  async #trashFile(entry, fromDir) {
    const meta = entry.meta ?? {}
    const nowIso = new Date().toISOString()
    const name = `${trashStamp(nowIso)}-${meta.id ?? 'note'}-${randomUUID().slice(0, 4)}${FILE_EXT}`
    await mkdir(this.trashDir, { recursive: true })
    const text = serializeNote(
      { ...meta, deletedFrom: fromDir, deletedAt: meta.deletedAt || nowIso },
      entry.body
    )
    const tmp = join(this.trashDir, `${name}.tmp-${randomUUID().slice(0, 8)}`)
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, join(this.trashDir, name))
  }

  /** Parse one trash file into a listing entry; null when unreadable. */
  async #readTrashEntry(name) {
    const file = join(this.trashDir, name)
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch {
      return null
    }
    const m = /^(\d{8}-\d{6})-(.+)\.md$/.exec(name)
    const { meta, body } = parseNote(text, m?.[2] ?? name)
    return {
      trashName: name,
      id: meta.id,
      title: meta.title || meta.id,
      tags: normalizeTags(meta.tags),
      files: Array.isArray(meta.files) ? meta.files : [],
      deletedAt: meta.deletedAt || '',
      deletedFrom: meta.deletedFrom ?? '',
      excerpt: excerptOf(body, '')
    }
  }

  /** Everything in the trash, newest deletion first; lazy-purges >30d items. */
  async trashList() {
    let names
    try {
      names = await readdir(this.trashDir)
    } catch {
      return [] // no trash dir yet = empty trash, not an error
    }
    const now = Date.now()
    const keepMs = TRASH_KEEP_DAYS * 24 * 60 * 60 * 1000
    const out = []
    for (const name of names) {
      if (!name.endsWith(FILE_EXT)) continue
      const entry = await this.#readTrashEntry(name)
      if (!entry) continue
      const at = Date.parse(entry.deletedAt)
      if (Number.isFinite(at) && now - at > keepMs) {
        // 超期：文件与附件一并清理，不再出现在列表里
        await rm(join(this.trashDir, name), { force: true })
        await this.#dropFiles(entry.files)
        await this.#forgetAnnotationId(entry.id)
        continue
      }
      out.push(entry)
    }
    out.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
    return out
  }

  /**
   * Put a trashed note back where it lived. When a live note already occupies
   * the original id (deleted, then re-imported under the same id), the restore
   * gets a fresh id instead of clobbering it.
   */
  async trashRestore(trashName) {
    const name = String(trashName ?? '').replace(/[\\/]/g, '').trim()
    if (name === '' || !name.endsWith(FILE_EXT)) throw new Error('缺少回收站条目')
    let text
    try {
      text = await readFile(join(this.trashDir, name), 'utf8')
    } catch {
      throw new Error('回收站条目不存在（可能已被清理）')
    }
    const { meta, body } = parseNote(text, '')
    let dir = ''
    try {
      dir = normalizeDir(meta.deletedFrom)
    } catch {
      dir = '' // 目录名非法（如已被手工重命名）就退回根目录，笔记本身不丢
    }
    let finalId = String(meta.id ?? '').trim()
    if (finalId !== '') {
      try {
        await stat(this.notePath(finalId, dir))
        finalId = `${finalId}-r${randomUUID().slice(0, 4)}` // id 已被占用
      } catch { /* 位置空闲，原 id 直接复用 */ }
    } else {
      finalId = randomUUID()
    }
    const now = new Date().toISOString()
    const restored = {
      id: finalId,
      // loadAll 的缓存快捷路径读 meta.dir，缺了它列表会把目录丢掉
      dir,
      title: meta.title || UNTITLED,
      tags: normalizeTags(meta.tags),
      files: Array.isArray(meta.files) ? meta.files : [],
      created: meta.created || now,
      updated: now, // 恢复即置顶，方便立刻找到它
      source: meta.source || 'manual'
    }
    const target = this.notePath(finalId, dir)
    await mkdir(dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, serializeNote(restored, body), 'utf8')
    await rename(tmp, target)
    if (meta.id && finalId !== meta.id) await this.#migrateAnnotationIds([[meta.id, finalId]])
    await rm(join(this.trashDir, name), { force: true })
    const info = await stat(target)
    this.cache.set(finalId, { meta: restored, body, mtimeMs: info.mtimeMs, dir })
    return { ...restored, dir, excerpt: excerptOf(body, '') }
  }

  /**
   * Permanently delete from the trash — with a name, just that entry; without
   * one, the whole trash. Attachment files go with the note this time.
   */
  async trashPurge(trashName) {
    if (trashName === undefined || trashName === null || String(trashName).trim() === '') {
      const entries = await this.trashList()
      for (const entry of entries) {
        await rm(join(this.trashDir, entry.trashName), { force: true })
        await this.#dropFiles(entry.files)
        await this.#forgetAnnotationId(entry.id)
      }
      return { purged: entries.length }
    }
    const name = String(trashName).replace(/[\\/]/g, '').trim()
    let files = []
    let noteId = ''
    try {
      const { meta } = parseNote(await readFile(join(this.trashDir, name), 'utf8'), '')
      files = Array.isArray(meta.files) ? meta.files : []
      noteId = String(meta.id ?? '')
    } catch { /* 条目可能已被清走——照样尽力删文件 */ }
    await rm(join(this.trashDir, name), { force: true })
    await this.#dropFiles(files)
    await this.#forgetAnnotationId(noteId)
    return { purged: 1 }
  }

  async stats() {
    const entries = await this.loadAll()
    const bytes = entries.reduce((sum, e) => sum + Buffer.byteLength(e.body, 'utf8'), 0)
    return {
      count: entries.length,
      bytes,
      root: this.root,
      notesDir: this.notesDir,
      dirs: (await this.listDirs()).length
    }
  }

  /* ---------------------------------------------------------------- */
  /* writing heatmap                                                  */
  /* ---------------------------------------------------------------- */

  /** 写作热力图：按天聚合字数 / 保存次数 / 新建与更新，返回周一对齐的连续日序列。 */
  async heatmap({ weeks = 53 } = {}) {
    await this.init()
    const span = Math.max(1, Math.min(60, Math.floor(Number(weeks) || 53)))
    const entries = await this.loadAll()
    const activity = await this.#readActivity()

    // 历史笔记没有逐日活动记录（本功能上线前写的），按「最后更新日 + 当前正文长度」回填，
    // 让第一版热力图就能看见过去的积累；有活动日志的日期以日志为准。
    const createdByDay = new Map()
    const updatedByDay = new Map()
    const charsByDay = new Map()
    for (const entry of entries) {
      const createdKey = localDateKey(entry.meta.created)
      const updatedKey = localDateKey(entry.meta.updated)
      const length = String(entry.body ?? '').length
      if (createdKey) createdByDay.set(createdKey, (createdByDay.get(createdKey) || 0) + 1)
      if (updatedKey) {
        updatedByDay.set(updatedKey, (updatedByDay.get(updatedKey) || 0) + 1)
        charsByDay.set(updatedKey, (charsByDay.get(updatedKey) || 0) + length)
      }
    }

    const end = new Date()
    end.setHours(0, 0, 0, 0)
    // 对齐到本周一，再往前推 (weeks-1) 周：固定 weeks 列，最后一列是本周（截到今天）。
    const start = new Date(end)
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
    start.setDate(start.getDate() - (span - 1) * 7)

    const days = []
    const cursor = new Date(start)
    while (cursor.getTime() <= end.getTime()) {
      const date = localDateKey(cursor)
      const logged = activity.days[date]
      const created = createdByDay.get(date) || 0
      const updated = updatedByDay.get(date) || 0
      days.push({
        date,
        chars: logged ? logged.chars : (charsByDay.get(date) || 0),
        saves: logged ? logged.saves : 0,
        created,
        updated,
        notes: logged ? logged.notes.length : updated
      })
      cursor.setDate(cursor.getDate() + 1)
    }

    const isActive = (day) => day.chars > 0 || day.saves > 0 || day.created > 0 || day.updated > 0
    const totalChars = days.reduce((sum, day) => sum + day.chars, 0)
    const createdTotal = days.reduce((sum, day) => sum + day.created, 0)
    const activeDays = days.filter(isActive).length
    let longestStreak = 0
    let running = 0
    for (const day of days) {
      if (isActive(day)) {
        running += 1
        if (running > longestStreak) longestStreak = running
      } else {
        running = 0
      }
    }
    let streakIndex = days.length - 1
    if (streakIndex >= 0 && !isActive(days[streakIndex])) streakIndex -= 1
    let currentStreak = 0
    while (streakIndex >= 0 && isActive(days[streakIndex])) {
      currentStreak += 1
      streakIndex -= 1
    }

    return {
      weeks: span,
      start: days.length ? days[0].date : '',
      end: days.length ? days[days.length - 1].date : '',
      today: localDateKey(end),
      days,
      totals: { totalChars, activeDays, createdTotal, currentStreak, longestStreak }
    }
  }

  /** 读活动日志（带内存缓存）；文件损坏时按空日志处理，不影响笔记本身。 */
  async #readActivity() {
    if (this.activityCache) return this.activityCache
    const days = {}
    try {
      const parsed = JSON.parse(await readFile(join(this.root, ACTIVITY_FILE), 'utf8'))
      for (const [key, value] of Object.entries(parsed?.days ?? {})) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !value || typeof value !== 'object') continue
        days[key] = {
          saves: Math.max(0, Math.floor(Number(value.saves) || 0)),
          chars: Math.max(0, Math.floor(Number(value.chars) || 0)),
          notes: Array.isArray(value.notes) ? value.notes.filter((n) => typeof n === 'string').slice(-500) : []
        }
      }
    } catch { /* 首次使用 / 文件被删：从空日志开始 */ }
    this.activityCache = { days }
    return this.activityCache
  }

  async #writeActivity(data) {
    await mkdir(this.root, { recursive: true })
    const target = join(this.root, ACTIVITY_FILE)
    const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, `${JSON.stringify({ version: 1, updated: new Date().toISOString(), days: data.days }, null, 2)}\n`, 'utf8')
    await rename(tmp, target)
  }

  /** 记一笔今天的写作活动；串行执行，失败不影响保存本身。 */
  async #recordActivity({ noteId = '', chars = 0 } = {}) {
    const run = async () => {
      const data = await this.#readActivity()
      const key = localDateKey()
      if (!key) return
      const day = data.days[key] || { saves: 0, chars: 0, notes: [] }
      day.saves += 1
      day.chars += Math.max(0, Math.round(Number(chars) || 0))
      if (noteId && !day.notes.includes(noteId)) day.notes.push(noteId)
      data.days[key] = day
      const cutoff = new Date()
      cutoff.setDate(cutoff.getDate() - ACTIVITY_KEEP_DAYS)
      const oldest = localDateKey(cutoff)
      for (const dateKey of Object.keys(data.days)) {
        if (dateKey < oldest) delete data.days[dateKey]
      }
      await this.#writeActivity(data)
    }
    this.activityQueue = this.activityQueue.then(run, run).catch(() => {})
    return this.activityQueue
  }

  /* ---------------------------------------------------------------- */
  /* internals                                                        */
  /* ---------------------------------------------------------------- */

  async #locate(id) {
    const found = (await this.#scan()).find((f) => f.id === id)
    if (!found) throw Object.assign(new Error('笔记不存在'), { code: 'ENOENT' })
    return found
  }

  async #readEntry(id) {
    const cached = this.cache.get(id)
    if (cached) return cached
    let found
    try {
      found = await this.#locate(id)
    } catch {
      return null
    }
    let text
    try {
      text = await readFile(found.file, 'utf8')
    } catch {
      return null
    }
    const { meta, body } = parseNote(text, id)
    return { meta: { ...meta, id, dir: found.dir }, body, mtimeMs: found.mtimeMs, dir: found.dir }
  }

  /** Remove stored attachment files, best-effort. */
  async #dropFiles(files) {
    for (const stored of files) {
      try {
        await rm(resolveAttachment(this.root, stored))
      } catch {
        /* already gone, or locked — never block a delete on it */
      }
    }
  }

  /**
   * 给一个标题主干找目录里的空闲文件名：被占用就加 " (2)"、" (3)"…
   * 自己当前占用的名字（含仅大小写不同的情形）直接复用——那是同一个文件。
   */
  async #freeStem(base, dir, selfId) {
    const self = String(selfId ?? '').toLowerCase()
    let candidate = base
    for (let n = 2; ; n += 1) {
      if (candidate === selfId || candidate.toLowerCase() === self) return candidate
      try {
        await stat(this.notePath(candidate, dir))
        candidate = `${base} (${n})`
      } catch {
        return candidate
      }
    }
  }

  /**
   * 一次性把所有笔记文件重命名为「标题.md」，标题与文件名从此一致。
   * 已一致的跳过；重名自动加序号；正文、标签、时间戳全部不动，
   * 只换文件名并把 front matter 的 id 行同步成新文件名。
   */
  async syncFileNames() {
    await this.init()
    const entries = await this.loadAll()
    const moved = []
    const failed = []
    let kept = 0
    for (const entry of entries) {
      const id = entry.meta.id
      const stem = sanitizeStem(entry.meta.title)
      if (stem === '' || stem === id || stem.toLowerCase() === String(id).toLowerCase()) {
        kept += 1
        continue
      }
      const dir = entry.meta.dir ?? ''
      const targetId = await this.#freeStem(stem, dir, id)
      const from = this.notePath(id, dir)
      const to = this.notePath(targetId, dir)
      try {
        const { meta, body } = parseNote(await readFile(from, 'utf8'), id)
        const tmp = `${to}.tmp-${randomUUID().slice(0, 8)}`
        await mkdir(dirname(to), { recursive: true })
        await writeFile(tmp, serializeNote({ ...meta, id: targetId }, body), 'utf8')
        await rename(tmp, to)
        await rm(from, { force: true })
        this.cache.delete(id)
        moved.push({ from: id, to: targetId, dir })
      } catch (err) {
        failed.push({ from: id, dir, error: err?.message ?? String(err) })
      }
    }
    // 整理改了文件名（=id）：手动排序 / 置顶登记一并迁移
    await this.#migrateLayoutIds(moved.map((m) => [m.from, m.to]))
    return { moved, failed, kept }
  }

  /**
   * Walk up from `dir` removing directories that just became empty.
   * Deliberately attempts each level instead of diffing a fresh listing: a
   * directory emptied by the move we just made still *exists* on disk, so a
   * "what is missing" comparison would skip exactly the ones worth removing.
   */
  async #pruneEmptyDirs(dir) {
    const chain = dirChain(dir)
    for (let i = chain.length - 1; i > 0; i -= 1) {
      try {
        await rmdir(join(this.notesDir, ...chain[i].split('/')))
      } catch {
        break // still holds something (or already gone) — stop climbing
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Apply manual order + pinning to a set of entries. Two independent
 * sequences in layout.json drive the display:
 *  - `pinned` orders the pinned group shown on top (newly pinned first);
 *  - `order` orders the plain group: entries it lists follow that sequence,
 *    entries not yet ranked (created after the last drag) sort by `sortKey`
 *    above the ranked block — the same "newest first" feel the library had
 *    before any manual order existed.
 * A non-'updated' sort (title / created) keeps pinning but ignores the manual
 * plain order, so an explicit sort still means something. Ids that no longer
 * resolve to a live entry are skipped everywhere.
 */
function applyLayout(entries, layout, sortKey = 'updated') {
  const pinRank = new Map()
  for (const id of layout?.pinned ?? []) {
    if (!pinRank.has(id)) pinRank.set(id, pinRank.size)
  }
  const rank = new Map()
  for (const id of layout?.order ?? []) {
    if (!rank.has(id)) rank.set(id, rank.size)
  }
  const byKey = (a, b) => {
    if (sortKey === 'title') return a.meta.title.localeCompare(b.meta.title, 'zh-Hans-CN')
    const av = a.meta[sortKey] || ''
    const bv = b.meta[sortKey] || ''
    return bv.localeCompare(av)
  }
  const arrangePlain = (list) => {
    if (sortKey !== 'updated') return [...list].sort(byKey)
    const ranked = []
    const fresh = []
    for (const e of list) (rank.has(e.meta.id) ? ranked : fresh).push(e)
    fresh.sort(byKey)
    ranked.sort((a, b) => rank.get(a.meta.id) - rank.get(b.meta.id))
    return [...fresh, ...ranked]
  }
  const pinned = []
  const plain = []
  for (const e of entries) (pinRank.has(e.meta.id) ? pinned : plain).push(e)
  pinned.sort((a, b) => pinRank.get(a.meta.id) - pinRank.get(b.meta.id))
  return [...pinned, ...arrangePlain(plain)]
}

/** A short context window around the first match, for list/search results. */
export function excerptOf(body, query) {
  const text = String(body ?? '').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  const max = 90
  const q = String(query ?? '').trim().toLowerCase()
  if (q === '') return text.length > max ? `${text.slice(0, max)}…` : text
  const at = text.toLowerCase().indexOf(q)
  if (at === -1) return text.length > max ? `${text.slice(0, max)}…` : text
  const start = Math.max(0, at - 24)
  const slice = text.slice(start, start + max)
  return `${start > 0 ? '…' : ''}${slice}${start + max < text.length ? '…' : ''}`
}

/** ISO timestamp → compact `YYYYMMDD-HHmmss` for trash file names. */
export function trashStamp(iso) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

export function createStore(options) {
  return new NoteStore(options)
}
