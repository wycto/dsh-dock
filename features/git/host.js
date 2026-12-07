// dsh-dock · 功能模块【Git 管理】· 宿主半部
//
// 定位：一个只依赖 git 命令行的本地仓库工作台。面板能看历史、看工作区、
// 看差异、暂存与提交、推送——全部走 `git` 子进程，不引入任何 git 库依赖。
//
// RPC（webServer HTTP 路由，前缀 /dsh-dock/git）：
//   GET  /info          → { defaultDir, home, platform, gitVersion, available }
//   POST /repos         { dir, depth?, includeSubdirs? } → { root, repos:[...] }
//   POST /refs          { repo } → { head, branch, branches:{local,remote}, tags, remotes }
//   POST /resolve       { path } → { repo, repoName, relPath, isDirectory }（右键入口用，无需选目录）
//   POST /commits       { repo|repos, limit?, skip?, search?, author?, branch?, path? } → { results }
//   POST /commit        { repo, sha } → { commit }（含 diff 与文件清单）
//   POST /status        { repo } → { staged, unstaged, untracked, branch, ahead, behind }
//   POST /diff          { repo, sha?|staged?|untracked?, path? } → { files:[...] }
//   POST /file          { repo, path, sha? } → { path, content, truncated }
//   POST /stage         { repo, paths, unstage?, confirm:true }
//   POST /stage-hunks   { repo, path, hunks:[索引], confirm:true } → { stagedHunks, totalHunks }
//   POST /restore-hunks { repo, path, hunks:[索引], confirm:true } → { restoredHunks, totalHunks }（局部还原）
//   POST /create-commit { repo, message, paths?, confirm:true } → { commit }
//   POST /diagnose      { repo } → { env, files, remote, checks[] }（排查推送失败）
//   POST /unpushed      { repo } → { upstream, branch, commits[], reason }
//   POST /push          { repo, remote?, branch?, confirm:true } → { output }
//   POST /pull          { repo, strategy?: 'ours'|'theirs', confirm:true } → { pulled, conflict, conflictFiles, ... }
//   POST /abort-merge   { repo, confirm:true } → { aborted }（冲突弹窗选取消时回滚合并）
//
// 安全约定：
//   - 只接受绝对路径，拒绝含 NUL 的串；路径必须真实存在且是目录。
//   - 一律 execFile('git', [...]) 传参数组，绝不拼 shell 字符串，也不经 shell 执行。
//   - 仓库发现有条数与深度上限，避免误选家目录时把整盘扫一遍。
//   - 写操作（stage / create-commit / push）额外要求 confirm: true，防止误触。
//   - 路由挂在 /dsh-dock/git 前缀下，注册处显式 auth: 'required' 并把 peer 透传给信任栅栏。
import { execFile } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { readBody, rejectUntrustedRequest, sendJson } from '../../src/host-core.js'

/** 普通 git 命令超时（毫秒）。 */
const GIT_TIMEOUT_MS = 15000

/** push 可能走网络，单独给更长的超时。 */
const GIT_PUSH_TIMEOUT_MS = 120000

/** 单条 git 命令输出上限（字节）。 */
const GIT_MAX_BUFFER = 32 * 1024 * 1024

/** 仓库发现：最大深度与最多返回条数（防止选中家目录时把整盘扫穿）。 */
const SCAN_MAX_DEPTH = 4
const SCAN_MAX_REPOS = 200

/** 发现时跳过的目录名：构建产物、依赖与 VCS 内部目录，进去也没有独立仓库。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor',
  '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode',
  'Pods', 'DerivedData', '.gradle', '.m2', 'coverage', '.pnpm-store', '.yarn',
])

/** 提交列表默认条数 / 上限。 */
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

/** 一次 diff 最多回多少行（防止超大提交把面板卡死）。 */
const MAX_DIFF_LINES = 4000

/** 单文件预览最多回多少字节。 */
const MAX_FILE_BYTES = 512 * 1024

// 多仓库查询的上限。原来写死 20，用户有 29 个子仓库时直接报错、什么都看不到。
// 上限仍然要有（防止误选几千个目录把机器拖死），但放宽到能覆盖真实的多包仓库。
const MAX_REPOS_PER_QUERY = 100
// 逐仓查询的并发度：串行查 100 个仓库要几十秒，全并发又会把 git 进程打爆。
const REPO_QUERY_CONCURRENCY = 6

/** 提交列表字段分隔符（RS/US，正文里不会出现）。 */
const RS = '\u001e'
const US = '\u001f'

/** 提交列表的 pretty 格式：哈希 / 短哈希 / 作者 / 邮箱 / 作者时间 / 提交者 / 提交者时间 / 父提交 / 引用 / 标题 / 正文。 */
const LOG_FORMAT = ['%H', '%h', '%an', '%ae', '%aI', '%cn', '%cI', '%P', '%D', '%s', '%b'].join('%x1f') + '%x1e'

/** 缓存下来的可用家目录（只探一次，避免每条命令都去 stat）。 */
let cachedSshHome = null

/** 私钥文件名：id_* 且不是 .pub（rsa / ed25519 / ecdsa / dsa 及 _sk 变体）。 */
const IDENTITY_KEY_RE = /^id_[^/\\]+$/

/**
 * 给候选家目录打分：0 = 没有 .ssh；1 = 有 .ssh 目录；
 * 有私钥 +2、有 known_hosts +1、有 ssh config +1。
 *
 * 为什么不能只看「.ssh 存在」：DSH 会把 HOME 重定向到工作目录，
 * 那里常常只有一个 known_hosts（甚至只记着别的服务器的指纹），私钥仍在用户目录。
 * 只看存在性就会选中这个空壳：面板里的 git 自带 ssh 认 HOME，读它就报
 * `Host key verification failed`；而诊断用系统自带 ssh（认用户目录）却显示连通。
 *
 * @param {string} dir 候选家目录
 * @returns {Promise<number>} 分数，0 表示不可用
 */
async function scoreSshHome(dir) {
  if (!dir) return 0
  const sshDir = join(dir, '.ssh')
  let info
  try {
    info = await fsp.stat(sshDir)
  } catch {
    return 0
  }
  if (!info.isDirectory()) return 0
  let entries = []
  try {
    entries = await fsp.readdir(sshDir)
  } catch {
    entries = []
  }
  let score = 1
  if (entries.some((name) => IDENTITY_KEY_RE.test(name) && !name.endsWith('.pub'))) score += 2
  if (entries.includes('known_hosts')) score += 1
  if (entries.includes('config')) score += 1
  return score
}

/**
 * 从候选目录里挑一个最适合做 SSH 家目录的：分数最高者，同分按传入顺序。
 * 单独导出是为了让测试能直接锁住「别选中只有 known_hosts 的空壳」这条规则。
 *
 * @param {string[]} candidates 候选目录（按优先级）
 * @returns {Promise<string>} 选中的目录，一个都没有时返回空串
 */
export async function pickSshHome(candidates) {
  const seen = new Set()
  let best = ''
  let bestScore = 0
  for (const raw of candidates || []) {
    if (typeof raw !== 'string' || raw.length === 0) continue
    // Windows 路径大小写不敏感；其它平台按原样去重
    const key = process.platform === 'win32' ? raw.toLowerCase() : raw
    if (seen.has(key)) continue
    seen.add(key)
    const score = await scoreSshHome(raw)
    if (score > bestScore) {
      best = raw
      bestScore = score
    }
  }
  return best
}

/**
 * 候选家目录（按优先级）：Windows 先看用户目录，其它平台先看 HOME。
 *
 * Windows 上 OpenSSH 用的是用户目录（USERPROFILE），git 自带 ssh 认 HOME。
 * DSH 重定向的 HOME 可能是个空壳，先看用户目录才能拿到真正的密钥。
 */
function sshHomeCandidates() {
  const env = process.env
  const list = []
  if (process.platform === 'win32') {
    list.push(env.USERPROFILE || '', homedir(), env.HOME || '', env.DSH_REAL_HOME || '')
  } else {
    list.push(env.HOME || '', env.DSH_REAL_HOME || '', homedir(), '/root')
    const user = env.USER || env.USERNAME || ''
    if (user) list.push('/home/' + user, '/Users/' + user)
  }
  return list.filter(Boolean)
}

/**
 * 找出一个「真的有 SSH 配置」的家目录。
 *
 * 背景：本机（以及不少部署）把 HOME 重定向到了工作目录，那里没有私钥；
 * 而 git 自带的 ssh 认 HOME，于是推送报 `Host key verification failed`，
 * 系统自带 ssh 却走用户目录、一切正常——诊断因此会误导人。
 *
 * 规则：在候选目录里按「有私钥 > 有 known_hosts > 有 config」打分选一个。
 * 找到就缓存；都找不到返回空串，让 git 用它自己的默认行为。
 *
 * @returns {Promise<string>} 可用的 HOME，或空串
 */
async function resolveSshHome() {
  if (cachedSshHome !== null) return cachedSshHome
  cachedSshHome = await pickSshHome(sshHomeCandidates())
  return cachedSshHome
}

/**
 * 构造 git 子进程的环境变量。
 *
 * 关键点：把 HOME 换成 resolveSshHome() 选出的那个家目录——git 自带的 ssh 认 HOME，
 * 而 DSH 可能把 HOME 重定向到工作目录（那里没有私钥）。不换就会报
 * `Host key verification failed` 或 `Permission denied (publickey)`。
 *
 * 注意 `SSH_AUTH_SOCK` 要保留——ssh-agent 的路径与 HOME 无关，丢了反而连不上。
 */
function buildGitEnv() {
  const base = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  }
  if (cachedSshHome) {
    base.HOME = cachedSshHome
    base.USERPROFILE = cachedSshHome
  }
  return base
}
/**
 * 跑一条 git 命令。
 * @param {string} cwd 仓库目录（作为 -C 的目标）
 * @param {string[]} args git 子命令与参数
 * @param {{ timeout?: number, allowFail?: boolean, input?: string }} [options] input 会写入 stdin（如 git apply）
 * @returns {Promise<string>} 标准输出（已去尾空白）
 */
function git(cwd, args, options = {}) {
  const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : GIT_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-C', cwd, '--no-pager', ...args],
      {
        timeout,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        // 需要往 stdin 喂数据的场景（git apply --cached 打补丁）
        ...(typeof options.input === 'string' ? { input: options.input } : {}),
        env: buildGitEnv(),
      },
      (error, stdout, stderr) => {
        if (error) {
          // 有些命令（git diff --no-index / diff --quiet）用退出码表达「有差异」，
          // 调用方显式 allowFail 时照常返回 stdout。
          if (options.allowFail) {
            resolve(String(stdout || ''))
            return
          }
          const detail = String(stderr || '').trim() || (error && error.message) || String(error)
          reject(new Error(detail))
          return
        }
        resolve(String(stdout || ''))
      },
    )
  })
}

/** 路径是否可当作仓库目录使用：绝对路径、无 NUL、真实存在且是目录。 */
async function assertDirectory(path, label) {
  if (typeof path !== 'string' || path.length === 0) throw new Error((label || '路径') + '不能为空')
  if (path.includes('\0')) throw new Error((label || '路径') + '含非法字符')
  if (!isAbsolute(path)) throw new Error((label || '路径') + '必须是绝对路径：' + path)
  let info
  try {
    info = await fsp.stat(path)
  } catch {
    throw new Error((label || '路径') + '不存在或不可读：' + path)
  }
  if (!info.isDirectory()) throw new Error((label || '路径') + '不是目录：' + path)
  return path
}

/** 校验仓库路径并确认它确实是 git 仓库（有 .git 或处于工作树内）。 */
async function assertRepo(path) {
  await assertDirectory(path, '仓库目录')
  try {
    const top = (await git(path, ['rev-parse', '--show-toplevel'])).trim()
    return top.length > 0 ? top : path
  } catch (error) {
    throw new Error('不是 Git 仓库：' + path + '（' + ((error && error.message) || String(error)) + '）')
  }
}

/** 校验仓库内的相对路径：不许绝对路径、不许 .. 逃逸。 */
function assertRepoPath(path) {
  if (typeof path !== 'string' || path.length === 0) throw new Error('文件路径不能为空')
  if (path.includes('\0')) throw new Error('文件路径含非法字符')
  if (isAbsolute(path)) throw new Error('文件路径必须是仓库内的相对路径：' + path)
  const parts = path.split(/[\\/]+/)
  if (parts.some((p) => p === '..')) throw new Error('文件路径不允许跳出仓库：' + path)
  return path
}

/** 该目录自身是否是 git 仓库工作树（有 .git 文件或目录）。 */
async function isRepoRoot(dir) {
  try {
    const info = await fsp.stat(join(dir, '.git'))
    return info.isDirectory() || info.isFile()
  } catch {
    return false
  }
}

/** 相对路径转成用 / 分隔的展示串（Windows 反斜杠统一）。 */
function posixRel(from, to) {
  const rel = relative(from, to)
  if (rel === '') return '.'
  return rel.split(sep).join('/')
}

/**
 * 读一个仓库的摘要：当前分支、HEAD、工作区是否干净、最近一条提交。
 * 不是仓库（或 git 报错）时返回 null，调用方按「不是仓库」处理。
 */
async function repoSummary(dir) {
  let branch = ''
  let head = ''
  let dirty = 0
  let last = null
  try {
    branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  } catch {
    return null
  }
  try {
    head = (await git(dir, ['rev-parse', '--short', 'HEAD'])).trim()
  } catch {
    head = ''
  }
  try {
    const status = await git(dir, ['status', '--porcelain'])
    dirty = status.split('\n').filter((line) => line.trim().length > 0).length
  } catch {
    dirty = 0
  }
  if (head) {
    try {
      const raw = await git(dir, ['log', '-1', '--pretty=format:%h' + US + '%aI' + US + '%an' + US + '%s'])
      const parts = raw.split(US)
      if (parts.length >= 4) {
        last = { sha: parts[0], date: parts[1], author: parts[2], subject: parts[3] }
      }
    } catch {
      last = null
    }
  }
  return { branch, head, dirty, last }
}

/**
 * 在 root 下发现仓库：root 自身 + 指定深度内的子目录仓库。
 * 每个候选目录先判 .git 存在，再问 git 拿摘要，避免把普通目录当仓库。
 */
async function discoverRepos(root, depth, includeSubdirs) {
  const found = []
  const seen = new Set()
  const maxDepth = Math.min(Math.max(Number(depth) || 0, 0), SCAN_MAX_DEPTH)

  async function consider(dir) {
    if (found.length >= SCAN_MAX_REPOS) return
    if (seen.has(dir)) return
    seen.add(dir)
    if (!(await isRepoRoot(dir))) return
    const summary = await repoSummary(dir)
    if (summary === null) return
    found.push(Object.assign({
      path: dir,
      name: basename(dir) || dir,
      relPath: posixRel(root, dir),
      isRoot: dir === root,
    }, summary))
  }

  await consider(root)
  if (!includeSubdirs || maxDepth === 0) return found

  async function walk(dir, level) {
    if (level > maxDepth || found.length >= SCAN_MAX_REPOS) return
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (found.length >= SCAN_MAX_REPOS) return
      if (!entry.isDirectory()) continue
      if (SKIP_DIRS.has(entry.name)) continue
      if (entry.name.startsWith('.')) continue
      const child = join(dir, entry.name)
      await consider(child)
      await walk(child, level + 1)
    }
  }

  await walk(root, 1)
  return found
}

/** 把 git log 的原始输出解析成提交对象数组。 */
function parseLog(raw) {
  const commits = []
  for (const record of String(raw || '').split(RS)) {
    const text = record.replace(/^\n/, '')
    if (text.trim().length === 0) continue
    const parts = text.split(US)
    if (parts.length < 10) continue
    const body = parts.length > 10 ? parts.slice(10).join(US) : ''
    commits.push({
      sha: parts[0],
      shortSha: parts[1],
      author: parts[2],
      authorEmail: parts[3],
      authorDate: parts[4],
      committer: parts[5],
      committerDate: parts[6],
      parents: parts[7] ? parts[7].split(' ').filter(Boolean) : [],
      refs: parts[8] ? parts[8].split(',').map((x) => x.trim()).filter(Boolean) : [],
      subject: parts[9],
      body: body.trim(),
    })
  }
  return commits
}

/** 把 YYYY-MM-DD 或 ISO 时间转成 git 认识的 --since/--until 值；无效返回空串。 */
function normalizeDate(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  // 只接受日期与常见 ISO 形式，避免把任意字符串塞给 git
  if (!/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2})?)?/.test(text)) return ''
  return text
}

/**
 * 读一个仓库的提交记录。
 * @param {string} repo 仓库目录
 * @param {{ limit?: number, skip?: number, search?: string, searchIn?: string, author?: string, branch?: string, path?: string, since?: string, until?: string }} options
 *   searchIn: 'message'（只搜说明，默认）| 'all'（说明 + 作者 + 哈希）
 */
/**
 * 按固定并发度跑一组异步任务，结果按输入顺序返回。
 *
 * 多仓库查询用它：串行太慢，全并发会把 git 进程打爆。
 * @param {Array} items 待处理项
 * @param {number} limit 并发度
 * @param {(item: any) => Promise<any>} fn 单项处理函数（自己负责捕获异常）
 * @returns {Promise<Array>} 与 items 等长、同序的结果
 */
async function mapWithConcurrency(items, limit, fn) {
  const list = Array.isArray(items) ? items : []
  const out = new Array(list.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= list.length) return
      out[i] = await fn(list[i], i)
    }
  }
  const size = Math.max(1, Math.min(limit, list.length))
  await Promise.all(Array.from({ length: size }, worker))
  return out
}

async function readCommits(repo, options) {
  await assertDirectory(repo, '仓库目录')
  const limit = Math.min(Math.max(Number(options.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
  const skip = Math.max(Number(options.skip) || 0, 0)
  const args = ['log', '--no-color', '--pretty=format:' + LOG_FORMAT, '-n', String(limit)]
  if (skip > 0) args.push('--skip', String(skip))
  const search = typeof options.search === 'string' ? options.search.trim() : ''
  if (search) {
    if (options.searchIn === 'all') {
      // 同时匹配说明/正文/作者/哈希：--grep 与 --author 是「或」关系，用 --all-match 会变「且」，
      // 所以这里分开取两次再按顺序合并会打乱时间线——改用 pickaxe 风格的组合不可靠，
      // 直接在一次 log 里用多个 --grep（默认就是「或」）。
      args.push('--grep', search, '-i', '--author', search)
    } else {
      args.push('--grep', search, '-i')
    }
  }
  const author = typeof options.author === 'string' ? options.author.trim() : ''
  // searchIn=all 时 author 已作为关键词参与匹配，再叠一次会变成「且」，跳过
  if (author && options.searchIn !== 'all') args.push('--author', author)
  const since = normalizeDate(options.since)
  if (since) args.push('--since', since)
  const until = normalizeDate(options.until)
  if (until) args.push('--until', until)
  const branch = typeof options.branch === 'string' ? options.branch.trim() : ''
  args.push(branch || 'HEAD')
  // 路径过滤放在 -- 之后，避免和分支名混淆
  const path = typeof options.path === 'string' ? options.path.trim() : ''
  if (path) args.push('--', assertRepoPath(path))
  const raw = await git(repo, args)
  return parseLog(raw)
}

/** 把统一 diff 文本按文件切块并解析出每个 hunk 的行。 */
function parseDiff(raw) {
  const files = []
  let current = null
  let hunk = null
  const lines = String(raw || '').split('\n')
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) files.push(current)
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      current = {
        path: m ? m[2] : '',
        oldPath: m ? m[1] : '',
        status: 'modified',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      }
      hunk = null
      continue
    }
    if (current === null) continue
    if (line.startsWith('new file mode')) { current.status = 'added'; continue }
    if (line.startsWith('deleted file mode')) { current.status = 'deleted'; continue }
    if (line.startsWith('rename from ')) { current.oldPath = line.slice(12); current.status = 'renamed'; continue }
    if (line.startsWith('rename to ')) { current.path = line.slice(10); continue }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') { current.binary = true; continue }
    if (line.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      hunk = {
        header: line,
        oldStart: m ? Number(m[1]) : 0,
        newStart: m ? Number(m[3]) : 0,
        lines: [],
      }
      current.hunks.push(hunk)
      continue
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ')) continue
    if (hunk === null) continue
    const kind = line.startsWith('+') ? '+' : line.startsWith('-') ? '-' : line.startsWith('\\') ? '\\' : ' '
    if (kind === '+') current.additions += 1
    else if (kind === '-') current.deletions += 1
    hunk.lines.push({ kind, text: line.slice(1) })
  }
  if (current) files.push(current)
  // 超大 diff 截断：保留前面的文件，标记 truncated
  let total = 0
  const kept = []
  for (const f of files) {
    let lines2 = 0
    for (const h of f.hunks) lines2 += h.lines.length
    if (total + lines2 > MAX_DIFF_LINES) {
      f.truncated = true
      kept.push(f)
      return { files: kept, truncated: true }
    }
    total += lines2
    kept.push(f)
  }
  return { files: kept, truncated: false }
}

/** 读一条提交的详情：说明、作者/提交者、变更文件与增删行数、完整 diff。 */
async function readCommit(repo, sha) {
  await assertDirectory(repo, '仓库目录')
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
  const meta = await git(repo, ['show', '-s', '--no-color', '--pretty=format:%H' + US + '%h' + US + '%an' + US + '%ae' + US + '%aI' + US + '%cn' + US + '%ce' + US + '%cI' + US + '%P' + US + '%D' + US + '%s' + US + '%b', sha])
  const parts = meta.split(US)
  if (parts.length < 11) throw new Error('无法解析提交信息：' + sha)
  const numstat = await git(repo, ['show', '--no-color', '--numstat', '--format=', sha])
  const files = []
  let additions = 0
  let deletions = 0
  for (const line of numstat.split('\n')) {
    if (line.trim().length === 0) continue
    const cols = line.split('\t')
    if (cols.length < 3) continue
    const added = cols[0] === '-' ? 0 : Number(cols[0]) || 0
    const removed = cols[1] === '-' ? 0 : Number(cols[1]) || 0
    additions += added
    deletions += removed
    files.push({ path: cols.slice(2).join('\t'), additions: added, deletions: removed })
  }
  let diff = { files: [], truncated: false }
  try {
    // 合并提交默认不展开 diff；--first-parent 取与第一个父提交的差异，正是用户想看的
    const raw = await git(repo, ['show', '--no-color', '--format=', '--patch', '--first-parent', sha])
    diff = parseDiff(raw)
  } catch {
    diff = { files: [], truncated: false }
  }
  return {
    sha: parts[0],
    shortSha: parts[1],
    author: parts[2],
    authorEmail: parts[3],
    authorDate: parts[4],
    committer: parts[5],
    committerEmail: parts[6],
    committerDate: parts[7],
    parents: parts[8] ? parts[8].split(' ').filter(Boolean) : [],
    refs: parts[9] ? parts[9].split(',').map((x) => x.trim()).filter(Boolean) : [],
    subject: parts[10],
    body: parts.slice(11).join(US).trim(),
    additions,
    deletions,
    files,
    diff,
  }
}


/**
 * 把任意路径解析成「所在仓库 + 仓库内相对路径」。
 * 用于右键「查看 Git 历史」：不需要选目录弹窗，服务器上没有原生对话框也能用。
 * @param {string} target 绝对路径（目录或文件）
 */
async function resolveRepoForPath(target) {
  if (typeof target !== 'string' || target.length === 0) throw new Error('路径不能为空')
  if (target.includes('\0')) throw new Error('路径含非法字符')
  if (!isAbsolute(target)) throw new Error('路径必须是绝对路径：' + target)
  let info
  try {
    info = await fsp.stat(target)
  } catch {
    throw new Error('路径不存在或不可读：' + target)
  }
  // 文件就取它所在的目录
  const dir = info.isDirectory() ? target : join(target, '..')
  let top = ''
  try {
    top = (await git(dir, ['rev-parse', '--show-toplevel'])).trim()
  } catch (error) {
    throw new Error('该路径不在任何 Git 仓库内：' + target + '（' + ((error && error.message) || String(error)) + '）')
  }
  if (!top) throw new Error('该路径不在任何 Git 仓库内：' + target)
  // git 返回的是**真实路径**（macOS 的 /var 是 /private/var 的符号链接）。
  // 直接用入参算相对路径会得到一串 ../，所以两边都先 realpath 再比。
  let realTarget = target
  let realTop = top
  try { realTarget = await fsp.realpath(target) } catch { /* 保持原值 */ }
  try { realTop = await fsp.realpath(top) } catch { /* 保持原值 */ }
  const rel = posixRel(realTop, realTarget)
  return {
    repo: top,
    repoName: basename(top) || top,
    // 相对仓库根的路径；'..' 表示目标在仓库之上（理论上不会发生）
    relPath: rel,
    isDirectory: info.isDirectory(),
    exists: true,
  }
}

/** 读引用：当前分支、本地/远端分支、标签、远端。 */
async function readRefs(repo) {
  await assertDirectory(repo, '仓库目录')
  let head = ''
  let branch = ''
  let detached = false
  try {
    branch = (await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    detached = branch === 'HEAD'
  } catch {
    branch = ''
  }
  try {
    head = (await git(repo, ['rev-parse', '--short', 'HEAD'])).trim()
  } catch {
    head = ''
  }
  const out = { head, branch, detached, local: [], remote: [], tags: [], remotes: [], upstream: '', ahead: 0, behind: 0 }
  try {
    const raw = await git(repo, ['for-each-ref', '--format=%(refname)' + US + '%(refname:short)' + US + '%(objectname:short)' + US + '%(committerdate:iso-strict)' + US + '%(subject)', 'refs/heads', 'refs/remotes', 'refs/tags'])
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      const p = line.split(US)
      if (p.length < 5) continue
      const [full, short, sha, date, subject] = p
      const row = { name: short, full, sha, date, subject }
      if (full.startsWith('refs/heads/')) out.local.push(row)
      else if (full.startsWith('refs/remotes/')) out.remote.push(row)
      else if (full.startsWith('refs/tags/')) out.tags.push(row)
    }
  } catch { /* 空仓库：没有任何引用 */ }
  try {
    const list = await git(repo, ['remote'])
    out.remotes = list.split('\n').map((x) => x.trim()).filter(Boolean)
  } catch { out.remotes = [] }
  try {
    const up = (await git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])).trim()
    out.upstream = up
    const counts = await git(repo, ['rev-list', '--left-right', '--count', up + '...HEAD'])
    const m = counts.trim().split(/\s+/)
    out.behind = Number(m[0]) || 0
    out.ahead = Number(m[1]) || 0
  } catch { out.upstream = '' }
  return out
}

/** 解析 git status --porcelain=v1 -z 的输出。 */
function parseStatus(raw) {
  const entries = []
  const parts = String(raw || '').split('\0')
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i]
    if (!item || item.length < 4) continue
    const x = item[0]
    const y = item[1]
    const path = item.slice(3)
    // 重命名/复制：下一个 NUL 段是原路径
    let origPath = ''
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = parts[i + 1] || ''
      i += 1
    }
    entries.push({
      path,
      origPath,
      index: x,
      worktree: y,
      staged: x !== ' ' && x !== '?',
      untracked: x === '?',
      conflicted: x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D'),
    })
  }
  return entries
}

/** 读取工作区相对 HEAD 的增删行数，供变更文件树与工具栏显示。 */
async function readDiffStats(repo, entries) {
  const raw = await git(repo, ['diff', '--no-color', '--numstat', '-z', 'HEAD', '--'], { allowFail: true })
  const stats = new Map()
  const parts = String(raw || '').split('\0')
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(parts[i])
    if (!match) continue
    let path = match[3]
    if (!path) {
      const oldPath = parts[++i]
      const newPath = parts[++i]
      path = newPath || oldPath || ''
    }
    if (!path) continue
    stats.set(path, {
      additions: match[1] === '-' ? 0 : Number(match[1]) || 0,
      deletions: match[2] === '-' ? 0 : Number(match[2]) || 0,
    })
  }
  for (const entry of entries || []) {
    if (!entry.untracked || stats.has(entry.path)) continue
    const untracked = await git(repo, ['diff', '--no-color', '--numstat', '--no-index', '--', '/dev/null', entry.path], { allowFail: true })
    const match = /^(\d+|-)\t(\d+|-)\t/.exec(String(untracked || ''))
    stats.set(entry.path, {
      additions: match && match[1] !== '-' ? Number(match[1]) || 0 : 0,
      deletions: match && match[2] !== '-' ? Number(match[2]) || 0 : 0,
    })
  }
  return stats
}

/** 工作区状态：分支、领先落后、暂存区与未暂存改动。 */
async function readStatus(repo) {
  await assertRepo(repo)
  const refs = await readRefs(repo)
  const raw = await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const entries = parseStatus(raw)
  const stats = await readDiffStats(repo, entries)
  for (const entry of entries) {
    const item = stats.get(entry.path) || { additions: 0, deletions: 0 }
    entry.additions = item.additions
    entry.deletions = item.deletions
  }
  return {
    branch: refs.branch,
    head: refs.head,
    detached: refs.detached,
    upstream: refs.upstream,
    ahead: refs.ahead,
    behind: refs.behind,
    entries,
    stagedCount: entries.filter((e) => e.staged).length,
    unstagedCount: entries.filter((e) => !e.staged && !e.untracked).length,
    untrackedCount: entries.filter((e) => e.untracked).length,
  }
}

/**
 * 读差异：三种来源之一——某条提交（sha）、暂存区（staged）、工作区（默认）。
 * path 给定时只看该文件。
 */
async function readDiff(repo, options) {
  await assertRepo(repo)
  const args = ['diff', '--no-color', '--no-ext-diff', '--patch']
  const sha = typeof options.sha === 'string' ? options.sha.trim() : ''
  const staged = options.staged === true
  const combined = options.combined === true
  const untracked = options.untracked === true
  let target = ''
  if (sha) {
    if (!/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
    // 提交 → 与第一个父提交比较；根提交用 --root
    args.push('--first-parent', sha + '^!')
    target = sha
  } else if (untracked) {
    // 未跟踪文件：用 --no-index 对空文件比，得到整份内容作为新增。
    // 必须用**相对路径**调用：传绝对路径时 git 会把整个路径当成文件名，
    // 解析出来的 path 变成 'Users/xxx/repo/file' 这种，界面上就显示错了。
    const path = assertRepoPath(options.path)
    const raw = await git(repo, ['diff', '--no-color', '--no-ext-diff', '--no-index', '--', '/dev/null', path], { allowFail: true })
    const parsed = parseDiff(raw)
    return { target: path, source: 'untracked', truncated: parsed.truncated, files: parsed.files }
  } else {
    if (combined) args.push('HEAD')
    else if (staged) args.push('--cached')
    target = combined ? 'combined' : staged ? 'staged' : 'worktree'
    const path = typeof options.path === 'string' && options.path.trim() ? options.path.trim() : ''
    if (path) args.push('--', assertRepoPath(path))
  }
  const raw = await git(repo, args, { allowFail: true })
  const parsed = parseDiff(raw)
  return { target, source: sha ? 'commit' : combined ? 'combined' : staged ? 'staged' : 'worktree', truncated: parsed.truncated, files: parsed.files }
}

/** 读仓库内某个文件的文本内容（可指定提交）。 */
async function readFile(repo, options) {
  await assertRepo(repo)
  const path = assertRepoPath(options.path)
  const sha = typeof options.sha === 'string' ? options.sha.trim() : ''
  // rev：任意 git 引用（HEAD、HEAD^、分支名）。工作区场景没有提交哈希，
  // 但要展示「改动前」的内容，就必须能读 HEAD 版本。
  const rev = typeof options.rev === 'string' ? options.rev.trim() : ''
  let content = ''
  if (rev) {
    // 只允许引用表达式，不接受带冒号的路径拼接，避免注入
    if (!/^[A-Za-z0-9_^~./-]+$/.test(rev)) throw new Error('引用不合法：' + rev)
    content = await git(repo, ['show', rev + ':' + path])
  } else if (sha) {
    if (!/^[0-9a-fA-F]{4,64}$/.test(sha)) throw new Error('提交哈希不合法：' + sha)
    content = await git(repo, ['show', sha + ':' + path])
  } else {
    const full = join(repo, path)
    const info = await fsp.stat(full)
    if (info.size > MAX_FILE_BYTES) {
      content = (await fsp.readFile(full)).subarray(0, MAX_FILE_BYTES).toString('utf8')
      return { path, sha, content, truncated: true, size: info.size }
    }
    content = await fsp.readFile(full, 'utf8')
    return { path, sha, content, truncated: false, size: info.size }
  }
  const truncated = content.length > MAX_FILE_BYTES
  return { path, sha, rev, content: truncated ? content.slice(0, MAX_FILE_BYTES) : content, truncated, size: content.length }
}

/** 暂存 / 取消暂存指定文件。 */
async function stageFiles(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const paths = Array.isArray(options.paths) ? options.paths : []
  if (paths.length === 0) throw new Error('至少指定一个文件')
  const clean = paths.map(assertRepoPath)
  if (options.unstage === true) {
    await git(top, ['reset', '--', ...clean])
  } else {
    // 新文件与已跟踪文件统一用 add；删除的文件也由 add -A 覆盖
    await git(top, ['add', '--', ...clean])
  }
  return readStatus(top)
}

/** 提交暂存内容（或指定的文件）。 */
async function createCommit(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const message = typeof options.message === 'string' ? options.message.trim() : ''
  if (message.length === 0) throw new Error('提交说明不能为空')
  const paths = Array.isArray(options.paths) ? options.paths : []
  if (paths.length > 0) {
    // 只提交指定文件：先单独暂存，再提交这些路径
    const clean = paths.map(assertRepoPath)
    await git(top, ['add', '--', ...clean])
    await git(top, ['commit', '-m', message, '--', ...clean])
  } else {
    const staged = await git(top, ['diff', '--cached', '--name-only'])
    if (staged.trim().length === 0) throw new Error('暂存区没有可提交的改动')
    await git(top, ['commit', '-m', message])
  }
  const sha = (await git(top, ['rev-parse', '--short', 'HEAD'])).trim()
  const detail = await readCommit(top, sha)
  return { repo: top, commit: detail }
}

/** 推送到远端。 */
async function pushRepo(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const remote = typeof options.remote === 'string' ? options.remote.trim() : ''
  const branch = typeof options.branch === 'string' ? options.branch.trim() : ''
  const args = ['push']
  if (remote) args.push(remote)
  if (branch) args.push(branch)
  // 不能用 allowFail：推送失败时 git 往 stderr 写原因、退出码非 0，
  // allowFail 会把失败当成功返回，界面只显示「已推送」或干脆没反应。
  // 这里让失败抛出来，由路由层转成 500，客户端才能显示真正的原因。
  const output = await git(top, args, { timeout: GIT_PUSH_TIMEOUT_MS })
  return { repo: top, remote: remote || '(默认)', branch: branch || '(当前分支)', output: output.trim() }
}

/**
 * 更新代码：fetch 后把当前分支快进到上游。
 *
 * 只做 `--ff-only`：本地有未合并的提交时直接失败并说明原因，
 * 不生成合并提交——面板上点一下「更新」就产生一个 merge commit 太意外了。
 * 工作区有未提交改动时也拒绝：git 自己会拦，但提前说清楚更好懂。
 */
/**
 * 更新代码，带冲突策略。
 *
 * 三种策略（用户要求冲突时三选一）：
 * - `merge`：正常合并（`git pull --no-ff`），冲突留在工作区让人手动解决
 * - `ours`：接受本地（`-X ours`），冲突处保留本地版本
 * - `theirs`：接受远端（`-X theirs`），冲突处采用远端版本
 *
 * 先用 `pull --ff-only` 试一次：能快进就不必产生合并提交。
 * 快进失败（本地有提交 / 已分叉）时才按策略走，这样「只是落后」的常见情况仍然干净。
 */
async function pullRepo(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const strategy = typeof options.strategy === 'string' ? options.strategy : ''
  const branch = (await git(top, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  if (!branch || branch === 'HEAD') throw new Error('当前处于分离头指针状态，无法更新')
  const upstream = (await git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFail: true })).trim()
  if (!upstream) throw new Error('当前分支没有上游分支，无法更新（先设置 upstream 或手动推送一次）')
  await git(top, ['fetch', '--prune'], { timeout: GIT_PUSH_TIMEOUT_MS, allowFail: true })
  const counts = (await git(top, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'], { allowFail: true })).trim()
  const [aheadN, behindN] = counts.split(/\s+/).map((n) => Number(n) || 0)
  if (behindN === 0) {
    return { repo: top, branch, upstream, pulled: false, ahead: aheadN, behind: 0, conflict: false, output: '已是最新版本' }
  }
  // 本地没有分叉 → 直接快进，最干净
  if (aheadN === 0) {
    const out = await git(top, ['merge', '--ff-only', '@{u}'], { allowFail: true })
    return { repo: top, branch, upstream, pulled: true, ahead: 0, behind: behindN, conflict: false, output: out.trim() }
  }
  // 已分叉：必须合并，按策略处理冲突
  const args = ['merge', '--no-edit']
  if (strategy === 'ours') args.push('-X', 'ours')
  else if (strategy === 'theirs') args.push('-X', 'theirs')
  args.push('@{u}')
  const out = await git(top, args, { allowFail: true })
  // 合并后检查是否留下未解决冲突
  const conflicts = (await git(top, ['diff', '--name-only', '--diff-filter=U'], { allowFail: true })).trim()
  const conflictFiles = conflicts ? conflicts.split('\n').filter(Boolean) : []
  if (conflictFiles.length > 0) {
    return {
      repo: top, branch, upstream, pulled: false, ahead: aheadN, behind: behindN,
      conflict: true, conflictFiles, strategy: strategy || '',
      output: out.trim(),
    }
  }
  return { repo: top, branch, upstream, pulled: true, ahead: 0, behind: behindN, conflict: false, strategy: strategy || '', output: out.trim() }
}

/** 放弃正在进行的合并（冲突弹窗里选「取消」时用）。 */
async function abortMerge(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const out = await git(top, ['merge', '--abort'], { allowFail: true })
  return { repo: top, aborted: true, output: out.trim() }
}
/**
 * 按片段暂存：只把指定的 hunk 加入暂存区。
 *
 * 做法是把选中的 hunk 重新拼成一份 patch，再 `git apply --cached` 打进索引——
 * 这是 git 本身支持的做法（`git add -p` 内部就是这么干的），不依赖交互式终端。
 *
 * 关键细节：
 * - patch 的 `diff --git` / `---` / `+++` 头必须完整，否则 apply 会拒绝。
 * - hunk 头里的行号是**原文件**的坐标，不能改；只取我们选中的那几个 hunk。
 * - 只暂存一部分 hunk 时，`--cached` 应用后索引里就是「部分改动」，工作区不变。
 */
/**
 * 把「选中的 hunk」拼成一份补丁。
 *
 * 暂存与还原都需要同一份拼装逻辑，抽出来避免两处各写一遍（错一处就难查）。
 * 返回的 patch 是标准 unified diff，可直接喂给 git apply。
 */
async function buildHunkPatch(top, path, wanted) {
  const raw = await git(top, ['diff', '--no-color', '--no-ext-diff', '--patch', '--', path], { allowFail: true })
  if (!raw.trim()) throw new Error('这个文件没有可处理的改动')
  const lines = raw.split('\n')
  const header = []
  const hunks = []
  let cur = null
  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (cur) hunks.push(cur)
      cur = { header: line, body: [] }
      continue
    }
    if (cur) cur.body.push(line)
    else header.push(line)
  }
  if (cur) hunks.push(cur)
  const picked = hunks.filter((_, i) => wanted.includes(i))
  if (picked.length === 0) throw new Error('选中的片段不存在（文件可能已变化，刷新后重试）')
  const patchLines = header.slice()
  for (const h of picked) {
    patchLines.push(h.header)
    patchLines.push(...h.body)
  }
  return { patch: patchLines.join('\n').replace(/\n+$/, '\n'), picked: picked.length, total: hunks.length }
}
async function stageHunks(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const path = assertRepoPath(options.path)
  const wanted = Array.isArray(options.hunks) ? options.hunks.map(Number) : []
  if (wanted.length === 0) throw new Error('至少选择一个片段')
  const { patch, picked, total } = await buildHunkPatch(top, path, wanted)
  // --cached 只写索引；--unidiff-zero 容忍零上下文（某些 diff 会这样）
  const out = await git(top, ['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-'], {
    input: patch,
    allowFail: true,
  })
  if (out && /error|fatal/i.test(out)) throw new Error(out.trim())
  return { repo: top, path, stagedHunks: picked, totalHunks: total }
}
/**
 * 还原选中的片段：把这些改动从工作区丢弃（`git checkout -p` 的非交互版本）。
 *
 * 用户要求「像 PhpStorm 这样，局部代码还原」。做法是把选中的 hunk **反向**应用：
 * 生成补丁后用 `git apply -R` 回退工作区里的这几段，其余改动不受影响。
 *
 * 只对未暂存的改动有效——已暂存的改动要先 unstage 才能还原，这里不代劳，
 * 否则用户会以为「还原了」其实索引里还留着。
 */
async function restoreHunks(repo, options) {
  const top = await assertRepo(repo)
  if (options.confirm !== true) throw new Error('写操作需要 confirm: true')
  const path = assertRepoPath(options.path)
  const wanted = Array.isArray(options.hunks) ? options.hunks.map(Number) : []
  if (wanted.length === 0) throw new Error('至少选择一个片段')
  const { patch, picked, total } = await buildHunkPatch(top, path, wanted)
  // -R 反向应用 = 撤销这几段改动；--unidiff-zero 容忍零上下文
  const out = await git(top, ['apply', '-R', '--unidiff-zero', '--whitespace=nowarn', '-'], {
    input: patch,
    allowFail: true,
  })
  if (out && /error|fatal/i.test(out)) throw new Error(out.trim())
  return { repo: top, path, restoredHunks: picked, totalHunks: total }
}

/**
 * 读取未推送的提交（`@{u}..HEAD`）。
 *
 * 推送弹窗要列出「这次会推什么」，用户才能决定逐个推还是全推。
 * 没有上游分支时返回空列表并带上原因——不是错误，只是没法列出。
 */
async function readUnpushed(repo, options) {
  const top = await assertRepo(repo)
  const upstream = (await git(top, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], { allowFail: true })).trim()
  if (!upstream) {
    return { repo: top, upstream: '', branch: '', commits: [], reason: '当前分支没有上游分支，无法列出未推送记录' }
  }
  const branch = (await git(top, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  const raw = await git(top, ['log', '--no-color', '--pretty=format:' + LOG_FORMAT, '@{u}..HEAD'], { allowFail: true })
  const commits = []
  for (const rec of raw.split(RS)) {
    if (!rec.trim()) continue
    const p = rec.split(US)
    if (p.length < 10) continue
    commits.push({
      sha: p[0], shortSha: p[1], author: p[2], authorEmail: p[3], authorDate: p[4],
      committer: p[5], committerDate: p[6], parents: p[7] ? p[7].split(' ').filter(Boolean) : [],
      refs: p[8], subject: p[9], body: (p[10] || '').trim(),
    })
  }
  return { repo: top, upstream, branch, commits, reason: '' }
}

/** 读取 git 版本（面板用来提示环境是否就绪）。 */
async function gitVersion() {
  try {
    return (await git(process.cwd(), ['--version'])).trim()
  } catch {
    return ''
  }
}

/** 统一的 JSON 错误响应。 */
function fail(res, status, message, code) {
  sendJson(res, status, { ok: false, error: { code: code || 'git-error', message } })
}

/**
 * 把常见的 git 报错翻译成可操作的中文说明。
 *
 * 原始报错对使用者几乎没有帮助：`Host key verification failed` 这种话，
 * 不说清「是什么问题、在哪台机器上、怎么修」，用户只能猜。
 *
 * 只翻译**确定**的几种；认不出来就原样返回，不要瞎猜。
 * 原文保留在末尾——排查时仍然需要看得到 git 的原话。
 *
 * @param {string} message 原始错误
 * @returns {string} 便于操作的解释（含原文）
 */
export function explainGitError(message) {
  const raw = String(message || '').trim()
  if (!raw) return raw
  const withRaw = (hint) => hint + '\n\n原始报错：' + raw
  if (/Host key verification failed/i.test(raw)) {
    return withRaw(
      '这台机器还没信任远端的 SSH 主机指纹，git 拒绝连接。\n' +
      '先点面板上的「诊断」：它会显示 git 实际使用的 known_hosts 路径，以及主机指纹是否在里面。\n' +
      '确认指纹后，在运行本面板的那台机器上执行（把主机换成你的 git 服务器，路径用诊断里显示的那个）：\n' +
      '  ssh-keyscan -H <git 主机> >> <known_hosts 路径>\n' +
      '或者先用 ssh 连一次那个地址，按提示输入 yes。\n' +
      '注意：面板里的 git 可能和系统自带 ssh 用的家目录不同，别把指纹写进另一个文件。\n' +
      '如果用的是 HTTPS 地址，则不需要这一步。'
    )
  }
  if (/Permission denied \(publickey/i.test(raw)) {
    return withRaw(
      '远端拒绝了这台机器的 SSH 公钥。\n' +
      '把本机的 ~/.ssh/id_rsa.pub（或 id_ed25519.pub）加到 git 账号的 SSH 公钥里，\n' +
      '并确认 ssh-agent 已加载对应私钥（ssh-add -l 可以看到）。'
    )
  }
  if (/Could not read from remote repository/i.test(raw)) {
    return withRaw(
      '读不到远端仓库：地址不对、仓库不存在，或这台机器没有访问权限。\n' +
      '先用 git remote -v 核对地址，再确认该账号在这个仓库上有写权限。'
    )
  }
  if (/non-fast-forward|fetch first|\[rejected\]/i.test(raw)) {
    return withRaw(
      '远端有你本地没有的提交，直接推送会被拒绝。\n' +
      '先点「更新」把远端改动拉下来（遇到冲突会提示你选择处理方式），再推送。'
    )
  }
  if (/failed to push some refs/i.test(raw)) {
    return withRaw('推送被远端拒绝。常见原因见下面的原始报错。')
  }
  if (/Authentication failed|could not read Username|terminal prompts disabled/i.test(raw)) {
    return withRaw(
      '远端要求登录，但这台机器上没有可用的凭据。\n' +
      'HTTPS 地址需要配置凭据（如 ~/.git-credentials 或 credential.helper），\n' +
      '或者把远端换成 SSH 地址。'
    )
  }
  if (/does not appear to be a git repository/i.test(raw)) {
    return withRaw('这个地址不是 git 仓库，或仓库已被删除/改名。')
  }
  return raw
}
/**
 * 判断某个主机条目是否已在 known_hosts 里。
 *
 * 用 `ssh-keygen -F`：它能处理 HashKnownHosts 生成的哈希条目，纯文本匹配做不到。
 * 返回 null 表示这台机器没有 ssh-keygen、无法判断（不误报失败）。
 *
 * @param {string} entry 查询键：默认端口是 host，非默认端口是 [host]:port
 * @param {string} knownHosts known_hosts 文件路径
 * @returns {Promise<boolean|null>}
 */
function hostKeyTrusted(entry, knownHosts) {
  return new Promise((resolve) => {
    execFile(
      'ssh-keygen',
      ['-F', entry, '-f', knownHosts],
      { timeout: 8000, windowsHide: true },
      (error, stdout) => {
        // 没装 ssh-keygen：无法判断，别当成失败
        if (error && error.code === 'ENOENT') { resolve(null); return }
        // 查不到时 ssh-keygen 退出码非 0 但没有输出；查到了才有输出
        resolve(String(stdout || '').trim().length > 0)
      },
    )
  })
}

/**
 * 诊断远端连通性：把「推送为什么失败」的每一环都检查一遍。
 *
 * 用户的真实场景：同一台机器上 AI 能推送、面板不能，说明 SSH 本身通。
 * 差别只可能在**执行环境**——宿主进程的 HOME、SSH_AUTH_SOCK、known_hosts 位置。
 * 这个函数把这些都列出来，用户一眼能看到哪一环断了，不用猜。
 *
 * 关键修正：连通性必须走 git 自己那条路（git ls-remote），不能用 PATH 里的 ssh。
 * Windows 上系统自带 ssh 与 git 自带 ssh 认的不是同一个家目录——之前诊断显示
 * 「连通」而推送报 Host key verification failed，就是这个假阳性。
 *
 * 只读，不改任何配置。
 */
export async function diagnoseRemote(repo) {
  const top = await assertRepo(repo)
  const env = process.env
  const rawHome = env.HOME || env.USERPROFILE || ''
  // 报告 git 实际会用的家目录：pickSshHome 选出的那个（可能是用户目录而不是进程 HOME），
  // 诊断必须反映真实情况，否则修好了也显示失败。
  const effectiveHome = await resolveSshHome()
  const home = effectiveHome || rawHome
  const out = {
    repo: top,
    env: {
      HOME: home || '(未设置)',
      HOME_原始: rawHome || '(未设置)',
      USERPROFILE: env.USERPROFILE || '(未设置)',
      SSH_AUTH_SOCK: env.SSH_AUTH_SOCK || '(未设置)',
      GIT_TERMINAL_PROMPT: env.GIT_TERMINAL_PROMPT || '(未设置)',
    },
    files: {},
    remote: '',
    checks: [],
  }
  const add = (name, ok, detail) => out.checks.push({ name, ok, detail })
  const sshDir = home ? join(home, '.ssh') : ''
  const hasDir = sshDir ? await fsp.stat(sshDir).then((s) => s.isDirectory()).catch(() => false) : false
  add('宿主进程的 HOME 下有 .ssh 目录', hasDir, hasDir ? sshDir : '找不到 ' + (sshDir || '(HOME 未设置)'))
  const knownHosts = sshDir ? join(sshDir, 'known_hosts') : ''
  const hasKnown = knownHosts ? await fsp.stat(knownHosts).then(() => true).catch(() => false) : false
  add('known_hosts 存在', hasKnown, hasKnown ? knownHosts : '找不到 ' + (knownHosts || '(HOME 未设置)'))
  add('SSH_AUTH_SOCK 已设置', !!env.SSH_AUTH_SOCK, env.SSH_AUTH_SOCK || '未设置：用密钥文件而非 ssh-agent 时不影响')
  if (hasDir) {
    const entries = await fsp.readdir(sshDir).catch(() => [])
    out.files[sshDir] = entries.filter((n) => !n.endsWith('.pub')).slice(0, 12)
  }
  try {
    out.remote = (await git(top, ['remote', 'get-url', 'origin'])).trim()
  } catch {
    out.remote = '(没有 origin)'
  }
  const sshRemote = /^ssh:\/\//.test(out.remote) || /^[^/]+@[^:]+:/.test(out.remote)
  if (!sshRemote) {
    add('远端地址类型', true, '非 SSH 地址（HTTPS 等），不需要 SSH 配置')
    return out
  }
  const m = /^(?:ssh:\/\/)?([^@/]+)@([^:/]+)(?::(\d+))?/.exec(out.remote)
  const host = m ? m[2] : ''
  const port = (m && m[3]) || '22'
  // 主机指纹到底在不在 git 会读的那个 known_hosts 里：这一项直接对应推送报错
  if (host && hasKnown) {
    const entry = port === '22' ? host : '[' + host + ']:' + port
    const trusted = await hostKeyTrusted(entry, knownHosts)
    if (trusted === null) {
      add('主机指纹在 known_hosts 中', true, '无法自动确认（这台机器没有 ssh-keygen）：先用 ssh 连一次远端确认')
    } else {
      add(
        '主机指纹在 known_hosts 中',
        trusted,
        trusted ? entry + ' 已信任' : '没找到 ' + entry + '：推送会被拒绝，要把它写进上面的 known_hosts',
      )
    }
  }
  // 真正读一次远端：和推送用同一个 git、同一份环境、同一份 known_hosts。
  // 这是唯一不会骗人的判断——之前直接调 ssh 测连通，走的可能是系统里另一套 SSH 配置。
  try {
    await git(top, ['ls-remote', 'origin'], { timeout: 20000 })
    add('git 读取远端（与推送同一条路）', true, 'SSH 认证与仓库访问都正常')
  } catch (error) {
    add('git 读取远端（与推送同一条路）', false, explainGitError((error && error.message) || String(error)).slice(0, 800))
  }
  return out
}
/** 路由主体：按 URL 末段分发。 */
async function handleGit(req, res) {
  let url
  try {
    url = new URL(req.url || '/', 'http://dsh.internal')
  } catch {
    fail(res, 400, '请求地址无法解析')
    return
  }
  const method = url.pathname.replace(/^\/dsh-dock\/git\/?/, '').split('/')[0] || ''

  try {
    if (method === 'info' && (req.method === 'GET' || req.method === 'POST')) {
      // info 不需要请求体：GET 直接返回，POST 读空体避免连接上残留未消费数据
      if (req.method === 'POST') await readBody(req).catch(() => ({}))
      const version = await gitVersion()
      sendJson(res, 200, {
        ok: true,
        data: {
          defaultDir: process.cwd(),
          home: homedir(),
          platform: process.platform,
          gitVersion: version,
          available: version.length > 0,
        },
      })
      return
    }

    if (req.method !== 'POST') {
      fail(res, 405, '只支持 POST（info 除外）', 'method-not-allowed')
      return
    }
    const body = await readBody(req)

    if (method === 'repos') {
      const root = await assertDirectory(body && body.dir, '查询目录')
      const depth = Number(body && body.depth)
      const includeSubdirs = body ? body.includeSubdirs !== false : true
      const repos = await discoverRepos(root, Number.isFinite(depth) ? depth : 3, includeSubdirs)
      sendJson(res, 200, { ok: true, data: { root, repos } })
      return
    }

    if (method === 'resolve') {
      const resolved = await resolveRepoForPath(body && body.path)
      sendJson(res, 200, { ok: true, data: resolved })
      return
    }

    if (method === 'refs') {
      const refs = await readRefs(await assertRepo(body && body.repo))
      sendJson(res, 200, { ok: true, data: refs })
      return
    }

    if (method === 'status') {
      // 多仓库：body.repos 数组时逐仓读，返回 results（与 commits 路由同形），
      // 让工作区也能像历史记录一样把子仓库一起看。单仓仍走 repo 字段，向后兼容。
      const list = Array.isArray(body && body.repos) ? body.repos.filter((x) => typeof x === 'string' && x) : []
      if (list.length === 0) {
        const status = await readStatus(body && body.repo)
        sendJson(res, 200, { ok: true, data: status })
        return
      }
      if (list.length > MAX_REPOS_PER_QUERY) { fail(res, 400, '一次最多查询 ' + MAX_REPOS_PER_QUERY + ' 个仓库', 'too-many-repos'); return }
      // 并发读：串行查几十个仓库要几十秒
      const results = await mapWithConcurrency(list, REPO_QUERY_CONCURRENCY, async (path) => {
        try {
          return { repo: path, ok: true, status: await readStatus(path) }
        } catch (error) {
          // 单个仓库失败不拖垮其它：标出它自己失败即可
          return { repo: path, ok: false, error: error instanceof Error ? error.message : String(error) }
        }
      })
      sendJson(res, 200, { ok: true, data: { results } })
      return
    }

    if (method === 'diff') {
      const repo = await assertRepo(body && body.repo)
      const diff = await readDiff(repo, body || {})
      sendJson(res, 200, { ok: true, data: diff })
      return
    }

    if (method === 'file') {
      const repo = await assertRepo(body && body.repo)
      const file = await readFile(repo, body || {})
      sendJson(res, 200, { ok: true, data: file })
      return
    }

    if (method === 'stage') {
      const status = await stageFiles(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: status })
      return
    }

    if (method === 'stage-hunks') {
      const result = await stageHunks(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'restore-hunks') {
      const result = await restoreHunks(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'create-commit') {
      const result = await createCommit(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'diagnose') {
      const result = await diagnoseRemote(body && body.repo)
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'unpushed') {
      const result = await readUnpushed(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'push') {
      const result = await pushRepo(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'pull') {
      const result = await pullRepo(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'abort-merge') {
      const result = await abortMerge(body && body.repo, body || {})
      sendJson(res, 200, { ok: true, data: result })
      return
    }

    if (method === 'authors') {
      // 提交人下拉的可选值：取最近一批提交里的作者，去重后按出现次数排序
      const repo = body && body.repo
      if (!repo) { fail(res, 400, '缺少仓库路径', 'no-repo'); return }
      await assertDirectory(repo, '仓库目录')
      const raw = await git(repo, ['log', '--no-color', '--pretty=format:%an', '-n', '500', 'HEAD'])
      const counts = new Map()
      for (const line of String(raw || '').split('\n')) {
        const name = line.trim()
        if (!name) continue
        counts.set(name, (counts.get(name) || 0) + 1)
      }
      const authors = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 100)
        .map(([name, count]) => ({ name, count }))
      sendJson(res, 200, { ok: true, data: { authors } })
      return
    }

    if (method === 'commits') {
      const single = body && typeof body.repo === 'string' && body.repo.length > 0
      if (single) {
        const commits = await readCommits(body.repo, body)
        sendJson(res, 200, { ok: true, data: { results: [{ repo: body.repo, ok: true, commits }] } })
        return
      }
      const list = Array.isArray(body && body.repos) ? body.repos : []
      if (list.length === 0) {
        fail(res, 400, '至少选择一个仓库', 'no-repo')
        return
      }
      if (list.length > MAX_REPOS_PER_QUERY) {
        fail(res, 400, '一次最多查询 ' + MAX_REPOS_PER_QUERY + ' 个仓库', 'too-many-repos')
        return
      }
      // 并发读：串行查几十个仓库要几十秒
      const results = await mapWithConcurrency(list, REPO_QUERY_CONCURRENCY, async (repo) => {
        try {
          return { repo, ok: true, commits: await readCommits(repo, body) }
        } catch (error) {
          return { repo, ok: false, error: (error && error.message) || String(error), commits: [] }
        }
      })
      sendJson(res, 200, { ok: true, data: { results } })
      return
    }

    if (method === 'commit') {
      const commit = await readCommit(body && body.repo, body && body.sha)
      sendJson(res, 200, { ok: true, data: { commit } })
      return
    }

    fail(res, 404, '未知接口：' + method, 'method-not-found')
  } catch (error) {
    fail(res, 500, explainGitError((error && error.message) || String(error)))
  }
}

/** 功能注册表条目：index.js 组装 FEATURES 时使用。 */
export const feature = {
  id: 'git',
  name: 'Git 管理',
  description: '仓库工作台：历史与工作区浏览、差异预览、暂存提交与推送',
  // 只读浏览无副作用，默认打开；写操作仍需面板里显式确认
  defaultEnabled: true,
  setup(ctx) {
    const webServer = ctx.get('webServer')
    if (webServer === undefined) throw new Error('webServer 服务不可用，无法提供 Git 管理路由')
    // 启动时就探一次家目录：推送前就该知道 git 能不能找到 .ssh，
    // 而不是等用户点了推送才报一个看不懂的错。
    void resolveSshHome()
    const dispose = webServer.register({
      kind: 'prefix',
      auth: 'required',
      path: '/dsh-dock/git',
      handler: (req, res, peer) => {
        if (rejectUntrustedRequest(ctx, req, res, peer)) return
        void handleGit(req, res)
      },
    })
    return () => {
      try { dispose() } catch { /* 已卸载 */ }
    }
  },
}

export {
  parseLog, parseDiff, parseStatus, discoverRepos, readCommits, readCommit,
  readRefs, readStatus, readDiff, readFile, stageFiles, createCommit, pushRepo,
  resolveRepoForPath,
  repoSummary, assertDirectory, assertRepo, assertRepoPath,
}
