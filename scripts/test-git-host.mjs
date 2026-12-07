// dsh-dock · 宿主半部【Git 管理】契约测试
//
// 锁住五件事：
//   1. 仓库发现：根目录自身 + 子目录仓库都能找到，node_modules 等噪声目录被跳过，
//      非仓库目录不会混进结果；
//   2. 提交记录：条数上限生效、按标题搜索生效、字段（sha/作者/时间/引用）解析正确；
//   3. 提交详情：文件清单与增删行数正确，非法哈希被拒绝；
//   4. 路径校验：相对路径、不存在路径、非目录路径一律报错；
//   5. 路由：信任栅栏拒绝时不进业务逻辑；GET info 返回默认目录；未知接口 404；
//      setup 返回的 disposer 必须把路由摘掉。
//
// 说明：本用例在临时目录里现场 git init 造仓库，不依赖被测机器上已有的任何仓库。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { feature, discoverRepos, readCommits, readCommit, parseLog, assertDirectory } from '../features/git/host.js'
import { seedDockConfig } from '../src/host-core.js'

// ---------- 桩：最小 ctx + req/res（与 test-dshtools-host.mjs 同款） ----------
function makeRes() {
	const res = {
		status: 0,
		headers: null,
		chunks: [],
		headersSent: false,
		ended: false,
		writeHead(status, headers) { this.status = status; this.headers = headers || null; this.headersSent = true; return this },
		write(chunk) { this.chunks.push(Buffer.from(chunk)); return true },
		end(body) { if (body) this.chunks.push(Buffer.from(body)); this.ended = true; return this },
		on() { return this },
		once() { return this },
		off() { return this },
		resume() {},
		destroy() { this.destroyed = true },
	}
	return res
}

/** Node 风格 req：POST 体经 data/end 事件异步送到。 */
function makeReq(url, method = 'GET', body) {
	const req = new EventEmitter()
	req.url = url
	req.method = method
	req.headers = {}
	req.resume = () => {}
	req.destroy = () => {}
	if (body !== undefined) {
		setImmediate(() => {
			req.emit('data', Buffer.from(JSON.stringify(body)))
			req.emit('end')
		})
	}
	return req
}

/** 触发路由并等 res.end。 */
function callRoute(handler, req) {
	return new Promise((resolve) => {
		const res = makeRes()
		const end = res.end.bind(res)
		res.end = (value) => { end(value); resolve(res) }
		handler(req, res)
	})
}

function jsonOf(res) {
	return JSON.parse(Buffer.concat(res.chunks).toString('utf8'))
}

/** 宿主桩：webServer.register 收集路由，ctx.get 只认识 webServer / connection。 */
function makeCtx({ rejection = undefined } = {}) {
	const routes = []
	const ctx = {
		get(name) {
			if (name === 'connection') return { requestRejection: () => rejection }
			if (name === 'webServer') {
				return {
					register(route) { routes.push(route); return () => { const i = routes.indexOf(route); if (i >= 0) routes.splice(i, 1) } },
				}
			}
			return undefined
		},
		on() {},
		effect(fn) { fn() },
	}
	return { ctx, routes }
}

// ---------- 造一个真实的小仓库 ----------
function gitIn(dir, args) {
	return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
}

function initRepo(dir, commits) {
	mkdirSync(dir, { recursive: true })
	gitIn(dir, ['init', '-q'])
	gitIn(dir, ['config', 'user.name', '测试作者'])
	gitIn(dir, ['config', 'user.email', 'test@example.invalid'])
	gitIn(dir, ['config', 'commit.gpgsign', 'false'])
	commits.forEach((subject, i) => {
		writeFileSync(join(dir, 'file-' + i + '.txt'), 'line ' + i + '\n')
		gitIn(dir, ['add', '.'])
		gitIn(dir, ['commit', '-q', '-m', subject])
	})
	return dir
}

/**
 * 路径等价比较。
 * Windows 上 git 输出的路径是 / 分隔（C:/Users/...），realpathSync 是 \\ 分隔，
 * 字面量相等在 Windows 必然失败；按路径解析后比较才反映「是不是同一个仓库」。
 */
function samePath(actual, expected) {
	return resolve(String(actual)) === resolve(String(expected))
}

const root = mkdtempSync(join(tmpdir(), 'dsh-dock-git-test-'))
try {
	// 布局：root/repo-a（根就是仓库）、root/sub/repo-b（子目录仓库）、root/plain（普通目录）
	const repoA = initRepo(join(root, 'repo-a'), ['初始化：第一个提交', '功能：新增登录页', '修复：登录页标题拼写'])
	const repoB = initRepo(join(root, 'sub', 'repo-b'), ['初始化：子仓库'])
	mkdirSync(join(root, 'plain'), { recursive: true })
	// 噪声目录：node_modules 里的「仓库」不应被发现（放在 root 下，避免把 repo-a 弄脏）
	initRepo(join(root, 'node_modules', 'fake'), ['初始化：不该被发现'])

	// ---------- 1. 仓库发现 ----------
	{
		const list = await discoverRepos(repoA, 3, true)
		assert.equal(list.length, 1, '根目录是仓库、无子仓库时只返回 1 个')
		assert.equal(list[0].isRoot, true)
		assert.equal(list[0].relPath, '.')
		// 分支名取决于本机 init.defaultBranch（master / main 都有），只断言非空
		assert.ok(list[0].branch.length > 0, '应能读到当前分支名')
		assert.match(list[0].head, /^[0-9a-f]{7,}$/, 'head 应为短哈希')
		assert.equal(list[0].last.subject, '修复：登录页标题拼写', 'last 取最新一条提交')
		assert.equal(list[0].dirty, 0, '刚提交完工作区应干净')

		const parent = await discoverRepos(root, 3, true)
		const paths = parent.map((r) => r.relPath).sort()
		assert.deepEqual(paths, ['repo-a', 'sub/repo-b'], '只发现两个仓库，plain 与 node_modules 下的假仓库都不算')
		assert.equal(parent.some((r) => r.isRoot), false, '父目录本身不是仓库')

		const shallow = await discoverRepos(root, 1, true)
		assert.deepEqual(shallow.map((r) => r.relPath), ['repo-a'], '深度 1 时不进 sub/')

		const noSub = await discoverRepos(root, 3, false)
		assert.equal(noSub.length, 0, 'includeSubdirs=false 时父目录本身不是仓库就什么都不返回')
	}

	// ---------- 2. 提交记录 ----------
	{
		const all = await readCommits(repoA, { limit: 10 })
		assert.equal(all.length, 3, '三条提交都读到')
		assert.equal(all[0].subject, '修复：登录页标题拼写', '按时间倒序，最新在前')
		assert.equal(all[0].author, '测试作者')
		assert.equal(all[0].authorEmail, 'test@example.invalid')
		assert.match(all[0].authorDate, /^\d{4}-\d{2}-\d{2}T/, '作者时间是 ISO 串')
		assert.equal(all[0].parents.length, 1, '普通提交一个父提交')
		assert.equal(all[0].body, '', '单行提交没有正文')

		const limited = await readCommits(repoA, { limit: 2 })
		assert.equal(limited.length, 2, 'limit 生效')

		const searched = await readCommits(repoA, { limit: 10, search: '登录页' })
		assert.equal(searched.length, 2, '按标题搜索命中两条')

		const byAuthor = await readCommits(repoA, { limit: 10, author: '测试作者' })
		assert.equal(byAuthor.length, 3, '按作者过滤命中全部')

		const none = await readCommits(repoA, { limit: 10, search: '不存在的关键词xyz' })
		assert.equal(none.length, 0, '搜不到时返回空数组而不是报错')
	}

	// ---------- 3. 提交详情 ----------
	{
		const [latest] = await readCommits(repoA, { limit: 1 })
		const detail = await readCommit(repoA, latest.sha)
		assert.equal(detail.sha, latest.sha)
		assert.equal(detail.subject, '修复：登录页标题拼写')
		assert.equal(detail.files.length, 1, '这条提交只改了一个文件')
		assert.equal(detail.files[0].path, 'file-2.txt')
		assert.equal(detail.additions, 1, '新增 1 行')
		assert.equal(detail.deletions, 0, '删除 0 行')

		await assert.rejects(() => readCommit(repoA, 'not-a-hash'), /提交哈希不合法/, '非法哈希被拒绝')
		await assert.rejects(() => readCommit(repoA, 'deadbeefdeadbeef'), /.*/, '不存在的哈希报错')
	}

	// ---------- 4. 路径校验 ----------
	{
		await assert.rejects(() => assertDirectory('relative/path', '查询目录'), /必须是绝对路径/, '相对路径被拒绝')
		await assert.rejects(() => assertDirectory(join(root, 'nope'), '查询目录'), /不存在或不可读/, '不存在的路径被拒绝')
		await assert.rejects(() => assertDirectory(join(repoA, 'file-0.txt'), '查询目录'), /不是目录/, '文件路径被拒绝')
		await assert.rejects(() => assertDirectory('', '查询目录'), /不能为空/, '空路径被拒绝')
	}

	// ---------- 5. 路由 ----------
	{
		seedDockConfig({ features: {} })
		const { ctx, routes } = makeCtx()
		const dispose = feature.setup(ctx)
		assert.equal(routes.length, 1, 'setup 注册一条前缀路由')
		assert.equal(routes[0].path, '/dsh-dock/git')
		assert.equal(routes[0].auth, 'required', '必须显式声明 auth: required')
		assert.equal(routes[0].kind, 'prefix')

		// 信任栅栏：connection 拒绝时原样返回 401，且不进业务逻辑
		{
			const { ctx: deniedCtx, routes: deniedRoutes } = makeCtx({ rejection: 401 })
			const denyDispose = feature.setup(deniedCtx)
			const res = await callRoute(deniedRoutes[0].handler, makeReq('/dsh-dock/git/info', 'GET'))
			assert.equal(res.status, 401, '未登录请求被栅栏拒绝')
			assert.equal(jsonOf(res).error.code, 'untrusted')
			denyDispose()
		}

		// info：返回默认目录与 git 可用性
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/info', 'GET'))
			assert.equal(res.status, 200)
			const data = jsonOf(res).data
			assert.equal(typeof data.defaultDir, 'string')
			assert.equal(data.available, true, '本机有 git')
		}

		// repos：返回仓库清单
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/repos', 'POST', { dir: root, includeSubdirs: true }))
			assert.equal(res.status, 200)
			const body = jsonOf(res)
			assert.equal(body.ok, true)
			assert.deepEqual(body.data.repos.map((r) => r.relPath).sort(), ['repo-a', 'sub/repo-b'])
		}

		// repos：相对路径 → 500（业务错误统一走 catch）
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/repos', 'POST', { dir: 'relative' }))
			assert.equal(res.status, 500, '非法路径报 500 并带错误说明')
			assert.match(jsonOf(res).error.message, /必须是绝对路径/)
		}

		// commits：多仓库批量返回，单仓失败不影响其它
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/commits', 'POST', {
				repos: [repoA, repoB, join(root, 'nope')], limit: 2,
			}))
			assert.equal(res.status, 200)
			const results = jsonOf(res).data.results
			assert.equal(results.length, 3)
			assert.equal(results[0].ok, true)
			assert.equal(results[0].commits.length, 2, 'limit 生效')
			assert.equal(results[1].ok, true)
			assert.equal(results[1].commits.length, 1)
			assert.equal(results[2].ok, false, '不存在的仓库单独标记失败')
			assert.match(results[2].error, /不存在或不可读/)
		}

		// commits：没给仓库 → 400
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/commits', 'POST', { repos: [] }))
			assert.equal(res.status, 400)
			assert.equal(jsonOf(res).error.code, 'no-repo')
		}

		// commit：单条详情
		{
			const [latest] = await readCommits(repoA, { limit: 1 })
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/commit', 'POST', { repo: repoA, sha: latest.sha }))
			assert.equal(res.status, 200)
			assert.equal(jsonOf(res).data.commit.sha, latest.sha)
		}

		// 未知接口 → 404
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/unknown', 'POST', {}))
			assert.equal(res.status, 404)
			assert.equal(jsonOf(res).error.code, 'method-not-found')
		}

		// 非 POST（除 info）→ 405
		{
			const res = await callRoute(routes[0].handler, makeReq('/dsh-dock/git/repos', 'GET'))
			assert.equal(res.status, 405)
		}

		// 生命周期：disposer 摘掉路由
		dispose()
		assert.equal(routes.length, 0, 'dispose 后路由已摘除')
	}

// ---------- 6. 工作台路由：refs / status / diff / stage / create-commit / push ----------
{
	const repo = initRepo(join(root, 'workbench'), ['初始化：工作台仓库'])
	seedDockConfig({ features: {} })
	const { ctx, routes } = makeCtx()
	const dispose = feature.setup(ctx)
	const call = (method, body) => callRoute(routes[0].handler, makeReq('/dsh-dock/git/' + method, 'POST', body))

	// refs
	{
		const res = await call('refs', { repo })
		assert.equal(res.status, 200)
		const data = jsonOf(res).data
		assert.ok(data.branch.length > 0, '能读到当前分支')
		assert.ok(data.local.length >= 1, '至少一个本地分支')
		assert.equal(data.detached, false)
	}

	// status：干净仓库
	{
		const res = await call('status', { repo })
		assert.equal(res.status, 200)
		const st = jsonOf(res).data
		assert.equal(st.stagedCount + st.unstagedCount + st.untrackedCount, 0, '刚提交完应干净')
	}

	// 改文件后 status 能识别未暂存与未跟踪
	{
		writeFileSync(join(repo, 'file-0.txt'), 'changed\n')
		writeFileSync(join(repo, 'new-file.txt'), 'brand new\n')
		const res = await call('status', { repo })
		const st = jsonOf(res).data
		assert.equal(st.unstagedCount, 1, '一个已跟踪文件被修改')
		assert.equal(st.untrackedCount, 1, '一个未跟踪文件')
		const entry = st.entries.find((e) => e.path === 'new-file.txt')
		assert.equal(entry.untracked, true)
		const modified = st.entries.find((e) => e.path === 'file-0.txt')
		assert.ok(modified && modified.additions + modified.deletions > 0, '状态条目带真实增删行数')
	}

	// status：多仓库（工作区勾选子仓库时走这条）
	{
		const res = await call('status', { repos: [repo, repo] })
		assert.equal(res.status, 200)
		const d = jsonOf(res).data
		assert.ok(Array.isArray(d.results), '多仓查询应返回 results')
		assert.equal(d.results.length, 2)
		assert.ok(d.results.every((r) => r.ok === true && r.status && Array.isArray(r.status.entries)), '每个仓库都要带自己的状态')
	}

	// status：单个仓库失败不拖垮其它
	{
		const res = await call('status', { repos: [repo, join(repo, 'not-a-repo')] })
		assert.equal(res.status, 200)
		const d = jsonOf(res).data
		assert.equal(d.results[0].ok, true, '正常仓库应成功')
		assert.equal(d.results[1].ok, false, '非仓库应标记失败而不是整单失败')
		assert.ok(d.results[1].error, '失败项应带原因')
	}

	// diff：未跟踪文件的差异（单击预览/双击对比都走这条）
	{
		const res = await call('diff', { repo, path: 'new-file.txt', untracked: true })
		assert.equal(res.status, 200)
		const d = jsonOf(res).data
		assert.equal(d.source, 'untracked')
		assert.equal(d.files.length, 1)
		const f = d.files[0]
		// 路径必须是仓库内相对路径：传绝对路径给 git 时它会把整个路径当文件名，
		// 解析出来就成了 Users/xxx/repo/new-file.txt，界面上显示错误。
		assert.equal(f.path, 'new-file.txt', '未跟踪文件的路径必须是相对路径')
		assert.ok(f.hunks.length > 0, '未跟踪文件应有内容差异')
		const texts = f.hunks[0].lines.filter((l) => l.kind === '+').map((l) => l.text)
		assert.ok(texts.includes('brand new'), '未跟踪文件内容应作为新增行出现')
	}

	// diff：工作区差异
	{
		const res = await call('diff', { repo })
		assert.equal(res.status, 200)
		const d = jsonOf(res).data
		assert.equal(d.source, 'worktree')
		assert.ok(d.files.some((f) => f.path === 'file-0.txt'), '工作区差异包含被修改的文件')
		const file = d.files.find((f) => f.path === 'file-0.txt')
		assert.ok(file.hunks.length > 0, '有 hunk')
		assert.ok(file.additions + file.deletions > 0, '有增删行')
	}

	// stage：暂存后 status 变化
	{
		const res = await call('stage', { repo, paths: ['file-0.txt', 'new-file.txt'], confirm: true })
		assert.equal(res.status, 200)
		const st = jsonOf(res).data
		assert.equal(st.stagedCount, 2, '两个文件进入暂存区')
		assert.equal(st.unstagedCount, 0)
	}

	// diff staged：暂存区差异
	{
		const res = await call('diff', { repo, staged: true })
		const d = jsonOf(res).data
		assert.equal(d.source, 'staged')
		assert.equal(d.files.length, 2, '暂存区两个文件')
	}

	// MM 文件：combined 必须同时包含暂存与工作区两段改动
	{
		writeFileSync(join(repo, 'file-0.txt'), 'changed\nsecond\n')
		const combined = jsonOf(await call('diff', { repo, path: 'file-0.txt', combined: true })).data
		const staged = jsonOf(await call('diff', { repo, path: 'file-0.txt', staged: true })).data
		assert.equal(combined.source, 'combined')
		assert.ok(combined.files[0].additions + combined.files[0].deletions > staged.files[0].additions + staged.files[0].deletions, 'combined 行数应多于仅暂存区')
		writeFileSync(join(repo, 'file-0.txt'), 'changed\n')
	}

	// stage 缺 confirm 被拒
	{
		const res = await call('stage', { repo, paths: ['file-0.txt'] })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /confirm/)
	}

	// create-commit：提交并返回详情
	{
		const res = await call('create-commit', { repo, message: '功能：工作台提交测试', confirm: true })
		assert.equal(res.status, 200)
		const data = jsonOf(res).data
		assert.equal(data.commit.subject, '功能：工作台提交测试')
		assert.ok(data.commit.files.length >= 2, '提交包含两个文件')
		assert.ok(data.commit.diff.files.length >= 1, '提交带回 diff')
	}

	// create-commit：空说明被拒
	{
		const res = await call('create-commit', { repo, message: '  ', confirm: true })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /提交说明不能为空/)
	}

	// 提交后 status 干净
	{
		const res = await call('status', { repo })
		const st = jsonOf(res).data
		assert.equal(st.stagedCount + st.unstagedCount + st.untrackedCount, 0, '提交后工作区干净')
		assert.ok(st.ahead >= 0)
	}

	// 中文未跟踪路径：-z 统计不能被 git 引号转义
	{
		writeFileSync(join(repo, '说明.md'), '第一行\n第二行\n')
		const res = await call('status', { repo })
		const entry = jsonOf(res).data.entries.find((e) => e.path === '说明.md')
		assert.ok(entry && entry.additions === 2 && entry.deletions === 0, '中文未跟踪文件增删行数应正确')
		rmSync(join(repo, '说明.md'))
	}

	// file：读工作区文件
	{
		const res = await call('file', { repo, path: 'new-file.txt' })
		assert.equal(res.status, 200)
		assert.equal(jsonOf(res).data.content.trim(), 'brand new')
	}

	// file：拒绝绝对路径与跳出仓库
	{
		const res = await call('file', { repo, path: '/etc/passwd' })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /相对路径/)
		const res2 = await call('file', { repo, path: '../../etc/passwd' })
		assert.equal(res2.status, 500)
		assert.match(jsonOf(res2).error.message, /跳出仓库/)
	}

	// push 缺 confirm 被拒（不真的联网）
	{
		const res = await call('push', { repo })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /confirm/)
	}

	// push 失败必须报错，不能被 allowFail 吞掉（否则界面显示「已推送」但实际没推）
	{
		const hostSrc = readFileSync(new URL("../features/git/host.js", import.meta.url), "utf8")
		const pushFn = hostSrc.slice(hostSrc.indexOf("async function pushRepo"), hostSrc.indexOf("async function pullRepo"))
		assert.ok(!/allowFail:\s*true/.test(pushFn), "pushRepo 不能用 allowFail：失败会被当成成功")
	}

	// 常见 git 报错要被翻译成可操作的中文说明
	{
		const { explainGitError } = await import('../features/git/host.js')
		assert.equal(typeof explainGitError, 'function')
		// 主机指纹未信任：必须给出 ssh-keyscan 的排查步骤
		const hostKey = explainGitError('Host key verification failed.\nfatal: Could not read from remote repository.')
		assert.match(hostKey, /known_hosts/)
		assert.match(hostKey, /ssh-keyscan/)
		assert.match(hostKey, /原始报错/)
		// 非快进：提示先更新
		assert.match(explainGitError('! [rejected] main -> main (non-fast-forward)'), /先点「更新」/)
		// 公钥被拒：提示加公钥
		assert.match(explainGitError('Permission denied (publickey).'), /公钥/)
		// 认不出来的原样返回，不瞎猜
		assert.equal(explainGitError('some unknown failure'), 'some unknown failure')
	}

	// 多仓库查询上限：原来写死 20，29 个子仓库的仓库直接报错、什么都看不到
	{
		const src = readFileSync(new URL("../features/git/host.js", import.meta.url), "utf8")
		assert.ok(!/list\.length > 20/.test(src), "还残留写死的 20 个仓库上限")
		const m = src.match(/const MAX_REPOS_PER_QUERY = (\d+)/)
		assert.ok(m, "找不到多仓库查询上限常量")
		assert.ok(Number(m[1]) >= 50, "上限太小：" + m[1])
		// 必须有并发控制：串行查几十个仓库会非常慢
		assert.ok(/mapWithConcurrency/.test(src), "多仓库查询没有并发控制")
	}

	// 环境诊断：能跑通，且能识别出 HOME 里没有 .ssh 的情况
	{
		const { diagnoseRemote } = await import('../features/git/host.js')
		assert.equal(typeof diagnoseRemote, 'function')
		const d = await diagnoseRemote(repo)
		assert.ok(Array.isArray(d.checks) && d.checks.length >= 3, '诊断项太少')
		assert.ok(d.env && typeof d.env.HOME === 'string', '没有报告 HOME')
		// 必须区分「原始 HOME」与「生效 HOME」：HOME 被重定向时两者不同
		assert.ok('HOME_原始' in d.env, '没有区分原始与生效的 HOME')
		// Windows 上 USERPROFILE 与 HOME 可能是两个目录，必须都报出来
		assert.ok('USERPROFILE' in d.env, '没有报告 USERPROFILE')
		// 诊断必须走 git 自己那条路：之前用系统 ssh + accept-new，会把主机指纹问题藏起来
		const hostSrc = readFileSync(new URL('../features/git/host.js', import.meta.url), 'utf8')
		const diagFn = hostSrc.slice(hostSrc.indexOf('export async function diagnoseRemote'), hostSrc.indexOf('/** 路由主体'))
		assert.match(diagFn, /ls-remote/, '诊断没有用 git ls-remote 实测远端')
		assert.doesNotMatch(diagFn, /accept-new/, '诊断仍用 accept-new 掩盖主机指纹问题')
		// 每一项都要有名字、结论与说明
		for (const c of d.checks) {
			assert.ok(typeof c.name === 'string' && c.name.length > 0)
			assert.equal(typeof c.ok, 'boolean')
			assert.ok(typeof c.detail === 'string')
		}
	}

	// 家目录选择：不能被「有 .ssh 但只有 known_hosts」的空壳骗到
	{
		const { pickSshHome } = await import('../features/git/host.js')
		assert.equal(typeof pickSshHome, 'function')
		const base = mkdtempSync(join(tmpdir(), 'dsh-dock-sshhome-'))
		try {
			const shell = join(base, 'shell')
			const full = join(base, 'full')
			const none = join(base, 'none')
			mkdirSync(join(shell, '.ssh'), { recursive: true })
			writeFileSync(join(shell, '.ssh', 'known_hosts'), '[example.com]:22 ssh-ed25519 AAAA\n')
			mkdirSync(join(full, '.ssh'), { recursive: true })
			writeFileSync(join(full, '.ssh', 'known_hosts'), '[example.com]:22 ssh-ed25519 AAAA\n')
			writeFileSync(join(full, '.ssh', 'id_ed25519'), 'fake-key\n')
			mkdirSync(none, { recursive: true })
			// 私钥在 full 里：即使 shell 排在前面，也必须选 full（选空壳就会报主机指纹未信任）
			assert.equal(await pickSshHome([shell, full, none]), full, '选中了只有 known_hosts 的空壳家目录')
			// 都没有 .ssh 时返回空串，让 git 用自己的默认行为
			assert.equal(await pickSshHome([none, join(base, 'missing')]), '')
		} finally {
			rmSync(base, { recursive: true, force: true })
		}
	}

	// pull 缺 confirm 被拒（不真的联网）
	{
		const res = await call('pull', { repo })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /confirm/)
	}

	// unpushed：没有上游分支时返回可读原因，而不是报错
	{
		const res = await call('unpushed', { repo })
		assert.equal(res.status, 200)
		const data = jsonOf(res).data
		assert.equal(data.upstream, '')
		assert.deepEqual(data.commits, [])
		assert.match(data.reason, /上游分支/)
	}

	// abort-merge 缺 confirm 被拒
	{
		const res = await call('abort-merge', { repo })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /confirm/)
	}

	// stage-hunks：缺 confirm / 缺片段 / 缺路径 都被拒
	{
		const a = await call('stage-hunks', { repo, path: 'a.txt' })
		assert.equal(a.status, 500)
		assert.match(jsonOf(a).error.message, /confirm/)
		const b2 = await call('stage-hunks', { repo, path: 'a.txt', confirm: true })
		assert.equal(b2.status, 500)
		assert.match(jsonOf(b2).error.message, /至少选择一个片段/)
		const c2 = await call('stage-hunks', { repo, path: '/etc/passwd', hunks: [0], confirm: true })
		assert.equal(c2.status, 500)
		assert.match(jsonOf(c2).error.message, /相对路径/)
	}

	// pull：没有上游分支时给出可读的拒绝理由，而不是抛原始 git 错误
	{
		const res = await call('pull', { repo, confirm: true })
		assert.equal(res.status, 500)
		assert.match(jsonOf(res).error.message, /上游分支/)
	}

	// 未知接口
	{
		const res = await call('nope', {})
		assert.equal(res.status, 404)
	}

	dispose()
}

	// ---------- 7. resolve：把任意路径解析成所在仓库（右键入口用，无需选目录） ----------
	{
		const repo = initRepo(join(root, 'resolvable'), ['初始化：解析目标仓库'])
		seedDockConfig({ features: {} })
		const { ctx, routes } = makeCtx()
		const dispose = feature.setup(ctx)
		const call = (method, body) => callRoute(routes[0].handler, makeReq('/dsh-dock/git/' + method, 'POST', body))

		// 目录本身是仓库
		{
			const res = await call('resolve', { path: repo })
			assert.equal(res.status, 200)
			const data = jsonOf(res).data
			// macOS 的 /var 是 /private/var 的符号链接，git 返回真实路径，按 realpath 比
			assert.ok(samePath(data.repo, realpathSync(repo)), '解析出的仓库根应等于该目录')
			assert.equal(data.relPath, '.')
			assert.equal(data.isDirectory, true)
			assert.equal(data.repoName, 'resolvable')
		}

		// 仓库内的文件：解析到仓库根 + 相对路径
		{
			const file = join(repo, 'file-0.txt')
			const res = await call('resolve', { path: file })
			assert.equal(res.status, 200)
			const data = jsonOf(res).data
			assert.ok(samePath(data.repo, realpathSync(repo)))
			assert.equal(data.relPath, 'file-0.txt')
			assert.equal(data.isDirectory, false)
		}

		// 仓库内的子目录：同样解析到仓库根
		{
			mkdirSync(join(repo, 'sub', 'deep'), { recursive: true })
			const res = await call('resolve', { path: join(repo, 'sub', 'deep') })
			const data = jsonOf(res).data
			assert.ok(samePath(data.repo, realpathSync(repo)))
			assert.equal(data.relPath, 'sub/deep')
		}

		// 不在任何仓库内：明确报错，而不是静默返回空
		{
			const outside = mkdtempSync(join(tmpdir(), 'dsh-dock-git-outside-'))
			try {
				const res = await call('resolve', { path: outside })
				assert.equal(res.status, 500)
				assert.match(jsonOf(res).error.message, /不在任何 Git 仓库内/)
			} finally {
				rmSync(outside, { recursive: true, force: true })
			}
		}

		// 相对路径被拒
		{
			const res = await call('resolve', { path: 'relative/dir' })
			assert.equal(res.status, 500)
			assert.match(jsonOf(res).error.message, /必须是绝对路径/)
		}

		dispose()
	}

	// ---------- 7. 时间段筛选 / 提交人候选 ----------
	{
		const repo = initRepo(join(root, 'filters'), ['初始提交', '第二次提交'])
		seedDockConfig({ features: {} })
		const { ctx, routes } = makeCtx()
		const dispose = feature.setup(ctx)
		const call = (method, body) => callRoute(routes[0].handler, makeReq('/dsh-dock/git/' + method, 'POST', body))

		// since 在未来：一条都查不到
		{
			const res = await call('commits', { repo, since: '2099-01-01' })
			assert.equal(res.status, 200)
			assert.equal(jsonOf(res).data.results[0].commits.length, 0, 'since 在未来应查不到提交')
		}
		// until 在过去：同样查不到
		{
			const res = await call('commits', { repo, until: '2000-01-01' })
			assert.equal(jsonOf(res).data.results[0].commits.length, 0, 'until 在过去应查不到提交')
		}
		// 正常区间：能查到
		{
			const res = await call('commits', { repo, since: '2000-01-01', until: '2099-01-01' })
			assert.ok(jsonOf(res).data.results[0].commits.length >= 2, '正常区间应查到提交')
		}
		// 非法日期被忽略（不报错、不过滤）
		{
			const res = await call('commits', { repo, since: 'not-a-date' })
			assert.equal(res.status, 200)
			assert.ok(jsonOf(res).data.results[0].commits.length >= 2, '非法日期应被忽略而不是清空结果')
		}
		// 提交人候选：去重且带计数
		{
			const res = await call('authors', { repo })
			assert.equal(res.status, 200)
			const list = jsonOf(res).data.authors
			assert.ok(Array.isArray(list) && list.length >= 1, '应返回提交人列表')
			assert.ok(list.every((a) => typeof a.name === 'string' && a.name.length > 0), '每项要有名字')
			assert.ok(list.every((a) => typeof a.count === 'number' && a.count > 0), '每项要有计数')
			const names = list.map((a) => a.name)
			assert.equal(new Set(names).size, names.length, '提交人不能重复')
		}
		// 提交人筛选：不存在的作者查不到
		{
			const res = await call('commits', { repo, author: 'no-such-author-xyz' })
			assert.equal(jsonOf(res).data.results[0].commits.length, 0, '不存在的提交人应查不到')
		}

		dispose()
	}

	// ---------- parseLog 边界 ----------
	{
		assert.deepEqual(parseLog(''), [], '空输出解析成空数组')
		assert.deepEqual(parseLog('\n\n'), [], '只有换行也是空数组')
	}

	console.log('git host: ok')
} finally {
	rmSync(root, { recursive: true, force: true })
}
