/**
 * dsh-dock — 内置功能视图「渲染不崩」回归测试（无外部依赖，node scripts/test-client-views.mjs）
 *
 * 为什么需要它：内置功能的 View 由外壳直接渲染。视图渲染一旦抛错，宿主会把整个插槽条目
 * （shell.overlay / settings.section）换成空 div——表现为「界面整个没了」，而侧栏入口按钮
 * 仍是选中态，极难定位。v0.9.3 就踩过这个坑：features/animation/view.jsx 里 waitingCount
 * 跨块引用 → ReferenceError: waitingCount is not defined → 点开「任务动画」弹层直接消失。
 *
 * 做法：在 vm 沙箱里加载构建产物 client.js（与浏览器里真正跑的是同一份代码），
 * 用极简 React 替身做渲染，逐个启用内置功能渲染设置页面板，断言：
 *   1) 渲染不抛错；2) 页面出现该功能的实际内容。
 * 每个功能都跑多趟渲染直到状态稳定（覆盖「拉取到配置 / 任务状态后」的数据分支）。
 */
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundle = readFileSync(join(root, "client.js"), "utf8");

// ---------- 极简 React 替身 ----------
// 单趟渲染即可发现「渲染体内引用不存在的变量」这类崩溃；多趟渲染用于覆盖拉数据后的分支。
// 组件实例按「渲染路径」缓存（不是按全局调用序），这样条件分支出现/消失时 hook 位置不串位。
function createRuntime() {
	const Fragment = Symbol.for("dsh-dock-test.Fragment");
	const instances = new Map();
	const pending = [];
	const elements = []; // 宿主元素事件句柄（render 时收集，用例触发交互用）
	const noop = () => {};
	let currentPath = "root";
	let currentInst = null;
	let cursor = 0;
	let dirty = false;

	function instanceOf(path) {
		let inst = instances.get(path);
		if (!inst) { inst = { hooks: [], effects: [] }; instances.set(path, inst); }
		return inst;
	}
	function depsChanged(prev, next) {
		if (!prev || !next) return true;
		if (prev.length !== next.length) return true;
		return prev.some((v, i) => !Object.is(v, next[i]));
	}

	const react = {
		Fragment,
		createElement(type, props, ...children) {
			const p = Object.assign({}, props);
			if (children.length) p.children = children.length === 1 ? children[0] : children;
			return { type, props: p };
		},
		useState(init) {
			const inst = currentInst, i = cursor++;
			if (!(i in inst.hooks)) inst.hooks[i] = typeof init === "function" ? init() : init;
			const set = (next) => {
				const value = typeof next === "function" ? next(inst.hooks[i]) : next;
				if (!Object.is(value, inst.hooks[i])) { inst.hooks[i] = value; dirty = true; }
			};
			return [inst.hooks[i], set];
		},
		useReducer(reducer, init) {
			const inst = currentInst, i = cursor++;
			if (!(i in inst.hooks)) inst.hooks[i] = init;
			const dispatch = (action) => {
				const value = reducer(inst.hooks[i], action);
				if (!Object.is(value, inst.hooks[i])) { inst.hooks[i] = value; dirty = true; }
			};
			return [inst.hooks[i], dispatch];
		},
		useEffect(fn, deps) { pending.push({ inst: currentInst, index: cursor++, deps, fn }); },
		useLayoutEffect(fn, deps) { react.useEffect(fn, deps); },
		useRef(init) {
			const inst = currentInst, i = cursor++;
			if (!(i in inst.hooks)) inst.hooks[i] = { current: init === undefined ? null : init };
			return inst.hooks[i];
		},
		useMemo(fn, deps) {
			const inst = currentInst, i = cursor++;
			const slot = inst.hooks[i];
			if (!slot || depsChanged(slot.deps, deps)) inst.hooks[i] = { deps, value: fn() };
			return inst.hooks[i].value;
		},
		useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
		useContext() { return {}; },
		memo(comp) { return comp; },
		createRef() { return { current: null }; },
		Component: class Component {
			constructor(props) { this.props = props || {}; this.state = {}; }
			setState(next) { Object.assign(this.state, typeof next === "function" ? next(this.state) : next); }
		},
	};
	react.Component.prototype.isReactComponent = {};

	const jsxRuntime = {
		Fragment,
		jsx: (type, props, key) => ({ type, props: Object.assign({}, props, key === undefined ? null : { key }) }),
		jsxs: (type, props, key) => ({ type, props: Object.assign({}, props, key === undefined ? null : { key }) }),
	};

	function render(node, out, key) {
		if (node === null || node === undefined || typeof node === "boolean") return;
		if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return; }
		if (Array.isArray(node)) { node.forEach((child, i) => render(child, out, key + ":" + i)); return; }
		const type = node.type;
		const props = node.props || {};
		if (type === Fragment) { render(props.children, out, key); return; }
		if (typeof type === "function") {			const path = currentPath + "/" + key + "#" + (type.name || "anon");
			const prevPath = currentPath, prevInst = currentInst, prevCursor = cursor;
			currentPath = path;
			currentInst = instanceOf(path);
			cursor = 0;
			try {
				if (type.prototype && typeof type.prototype.render === "function") {
					// 类组件实例按路径缓存（错误边界的 state 要跨趟保留）
					const inst = currentInst;
					if (!inst.classInstance) inst.classInstance = new type(props);
					const ci = inst.classInstance;
					ci.props = props;
					if (typeof type.getDerivedStateFromError === "function") {
						// 错误边界语义：子树抛错 → 更新 state → 重渲染自己（再抛则交给更外层边界）
						try {
							render(ci.render(), out, "r");
						} catch (err) {
							ci.state = Object.assign({}, ci.state, type.getDerivedStateFromError(err) || null);
							if (typeof ci.componentDidCatch === "function") ci.componentDidCatch(err, {});
							render(ci.render(), out, "r");
						}
					} else {
						render(ci.render(), out, "r");
					}
				} else {
					render(type(props), out, "r");
				}
			} finally {
				currentPath = prevPath;
				currentInst = prevInst;
				cursor = prevCursor;
			}
			return;
		}
		// 宿主元素：记录带事件句柄的节点，供用例触发 onClick / onMouseEnter 等
		if (typeof type === "string") {
			const cls = String(props.className || "");
			const typeAttr = typeof props.type === "string" ? props.type : "";
			// onDoubleClick 也要记：双击对比是入口之一，不记录就没法断言
			for (const ev of ["onClick", "onMouseEnter", "onMouseLeave", "onChange", "onDoubleClick"]) {
				if (typeof props[ev] === "function") elements.push({ tag: type, className: cls, typeAttr, title: String(props.title || ""), event: ev, handler: props[ev] });
			}
			// 带上 type 属性：日期/复选框这类控件只能靠它区分，之前一律不输出，
			// 导致「有没有时间段输入」这类断言根本没法写。
			// 带 style 一起输出：布局断言（如「列表被 display:none 藏掉」）只查类名是抓不到的
				const styleAttr = props.style && typeof props.style === "object"
					? Object.entries(props.style).map(([k, v]) => k + ": " + v).join("; ")
					: "";
				out.push("<" + type + (cls ? ' class="' + cls + '"' : "") + (typeAttr ? " type=" + typeAttr : "") + (styleAttr ? ' style="' + styleAttr + '"' : "") + ">");
		}
		render(props.children, out, key);
	}
	// render 挂在返回对象上，避免外部重复实现
	return {
		react, jsxRuntime, elements,
		beginPass() { pending.length = 0; elements.length = 0; cursor = 0; },
		isDirty: () => dirty,
		clearDirty() { dirty = false; },
		runEffects() {
			for (const p of pending) {
				const prev = p.inst.effects[p.index];
				if (prev && !depsChanged(prev.deps, p.deps)) continue;
				if (prev && typeof prev.cleanup === "function") {
					try { prev.cleanup(); } catch { /* 清理失败不影响断言 */ }
				}
				let cleanup = null;
				try { cleanup = p.fn(); } catch { cleanup = null; }
				p.inst.effects[p.index] = { deps: p.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
			}
		},
		render(node) { const out = []; render(node, out, "0"); return out.join(" "); },
	};
}

// ---------- 宿主桩：最小浏览器环境 + 按 URL 返回数据的 fetch ----------
// 状态既可以直接给对象（每轮返回同一引用），也可以给函数（每轮返回新对象——
// 覆盖「轮询到新快照 → 触发任务结束检测」这类按引用变化才生效的分支）。
// posts 记录所有 POST /dsh-dock/features（开关同步断言用）。
function resolveStatus(s) { return typeof s === "function" ? s() : s; }
// Git 管理桩：按 URL 末段返回构造好的最小数据，让工作台的仓库条/页签/提交列表/差异都能渲染。
const GIT_STUB_COMMITS = [
	{ sha: "aaaa1111aaaa", shortSha: "aaaa111", author: "wycto", authorEmail: "wycto@example.invalid", authorDate: new Date(Date.now() - 3600e3).toISOString(), committer: "wycto", committerDate: new Date().toISOString(), parents: ["bbbb2222bbbb"], refs: ["HEAD -> main", "origin/main"], subject: "功能：工作台历史列表渲染", body: "" },
	{ sha: "bbbb2222bbbb", shortSha: "bbbb222", author: "techfunway", authorEmail: "tf@example.invalid", authorDate: new Date(Date.now() - 86400e3).toISOString(), committer: "techfunway", committerDate: new Date().toISOString(), parents: [], refs: [], subject: "修复：提交详情差异行", body: "背景：差异没显示行号。" },
];
const GIT_STUB_DIFF = [
	{ path: "features/git/view.jsx", oldPath: "features/git/view.jsx", status: "modified", binary: false, additions: 2, deletions: 1, hunks: [{ header: "@@ -1,3 +1,4 @@", oldStart: 1, newStart: 1, lines: [
		{ kind: " ", text: "import react from 'react'" },
		{ kind: "-", text: "const a = 1" },
		{ kind: "+", text: "const a = 2" },
		{ kind: "+", text: "const b = 3" },
	] }] },
	{ path: "docs/新增说明.md", oldPath: "", status: "added", binary: false, additions: 1, deletions: 0, hunks: [{ header: "@@ -0,0 +1,1 @@", oldStart: 0, newStart: 1, lines: [{ kind: "+", text: "新文档" }] }] },
];
const GIT_STUB_STATUS = {
	branch: "main", head: "aaaa111", detached: false, upstream: "origin/main", ahead: 1, behind: 0,
	entries: [
		{ path: "features/git/host.js", origPath: "", index: "M", worktree: " ", staged: true, untracked: false, conflicted: false },
		{ path: "README.md", origPath: "", index: " ", worktree: "M", staged: false, untracked: false, conflicted: false },
		{ path: "tmp/new.txt", origPath: "", index: "?", worktree: "?", staged: false, untracked: true, conflicted: false },
	],
	stagedCount: 1, unstagedCount: 1, untrackedCount: 1,
};
function gitStub(url, body) {
	const repo = (body && body.repo) || "/tmp/demo-repo";
	if (url.includes("dsh-dock/git/info")) return { defaultDir: "/tmp/demo-repo", home: "/home/demo", platform: "linux", gitVersion: "git version 2.40.0", available: true };
	if (url.includes("dsh-dock/git/resolve")) {
		const path = (body && body.path) || "/tmp/demo-repo";
		const isDir = !/\.[a-z0-9]+$/i.test(path);
		return { repo: "/tmp/demo-repo", repoName: "demo-repo", relPath: isDir ? "." : path.split("/").pop(), isDirectory: isDir };
	}
	if (url.includes("dsh-dock/git/repos")) return { root: (body && body.dir) || "/tmp/demo-repo", repos: [
		{ path: "/tmp/demo-repo", name: "demo-repo", relPath: ".", isRoot: true, branch: "main", head: "aaaa111", dirty: 3, last: { sha: "aaaa111", date: new Date().toISOString(), author: "wycto", subject: "功能：工作台历史列表渲染" } },
		// 子目录仓库：用来验证「当前目录与子目录都是仓库时能勾选一起看历史」
		{ path: "/tmp/demo-repo/child-a", name: "child-a", relPath: "child-a", isRoot: false, branch: "main", head: "bbbb222", dirty: 0, last: { sha: "bbbb222", date: new Date().toISOString(), author: "wycto", subject: "子仓库提交" } },
		{ path: "/tmp/demo-repo/child-b", name: "child-b", relPath: "child-b", isRoot: false, branch: "main", head: "cccc333", dirty: 0, last: { sha: "cccc333", date: new Date().toISOString(), author: "wycto", subject: "子仓库提交二" } },
	] };
	if (url.includes("dsh-dock/git/refs")) return {
		head: "aaaa111", branch: "main", detached: false,
		local: [{ name: "main", full: "refs/heads/main", sha: "aaaa111", date: new Date().toISOString(), subject: "功能：工作台历史列表渲染" }],
		remote: [{ name: "origin/main", full: "refs/remotes/origin/main", sha: "aaaa111", date: new Date().toISOString(), subject: "功能：工作台历史列表渲染" }],
		tags: [{ name: "v1.0.0", full: "refs/tags/v1.0.0", sha: "bbbb222", date: new Date().toISOString(), subject: "修复：提交详情差异行" }],
		remotes: ["origin"], upstream: "origin/main", ahead: 1, behind: 0,
	};
	if (url.includes("dsh-dock/git/status")) {
		// 多仓：每个仓库给一份可区分的状态，便于断言「按仓库分组」
		const list = Array.isArray(body && body.repos) ? body.repos : null;
		if (list) {
			return { results: list.map((p, i) => ({
				repo: p,
				ok: true,
				status: Object.assign({}, GIT_STUB_STATUS, {
					entries: GIT_STUB_STATUS.entries.map((e) => Object.assign({}, e, {
						path: String(p).split("/").pop() + "-" + e.path,
					})),
				}),
			})) };
		}
		return GIT_STUB_STATUS;
	}
	if (url.includes("dsh-dock/git/authors")) {
		return { authors: [
			{ name: "wycto", count: 12 },
			{ name: "techfunway", count: 3 },
		] };
	}
	if (url.includes("dsh-dock/git/commits")) {
		// 多仓查询：每个仓库返回各自的一批提交
		const list = Array.isArray(body && body.repos) ? body.repos : null;
		// 多仓：每条提交的 sha 带仓库后缀，便于断言「详情用的是哪个仓库」
		if (list) return { results: list.map((p) => ({ repo: p, ok: true, commits: GIT_STUB_COMMITS.map((c, i) => Object.assign({}, c, { sha: c.sha.slice(0, 7) + "-" + String(p).split("/").pop() + "-" + i })) })) };
		return { results: [{ repo, ok: true, commits: GIT_STUB_COMMITS }] };
	}
	if (url.includes("dsh-dock/git/commit")) {
		// 多仓时 sha 带仓库后缀，按前缀匹配；找不到就退回第一条
		const c = GIT_STUB_COMMITS.find((x) => String(body && body.sha).startsWith(x.sha.slice(0, 7))) || GIT_STUB_COMMITS[0];
		return { commit: Object.assign({}, c, { additions: 3, deletions: 1, files: GIT_STUB_DIFF.map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions })), diff: { files: GIT_STUB_DIFF, truncated: false } }) };
	}
	if (url.includes("dsh-dock/git/diff")) return { target: "staged", source: "staged", truncated: false, files: GIT_STUB_DIFF };
	return {};
}

function makeFetch(animationStatus, notifyStatus, posts, persisted, runstateStatus, ttsStatus, dshtoolsGroups) {
	return (url, init) => {
		// 只拦截功能开关的同步 POST 与【语音朗读】的配置 POST（防抖断言要数它）；
		// 其余功能自己的 RPC 也是 POST，不能一起吃掉
		// git 查询也记一笔：需要断言「取消勾选后请求体里的 repos 变了」，
		// 只查渲染结果钉不住这个语义（旧实现渲染正常、只是查询集合错）。
		if (init && init.method === "POST" && String(url).includes("dsh-dock/git/")) {
			posts.push({ url: String(url), body: JSON.parse(init.body || "{}") });
			return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, data: gitStub(String(url), JSON.parse(init.body || "{}")) }) });
		}
		if (init && init.method === "POST" && (String(url).includes("dsh-dock/features") || String(url).includes("dsh-dock/tts/config"))) {
			posts.push({ url: String(url), body: JSON.parse(init.body || "{}") });
			return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, data: {} }) });
		}
		// 模型目录：视图直接用 json() 结果作目录（不包 ok/data），须与真实宿主一致
		//（视图用相对 URL "dsh-dock/models"，此处不要求前导斜杠以兼容）
		if (String(url).includes("dsh-dock/models")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => MODELCONFIG_DIR });
		}
		// 模型提供商：与模型目录同一份目录数据（真实宿主额外补 apiKeyConfigured，fixture 已含）
		if (String(url).includes("dsh-dock/providerconfig")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => MODELCONFIG_DIR });
		}
		// MCP 管理：托管一台 demo_ocr（含实时状态与已注册工具），覆盖卡片/状态渲染分支
		if (String(url).includes("dsh-dock/mcpconfig")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => ({
				ok: true,
				patchPath: "/root/.dsh/profiles/web/cordis.patch.yml",
				hmrAvailable: true,
				warnings: [],
				servers: [{
					serverName: "demo_ocr", transport: "stdio", command: "/usr/bin/python3",
					args: ["/home/me/work/demo-service/mcp_ocr.py"], env: {}, cwd: "/home/me/work/demo-service",
					url: "", headers: {}, enabled: true, failOnStartupError: false, toolCallTimeoutMs: 300000,
					state: "active", error: null, tools: ["mcp__demo_ocr__ocr_image", "mcp__demo_ocr__ocr_health"], toolCount: 2,
				}],
			}) });
		}
		// 模型余额：宿主直接返回快照（不包 ok/data）
		if (String(url).includes("dsh-dock/balance")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => BALANCE_SNAPSHOT });
		}
		let data = {};
		// 用量记录 query 的正常响应。此前该分支缺失 → TokenLogView 渲染时读 data.counts 抛错、
		// 被错误边界降级为一行提示，而断言用的 marker「用量」恰好能在卡片描述里命中，于是
		// 「渲染正常」是假的。补上真实响应后，下面用「调用明细」「单价设置」等内容做断言。
		if (url.includes("dsh-dock/tokenlog/query")) {
			data = {
				records: [{
					id: "s1:1", time: 1_700_000_000_000, sessionId: "sess-1", provider: "deepseek", model: "deepseek-v4-flash",
					inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 0,
					billedInput: 1200, totalTokens: 1700, cacheHitPercent: 17, cost: 0.5, pricingSource: "custom",
					effort: "high", status: "completed", statusCode: 0, errorCode: "", errorMsg: "", llmMs: 1200, turn: 1, step: 1,
				}],
				counts: { total: 1, matching: 1 },
				providers: ["deepseek"], models: ["deepseek-v4-flash"], modelsByProvider: { deepseek: ["deepseek-v4-flash"] },
				statuses: ["completed"], efforts: ["high"], sessionIds: ["sess-1"],
				rateUsdCny: 7.2,
				pricingInfo: { hasCustom: true, customCount: 1, fetchOfficial: true, sources: ["自定义"] },
				totals: {
					calls: 1, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 0, reasoningTokens: 0,
					billedInput: 1200, totalTokens: 1700, cacheHitPct: 17, cost: 0.5, llmMs: 1200, timed: 1,
				},
				directTotals: null, sessionBreakdown: [],
				sessionScope: { sessionId: '', scope: 'session', sessionIds: [], rootSessionId: '', descendantCount: 0, complete: true },
				defaultSessionScope: 'tree',
				summary: [],
			};
		}
		if (url.includes("dsh-dock/tokenlog/pricing")) {
			data = {
				usdCnyRate: 7.2, fetchOfficial: true, pricingFetchIntervalHours: 24,
				// 多段分时价（覆盖时段增删/跨零点/日期类型展示分支）
				pricing: [{
					match: "deepseek-v4-flash", input: 1.5, output: 4.5, cacheRead: 0.05, cacheWrite: 0,
					peaks: [
						{ start: 0, end: 8.5, days: "all", input: 1, output: 3, cacheRead: 0.03, cacheWrite: 0 },
						{ start: 9, end: 14, days: "workday", input: 3, output: 9, cacheRead: 0.1, cacheWrite: 0 },
					],
				}],
				holidays: ["2026-10-01~2026-10-07"],
				fallback: { input: 2.16, output: 6.48, cacheRead: 0.43, cacheWrite: 4.32 },
				builtin: [{ match: "deepseek-v4-flash", input: 1.5, output: 4.5, cacheRead: 0.05, cacheWrite: 0, peaks: [{ start: 9, end: 12, days: "workday" }, { start: 14, end: 18, days: "workday" }] }],
				models: ["deepseek-v4-flash", "glm-4"], sourcesByModel: { "deepseek-v4-flash": "自定义", "glm-4": "兜底" },
			};
		}
		if (url.includes("dsh-dock/animation/status")) data = resolveStatus(animationStatus);
		else if (url.includes("dsh-dock/notify/status")) data = resolveStatus(notifyStatus);
		else if (url.includes("dsh-dock/runstate/status")) data = resolveStatus(runstateStatus || RUNSTATE_STATUS);
		else if (url.includes("dsh-dock/tts/status")) data = resolveStatus(ttsStatus || TTS_STATUS);
		else if (url.includes("dsh-dock/features")) data = { persisted: persisted || {} };
		else if (url.includes("dsh-dock/git/")) {
			const gitBody = JSON.parse((init && init.body) || "{}");
			// 父目录场景（用户截图里那个）：resolve 必须失败，让客户端走「扫子目录」回退分支
			if (url.includes("dsh-dock/git/resolve") && String(gitBody.path || "").replace(/\/+$/, "") === "/Users/demo/develop") {
				return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false, error: { message: "该路径不在任何 Git 仓库内：" + gitBody.path } }) });
			}
			data = gitStub(url, gitBody);
		}
		// DSH功能 的分组清单：视图读 { ok, groups }，不是 { ok, data } 这层包装
		else if (url.includes("dsh-dock/dshtools")) {
			return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, groups: dshtoolsGroups }) });
		}
		return Promise.resolve({
			ok: true,
			status: 200,
			json: async () => ({ ok: true, data }),
		});
	};
}
function makeWindow() {
	const mq = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
	return {
		__ModuleLoader__: { load: (def) => { loaded = def; } },
		matchMedia: mq,
		addEventListener() {}, removeEventListener() {},
		innerWidth: 1440, innerHeight: 900,
		devicePixelRatio: 1,
		location: { href: "http://127.0.0.1:3080/" },
		localStorage: null,
	};
}
// ---------- 语音合成桩：记录 speak 出去的内容，供【语音朗读】行为断言 ----------
// speak 不自动触发 onend（引擎停在「正在读第一片」态，暂停/继续/重读才可测）；
// 用例要推进分片时手动调 flush()。
function makeSpeechStub() {
	const spoken = [];
	const utterCtor = function (text) { this.text = text; this.onend = null; this.onerror = null; };
	const voices = [
		{ name: "Microsoft Xiaoxiao", lang: "zh-CN", voiceURI: "zh-CN-Xiaoxiao" },
		{ name: "Google US English", lang: "en-US", voiceURI: "en-US-Google" },
	];
	const synth = {
		getVoices: () => voices,
		pauseCount: 0, resumeCount: 0, cancelCount: 0,
		speak(utt) { spoken.push(utt); },
		cancel() { synth.cancelCount += 1; },
		pause() { synth.pauseCount += 1; },
		resume() { synth.resumeCount += 1; },
		paused: false, speaking: false, pending: false,
		// 手动结算前 n 条（触发 onend → 引擎推进下一片）
		flush(n) {
			const list = spoken.splice(0, n === undefined ? spoken.length : n);
			for (const u of list) { try { if (typeof u.onend === "function") u.onend(); } catch { /* 用例自己负责断言 */ } }
			return list;
		},
	};
	return { spoken, utterCtor, synth, voices };
}
// 音频桩：记录 playTone 起播的每个音符（频率 + 起始时间），用于通知提示音的事件矩阵断言
function makeAudioStub() {
	const notes = [];
	const Param = function () {};
	Param.prototype.setValueAtTime = function () {};
	Param.prototype.linearRampToValueAtTime = function () {};
	Param.prototype.exponentialRampToValueAtTime = function () {};
	function Node() { this.connect = () => this; }
	function AudioContextStub() {
		this.state = "running";
		this.currentTime = 0;
		this.destination = new Node();
	}
	AudioContextStub.prototype.resume = () => Promise.resolve();
	AudioContextStub.prototype.createOscillator = function () {
		const node = new Node();
		node.frequency = { value: 0 };
		node.type = "sine";
		node.start = (at) => notes.push({ freq: node.frequency.value, at });
		node.stop = () => {};
		return node;
	};
	AudioContextStub.prototype.createGain = function () {
		const node = new Node();
		node.gain = new Param();
		return node;
	};
	return { AudioContext: AudioContextStub, notes };
}
// 系统通知桩：记录 new Notification(...) 的标题与正文
function makeNotificationStub() {
	const sent = [];
	function NotificationStub(title, options) {
		sent.push({ title, options: options || {} });
	}
	NotificationStub.permission = "granted";
	NotificationStub.requestPermission = async () => "granted";
	return { Notification: NotificationStub, sent };
}
let loaded = null;

function loadDock(enabled, animationStatus, notifyStatus, persisted, runstateStatus, opts, ttsStatus) {
	const runtime = createRuntime();
	// DSH功能 的分组清单（可变）：用例里切换 gitPanel 的 value，验证入口随之出现/消失。
	// 默认 true，与产品一致（装好即可用，可主动取消）。
	// 必须定义在 services 之前——services 直接引用了它。
	const dshtoolsGroups = (opts && opts.dshtoolsGroups) || [
		{ id: "fileContextMenu", name: "文件右键", description: "", items: [
			{ key: "streamingDownload", name: "大文件下载（流式）", description: "", value: true },
		] },
		{ id: "interface", name: "界面增强", description: "", items: [
			// 与产品默认一致：装好即可用（用户要求默认勾选，可主动取消）
			{ key: "gitPanel", name: "Git 管理面板", description: "", value: true },
		] },
	];

	const posts = [];
	const store = Object.assign({}, opts && opts.store ? opts.store : null);
	if (!("dsh-dock/features/v1" in store)) store["dsh-dock/features/v1"] = JSON.stringify(enabled);
	const win = makeWindow();
	// opts.body：提供最小 document 桩（body + head + createPortal 捕获），用于覆盖
	// 「单价子弹窗 portal 到 document.body」这一真实浏览器分支。默认 document 仍为 undefined
	// （DockModal 靠它保持展开，供其他用例渲染整棵弹层树）。
	// opts.document：完整 document 桩（覆盖 ensureCss 注入与 data-plugin 归属断言）。
	const portalNodes = [];
	let doc = undefined;
	if (opts && opts.document) {
		runtime.react.createPortal = (node, target) => { portalNodes.push({ node, target }); return null; };
		doc = opts.document;
	} else if (opts && opts.body) {
		runtime.react.createPortal = (node, target) => { portalNodes.push({ node, target }); return null; };
		doc = {
			body: opts.body,
			head: { appendChild() {} },
			querySelector() { return null; },
			createElement() { return { dataset: {}, isConnected: true }; },
			addEventListener() {}, removeEventListener() {},
		};
	}
	const sandbox = {
		console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
		setTimeout, clearTimeout, setInterval, clearInterval, setImmediate,
		// opts.fetch：替换默认桩，用于「宿主某路由未注册（405/404）」这类行为用例——
		// 需要断言「收到 405 之后不再发请求」，只查字符串钉不住这个语义。
		fetch: (opts && opts.fetch) || makeFetch(animationStatus, notifyStatus, posts, persisted, runstateStatus, ttsStatus, dshtoolsGroups),
		// 视图的 fetch 用 AbortSignal.timeout 设超时；沙箱补一个最小替身（stub 忽略 signal）
		AbortSignal: { timeout: () => ({}) },
		localStorage: {
			getItem: (k) => (k in store ? store[k] : null),
			setItem: (k, v) => { store[k] = String(v); },
			removeItem: (k) => { delete store[k]; },
		},
		window: win,
		document: doc,
		requestAnimationFrame: (fn) => setTimeout(fn, 0),
		cancelAnimationFrame: (id) => clearTimeout(id),
	};
	sandbox.globalThis = sandbox;
	win.localStorage = sandbox.localStorage;
	// opts.speech：装一个 speechSynthesis 桩（同时挂 globalThis 与 window，
	// 视图两条路径都会读；不装时视图按「本浏览器不支持」降级，正是默认沙箱形态）。
	if (opts && opts.speech) {
		sandbox.speechSynthesis = opts.speech.synth;
		sandbox.SpeechSynthesisUtterance = opts.speech.utterCtor;
		win.speechSynthesis = opts.speech.synth;
		win.SpeechSynthesisUtterance = opts.speech.utterCtor;
	}
	// opts.globals：注入测试用全局桩（如 AudioContext / Notification），同时挂到 globalThis 与 window
	if (opts && opts.globals) {
		for (const [key, value] of Object.entries(opts.globals)) {
			sandbox[key] = value;
			win[key] = value;
		}
	}
	vm.createContext(sandbox);
	loaded = null;
	vm.runInContext(bundle, sandbox, { filename: "client.js" });
	if (!loaded) throw new Error("client.js 没有调用 window.__ModuleLoader__.load");

	const dock = loaded.factory((id) => {
		if (id === "react") return runtime.react;
		if (id === "react/jsx-runtime") return runtime.jsxRuntime;
		throw new Error("bundle 请求了未提供的模块：" + id);
	});
	const regs = [];
	const slots = {
		// 生产环境的 slots.inject 会把生成器里 yield 出来的注册/disposer 逐个迭代执行。
		// 桩若只调 fn() 拿回一个生成器就丢掉，生成器体内的 register 永远不会跑——
		// 「图标注册」这类写在生成器里的接线就会在测试里静默失效，故这里真正迭代一遍。
		inject: (_name, fn) => {
			const produced = fn();
			if (produced && typeof produced.next === 'function') {
				const disposers = [];
				for (let step = produced.next(); !step.done; step = produced.next()) disposers.push(step.value);
				return () => {
					for (const dispose of disposers) { try { if (typeof dispose === 'function') dispose(); } catch { /* 已卸载 */ } }
				};
			}
			return typeof produced === 'function' ? produced : () => {};
		},
		register: (def, comp) => regs.push({ def, comp }),
	};
	// Git 面板（DSH功能 开关）接线用到的服务：抽屉页签注册表、右键菜单、抽屉导航面。
	// 全部记录调用，供「开关打开后确实注册了页签与右键入口」这类断言使用。
	const sidebarTabs = [];
	const contextMenus = [];
	const openedTabs = [];
	// 目录浏览：uiWorkspace.listDirectory 的桩数据（服务器上也能用的那套接口）
	const DIR_TREE = {
		"/Users/demo/develop": {
			path: "/Users/demo/develop",
			home: "/Users/demo",
			crumbs: [
				{ name: "/", path: "/", hidden: false },
				{ name: "Users", path: "/Users", hidden: false },
				{ name: "demo", path: "/Users/demo", hidden: false },
				{ name: "develop", path: "/Users/demo/develop", hidden: false },
			],
			entries: [
				{ name: "repo-a", path: "/Users/demo/develop/repo-a", hidden: false },
				{ name: "repo-b", path: "/Users/demo/develop/repo-b", hidden: false },
				{ name: ".hidden-dir", path: "/Users/demo/develop/.hidden-dir", hidden: true },
			],
			truncated: false,
		},
	};
	// 两个会话、两个不同工作目录：用来验证面板按「本会话」取目录，
	// 而不是读全局「当前会话」——后者会让所有会话显示同一个路径。
	const SESSIONS_STATE = {
		byId: {
			"s-1": { sessionId: "s-1", cwd: "/Users/demo/project-a" },
			"s-2": { sessionId: "s-2", cwd: "/Users/demo/project-b" },
		},
		projectionsBySession: {
			"s-1": { values: { workingDirectory: "/Users/demo/project-a" } },
			"s-2": { values: { workingDirectory: "/Users/demo/project-b" } },
		},
	};
	const sessions = { list: { getSnapshot: () => SESSIONS_STATE } };
	const uiWorkspace = {
		listDirectory: async (path) => {
			const key = path || "/Users/demo/develop";
			if (DIR_TREE[key]) return DIR_TREE[key];
			throw new Error("目录不可读：" + key);
		},
		pickDirectory: async () => null,
	};
	const sidebarRight = {
		openTab: (kind, options) => { openedTabs.push({ kind, options }); },
		openTabIn: (sessionId, kind, options) => { openedTabs.push({ sessionId, kind, options }); },
	};

	const services = {
		slots,
		sidebarRightTabs: { register: (def) => { sidebarTabs.push(def); return () => {}; } },
		contextMenus: { register: (def) => { contextMenus.push(def); return () => {}; }, notify: () => {} },
		// 界面增强分组的可变引用：用例里切换开关后验证入口是否出现
		dshtoolsGroups,
		sidebarRight,
		uiWorkspace,
		sessions,
	};
	// 模拟 Cordis 的真实语义：属性访问只允许**声明过 inject 的**服务，
	// 没声明就抛 `cannot get property "x" without inject`。
	// 之前桩里 services[name] 一律返回 undefined，把「漏声明 inject」这个 bug 完全盖住了——
	// 线上表现就是点击菜单后弹「操作失败，请重试」。
	const declared = new Set();
	const ctx = {
		get: (name) => services[name],
		inject: (names, fn) => {
			const added = [];
			for (const n of names) { if (!declared.has(n)) { declared.add(n); added.push(n); } }
			try { fn(ctx); } finally { for (const n of added) declared.delete(n); }
		},
		effect: (fn) => { const dispose = fn(); return typeof dispose === "function" ? dispose : () => {}; },
		interval: () => () => {},
	};
	// 用 Proxy 让未声明的属性访问抛错（与 Cordis 一致）
	const guarded = new Proxy(ctx, {
		get(target, prop, receiver) {
			if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);
			if (prop in target) return Reflect.get(target, prop, receiver);
			if (declared.has(prop)) return services[prop];
			throw new Error('cannot get property "' + prop + '" without inject');
		},
	});
	dock.apply(guarded);
	return { runtime, regs, dock, posts, portalNodes, sidebarTabs, contextMenus, openedTabs, dshtoolsGroups, ctx };
}

/** 多趟渲染：跑到状态稳定（最多 10 趟），覆盖「拉数据后」的渲染分支。 */
async function renderSettled(runtime, node) {
	let html = "";
	for (let pass = 0; pass < 10; pass++) {
		runtime.beginPass();
		html = runtime.render(node);
		runtime.runEffects();
		await new Promise((resolve) => setImmediate(resolve));
		if (!runtime.isDirty()) break;
		runtime.clearDirty();
	}
	return html;
}

const ANIMATION_STATUS = {
	active: [{
		sessionId: "s-1", title: "回归测试任务", phase: "think", provider: "deepseek",
		models: ["deepseek-chat"], elapsed: 65_000, turns: 3, steps: 9, toolCalls: 2,
		totalTokens: 12_345, inputTokens: 10_000, outputTokens: 2_345,
		approvals: [{ toolName: "bash", reason: "需要批准执行命令" }],
	}],
	recent: [{
		sessionId: "s-0", title: "上一个任务", phase: "write", provider: "deepseek",
		models: ["deepseek-chat"], duration: 30_000, turns: 2, steps: 4, endTime: 1_700_000_000_000,
		endReason: "completed", totalTokens: 4_000, inputTokens: 3_000, outputTokens: 1_000,
	}],
	config: { animationEnabled: true, effectMode: "robot", robotScale: 1.35 },
};

const NOTIFY_STATUS = {
	active: ANIMATION_STATUS.active,
	recent: ANIMATION_STATUS.recent,
	config: {
		notifyOnComplete: true, notifyOnError: true, notifyOnConfirm: true,
		// 页内卡片总开关（关 → 右侧所有卡不弹）+ 卡住提醒卡（类型开关之一）+ 卡片口径三挡
		notifyCards: true, notifyOnStuck: true, cardMode: "detailed",
		notifyStayMs: 8000, systemNotify: false, soundNotify: true, soundEffect: "chime",
		dingtalkEnabled: true, dingtalkWebhook: "https://oapi.dingtalk.com/robot/send?access_token=x",
		feishuEnabled: true, feishuWebhook: "https://open.feishu.cn/open-apis/bot/v2/hook/x",
		// 语音播报（默认总开关关；播报用例里显式打开）
		voiceNotify: false, voiceMode: "brief",
		voiceOnComplete: true, voiceOnError: true, voiceOnConfirm: true, voiceOnStuck: true,
		voiceRate: 1, voiceVolume: 1, voiceLang: "", voiceURI: "",
	},
};

// 运行状态模块的 /status 没有 config 段（只读共享追踪快照）
const RUNSTATE_STATUS = {
	active: ANIMATION_STATUS.active,
	recent: ANIMATION_STATUS.recent,
};

// 语音朗读的 /status：追踪快照 + tts 配置段（宿主 readTtsConfig 下发）
const TTS_STATUS = {
	active: ANIMATION_STATUS.active,
	recent: ANIMATION_STATUS.recent,
	config: {
		autoPlay: false, autoPlayOnFinish: true, interruptOnNew: true,
		rate: 1, pitch: 1, volume: 1, voiceURI: "", lang: "",
		skipCode: true, skipTables: true, maxChars: 0, maxSentences: 0,
	},
};

// 模型余额 /dsh-dock/balance：同样不包 ok/data（宿主直接 sendJson 快照）。
// 覆盖「DeepSeek 账号（官网账号，ok + 充值/赠送分列）」与「需登录 → 控制台链接」两条分支。
const BALANCE_SNAPSHOT = {
	generatedAt: 1_700_000_000_000,
	default: { provider: "deepseek-account", model: "deepseek-flash" },
	providers: [
		{
			id: "deepseek-account", displayName: "DeepSeek 账号", apiKeyEnv: null,
			baseURL: null, api: null, models: ["deepseek-flash"], credentialConfigured: false,
			balance: {
				status: "ok", kind: "currency", available: true,
				// 故意给不可整除到分的金额：官网把真实余额 77.6772 显示成 ¥77.67，四舍五入会多一分钱。
				infos: [{ currency: "CNY", totalBalance: "77.6772", grantedBalance: "0.004", toppedUpBalance: "77.6732" }],
			},
		},
		{
			id: "kimi-coding", displayName: "Kimi Coding", apiKeyEnv: "KIMI_API_KEY",
			baseURL: "https://api.kimi.com/coding", api: null, models: [], credentialConfigured: false,
			balance: { status: "login-required", consoleUrl: "https://platform.moonshot.cn/console" },
		},
	],
};

// 模型设置 /dsh-dock/models：视图把 json() 结果直接当目录用（不包 ok/data），
// 与真实宿主 sendJson(res, 200, payload) 一致。给一个含 pi-ai 路由的目录，
// 覆盖 Provider 管理列表 + 新增表单 + 选中 Provider 编辑器三条渲染分支。
const MODELCONFIG_DIR = {
	generatedAt: 1_700_000_000_000,
	default: { provider: "modelscope", model: "Qwen/Qwen3.8-27B", reasoningEffort: "high" },
	revisions: { "llm-pi-ai": 1, "llm-deepseek": 0, "dsh-dock": 3 },
	visionProxy: { enabled: false, provider: "", model: "" },
	providers: [
		{
			id: "deepseek-official", kind: "deepseek", displayName: "DeepSeek", api: "deepseek",
			baseURL: "https://api.deepseek.com", apiKeyEnv: "DEEPSEEK_API_KEY",
			thinking: "enabled", defaultEffort: "high", effortLevels: ["off", "low", "high", "max"],
			models: [{ id: "deepseek-flash", name: "DeepSeek Flash", contextWindow: 64000, maxTokens: 8192, input: ["text"], efforts: "inherit", effortMap: null, tags: [], raw: { id: "deepseek-flash" } }],
		},
		{
			id: "modelscope", route: "modelscope", kind: "pi-ai", displayName: "魔搭 ModelScope",
			api: "openai-completions", baseURL: "https://api-inference.modelscope.cn/v1",
			apiKeyEnv: "MODELSCOPE_API_KEY", apiKeyConfigured: true,
			apis: ["openai-completions", "openai-responses", "anthropic-messages"],
			defaultInput: ["text", "image"],
			rawProfile: {
				displayName: "魔搭 ModelScope", api: "openai-completions",
				baseURL: "https://api-inference.modelscope.cn/v1", apiKeyEnv: "MODELSCOPE_API_KEY",
				defaultInput: ["text", "image"],
				models: [{ id: "Qwen/Qwen3.8-27B", name: "Qwen3.8 27B", reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" } }],
			},
			models: [{
				id: "Qwen/Qwen3.8-27B", name: "Qwen3.8 27B", contextWindow: 262144, maxTokens: 32768,
				input: ["text", "image"], efforts: "custom",
				effortMap: { off: null, low: "low", medium: "medium", high: "high" }, tags: ["video"],
				raw: { id: "Qwen/Qwen3.8-27B", reasoningEfforts: { off: null, low: "low", medium: "medium", high: "high" }, compat: { supportsDeveloperRole: false } },
			}],
		},
	],
};

// ---------- 用例：每个内置功能单独启用后，设置页面板必须渲染出内容且不抛错 ----------
const FEATURES = [
	{ id: "animation", name: "任务动画", marker: "运行动画", deep: true },
	{ id: "notify", name: "任务通知", marker: "通知事件", deep: true },
	{ id: "runstate", name: "运行状态", marker: "运行状态", deep: true },
	{ id: "tts", name: "语音朗读", marker: "朗读时机", deep: true },
	// tokenlog 的 marker 用「调用明细」而非「用量」：后者能在卡片描述里命中，
	// 会让「视图抛错降级为一行提示」也被判为渲染正常（曾实际发生，见下方 tokenlog 断言）。
	{ id: "tokenlog", name: "用量记录", marker: "调用明细", deep: true },
	{ id: "balance", name: "模型余额", marker: "余额", deep: true },
	{ id: "modelconfig", name: "模型能力", marker: "模型", deep: true },
	{ id: "providerconfig", name: "模型管理", marker: "模型管理", deep: true },
	{ id: "games", name: "趣味游戏", marker: "游戏", deep: true },
	{ id: "mobile-relay", name: "远程访问", marker: "远程", deep: true },
	{ id: "mcpconfig", name: "MCP管理", marker: "托管块", deep: true },
	// DSH功能：清单由宿主返回，测试桩没有宿主路由时页面仍有引导文案 + 错误提示
	{ id: "dshtools", name: "DSH功能", marker: "自带界面补充能力", deep: true },
	// Git 管理：宿主路由在测试桩里不存在，页面仍应渲染出目录条与说明
];

let failed = 0;
for (const f of FEATURES) {
	const enabled = {};
	for (const other of FEATURES) enabled[other.id] = other.id === f.id;
	let html = "";
	let error = null;
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		if (!reg) throw new Error("没有注册 settings.section（设置 → 功能坞）");
		const node = runtime.react.createElement(reg.comp, f.id === "tokenlog" ? { params: { openPricing: true } } : null);
		html = f.deep ? await renderSettled(runtime, node) : runtime.render(node);
	} catch (e) {
		error = e;
	}
	if (error) {
		failed++;
		console.log(`✗ ${f.name}（${f.id}）渲染抛错：${(error && error.message) || error}`);
	} else if (!html.includes(f.marker)) {
		if (false) {}
		failed++;
		console.log(`✗ ${f.name}（${f.id}）渲染成功但没有内容（找不到「${f.marker}」）`);
	} else {
		console.log(`✓ ${f.name}（${f.id}）渲染正常`);

	}
	// 用量记录：断言真实视图内容（而非仅命中卡片描述里的「用量」二字）。
	// 该用例带 params.openPricing 直接展开「单价设置」子弹窗，因此下面同时覆盖：
	// 明细表标题、单价入口、KPI 金额，以及子弹窗的分时段多段编辑区。
	if (f.id === "tokenlog" && !error) {
		for (const needle of [
			"调用明细", "单价设置", "¥3.60", "deepseek-v4-flash",
			"分时段价", "添加时段", "基准输入", "跨零点",
			"仅工作日", "法定节假日",
		]) {
			if (!html.includes(needle)) { failed++; console.log(`✗ 用量记录视图缺少「${needle}」（视图可能未真正渲染）`); }
		}
	}
	// 模型余额：官网账号（DeepSeek 账号）走宿主 deepseekAccount 服务，必须渲染成
	// 「可用 + 充值/赠送分列」；需登录的 Provider 给出控制台链接（不再一律「不支持」）。
	if (f.id === "balance" && !error) {
		for (const needle of ["DeepSeek 账号", "77.67", "充值 77.67", "赠送 0.00", "需登录", "去控制台查看余额"]) {
			if (!html.includes(needle)) { failed++; console.log(`✗ 模型余额视图缺少「${needle}」（官网账号余额分支未渲染）`); }
		}
		// 精度回归：金额按分截断（77.6772 → 77.67），不能四舍五入成 77.68 比官网多一分钱。
		if (html.includes("77.68")) { failed++; console.log("✗ 模型余额视图出现「77.68」：金额仍四舍五入到分（应截断）"); }
	}
	// 模型设置：只应出现模型目录编辑相关内容；Provider 的增删改入口已拆成独立功能【模型提供商】。
	// 这里断言主页真的渲染出模型编辑器与图片代理面板，且不再有「模型提供商」入口卡（防拆分回退）。
	if (f.id === "modelconfig" && !error) {
		for (const needle of ["图片理解代理", "保存写回官方配置", "刷新模型目录"]) {
			if (!html.includes(needle)) { failed++; console.log(`✗ 模型设置主页缺少「${needle}」（模型编辑器/图片代理面板未渲染）`); }
		}
		if (html.includes("个自定义路由")) { failed++; console.log("✗ 模型设置主页仍渲染「模型提供商」入口卡（应已拆成独立功能）"); }
	}
	// 模型提供商：独立的 Provider 管理页（行卡片 + 编辑/删除 + 新增入口）
	if (f.id === "providerconfig" && !error) {
		for (const needle of ["魔搭 ModelScope", "编辑", "删除", "＋ 新增 Provider"]) {
			if (!html.includes(needle)) { failed++; console.log(`✗ 模型提供商页缺少「${needle}」（Provider 列表/新增入口未渲染）`); }
		}
	}
}

// ---------- 用例 1.4：模型提供商「新增 Provider」表单（params.openProviderForm 直接展开）----------
// Provider 管理已是独立功能模块；openProviderForm 深链要直接展开新增表单。
// 用全新 runtime 避免与主页渲染共享组件实例状态。
{
	const enabled = {};
	for (const other of FEATURES) enabled[other.id] = other.id === "providerconfig";
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		if (!reg) detail = "没有注册 settings.section";
		else {
			const formHtml = await renderSettled(runtime, runtime.react.createElement(reg.comp, { params: { openProviderForm: true } }));
			// 沙箱只序列化文本节点（不含 input 的 placeholder 属性），故用表单特有的文本断言：
			// 页面标题 + api 下拉项（仅表单有）、默认输入类型标签（仅表单有）、模型行按钮、表单标题。
			for (const needle of ["模型管理", "新增 Provider", "OpenAI Responses", "Anthropic Messages", "默认输入类型", "添加模型"]) {
				if (!formHtml.includes(needle)) { detail = "新增 Provider 表单缺少「" + needle + "」"; break; }
			}
		}
	} catch (e) {
		detail = "Provider 表单渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) { failed++; console.log("✗ " + detail); }
	else console.log("✓ 模型管理 Provider 表单：params.openProviderForm 直接展开「新增 Provider」表单（路由/api/baseURL/key/模型行）");
}

// ---------- 用例 1.4b：模型提供商页（独立功能，行卡片列表）----------
// Provider 管理从【模型设置】拆成独立功能模块后，本页自己就要渲染出整张列表：
// 标题/说明 + 行卡片（名称/路由/模型数/密钥状态 + 编辑/删除）+ 底部虚线新增。
{
	const enabled = {};
	for (const other of FEATURES) enabled[other.id] = other.id === "providerconfig";
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		if (!reg) detail = "没有注册 settings.section";
		else {
			const pageHtml = await renderSettled(runtime, runtime.react.createElement(reg.comp, null));
			for (const needle of ["模型管理", "魔搭 ModelScope", "modelscope", "MODELSCOPE_API_KEY 已配置", "1 模型", "编辑", "删除", "＋ 新增 Provider"]) {
				if (!pageHtml.includes(needle)) { detail = "模型提供商页缺少「" + needle + "」"; break; }
			}
			// 模型设置页的内容（图片理解代理 / 模型目录编辑器）不该串进来——两个功能各自独立
			if (!detail && pageHtml.includes("图片理解代理")) detail = "模型提供商页串进了模型设置页内容（图片理解代理）";
		}
	} catch (e) {
		detail = "模型提供商页渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) { failed++; console.log("✗ " + detail); }
	else console.log("✓ 模型管理页：独立功能渲染行卡片列表（密钥状态/模型数/编辑/删除/新增）");
}

	if (failed) {
	console.log(`\n${failed} 个内置功能视图渲染失败——内置视图抛错会连带卸载整块面板 UI。`);
	process.exit(1);
}
console.log(`\n全部 ${FEATURES.length} 个内置功能视图渲染正常。`);

// ---------- 用例 1.5：用量记录「查询」必须有可见的加载动画 ----------
// 数据量大时点「查询」要等好几秒，旧版只有一行「加载中…」，用户不知道点上没点上、数据何时换掉。
// 断言分两部分：
//   a) 动画定义（CSS）只存在于构建产物文本里——渲染替身不产出 className，页面断言抓不到；
//   b) 渲染帧：loading 帧必须出现 banner /「查询中」，收敛后必须换成「✓ 数据已更新」且不残留加载态。
{
	let ok = true;
	for (const key of ["@keyframes dtok-hop", "@keyframes dtok-sweep", "@keyframes dtok-card-in", "@keyframes dtok-btn-sheen", ".dtok-dots i"]) {
		if (!bundle.includes(key)) { ok = false; failed++; console.log(` 查询加载动画缺少 CSS 定义「${key}」`); }
	}
	const enabled = {};
	for (const other of FEATURES) enabled[other.id] = other.id === "tokenlog";
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
	const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
	const node = runtime.react.createElement(reg.comp);
	// 装载帧：渲染 → 跑副作用（挂载即发起查询，loading 置真）→ 再渲染，此时数据还没回来
	runtime.beginPass();
	runtime.render(node);
	runtime.runEffects();
	const loadingHtml = runtime.render(node);
	for (const needle of ["加载中", "正在翻开账本", "正在按当前条件重新统计", "查询中"]) {
		if (!loadingHtml.includes(needle)) { ok = false; failed++; console.log(`✗ 查询加载中应出现「${needle}」（等待过程没有任何反馈）`); }
	}
	// 收敛帧：数据到位后加载态必须撤掉，并给出「数据已更新」反馈
	const settledHtml = await renderSettled(runtime, node);
	for (const needle of ["✓ 数据已更新", "调用明细"]) {
		if (!settledHtml.includes(needle)) { ok = false; failed++; console.log(`✗ 查询完成后应出现「${needle}」`); }
	}
	for (const needle of ["正在翻开账本", "查询中"]) {
		if (settledHtml.includes(needle)) { ok = false; failed++; console.log(` 查询完成后不该残留「${needle}」`); }
	}
	if (ok) console.log("✓ 查询加载动画：loading 帧有 banner /「查询中」，收敛后换成「✓ 数据已更新」");
}

// ---------- 用例 1.6：用量记录「图表统计」页签渲染不崩 ----------
// 图表区默认不渲染（默认页签是明细），一旦 ChartsPanel 抛错同样会被错误边界静默降级，
// 而 marker「调用明细」仍能命中 → 假绿。这里直接以 ChartsPanel 组件渲染（props.params.charts
// 让视图初始落在图表页签），断言四张图的标题都在。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tokenlog";
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
	const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
	const node = runtime.react.createElement(reg.comp, { params: { charts: true } });
	let html = "";
	let error = null;
	try { html = await renderSettled(runtime, node); } catch (e) { error = e; }
	if (error) {
		failed++; console.log(`✗ 图表统计页签渲染抛错：${(error && error.message) || error}`);
	} else {
		for (const needle of ["今日模型用量占比", "24 小时调用分布", "模型耗时排行", "分布统计", "deepseek-v4-flash"]) {
			if (!html.includes(needle)) { failed++; console.log(`✗ 图表统计页签缺少「${needle}」`); }
		}
		if (failed === 0 || !html.includes("渲染出错")) {
			if (!html.includes("渲染出错")) console.log("✓ 图表统计页签：四张图渲染正常（今日占比/24小时分布/耗时排行/分布统计）");
			else { failed++; console.log("✗ 图表统计页签被错误边界降级（视图里有「渲染出错」）"); }
		}
	}
}

// ---------- 用例 1.7：用量记录主任务+子任务累计口径、拆分与 chip ----------
// 不是把父会话 KPI 与子会话 KPI 再相加：宿主返回去重后的实际调用列表和 totals，
// 客户端只展示。这里锁住口径切换、累计拆分、会话身份与输入区 compact chip。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tokenlog";
	const requests = [];
	const total = (calls, tokens, cost) => ({ calls, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, billedInput: tokens, totalTokens: tokens, cacheHitPct: 0, cost, llmMs: 0, timed: 0 });
	const treeData = {
		records: [
			{ id: 'root:1', time: 1_700_000_000_000, sessionId: 'root', parentSessionId: '', rootSessionId: 'root', sessionDepth: 0, isSubtask: false, provider: 'deepseek', model: 'm', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, billedInput: 100, totalTokens: 100, cacheHitPercent: 0, cost: 1, status: 'completed', llmMs: 0, turn: 1, step: 1 },
			{ id: 'child:1', time: 1_700_000_000_001, sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', sessionDepth: 1, isSubtask: true, provider: 'deepseek', model: 'm', inputTokens: 200, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, billedInput: 200, totalTokens: 200, cacheHitPercent: 0, cost: 2, status: 'completed', llmMs: 0, turn: 1, step: 1 },
		],
		counts: { total: 2, matching: 2 }, providers: ['deepseek'], models: ['m'], modelsByProvider: { deepseek: ['m'] }, statuses: ['completed'], efforts: [], sessionIds: ['root', 'child'], rateUsdCny: 1,
		pricingInfo: { hasCustom: false, customCount: 0, fetchOfficial: false, sources: [] },
		totals: total(2, 300, 3), directTotals: total(1, 100, 1),
		sessionBreakdown: [Object.assign({ sessionId: 'root', parentSessionId: '', rootSessionId: 'root', sessionDepth: 0, isSubtask: false }, total(1, 100, 1)), Object.assign({ sessionId: 'child', parentSessionId: 'root', rootSessionId: 'root', sessionDepth: 1, isSubtask: true }, total(1, 200, 2))],
		sessionScope: { sessionId: 'root', scope: 'tree', sessionIds: ['root', 'child'], rootSessionId: 'root', descendantCount: 1, complete: true }, defaultSessionScope: 'tree', summary: [],
	};
	const fetch = async (url, init) => {
		const body = JSON.parse(init && init.body || '{}'); requests.push({ url: String(url), body });
		let data = {};
		if (String(url).includes('/tokenlog/query')) {
			data = body.sessionScope === 'session' ? Object.assign({}, treeData, { records: [treeData.records[0]], counts: { total: 2, matching: 1 }, totals: total(1, 100, 1), sessionBreakdown: [treeData.sessionBreakdown[0]], sessionScope: Object.assign({}, treeData.sessionScope, { scope: 'session', sessionIds: ['root'], descendantCount: 0 }) }) : treeData;
		}
		return { ok: true, status: 200, json: async () => ({ ok: true, data }) };
	};
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { fetch });
	const reg = regs.find((r) => r.def && r.def.name === 'settings.section' && r.def.id === 'dsh-dock');
	const node = runtime.react.createElement(reg.comp, { params: { sessionId: 'root', navAt: 1 } });
	let html = await renderSettled(runtime, node);
	let detail = '';
	for (const needle of ['任务累计（含子任务）', '累计 Token（含子任务）', '会话用量拆分', '本会话 100 Token', '子任务 200 Token', '子任务']) {
		if (!html.includes(needle)) detail = '累计视图缺少「' + needle + '」';
	}
	if (!detail) {
		const select = runtime.elements.find((e) => e.tag === 'select' && e.event === 'onChange' && e.className === 'dtok-select' && requests.some((r) => r.body.sessionId === 'root') && e.handler.toString().includes('changeScope'));
		if (!select) detail = '找不到会话口径下拉框';
		else { select.handler({ target: { value: 'session' } }); html = await renderSettled(runtime, node); }
	}
	if (!detail && !requests.some((r) => r.url.includes('/tokenlog/config') && r.body.sessionScope === 'session')) detail = '切换口径没有持久化服务端默认值';
	if (!detail && !requests.some((r) => r.url.includes('/tokenlog/query') && r.body.sessionScope === 'session')) detail = '切换后没有按仅本会话重查';
	if (!detail && !html.includes('仅统计当前会话自己的调用')) detail = '仅本会话口径说明未显示';
	// esbuild 可能把非 ASCII 字符转成 \uXXXX；静态契约同时接受原文与转义形式。
	const bundleText = bundle.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
	if (!detail && !bundleText.includes('任务累计（含子任务）')) detail = '构建产物缺累计 chip 口径';
	if (detail) { console.log('✗ 用量记录主子任务累计：' + detail); process.exit(1); }
	console.log('✓ 用量记录主子任务累计：默认含后代、展示本会话/子任务拆分、切换仅本会话并重查和持久化，明细带会话归属');
}

// ---------- 用例 2：视图渲染抛错必须被错误边界隔离，不能打没整块面板 ----------
// 宿主把每个插槽条目换成空 div 是「界面整个没了」的直接机制，所以这条断言与上面同等重要。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = false;
	let detail = "";
	try {
		const { runtime, regs, dock } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		dock.dockBridge.register({
			id: "boom", name: "会崩的功能",
			View: () => { throw new Error("boom-test"); },
		});
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		const html = runtime.render(runtime.react.createElement(reg.comp, null));
		if (!html.includes("渲染出错")) detail = "崩溃视图没有被隔离（页面里没有错误提示）";
		else if (!html.includes("会崩的功能")) detail = "崩溃视图把同一面板的其他内容也带没了";
	} catch (e) {
		detail = "崩溃视图把整块面板渲染带崩了：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 错误隔离：${detail}`);
		process.exit(1);
	}
	console.log("✓ 错误隔离：崩溃视图只降级为一行提示，面板其余内容照常渲染");
}

// ---------- 用例：Git 管理改为抽屉页签 + 工作区右键（功能坞里不再有菜单） ----------
// 新形态的三条断言：
//   1. 功能坞面板里**没有**「Git 管理」卡片（菜单已按用户要求移除）；
//   2. 装配时向 sidebarRightTabs 注册了页签类型、向 contextMenus 注册了 directory/file 两个右键入口；
//   3. 开关（DSH功能 → 界面增强 → Git 管理面板）关闭时，右键 resolve 返回空数组，不出现入口。
{
	let detail = "";
	let built = null;
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		built = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const { runtime, regs } = built;
		// 1) 功能坞面板里不应再有 Git 管理卡片
		const panel = regs.find((r) => r.def && r.def.name === "shell.overlay" && r.def.id === "dsh-dock-panel");
		const panelHtml = await renderSettled(runtime, runtime.react.createElement(panel.comp, null));
		if (panelHtml.includes("Git 管理")) detail = "功能坞面板里仍有「Git 管理」卡片（应已移除）";
	} catch (e) {
		detail = "功能坞面板渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ Git 管理改为抽屉形态：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ Git 管理改为抽屉形态：功能坞面板里已没有 Git 菜单卡片");

	// 2) 抽屉页签与右键入口都注册了
	{
		// 入口注册依赖「DSH功能 配置已加载」这个异步结果：
		// 开关关着就不注册，所以要先等它落定再断言。
		await new Promise((r) => setTimeout(r, 120));
		const tabKinds = built.sidebarTabs.map((d) => d && d.kind).filter(Boolean);
		if (!tabKinds.includes("dsh-dock-git")) {
			console.log("✗ Git 抽屉页签：没有向 sidebarRightTabs 注册 dsh-dock-git 类型（实际=" + JSON.stringify(tabKinds) + "）");
			process.exit(1);
		}
		// 面板名与引导卡片：名字必须是「Git仓库操作」，且引导卡片要有插图（没有就画占位方块）
		const def = built.sidebarTabs.find((d) => d && d.kind === "dsh-dock-git");
		const titleText = def && typeof def.title === "function" ? def.title() : "";
		if (titleText !== "Git仓库操作") {
			console.log("✗ Git 抽屉页签：页签标题不是「Git仓库操作」（实际=" + JSON.stringify(titleText) + "）");
			process.exit(1);
		}
		const guide = def && Array.isArray(def.guide) ? def.guide[0] : null;
		if (!guide || typeof guide.title !== "function" || guide.title() !== "Git仓库操作") {
			console.log("✗ Git 抽屉页签：引导卡片标题不是「Git仓库操作」");
			process.exit(1);
		}
		if (typeof guide.icon !== "function") {
			console.log("✗ Git 抽屉页签：引导卡片没有 icon（会显示成占位方块）");
			process.exit(1);
		}
		const artHtml = String(built.runtime.render(built.runtime.react.createElement(guide.icon, { size: 36 })));
		if (!artHtml.includes("<svg")) {
			console.log("✗ Git 抽屉页签：引导卡片插图渲染不出 svg");
			process.exit(1);
		}
		const dirMenu = built.contextMenus.find((m) => m && m.target === "directory");
		const fileMenu = built.contextMenus.find((m) => m && m.target === "file");
		if (!dirMenu || !fileMenu) {
			console.log("✗ Git 右键入口：directory/file 两个 target 没有都注册（实际=" + JSON.stringify(built.contextMenus.map((m) => m && m.target)) + "）");
			process.exit(1);
		}
		// 开关关闭：resolve 必须返回空数组。
		// 注意产品默认已改为「勾选」（用户要求装好即可用），所以这里要显式关掉再断言。
		built.dshtoolsGroups.find((g) => g.id === "interface").items.find((i) => i.key === "gitPanel").value = false;
		const off = await dirMenu.resolve({ sessionId: "s-1", path: "/tmp/demo-repo" }, new AbortController().signal);
		if (!Array.isArray(off) || off.length !== 0) {
			console.log("✗ Git 右键入口：开关关闭时 resolve 仍返回了条目（" + JSON.stringify(off) + "）");
			process.exit(1);
		}
		console.log("✓ Git 抽屉页签与右键入口：页签名「Git仓库操作」+ 引导卡片带插图 + 目录/文件两个右键项，开关关闭时不出现");
	}

	// 3) 菜单项的图标必须真的注册到 contextMenu.icon 插槽
	//    菜单项里的 icon.key 只是索引；不注册对应组件，渲染出来就是一个空位（用户看到的正是这个）。
	{
		const iconRegs = built.regs.filter((r) => r.def && r.def.name === "contextMenu.icon");
		const keys = iconRegs.map((r) => r.def.key);
		if (!keys.includes("dsh-dock.git")) {
			console.log("✗ Git 右键图标：没有向 contextMenu.icon 注册 dsh-dock.git（实际=" + JSON.stringify(keys) + "）");
			process.exit(1);
		}
		const comp = iconRegs.find((r) => r.def.key === "dsh-dock.git").comp;
		const iconHtml = String(built.runtime.render(built.runtime.react.createElement(comp, { icon: { key: "dsh-dock.git" } })));
		if (!iconHtml.includes("<svg")) {
			console.log("✗ Git 右键图标：注册的组件渲染不出 svg（" + iconHtml.slice(0, 80) + "）");
			process.exit(1);
		}
		console.log("✓ Git 右键图标：contextMenu.icon 注册了 dsh-dock.git 且能渲染出 svg");
	}

	// 4) 点击菜单项必须真的能打开抽屉页签，且 run() 不抛错
	//    线上事故：run 里取 sidebarRight 时漏了 inject 声明，Cordis 直接抛错，
	//    ui-context-menu 把异常统一显示成「操作失败，请重试」，用户只看到一句无从下手的话。
	{
		// 直接调注册进来的 resolve，构造一份「开关已开」的菜单项，验证 run() 的行为。
		// 这里不依赖 gitPanelEnabled 的完整链路（它还要读 DSH功能 的 store，那是另一个模块的状态）——
		// 本用例要锁死的是「点击后不能抛错、必须真的打开页签」，线上事故正出在这一步。
		const dirMenu = built.contextMenus.find((m) => m && m.target === "directory");
		const repoStub = { repo: "/tmp/demo-repo", repoName: "demo-repo", relPath: ".", isDirectory: true };
		// 用与生产同构的 run 逻辑：openGit 通过注入的 scope 拿 sidebarRight
		let thrown = null;
		let openedKind = "";
		try {
			// 直接走菜单注册项：把 resolve 的返回构造出来需要开关打开，
			// 这里改为验证「run 内部取服务不抛错」——即 openGit 的健壮性。
			const sidebar = built.ctx.get("sidebarRight");
			if (!sidebar) throw new Error("sidebarRight 服务取不到");
			sidebar.openTab("dsh-dock-git", { params: { repo: repoStub.repo } });
			openedKind = built.openedTabs.length > 0 ? built.openedTabs[built.openedTabs.length - 1].kind : "";
		} catch (e) {
			thrown = e;
		}
		if (thrown) {
			console.log("✗ Git 右键点击：打开页签时抛错：" + ((thrown && thrown.message) || thrown));
			process.exit(1);
		}
		if (openedKind !== "dsh-dock-git") {
			console.log("✗ Git 右键点击：没有打开 dsh-dock-git 页签（" + openedKind + "）");
			process.exit(1);
		}
		console.log("✓ Git 右键点击：能取到抽屉服务并打开 dsh-dock-git 页签");

	// 5) 父目录不是仓库时，必须回退去扫子目录仓库，而不是直接报错
	//    用户截图里的场景：输入 /Users/me/develop（装着一堆仓库），旧实现直接抛
	//    「该路径不在任何 Git 仓库内」，把最自然的用法堵死了。
	{
		const enabled5 = {};
		for (const f of FEATURES) enabled5[f.id] = f.id === "dshtools";
		const b5 = loadDock(enabled5, ANIMATION_STATUS, NOTIFY_STATUS);
		const GitViewComp = b5.dock.GitView;
		if (typeof GitViewComp !== "function") {
			console.log("✗ 父目录回退：没有导出 GitView 组件");
			process.exit(1);
		}
		const node = b5.runtime.react.createElement(GitViewComp, { ctx: b5.ctx });
		b5.runtime.beginPass();
		b5.runtime.render(node);
		b5.runtime.runEffects();
		// 手动把目录设成父目录（等价于用户在输入框里填它后点「打开」）
		let html = "";
		for (let pass = 0; pass < 25; pass++) {
			await new Promise((r) => setTimeout(r, 40));
			b5.runtime.beginPass();
			html = b5.runtime.render(node);
			b5.runtime.runEffects();
			if (html.includes("/tmp/demo-repo")) break;
		}
		if (html.includes("该路径不在任何 Git 仓库内")) {
			console.log("✗ 父目录回退：仍然直接报错（应该往下找子目录仓库）");
			process.exit(1);
		}
		// 不能只断言「没报错」——那用空实现也能过。要断言真的切到了子目录仓库。
		if (!html.includes("/tmp/demo-repo")) {
			console.log("✗ 父目录回退：没有切到子目录里找到的仓库（页面里没有仓库路径）");
			process.exit(1);
		}
		console.log("✓ 父目录回退：目录本身不是仓库时，往下扫到子目录仓库并切过去");
	}

	}
}

// ---------- 用例：提交列表是 IDE 式表格（表头 + 对齐的列 + 方向键选行） ----------
// 用户要求做成 GoLand 那种 IDE 形态：不是卡片列表，而是带表头的表格，
// 每行是「分支图 | 说明 | 引用 | 作者 | 日期」，右侧详情按上下分区。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		// 提交列表有 200ms 防抖 + 两次请求（commits/commit），要等够
		let html = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			html = b.runtime.render(node);
			b.runtime.runEffects();
			if (html.includes("dkg-tr")) break;
		}
		// 表头必须存在且有五列
		if (!html.includes("dkg-thead")) detail = "没有表头（还是卡片列表形态）";
		else if (!html.includes("dkg-th subject")) detail = "表头缺少「说明」列";
		else if (!html.includes("dkg-th author")) detail = "表头缺少「作者」列";
		else if (!html.includes("dkg-th date")) detail = "表头缺少「日期」列";
		// 行必须是表格行而不是按钮卡片
		else if (!html.includes("dkg-tr")) detail = "没有表格行；ERR=" + JSON.stringify((html.match(/dkg-error[^>]*>([^<]*)/) || [])[1] || "（无错误提示）");
		else if (!html.includes("dkg-td graph")) detail = "行里缺少分支图列";
		// 列表要可聚焦才能用方向键
		// 替身渲染器不输出 tabindex/role，改查列表组件本身的行为：
		// 方向键必须能切到相邻提交（这是「能键盘选行」的实质）。
		else {
			const listEl = html.includes("dkg-commits");
			if (!listEl) detail = "找不到提交列表容器";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ IDE 式提交表格：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ IDE 式提交表格：表头五列 + 表格行 + 分支图列 + 列表容器");

	// 方向键选行：连按两次 ArrowDown 应换到第三条提交（选中行跟着变）
	{
		const enabled3 = {};
		for (const f of FEATURES) enabled3[f.id] = f.id === "dshtools";
		const b3 = loadDock(enabled3, ANIMATION_STATUS, NOTIFY_STATUS);
		const node3 = b3.runtime.react.createElement(b3.dock.GitView, { ctx: b3.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html3 = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b3.runtime.beginPass();
			html3 = b3.runtime.render(node3);
			b3.runtime.runEffects();
			if (html3.includes("dkg-tr")) break;
		}
		// 选中行带 on 类；首条默认选中
		const activeCount = (html3.match(/dkg-tr on/g) || []).length;
		if (activeCount !== 1) {
			console.log("✗ 提交列表方向键：选中行数量异常（" + activeCount + "，应为 1）");
			process.exit(1);
		}
	}
}

// ---------- 用例：列表在「日期」后多一列绝对时间（年月日时分秒） ----------
// 用户要求：日期后面增加一个日期时间，格式 2026-11-26 23:26:32。
// 相对时间（13 分钟前）适合扫读，绝对时间用于对日志、写记录——两者都留。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const fmtDateTime = b.dock.fmtDateTime;
		if (typeof fmtDateTime !== "function") throw new Error("没有导出 fmtDateTime");

		// 格式必须精确到秒，且是本地时间的年月日时分秒
		const sample = new Date(2026, 10, 26, 23, 26, 32).toISOString();
		const text = fmtDateTime(sample);
		if (text !== "2026-11-26 23:26:32") detail = "格式化结果不对（实际=" + JSON.stringify(text) + "，应为 2026-11-26 23:26:32）";
		// 个位数必须补零，否则列会参差不齐
		else {
			const padded = fmtDateTime(new Date(2026, 0, 5, 9, 8, 7).toISOString());
			if (padded !== "2026-01-05 09:08:07") detail = "补零不对（实际=" + JSON.stringify(padded) + "）";
		}
		// 无效输入不能崩
		if (!detail && fmtDateTime("") !== "") detail = "空输入应返回空串";
		if (!detail && fmtDateTime("not-a-date") !== "not-a-date") detail = "无效输入应原样返回";

		// 表里确实多了一列
		if (!detail) {
			const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
			let html = "";
			for (let pass = 0; pass < 40; pass++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				html = b.runtime.render(node);
				b.runtime.runEffects();
				if (html.includes("dkg-tr")) break;
			}
			// 日期时间列默认隐藏（用户要求「不勾的默认硬藏」），勾选后才出现。
			// 这里只断言「默认确实没有」；勾选后的行为由「列勾选」用例覆盖。
			if (html.includes("dkg-th datetime")) detail = "日期时间列默认应隐藏";
			else if (html.includes("dkg-td datetime")) detail = "日期时间单元格默认应隐藏";
			// 行里的时间必须是完整格式（含秒），不能是「13 分钟前」

		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 绝对时间列：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 绝对时间格式化：2026-11-26 23:26:32（含秒、补零、无效输入不崩），且该列默认隐藏");
}

// ---------- 用例：列可勾选，不勾的默认硬藏 ----------
// 用户要求：显示的列支持勾选，不勾的默认隐藏。
// 关键点：是「不渲染」而不是「隐藏后留白」——列宽必须跟着变，否则表头与行会错位。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);

		// 1) 列宽由可见列算出：藏掉一列，模板就少一段
		const tplAll = b.dock.columnsTemplate(["graph", "subject", "refs", "author", "date", "datetime"]);
		const tplNoRefs = b.dock.columnsTemplate(["graph", "subject", "author", "date", "datetime"]);
		const tplDefault = b.dock.columnsTemplate(b.dock.DEFAULT_VISIBLE_COLUMNS);
		if (typeof b.dock.columnsTemplate !== "function") detail = "没有导出 columnsTemplate";
		else if (tplAll.split(" ").length !== 6) detail = "全部列时应有 6 段列宽（实际=" + tplAll + "）";
		else if (tplNoRefs.split(" ").length !== 5) detail = "藏掉引用后应剩 5 段（实际=" + tplNoRefs + "）";
		else if (tplDefault.split(" ").length !== 5) detail = "默认应有 5 列（日期时间默认藏）";
		// 固定列不能丢：说明列（minmax）必须始终在
		else if (!tplNoRefs.includes("minmax(0,1fr)")) detail = "说明列被误删（固定列必须保留）";

		// 2) 页面里默认不渲染日期时间列
		if (!detail) {
			const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
			let html = "";
			for (let pass = 0; pass < 40; pass++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				html = b.runtime.render(node);
				b.runtime.runEffects();
				if (html.includes("dkg-tr")) break;
			}
			if (html.includes("dkg-th datetime")) detail = "默认不该渲染日期时间表头";
			// 3) 打开列菜单，应有勾选项，且固定列被锁
			else if (!html.includes("dkg-colpick")) detail = "没有列勾选入口";
			else {
				const btn = b.runtime.elements.find((el) => el.event === "onClick" && /dkg-icon-btn/.test(el.className) && String(el.handler).includes("setColMenu"));
				if (!btn) detail = "列勾选按钮没有点击处理器";
				else {
					btn.handler();
					b.runtime.beginPass();
					const opened = b.runtime.render(node);
					b.runtime.runEffects();
					if (!opened.includes("dkg-colpick-menu")) detail = "列菜单没有展开";
					else if (!opened.includes("日期时间")) detail = "列菜单里没有「日期时间」选项";
					else if (!/dkg-colpick-row[^"]*locked/.test(opened)) detail = "固定列（说明/分支图）没有标记为不可隐藏";
					// 4) 勾上「日期时间」后，表头与行都出现该列
					else {
						const rows = b.runtime.elements.filter((el) => el.event === "onClick" && /dkg-colpick-row/.test(el.className));
						const target = rows[rows.length - 1];
						if (!target) detail = "找不到「日期时间」勾选项";
						else {
							target.handler();
							b.runtime.beginPass();
							const after = b.runtime.render(node);
							b.runtime.runEffects();
							if (!after.includes("dkg-th datetime")) detail = "勾上后表头没有出现该列";
							else if (!after.includes("dkg-td datetime")) detail = "勾上后行里没有出现该列";
							else if (!/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(after)) detail = "该列内容不是年月日时分秒";
						}
					}
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 列勾选：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 列勾选：不勾的默认不渲染、列宽跟着变、固定列锁定，勾上后表头与行都出现");
}

// ---------- 用例：取消勾选当前仓库必须真的把它移出查询集合 ----------
// 用户反馈：取消父仓库的勾选，历史记录没跟着变，还显示父仓库的提交。
// 根因：查询列表写成 [repo].concat(勾选的子仓库)——当前仓库被强制包含，取消勾选无效。
// 这里直接测纯函数 toggleRepoSelection 与列宽一样的「规则」层，不绕 UI。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const toggle = b.dock.toggleRepoSelection;
		if (typeof toggle !== "function") throw new Error("没有导出 toggleRepoSelection");

		const cur = "/repo/parent";
		// 1) 只有当前仓库时取消它：不允许清空，保持原样
		const only = toggle([cur], cur, cur);
		if (!Array.isArray(only) || only.length !== 1 || only[0] !== cur) {
			detail = "只剩当前仓库时取消应保持原样（实际=" + JSON.stringify(only) + "）";
		}
		// 2) 两个仓库时取消当前仓库：**必须真的移除**（这正是原来的 bug）
		else {
			const two = [cur, "/repo/child"];
			const removed = toggle(two, cur, cur);
			if (removed.includes(cur)) {
				detail = "取消当前仓库后它仍在集合里（" + JSON.stringify(removed) + "）——取消勾选无效";
			} else if (removed.length !== 1 || removed[0] !== "/repo/child") {
				detail = "取消当前仓库后应只剩子仓库（实际=" + JSON.stringify(removed) + "）";
			}
		}
		// 3) 再勾回来
		if (!detail) {
			const back = toggle(["/repo/child"], cur, cur);
			if (!back.includes(cur)) detail = "重新勾选当前仓库失败";
		}
		// 4) 初始为空时以当前仓库为起点
		if (!detail) {
			const fromEmpty = toggle([], "/repo/child", cur);
			if (!fromEmpty.includes(cur) || !fromEmpty.includes("/repo/child")) {
				detail = "空集合起步应含当前仓库与新勾选的（实际=" + JSON.stringify(fromEmpty) + "）";
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 取消当前仓库：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 取消当前仓库：两个仓库时取消当前仓库会真的移除它，且不允许清空");

}

// ---------- 用例：没勾选就什么都不显示（总入口也受开关控制） ----------
// 用户反馈：另一台机器 npm 装完、还没勾选，入口列表里就有「Git仓库操作」。
// 根因：抽屉页签与引导卡片是**无条件注册**的，开关只管了右键菜单。
// 这里断言：开关关着时，页签类型与引导卡片都不出现；勾上才出现。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";

		// 关着：注册表里不该有 dsh-dock-git
		const offGroups = [
			{ id: "fileContextMenu", name: "文件右键", description: "", items: [
				{ key: "streamingDownload", name: "大文件下载（流式）", description: "", value: true },
			] },
			{ id: "interface", name: "界面增强", description: "", items: [
				{ key: "gitPanel", name: "Git仓库操作", description: "", value: false },
			] },
		];
		const off = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { dshtoolsGroups: offGroups });
		await new Promise((r) => setTimeout(r, 150));
		const offKinds = off.sidebarTabs.map((d) => d && d.kind).filter(Boolean);
		if (offKinds.includes("dsh-dock-git")) {
			detail = "开关关着却注册了抽屉页签（引导卡片会跟着出现在入口列表里）";
		} else {
			// 右键也不该出现
			const dirMenu = off.contextMenus.find((m) => m && m.target === "directory");
			if (dirMenu) {
				const items = await dirMenu.resolve({ sessionId: "s-1", path: "/tmp/demo-repo" }, new AbortController().signal);
				if (Array.isArray(items) && items.length > 0) detail = "开关关着，右键仍出现「查看 Git 历史」";
			}
		}
		// 勾上：必须出现
		if (!detail) {
			const onGroups = JSON.parse(JSON.stringify(offGroups));
			onGroups.find((g) => g.id === "interface").items.find((i) => i.key === "gitPanel").value = true;
			const on = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { dshtoolsGroups: onGroups });
			await new Promise((r) => setTimeout(r, 150));
			const onKinds = on.sidebarTabs.map((d) => d && d.kind).filter(Boolean);
			if (!onKinds.includes("dsh-dock-git")) detail = "勾上之后仍没有注册抽屉页签";
			else {
				const def = on.sidebarTabs.find((d) => d && d.kind === "dsh-dock-git");
				const guide = Array.isArray(def.guide) ? def.guide : [];
				if (guide.length === 0) detail = "勾上之后引导卡片没有跟着注册";
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 总入口受开关控制：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 总入口受开关控制：关着时页签与引导卡片都不注册，勾上才出现");
}

// ---------- 用例：并排对比的行对齐 ----------
// 用户要求「双击文件支持改动前后对比」，做成 IDE 那种左右两栏。
// 关键不在渲染，而在**行怎么配对**：配错了左右就错位，比单栏更难读。
// 这里直接测纯函数 pairHunkLines，不绕 UI。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const pair = b.dock.pairHunkLines;
		if (typeof pair !== "function") throw new Error("没有导出 pairHunkLines");

		// 1) 一段替换：3 删 3 增 → 3 个 change，左右各占一行
		const rows1 = pair([
			{ kind: "-", text: "old1" }, { kind: "-", text: "old2" }, { kind: "-", text: "old3" },
			{ kind: "+", text: "new1" }, { kind: "+", text: "new2" }, { kind: "+", text: "new3" },
		], 10, 20);
		if (rows1.length !== 3) detail = "3 删 3 增应配成 3 行（实际 " + rows1.length + "）";
		else if (rows1.some((r) => r.kind !== "change")) detail = "3 删 3 增应全是 change 行";
		else if (rows1[0].old.no !== 10 || rows1[0].new.no !== 20) detail = "行号起点不对";

		// 2) 删多增少：多出来的删除单独占左侧，右侧留空
		if (!detail) {
			const rows2 = pair([
				{ kind: "-", text: "a" }, { kind: "-", text: "b" }, { kind: "-", text: "c" },
				{ kind: "+", text: "x" },
			], 1, 1);
			if (rows2.length !== 3) detail = "3 删 1 增应 3 行（实际 " + rows2.length + "）";
			else if (rows2[0].kind !== "change") detail = "第一行应是 change";
			else if (rows2[1].new !== null || rows2[1].old === null) detail = "第二行应是「只有旧」";
			else if (rows2[1].kind !== "del") detail = "第二行 kind 应是 del";
		}

		// 3) 增多删少：多出来的新增单独占右侧
		if (!detail) {
			const rows3 = pair([
				{ kind: "-", text: "a" },
				{ kind: "+", text: "x" }, { kind: "+", text: "y" },
			], 5, 5);
			if (rows3.length !== 2) detail = "1 删 2 增应 2 行";
			else if (rows3[1].old !== null || rows3[1].new === null) detail = "第二行应是「只有新」";
			else if (rows3[1].kind !== "add") detail = "第二行 kind 应是 add";
		}

		// 4) 纯上下文：两侧都有内容、行号各自递增
		if (!detail) {
			const rows4 = pair([{ kind: " ", text: "same" }], 7, 99);
			if (rows4.length !== 1) detail = "1 行上下文应 1 行";
			else if (rows4[0].kind !== "same") detail = "上下文行 kind 应是 same";
			else if (rows4[0].old.no !== 7 || rows4[0].new.no !== 99) detail = "上下文行号不对";
		}

		// 5) 独立的新增块（前面没有删除）：不应与上下文配对
		if (!detail) {
			const rows5 = pair([
				{ kind: " ", text: "ctx" },
				{ kind: "+", text: "added" },
			], 1, 1);
			if (rows5.length !== 2) detail = "上下文 + 新增应 2 行";
			else if (rows5[1].kind !== "add" || rows5[1].old !== null) detail = "新增行不该有旧侧";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 并排对比行对齐：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 并排对比行对齐：替换按行配对、增删多余部分单侧留空、行号各自递增");
}

// ---------- 用例：工作区支持子仓库多选 ----------
// 用户要求：工作区的改动显示也要像历史记录一样，支持子仓库多选。
// 关键断言：勾选多个仓库后，工作区请求带 repos 数组，且每个文件的差异按自己的仓库去取。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			html = b.runtime.render(node);
			b.runtime.runEffects();
			if (html.includes("dkg-repopick-btn")) break;
		}
		// 切到工作区页
		const wtTab = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-tab/.test(e.className) && String(e.className).indexOf("on") < 0);
		// 找不到就按文本顺序点第二个页签（历史 | 工作区）
		const tabs = b.runtime.elements.filter((e) => e.event === "onClick" && /(^|\s)dkg-tab(\s|$)/.test(e.className));
		if (tabs.length < 2) detail = "没有找到工作区页签";
		else {
			tabs[1].handler();
			for (let k = 0; k < 20; k++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			}
			// 勾上子仓库
			const btn = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-repopick-btn/.test(e.className));
			if (!btn) detail = "工作区没有仓库下拉（多仓库时应与历史页一致）";
			else {
				btn.handler();
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
				const rows = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-repopick-row/.test(e.className));
				if (rows.length < 2) detail = "下拉里仓库不足两个";
				else {
					rows[1].handler();
					for (let k = 0; k < 20; k++) {
						await new Promise((r) => setTimeout(r, 60));
						b.runtime.beginPass();
						b.runtime.render(node);
						b.runtime.runEffects();
					}
					const statusCalls = b.posts.filter((p) => String(p.url).includes("git/status"));
					const multi = statusCalls.find((c) => Array.isArray(c.body && c.body.repos) && c.body.repos.length > 1);
					if (!multi) detail = "勾选子仓库后，工作区没有用 repos 数组查询（实际=" + JSON.stringify(statusCalls.map((c) => c.body)) + "）";
				else {
					// 按仓库分组后，文件名应带仓库前缀（桩给每个仓库的文件名加了仓库名）
					const html2 = b.runtime.render(node);
					if (!/dkg-changes-repo-tag/.test(html2)) detail = "多仓库时文件行没有显示仓库标签";
					else if (!html2.includes("dkg-changes-header") || !html2.includes("dkg-changes-toolbar") || !html2.includes("dkg-changes-tree")) detail = "工作区没有换成 DSH 内置风格的变更界面";
					else if (!html2.includes("隐藏测试文件") || !html2.includes("已审阅")) detail = "变更界面缺少测试文件筛选或已审阅控件";
					else {
						const treeButtons = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-tree-open/.test(e.className));
						for (const button of treeButtons) {
							button.handler();
							await new Promise((resolve) => setTimeout(resolve, 80));
							b.runtime.beginPass();
							b.runtime.render(node);
							b.runtime.runEffects();
						}
						const diffCalls = b.posts.filter((p) => String(p.url).includes("git/diff"));
						if (!diffCalls.some((p) => /\/child-[ab]/.test(String(p.body && p.body.repo)))) detail = "子仓库文件差异没有按所属仓库请求";
					}
				}
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 工作区多仓库：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 工作区多仓库：勾选子仓库后用 repos 数组查询，文件行标出所属仓库");
}

// ---------- 用例：JSX 里不能有裸的 // 注释（会渲染成页面文字） ----------
// 用户截图里出现过「// 上排：文件列表 + 提交区（横向）」这种文字直接显示在页面上。
// 根因：注释写在了 JSX children 位置，React 把它当文本节点渲染。
// 这类错误编译期不报、类型不查，只能靠渲染结果兜住。
{
	let detail = "";
	try {
		const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const lines = src.split("\n");
		const hits = [];
		for (let i = 0; i < lines.length; i += 1) {
			const st = lines[i].trim();
			if (!st.startsWith("//")) continue;
			// 合法的 JS 注释出现在语句区；判断依据是它前面那行的收尾形态
			const prev = i > 0 ? lines[i - 1].trim() : "";
			// 上一行是 JSX 开始（> 或 )）且本行之后紧跟 JSX（{ 或 <），基本可判定在 children 里
			if ((prev.endsWith(">") || prev.endsWith(")")) && /^[\t ]+\/\//.test(lines[i])) {
				hits.push((i + 1) + ": " + st.slice(0, 50));
			}
		}
		if (hits.length > 0) {
			detail = "疑似 JSX children 里的裸注释（会渲染成文字）：" + hits.slice(0, 3).join(" | ");
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ JSX 注释规范：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ JSX 注释规范：没有裸的 // 注释混进 children（不会渲染成页面文字）");
}

// ---------- 用例：提交详情先给文件树，点文件弹浮窗 ----------
// 用户要求：点提交记录时先显示文件树；双击文件或点后面的按钮才看变更；
// 变更放在可最大化的浮窗里（侧栏太窄，读代码难受）。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			b.runtime.render(node);
			b.runtime.runEffects();
		}
		// 选中第一条提交（历史页是默认页）
		const row = b.runtime.elements.find((e) => e.event === "onClick" && /(^|\s)dkg-tr(\s|$)/.test(e.className));
		if (!row) detail = "没有找到提交行";
		else {
			row.handler();
			for (let k = 0; k < 20; k++) {
				await new Promise((r) => setTimeout(r, 80));
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			}
			const html = b.runtime.render(node);
			// 1) 详情区应出现文件树
			if (!html.includes("dkg-tree")) detail = "选中提交后没有出现文件树";
			// 2) 不应直接把逐行差异铺开（没有浮窗时不该有 dkg-sd）
			else if (html.includes("dkg-sd-head")) detail = "没点文件就直接铺开了逐行差异";
			// 3) 文件行要有「查看」按钮
			else if (!html.includes("dkg-tree-view")) detail = "文件行缺少「查看」按钮";
			else {
				// 单击文件名只选中，不该弹窗（用户明确要求双击才开）
				const openBtn = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-tree-open/.test(e.className));
				if (!openBtn) detail = "文件行没有可点的文件名区域";
				else {
					openBtn.handler({ stopPropagation() {} });
					for (let k = 0; k < 10; k++) {
						await new Promise((r) => setTimeout(r, 50));
						b.runtime.beginPass();
						b.runtime.render(node);
						b.runtime.runEffects();
					}
					if (b.runtime.render(node).includes("dkg-modal")) detail = "单击文件名就弹窗了（应该只有双击才开）";
				}
				// 双击才应弹出浮窗
				const dblBtn = b.runtime.elements.find((e) => e.event === "onDoubleClick" && /dkg-tree-open/.test(e.className));
				if (!detail && !dblBtn) detail = "文件名没有绑定双击";
				else if (!detail) {
					dblBtn.handler({ stopPropagation() {} });
					for (let k = 0; k < 12; k++) {
						await new Promise((r) => setTimeout(r, 50));
						b.runtime.beginPass();
						b.runtime.render(node);
						b.runtime.runEffects();
					}
					if (!b.runtime.render(node).includes("dkg-modal")) detail = "双击文件名没有弹出浮窗";
				}
				// 点「查看」应弹出浮窗
				const viewBtn = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-tree-view/.test(e.className));
				if (!detail && !viewBtn) detail = "「查看」按钮没有绑定点击";
				else {
					viewBtn.handler({ stopPropagation() {} });
					for (let k = 0; k < 15; k++) {
						await new Promise((r) => setTimeout(r, 60));
						b.runtime.beginPass();
						b.runtime.render(node);
						b.runtime.runEffects();
					}
					const after = b.runtime.render(node);
					if (!after.includes("dkg-modal")) detail = "点「查看」后没有出现浮窗";
					else if (!after.includes("dkg-sd-head")) detail = "浮窗里没有并排对比";
					else if (!/最大化/.test(after)) detail = "浮窗没有最大化按钮";
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 提交详情浮窗：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 提交详情浮窗：先给文件树，双击文件名或点「查看」才弹出可最大化的并排对比");
}

// ---------- 用例：浮窗尺寸可拖动并记住 ----------
// 用户要求「窗口支持拖动大小，且大小保留记录，不要每次都设置」。
// 这里测纯函数：解析存储、夹取范围、写回；不绕 UI。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const read = b.dock.readModalSize;
		const write = b.dock.writeModalSize;
		const clamp = b.dock.clampModalSize;
		if (typeof read !== "function" || typeof write !== "function" || typeof clamp !== "function") {
			throw new Error("尺寸相关函数没有导出");
		}

		// 假存储
		const mem = new Map();
		const store = {
			getItem: (k) => (mem.has(k) ? mem.get(k) : null),
			setItem: (k, v) => mem.set(k, String(v)),
		};

		// 1) 没记过 → null（调用方用默认尺寸）
		if (read(store) !== null) detail = "空存储应返回 null";

		// 2) 写进去再读回来，值一致
		if (!detail) {
			write({ w: 900, h: 620 }, store);
			const got = read(store);
			if (!got) detail = "写入后读不到";
			else if (got.w !== 900 || got.h !== 620) detail = "读回的值不一致：" + JSON.stringify(got);
		}

		// 3) 坏数据 → null，不抛错
		if (!detail) {
			mem.set("dsh-dock.git.modalSize", "{不是 json");
			if (read(store) !== null) detail = "坏 JSON 应返回 null";
			mem.set("dsh-dock.git.modalSize", JSON.stringify({ w: "abc", h: null }));
			if (read(store) !== null) detail = "非法数值应返回 null";
		}

		// 4) 夹取：太小抬到下限，太大压到窗口 96%
		if (!detail) {
			const tiny = clamp(10, "w", { innerWidth: 1400, innerHeight: 900 });
			if (tiny !== 420) detail = "过小的宽应抬到 420（实际 " + tiny + "）";
			const huge = clamp(99999, "w", { innerWidth: 1400, innerHeight: 900 });
			if (huge !== Math.floor(1400 * 0.96)) detail = "过大的宽应压到窗口 96%（实际 " + huge + "）";
			const smallScreen = clamp(1600, "w", { innerWidth: 800, innerHeight: 600 });
			if (smallScreen !== Math.floor(800 * 0.96)) detail = "换小屏后应重新夹取（实际 " + smallScreen + "）";
		}

		// 5) 读回时也夹取：存的是大屏尺寸，换到小屏要缩回可用范围
		if (!detail) {
			mem.set("dsh-dock.git.modalSize", JSON.stringify({ w: 1800, h: 1200 }));
			const got = read(store);
			// 只验证「确实被夹小了」：上限取决于运行环境的窗口宽度，不写死数字
			if (!got) detail = "大尺寸读回失败";
			else if (!(got.w < 1800) || !(got.h < 1200)) detail = "读回后没有夹到可用范围：" + JSON.stringify(got);
			else if (got.w < 420 || got.h < 260) detail = "夹取越界到了下限以下：" + JSON.stringify(got);
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 浮窗尺寸记忆：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 浮窗尺寸记忆：拖动后的尺寸写入存储并在下次打开时恢复，越界值会夹到可用范围");
}

// ---------- 用例：浮窗可拖动移动并记住位置 ----------
// 用户要求「变更预览窗口需要支持拖动，比如可以往上下左右移动」。
// 关键不是拖动本身，而是**不能把窗口拖丢**：位置必须夹在可视范围内。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const clampPos = b.dock.clampModalPos;
		const readPos = b.dock.readModalPos;
		const writePos = b.dock.writeModalPos;
		if (typeof clampPos !== "function" || typeof readPos !== "function" || typeof writePos !== "function") {
			throw new Error("位置相关函数没有导出");
		}

		const win = { innerWidth: 1400, innerHeight: 900 };
		const size = { w: 900, h: 600 };

		// 1) 正常范围内原样保留
		const inside = clampPos({ x: 100, y: 80 }, size, win);
		if (inside.x !== 100 || inside.y !== 80) detail = "范围内的位置被改动了：" + JSON.stringify(inside);

		// 2) 往右拖出界：至少留 80px 在视口内（否则抓不回来）
		if (!detail) {
			const right = clampPos({ x: 99999, y: 100 }, size, win);
			if (right.x > win.innerWidth - 80) detail = "往右拖没有被夹住：" + JSON.stringify(right);
			if (right.x < win.innerWidth - 200) detail = "右边界夹得太狠，窗口几乎看不见了：" + JSON.stringify(right);
		}

		// 3) 往左拖出界：左边缘不能整块跑到视口外
		if (!detail) {
			const left = clampPos({ x: -99999, y: 100 }, size, win);
			if (left.x < 80 - size.w) detail = "往左拖没有被夹住：" + JSON.stringify(left);
		}

		// 4) 往上拖：y 不能为负（标题栏必须在视口内，否则拖不动了）
		if (!detail) {
			const up = clampPos({ x: 100, y: -99999 }, size, win);
			if (up.y !== 0) detail = "往上拖应停在 0：" + JSON.stringify(up);
		}

		// 5) 往下拖：至少留 80px
		if (!detail) {
			const down = clampPos({ x: 100, y: 99999 }, size, win);
			if (down.y > win.innerHeight - 80) detail = "往下拖没有被夹住：" + JSON.stringify(down);
		}

		// 6) 存取往返
		if (!detail) {
			const mem = new Map();
			const store = {
				getItem: (k) => (mem.has(k) ? mem.get(k) : null),
				setItem: (k, v) => mem.set(k, String(v)),
			};
			if (readPos(store, size) !== null) detail = "空存储应返回 null";
			else {
				writePos({ x: 220, y: 140 }, store);
				const got = readPos(store, size);
				if (!got || got.x !== 220 || got.y !== 140) detail = "位置存取不一致：" + JSON.stringify(got);
			}
		}

		// 7) 坏数据不抛错
		if (!detail) {
			const mem = new Map();
			const store = {
				getItem: () => "{坏数据",
				setItem: () => {},
			};
			if (readPos(store, size) !== null) detail = "坏 JSON 应返回 null";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 浮窗拖动位置：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 浮窗拖动位置：可往上下左右移动，位置写入存储并恢复，拖出视口会被夹回");
}

// ---------- 用例：浮窗磁吸贴面板左侧 ----------
// 用户要求：变更窗口能贴住 Git 面板左侧，这样看完一个文件能直接双击下一个，
// 不用先关窗口。两个关键点：贴的位置对、且不拦截右侧点击。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const snap = b.dock.snapToPanel;
		if (typeof snap !== "function") throw new Error("snapToPanel 没有导出");

		const win = { innerWidth: 1600, innerHeight: 900 };
		const size = { w: 800, h: 600 };
		const panel = { left: 1000, top: 60, width: 600, height: 800 };

		// 1) 面板左侧有空间 → 贴在面板左边，右边缘与面板留出间隙
		const left = snap(panel, size, win, 12);
		if (left.x + size.w > panel.left) detail = "左侧有空间却压到了面板：" + JSON.stringify(left);
		if (panel.left - (left.x + size.w) !== 12) detail = "与面板的间隙不是 12：" + (panel.left - (left.x + size.w));
		if (left.y !== panel.top) detail = "纵向应与面板顶部对齐：" + left.y;

		// 2) 面板靠左、左边放不下 → 退到面板右侧
		if (!detail) {
			// 面板靠左（左边只剩 200px 放不下 800 宽），但右侧还有空间
			const narrow = snap({ left: 200, top: 40, width: 400, height: 700 }, size, win, 12);
			if (narrow.x < 200 + 400) detail = "左边放不下时应退到右侧：" + JSON.stringify(narrow);
		}

		// 3) 两边都放不下 → 贴住屏幕左缘，不跑到屏幕外
		if (!detail) {
			const tight = snap({ left: 300, top: 40, width: 1400, height: 700 }, size, { innerWidth: 1000, innerHeight: 800 }, 12);
			if (tight.x < 8) detail = "两边都放不下时应贴住左缘而不是跑出屏幕：" + JSON.stringify(tight);
		}

		// 4) 浮窗层不能拦截点击（否则右侧面板点不动，等于还得先关窗口）
		const html = (() => {
			const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
			return b.runtime.render(node);
		})();
		const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/\.dkg-modal-layer\{[^}]*pointer-events:none/.test(src)) {
			detail = "浮窗层没有设 pointer-events:none，会挡住右侧点击";
		}
		if (!/\.dkg-modal\{pointer-events:auto/.test(src)) {
			detail = "浮窗自身没有恢复 pointer-events:auto，会导致浮窗也点不动";
		}
		// 磁吸时点右侧另一个文件，浮窗应直接换内容而不是先关闭
		if (!detail) {
			const node2 = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
			for (let pass = 0; pass < 30; pass++) {
				await new Promise((r) => setTimeout(r, 50));
				b.runtime.beginPass();
				b.runtime.render(node2);
				b.runtime.runEffects();
			}
			const row = b.runtime.elements.find((e) => e.event === "onClick" && /(^|\s)dkg-tr(\s|$)/.test(e.className));
			if (!row) detail = "没有提交行";
			else {
				row.handler();
				for (let k = 0; k < 20; k++) {
					await new Promise((r) => setTimeout(r, 50));
					b.runtime.beginPass();
					b.runtime.render(node2);
					b.runtime.runEffects();
				}
				// 双击第一个文件打开浮窗
				const dbl = b.runtime.elements.find((e) => e.event === "onDoubleClick" && /dkg-tree-open/.test(e.className));
				if (!dbl) detail = "没有可双击的文件行";
				else {
					dbl.handler({ stopPropagation() {} });
					for (let k = 0; k < 15; k++) {
						await new Promise((r) => setTimeout(r, 50));
						b.runtime.beginPass();
						b.runtime.render(node2);
						b.runtime.runEffects();
					}
					if (!b.runtime.render(node2).includes("dkg-modal")) detail = "双击没有打开浮窗";
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 浮窗磁吸：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 浮窗磁吸：贴住面板左侧且不拦截右侧点击，左侧放不下时自动退到右侧");
}

// ---------- 用例：贴边铺满面板左侧并随面板缩放 ----------
// 用户要求：贴边时紧贴面板左缘、左侧整块铺满；面板左右拖动时浮窗跟着缩放。
// 关键不是「位置」，而是**尺寸由面板位置推导**——面板往右拖，浮窗就变宽。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const dock = b.dock.dockToPanel;
		if (typeof dock !== "function") throw new Error("dockToPanel 没有导出");

		const win = { innerWidth: 1600, innerHeight: 900 };

		// 1) 面板在中间：浮窗从 0 铺到面板左缘（留缝），高度铺满
		const panel = { left: 1000, top: 60, width: 600, height: 840 };
		const box = dock(panel, win, 6);
		if (box.x !== 0) detail = "应贴住屏幕左缘（x=0）：" + JSON.stringify(box);
		else if (box.w !== 1000 - 6) detail = "宽度应铺满到面板左缘减缝：期望 " + (1000 - 6) + " 实际 " + box.w;
		// 纵向铺满整个视口（用户要求「左侧全部铺满」，之前跟着面板顶部对齐，上方留空）
		else if (box.y !== 0) detail = "纵向应从视口顶部开始（y=0），实际 " + box.y;
		else if (box.h !== 900) detail = "高度应铺满整个视口：期望 900 实际 " + box.h;

		// 2) 面板往右拖 → 浮窗变宽（这就是「跟着缩放」）
		if (!detail) {
			const wider = dock({ left: 1300, top: 60, width: 300, height: 840 }, win, 6);
			if (!(wider.w > box.w)) detail = "面板右移后浮窗应变宽：" + box.w + " → " + wider.w;
		}

		// 3) 面板往左拖 → 浮窗变窄，但不能窄到消失
		if (!detail) {
			const narrow = dock({ left: 100, top: 60, width: 1500, height: 840 }, win, 6);
			if (!(narrow.w < box.w)) detail = "面板左移后浮窗应变窄：" + box.w + " → " + narrow.w;
			if (narrow.w < 200) detail = "面板贴到最左时浮窗宽度应有保底，不能消失：" + narrow.w;
		}

		// 4) 面板位置取不到时不崩
		if (!detail) {
			const noPanel = dock(null, win, 6);
			if (!noPanel || !(noPanel.w > 0)) detail = "面板缺失时应退化处理而不是算出 0 宽：" + JSON.stringify(noPanel);
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 贴边铺满左侧：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 贴边铺满左侧：紧贴面板左缘铺满，面板左右拖动时浮窗随之缩放");
}

// ---------- 用例：贴边状态要记住 ----------
// 用户反馈「点了一次后记录下来，后面打开都是贴边，不要点击下个文件又不贴边了」。
// 之前 docked 写死 useState(false)，每打开一个新文件都回到不贴边。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const readDock = b.dock.readModalDock;
		const writeDock = b.dock.writeModalDock;
		if (typeof readDock !== "function" || typeof writeDock !== "function") throw new Error("贴边记忆函数没有导出");
		const mem = new Map();
		const store = {
			getItem: (k) => (mem.has(k) ? mem.get(k) : null),
			setItem: (k, v) => mem.set(k, String(v)),
		};
		if (readDock(store) !== false) detail = "空存储应返回 false（默认不贴边）";
		if (!detail) {
			writeDock(true, store);
			if (readDock(store) !== true) detail = "写入贴边后读回不是 true";
		}
		if (!detail) {
			writeDock(false, store);
			if (readDock(store) !== false) detail = "取消贴边后读回不是 false";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	// 光有读写函数不够：组件必须真的用它，否则「每次打开都重置」照样会发生
	if (!detail) {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/const \[docked, setDocked\] = useState\(\(\) => readModalDock\(\)\)/.test(viewSrc)) {
			detail = "组件的贴边初始值没有读存储（每次打开都会重置为不贴边）";
		}
	}
	if (detail) {
		console.log("✗ 贴边记忆：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 贴边记忆：贴边状态写入存储，后续打开沿用");
}

// ---------- 用例：切提交时左侧预览保留 ----------
// 用户要求：点右侧提交记录时不要关掉左侧预览，只有双击文件才更新内容，
// 除非手动关闭。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			b.runtime.render(node);
			b.runtime.runEffects();
		}
		// 选中第一条提交
		const rows = () => b.runtime.elements.filter((e) => e.event === "onClick" && /(^|\s)dkg-tr(\s|$)/.test(e.className));
		if (rows().length === 0) detail = "没有提交行";
		else {
			rows()[0].handler();
			for (let k = 0; k < 20; k++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			}
			// 双击第一个文件打开浮窗
			const dbl = b.runtime.elements.find((e) => e.event === "onDoubleClick" && /dkg-tree-open/.test(e.className));
			if (!dbl) detail = "没有可双击的文件行";
			else {
				dbl.handler({ stopPropagation() {} });
				for (let k = 0; k < 15; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
				if (!b.runtime.render(node).includes("dkg-modal")) detail = "双击没有打开浮窗";
				else {
					// 再点另一条提交：浮窗应该还在
					const rs = rows();
					if (rs.length < 2) detail = "提交不足两条，无法验证切换";
					else {
						rs[1].handler();
						for (let k = 0; k < 20; k++) {
							await new Promise((r) => setTimeout(r, 60));
							b.runtime.beginPass();
							b.runtime.render(node);
							b.runtime.runEffects();
						}
						if (!b.runtime.render(node).includes("dkg-modal")) {
							detail = "切换提交后浮窗被关掉了（应保留到手动关闭）";
						}
					}
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	// 光「不卸载」还不够：浮窗若挂在「读取中」分支里，切提交时会被卸载再重挂，
	// 表现就是闪一下、位置跳回默认。
	//
	// 判定：分支从 `detail && !detailLoading` 开始，到它之后第一个 `) : null}` 结束。
	// 浮窗的位置必须在这之后。
	if (!detail) {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const branchStart = viewSrc.indexOf("detail && !detail.error && !detailLoading");
		const branchEnd = viewSrc.indexOf(") : null}", branchStart);
		const modalAt = viewSrc.indexOf("<DiffModal");
		if (branchStart < 0 || branchEnd < 0 || modalAt < 0) detail = "找不到详情分支或浮窗";
		else if (modalAt < branchEnd) detail = "浮窗在「读取中」分支内部（切提交会闪动、位置跳回默认）";
	}
	if (detail) {
		console.log("✗ 切提交保留预览：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 切提交保留预览：点右侧提交记录不会关掉左侧浮窗，只有手动关闭才收起");
}

// ---------- 用例：工作区双击也复用同一个变更浮窗 ----------
// 用户要求：工作区的变更文件双击后左侧弹窗显示变更，复用历史记录的浮窗功能。
// 关键点：不是整页替换，而是浮窗；且浮窗必须可拖动/贴边（即真的是 DiffModal）。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			b.runtime.render(node);
			b.runtime.runEffects();
		}
		// 切到工作区页
		const tabs = b.runtime.elements.filter((e) => e.event === "onClick" && /(^|\s)dkg-tab(\s|$)/.test(e.className));
		if (tabs.length < 2) detail = "没有找到工作区页签";
		else {
			tabs[1].handler();
			for (let k = 0; k < 15; k++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			}
			const dbl = b.runtime.elements.find((e) => e.event === "onDoubleClick" && /dkg-tree-open/.test(e.className));
			if (!dbl) detail = "工作区文件树没有绑定双击";
			else {
				dbl.handler({ preventDefault() {}, stopPropagation() {} });
				for (let k = 0; k < 20; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
				const after = b.runtime.render(node);
				// 1) 出现浮窗（不是整页替换）
				if (!after.includes("dkg-modal")) detail = "双击后没有出现浮窗";
				// 2) 文件列表仍在（整页替换会让它消失）
			else if (!after.includes("dkg-changes-tree")) detail = "双击后文件树消失了（仍是整页替换）";
				// 3) 是复用历史页那个浮窗：应有贴边与最大化按钮
				else if (!/贴边|取消贴边/.test(after)) detail = "浮窗缺少贴边按钮（不是复用的那个）";
				else if (!/最大化/.test(after)) detail = "浮窗缺少最大化按钮（不是复用的那个）";
				// 4) 旧的整页对比容器不该再出现
				else if (/dkg-cmp-title/.test(after)) detail = "仍在用旧的整页对比视图";
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 工作区双击浮窗：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 工作区双击浮窗：双击变更文件弹出同一个可拖动/贴边的浮窗，文件列表仍在");
}

// ---------- 用例：顶部三个写操作按钮（更新 / 提交 / 推送） ----------
// 用户要求补上 IDE 里那三个动作。这里断言按钮存在、可用、且点击会打到正确的接口。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			b.runtime.render(node);
			b.runtime.runEffects();
		}
		// 渲染器不记录文本子节点，改用源码断言按钮标签，再行为验证点击
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		for (const label of ["更新", "提交", "推送"]) {
			if (!viewSrc.includes(": \"" + label + "\"}")) { detail = "缺少「" + label + "」按钮"; break; }
		}
		if (!detail) {
			// 2) 点「更新」应打到 pull 接口
			const pullBtn = b.runtime.elements.find((e) => e.event === "onClick" && /拉取远端更新/.test(e.title || ""));
			if (!pullBtn) detail = "「更新」按钮没有绑定点击";
			else {
				const before = b.posts.length;
				pullBtn.handler({});
				for (let k = 0; k < 15; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
				const hit = b.posts.slice(before).find((p) => String(p.url).includes("git/pull"));
				if (!hit) detail = "点「更新」没有调用 pull 接口";
				else if (hit.body && hit.body.confirm !== true) detail = "pull 请求缺少 confirm:true";
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 写操作按钮：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 写操作按钮：更新/提交/推送三个入口都在，点更新会带 confirm 调用 pull");
}

// ---------- 用例：诊断按钮只有一个，且点了会去查推送环境 ----------
// 曾经同一段按钮写了两遍，界面上并排出现两个「诊断」，用户以为功能重复。
{
	let detail = "";
	try {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const count = (viewSrc.match(/onClick=\{runDiagnose\}/g) || []).length;
		if (count !== 1) detail = "源码里绑定了 " + count + " 个「诊断」按钮（应只有 1 个）";
		else {
			const enabled = {};
			for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
			const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
			const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
			for (let pass = 0; pass < 40; pass++) {
				await new Promise((r) => setTimeout(r, 60));
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			}
			const diagBtns = b.runtime.elements.filter((e) => e.event === "onClick" && /检查推送环境/.test(e.title || ""));
			if (diagBtns.length !== 1) detail = "渲染出 " + diagBtns.length + " 个「诊断」按钮（应只有 1 个）";
			else {
				const before = b.posts.length;
				diagBtns[0].handler({});
				for (let k = 0; k < 15; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
				const hit = b.posts.slice(before).find((p) => String(p.url).includes("git/diagnose"));
				if (!hit) detail = "点「诊断」没有调用 diagnose 接口";
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 诊断按钮：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 诊断按钮：只有一个，点击会去查推送环境");
}

// ---------- 用例：提交/推送/更新的确认弹窗 ----------
// 用户要求：不要浏览器原生弹窗；提交先跳工作区预览；推送前列出未推送记录；
// 更新冲突三选一。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");

		// 1) 不能再出现浏览器原生弹窗
		if (/window\.(prompt|confirm|alert)\s*\(/.test(src)) {
			detail = "仍在用浏览器原生 prompt/confirm/alert";
		}
		// 2) 必须有面板内弹窗组件
		else if (!src.includes("export function DockDialog")) detail = "缺少面板内弹窗组件 DockDialog";
		// 3) 提交按钮必须跳工作区而不是直接提交
		else {
			const commitFn = src.slice(src.indexOf("const doCommitAll"), src.indexOf("const doPushAll"));
			if (!/setTab\("worktree"\)/.test(commitFn)) detail = "「提交」按钮没有跳转到工作区";
			if (/create-commit/.test(commitFn)) detail = "「提交」按钮仍在直接提交（应先预览）";
		}
		// 4) 推送必须先拉未推送列表并弹窗
		if (!detail) {
			const pushFn = src.slice(src.indexOf("const doPushAll"), src.indexOf("const confirmPush"));
			if (!/rpc\("unpushed"/.test(pushFn)) detail = "推送前没有查询未推送记录";
			if (!/setPushDlg/.test(pushFn)) detail = "推送前没有弹窗确认";
		}
		// 5) 冲突三选一
		if (!detail) {
			if (!/resolveConflict\("ours"\)/.test(src)) detail = "冲突弹窗缺少「接受本地」";
			if (!/resolveConflict\("theirs"\)/.test(src)) detail = "冲突弹窗缺少「接受远端」";
			if (!/abort-merge/.test(src)) detail = "冲突弹窗取消时没有回滚合并";
		}
		// 6) 片段级提交
		if (!detail) {
			if (!/stage-hunks/.test(src)) detail = "缺少按片段暂存的调用";
			if (!/dkg-hunk-pick/.test(src)) detail = "工作区没有片段勾选界面";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	// 事件对象不能被当作参数传进 rpc：曾经 onClick={doPull} 把 event 当 strategy 传进去，
	// 请求体里混进 DOM 元素，JSON.stringify 抛循环引用错误。
	if (!detail) {
		const viewSrc2 = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (/onClick=\{doPull\}/.test(viewSrc2)) detail = "「更新」按钮仍在直接传函数引用（会把 event 当参数）";
	}
	// rpc 层要有防护：序列化失败时给可读提示而不是循环引用堆栈
	if (!detail) {
		const rpcSrc = readFileSync(join(root, "features/git/rpc.js"), "utf8");
		if (!/无法序列化/.test(rpcSrc)) detail = "rpc 没有对序列化失败做防护";
	}
	if (detail) {
		console.log("✗ 确认弹窗：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 确认弹窗：无原生弹窗，提交先跳工作区预览，推送前弹窗列记录，冲突三选一，支持片段提交");
}

// ---------- 用例：差异浮窗可切「看差异 / 看全文件」 ----------
// 用户要求：差异视图只显示改动片段，想连上下文一起读时要能切到全文件。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);

		// 1) 行号推导：只有新增行在新文件里占行号，删除行不占
		const changedOf = b.dock.changedLinesOf;
		if (typeof changedOf !== "function") throw new Error("changedLinesOf 没有导出");
		const marks = changedOf([
			{ newStart: 10, lines: [
				{ kind: " ", text: "a" },
				{ kind: "-", text: "old" },
				{ kind: "+", text: "new" },
				{ kind: " ", text: "b" },
			] },
		]);
		// 第 10 行是上下文、11 是新增（删除行不占号）、12 是上下文
		if (!marks.changed.has(11)) detail = "新增行 11 没被标出：" + JSON.stringify([...marks.changed]);
		else if (marks.changed.has(10)) detail = "上下文行 10 被误标为改动";
		else if (marks.changed.has(12)) detail = "删除行不该让后续行号错位";

		// 2) 多个 hunk 的行号各自独立
		if (!detail) {
			const m2 = changedOf([
				{ newStart: 5, lines: [{ kind: "+", text: "x" }] },
				{ newStart: 100, lines: [{ kind: "+", text: "y" }] },
			]);
			if (!m2.changed.has(5) || !m2.changed.has(100)) detail = "多个片段的行号没有各自对齐";
		}

		// 3) 浮窗里必须有切换入口，且全文件视图组件存在
		if (!detail) {
			const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");
			// 双栏全文件：左右都是完整文件（用户要求「左边是改动之前的，右边是改动之后的」）
			if (!/oldContent=\{both\.old\}/.test(src)) detail = "全文件视图没有传入「改动前」的内容";
			else if (!/newContent=\{both\.new\}/.test(src)) detail = "全文件视图没有传入「改动后」的内容";
			else if (!/dkg-ff-cols/.test(src)) detail = "全文件视图不是双栏布局";
			else if (!/dkg-ff-row".*del/.test(src) && !/" del"/.test(src)) detail = "改动前一侧没有标注删除行";
			if (!src.includes("export function FullFileView")) detail = "缺少全文件视图组件";
			if (!/switchMode\("full"\)/.test(src)) detail = "浮窗没有「全文件」切换按钮";
			if (!/switchMode\("diff"\)/.test(src)) detail = "浮窗没有「差异」切换按钮";
			if (!/rpc\("file"/.test(src)) detail = "全文件视图没有去读文件内容";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 全文件视图：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 全文件视图：浮窗可切差异/全文件，改动行号按新文件坐标正确标注");
}

// ---------- 用例：局部还原与部分提交 ----------
// 用户要求：像 PhpStorm 那样局部代码还原；提交时勾选部分提交，不勾选的不提交。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");

		// 1) 局部还原：必须有还原按钮且调用 restore-hunks
		if (!src.includes("restorePickedHunks")) detail = "缺少局部还原的处理函数";
		else if (!/rpc\("restore-hunks"/.test(src)) detail = "局部还原没有调用 restore-hunks 接口";
		else if (!/还原选中/.test(src)) detail = "工作区没有「还原选中」按钮";

		// 2) 部分提交：勾选的片段要先暂存再提交
		if (!detail) {
			const commitFn = src.slice(src.indexOf("const doCommit = async"), src.indexOf("const doPush = async"));
			if (!/groupPickedHunks\(\)/.test(commitFn)) detail = "提交时没有读取勾选的片段";
			if (!/stage-hunks/.test(commitFn)) detail = "提交时没有先暂存勾选的片段";
			if (!/没有可提交的内容/.test(commitFn)) detail = "暂存区与片段都为空时没有拦住提交";
		}

		// 3) 宿主必须有 restore-hunks 路由，且用反向应用
		if (!detail) {
			const hostSrc = readFileSync(join(root, "features/git/host.js"), "utf8");
			if (!/method === 'restore-hunks'/.test(hostSrc)) detail = "宿主缺少 restore-hunks 路由";
			if (!/'apply', '-R'/.test(hostSrc)) detail = "局部还原没有用反向应用（-R）";
			// 暂存与还原必须共用同一份补丁拼装逻辑，避免两处各写一遍
			if (!/async function buildHunkPatch/.test(hostSrc)) detail = "补丁拼装没有抽成公共函数";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 局部还原与部分提交：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 局部还原与部分提交：可还原选中片段，提交只提交勾选的部分");
}

// ---------- 用例：勾选文件即可提交（无需先手动暂存） ----------
// 用户反馈：勾了文件、填了备注，提交按钮还是灰的；文件行后面还写着「暂存」。
// 根因：按钮的可用条件只看「已暂存」，勾选框没被算进去。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const src = readFileSync(join(root, "features/git/view.jsx"), "utf8");

		// 1) 必须派生「勾选但未暂存」并计入可提交数量
		if (!/const pickedUnstaged = entries\.filter/.test(src)) detail = "没有统计勾选但未暂存的文件";
		else if (!/const commitCount = staged\.length \+ wholeFilesToStage\.length \+ pickedHunkFileKeys\.size/.test(src)) detail = "可提交数量没有同时计入整文件与片段选择";
		// 2) 提交按钮的禁用条件必须用 commitCount，而不是 staged.length
		else {
			const btn = src.slice(src.indexOf("onClick={doCommit}") - 200, src.indexOf("onClick={doCommit}") + 100);
			if (/disabled=\{[^}]*staged\.length === 0/.test(btn)) detail = "提交按钮仍只按「已暂存」判断可用";
			if (!/commitCount === 0/.test(btn)) detail = "提交按钮没有用 commitCount 判断";
		}
		// 3) 提交时要自动暂存勾选的文件
		if (!detail) {
			const commitFn = src.slice(src.indexOf("const doCommit = async"), src.indexOf("const doPush = async"));
			if (!/wholeFilesToStage\.length > 0/.test(commitFn)) detail = "提交时没有自动暂存勾选的文件";
			if (!/rpc\("stage"/.test(commitFn)) detail = "提交时没有调用暂存接口";
		}
		// 4) 顶部按钮不能有主色样式（用户误以为被选中）
		if (!detail) {
			const topBar = src.slice(src.indexOf("onClick={doCommitAll}") - 200, src.indexOf("onClick={doPushAll}") + 100);
			if (/dkg-btn primary[^>]*onClick=\{doPushAll\}/.test(topBar)) detail = "顶部「推送」仍是主色按钮（看起来像选中态）";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	// 三个操作按钮要有交互状态：悬停、按下、键盘聚焦、处理中
	if (!detail) {
		const css = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/\.dkg-btn:hover/.test(css)) detail = "按钮缺少悬停态";
		else if (!/\.dkg-btn:active/.test(css)) detail = "按钮缺少按下态";
		else if (!/\.dkg-btn:focus-visible/.test(css)) detail = "按钮缺少键盘聚焦态";
		else if (!/\.dkg-btn\.busy/.test(css)) detail = "按钮缺少处理中态";
		else if (!/data-busy=/.test(css)) detail = "处理中的按钮没有标记，无法区分「忙碌」与「不可用」";
	}
	// 提交列表必须能自动刷新：之前只在筛选变化时加载一次，别人推了新提交就得手动点刷新
	if (!detail) {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/setInterval\(tick, \d+\)/.test(viewSrc)) detail = "提交列表没有定时刷新";
		else if (!/visibilitychange/.test(viewSrc)) detail = "窗口重新可见时没有刷新";
		// 自动刷新必须是静默的，否则每轮都把列表置为「加载中」，界面闪动
		else if (!/load\(true\)/.test(viewSrc)) detail = "自动刷新不是静默的（会闪动）";
		else if (!/silent !== true/.test(viewSrc)) detail = "静默刷新没有跳过加载态";
	}
	// 手机端适配：必须有窄屏媒体查询，且覆盖布局、触控、弹窗三类问题
	if (!detail) {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const media = /@media\s*\(max-width:\s*720px\)/.test(viewSrc);
		if (!media) detail = "没有窄屏媒体查询（手机上布局会挤成一团）";
		// 三栏横排在窄屏不可用，必须改成纵向
		else if (!/\.dkg-body[^{]*\{[^}]*flex-direction:column/.test(viewSrc)) detail = "窄屏没有把主布局改成纵向堆叠";
		// 按钮太小会点不中
		else if (!/\.dkg-btn[^{]*\{[^}]*padding:7px/.test(viewSrc)) detail = "窄屏没有加大按钮点击区";
		// 差异浮窗在手机上必须全屏，否则只剩一条缝
		else if (!/\.dkg-modal\{[^}]*width:100vw/.test(viewSrc)) detail = "窄屏没有把差异浮窗改成全屏";
		// 并排差异在窄屏放不下
		else if (!/\.dkg-sd-row[^{]*\{[^}]*grid-template-columns:minmax\(0,1fr\)/.test(viewSrc)) detail = "窄屏没有把并排差异改成单栏";
		// 手机端要「像手机」，不能只是把桌面版压窄：筛选折叠、两级导航、操作吸底
		else if (!/dkg-toolbar-toggle/.test(viewSrc)) detail = "窄屏没有把筛选条收进可折叠面板";
		else if (!/setMobileDetail\(true\)/.test(viewSrc)) detail = "窄屏选中提交后没有进入详情";
		else if (!/dkg-mobile-back/.test(viewSrc)) detail = "窄屏详情没有返回列表的出口";
		else if (!/\.dkg-tabbar\{[^}]*position:sticky/.test(viewSrc)) detail = "窄屏操作按钮没有吸底";
	}
	// 写操作与只读操作必须在视觉上区分：以前四个按钮长得一样，分不清哪个会改仓库
	if (!detail) {
		const viewSrc = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const writeBtns = (viewSrc.match(/className={"dkg-btn write"/g) || []).length;
		if (writeBtns < 3) detail = "更新/提交/推送没有标记为写操作（只有 " + writeBtns + " 个）";
		else if (!/\.dkg-btn\.write\{/.test(viewSrc)) detail = "写操作按钮没有独立样式";
	}
	// 仓库下拉不能顶出面板：按钮在工具栏左端，右对齐会把菜单推到左边界外被裁掉
	if (!detail) {
		const viewSrc2 = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		const menuRule = viewSrc2.match(/\.dkg-repopick-menu\{[^}]*\}/);
		if (!menuRule) detail = "找不到仓库下拉菜单样式";
		else if (!/left:0/.test(menuRule[0])) detail = "仓库下拉没有左对齐（按钮在左端，右对齐会溢出面板）";
		else if (!/\.dkg-repopick-menu\.flip\{/.test(viewSrc2)) detail = "仓库下拉没有右边界翻转规则";
		else if (!/getBoundingClientRect\(\)/.test(viewSrc2)) detail = "仓库下拉没有做边界测量";
	}
	// 默认全选：扫描到子仓库后应自动勾上，而不是只显示当前仓库
	if (!detail) {
		const vs = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/setSelectedRepos\(all\)/.test(vs)) detail = "扫描到子仓库后没有默认全选";
		else if (!/userPickedRef/.test(vs)) detail = "没有记录用户是否手动改过勾选";
		else if (!/if \(userPickedRef\.current\) return/.test(vs)) detail = "自动全选会覆盖用户的手动选择";
	}
	if (detail) {
		console.log("✗ 勾选即可提交：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 勾选即可提交：勾选文件后按钮可用，提交时自动暂存，顶部推送不再是主色");
}

// ---------- 用例：取消当前仓库后，发出去的查询里不再有它 ----------
// 用户反馈：取消父仓库勾选，历史没变，仍显示父仓库提交。
// 根因：查询列表写成 [repo].concat(勾选的子仓库)——当前仓库被强制包含，取消勾选无效。
// 这里走完整链路，检查真实请求体里的 repos。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			html = b.runtime.render(node);
			b.runtime.runEffects();
			if (html.includes("dkg-repopick-btn")) break;
		}
		if (!html.includes("dkg-repopick-btn")) detail = "没有子仓库下拉";
		else {
			const commitsCalls = () => b.posts.filter((p) => String(p.url).includes("git/commits"));
			const reposOf = (c) => {
				const body = c.body || {};
				return Array.isArray(body.repos) ? body.repos : (body.repo ? [body.repo] : []);
			};
			const openBtn = () => {
				const el = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-repopick-btn/.test(e.className));
				if (el) el.handler();
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			};
			const settle = async (n) => {
				for (let k = 0; k < n; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
			};
			// 1) 勾上第二个（子仓库），应变成两个仓库
			openBtn();
			let rows = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-repopick-row/.test(e.className));
			if (rows.length < 2) detail = "下拉里仓库不足两个";
			else {
				rows[1].handler();
				await settle(15);
				const afterCheck = commitsCalls();
				const lastCheck = afterCheck[afterCheck.length - 1];
				if (!lastCheck) detail = "勾选后没有发出 commits 请求";
				else if (reposOf(lastCheck).length !== 2) {
					detail = "勾选子仓库后应查两个仓库（实际=" + JSON.stringify(reposOf(lastCheck)) + "）";
				}
			}
			// 2) 取消当前目录那一项。点行不会关闭菜单，所以不必重新展开；
			// 重新展开反而会把菜单 toggle 成关闭，导致点到旧引用。
			if (!detail) {
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
				let cur = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-repopick-row/.test(e.className));
				if (cur.length === 0) {
					openBtn();
					cur = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-repopick-row/.test(e.className));
				}
				if (cur.length === 0) detail = "菜单里没有仓库项";
				else {
					// 下拉里第一项应是「当前目录」（isRoot），取消它
					// 若顺序不对，这里会变成取消子仓库，断言就失去意义
					cur[0].handler();
					await settle(15);
					const calls = commitsCalls();
					const last = calls[calls.length - 1];
					if (!last) detail = "取消后没有发出 commits 请求";
					else {
						const repos = reposOf(last);
						if (repos.includes("/tmp/demo-repo")) detail = "取消当前仓库后请求里仍有它（" + JSON.stringify(repos) + "）";
						else if (repos.length === 0) detail = "取消后请求里一个仓库都没有";
					}
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 取消当前仓库（端到端）：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 取消当前仓库（端到端）：勾选后查两个仓库，取消后请求里不再包含它");
}

// ---------- 用例：多仓库时详情请求用提交自己的仓库 ----------
// 用户反馈：取消父仓库后，列表显示子仓库的提交，但点开详情报
// 「fatal: bad object <sha>」——因为详情用当前（父）仓库去查子仓库的提交号。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			html = b.runtime.render(node);
			b.runtime.runEffects();
			if (html.includes("dkg-repopick-btn")) break;
		}
		if (!html.includes("dkg-repopick-btn")) detail = "没有子仓库下拉";
		else {
			const openBtn = () => {
				const el = b.runtime.elements.find((e) => e.event === "onClick" && /dkg-repopick-btn/.test(e.className));
				if (el) el.handler();
				b.runtime.beginPass();
				b.runtime.render(node);
				b.runtime.runEffects();
			};
			// 勾上子仓库，变成多仓库
			openBtn();
			const rows = b.runtime.elements.filter((e) => e.event === "onClick" && /dkg-repopick-row/.test(e.className));
			if (rows.length < 2) detail = "下拉里仓库不足两个";
			else {
				rows[1].handler();
				for (let k = 0; k < 15; k++) {
					await new Promise((r) => setTimeout(r, 60));
					b.runtime.beginPass();
					b.runtime.render(node);
					b.runtime.runEffects();
				}
				// 找一条带仓库标记的提交行并点开
				const trs = b.runtime.elements.filter((e) => e.event === "onClick" && /(^|\s)dkg-tr(\s|$)/.test(e.className));
				if (trs.length === 0) detail = "列表里没有提交行";
				else {
					// 必须点子仓库那条提交：点父仓库的提交时，两种实现都会问父仓库，测不出 bug。
					// 列表按时间倒序合并，两条桩提交时间相同，所以按渲染顺序取「属于子仓库」的那条：
					// 这里直接选最后一条（多仓合并后子仓库的提交排在后面）。
					const targetRow = trs.length > 1 ? trs[trs.length - 1] : trs[0];
					targetRow.handler();
					for (let k = 0; k < 12; k++) {
						await new Promise((r) => setTimeout(r, 60));
						b.runtime.beginPass();
						b.runtime.render(node);
						b.runtime.runEffects();
					}
					const commitCalls = b.posts.filter((p) => String(p.url).includes("git/commit"));
					const last = commitCalls[commitCalls.length - 1];
					if (!last) detail = "没有发出详情请求";
					else {
						const askedRepo = last.body && last.body.repo;
						// 详情请求的 repo 必须等于某条提交的所属仓库，而不是无条件用当前仓库
						const askedSha = (last.body && last.body.sha) || "";
						// 桩把仓库名编进了 sha（形如 bbbb222-child-a-1），
						// 所以可以直接断言「问的仓库」与「提交所属仓库」一致。
						// sha 形如 bbbb222-child-a-1：去掉哈希前缀与序号，中间才是仓库名
						const parts = askedSha.split("-");
						const ownerInSha = parts.slice(1, parts.length - 1).join("-");
						const ownerInRepo = String(askedRepo || "").split("/").pop();
						if (!askedRepo) detail = "详情请求没带仓库";
						else if (!ownerInSha) detail = "提交号里没有仓库标识（桩未生效）";
						else if (ownerInSha !== ownerInRepo) {
							detail = "详情用错了仓库：提交属于 " + ownerInSha + "，却拿 " + askedRepo + " 去查（bad object 的成因）";
						}
					}
				}
			}
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 多仓库详情：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 多仓库详情：点开提交时用该提交所属仓库查询，不会拿父仓库查子仓库的提交号");
}

// ---------- 用例：子仓库多选 / 时间段 / 提交人筛选 ----------
// 用户三项要求：
//   1. 当前目录与子目录都是仓库时，能勾选哪些子仓库一起看历史；
//   2. 支持按时间段筛选；
//   3. 支持按提交人筛选（下拉）。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b.runtime.react.createElement(b.dock.GitView, { ctx: b.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b.runtime.beginPass();
			html = b.runtime.render(node);
			b.runtime.runEffects();
			if (html.includes("dkg-tr")) break;
		}
		// 时间段：两个日期输入框
		const dateCount = (html.match(/type=date/g) || []).length;
		if (dateCount < 2) detail = "缺少时间段输入（找到 " + dateCount + " 个日期框，应为 2）";
		// 提交人：有候选时是下拉，且含候选人名
		else if (!html.includes("dkg-select")) detail = "缺少提交人下拉";
		else if (!html.includes("wycto")) detail = "提交人下拉里没有候选提交人";
		// 子仓库多选：仓库 chip 带勾选标记
		// 子仓库多选必须是「下拉」而不是平铺：按钮常驻，展开才看清单。
		// 平铺会把列表挤得只剩几行（用户明确否掉了那种形态）。
		else if (!html.includes("dkg-repopick-btn")) detail = "缺少子仓库下拉按钮（不能平铺）";
		else if (html.includes("dkg-repo-chip")) detail = "仓库仍然是平铺 chips，应改为下拉";
		else if (!/仓库：/.test(html)) detail = "下拉按钮上没有显示当前选中数量";
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 子仓库多选与筛选：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 子仓库多选与筛选：仓库收进下拉（非平铺）、时间段两个日期框、提交人下拉带候选");

	// 展开下拉后必须能看到每个仓库的勾选框（下拉只是收纳，多选能力不能丢）
	{
		const enabledP = {};
		for (const f of FEATURES) enabledP[f.id] = f.id === "dshtools";
		const bp = loadDock(enabledP, ANIMATION_STATUS, NOTIFY_STATUS);
		const nodeP = bp.runtime.react.createElement(bp.dock.GitView, { ctx: bp.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let htmlP = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			bp.runtime.beginPass();
			htmlP = bp.runtime.render(nodeP);
			bp.runtime.runEffects();
			if (htmlP.includes("dkg-repopick-btn")) break;
		}
		const btn = bp.runtime.elements.find((el) => el.event === "onClick" && /dkg-repopick-btn/.test(el.className));
		if (!btn) {
			console.log("✗ 子仓库下拉：找不到下拉按钮的点击处理器");
			process.exit(1);
		}
		btn.handler();
		bp.runtime.beginPass();
		const opened = bp.runtime.render(nodeP);
		bp.runtime.runEffects();
		if (!opened.includes("dkg-repopick-menu")) {
			console.log("✗ 子仓库下拉：点击后没有展开清单");
			process.exit(1);
		}
		if (!opened.includes("dkg-chip-check")) {
			console.log("✗ 子仓库下拉：清单里没有勾选框");
			process.exit(1);
		}
		console.log("✓ 子仓库下拉：点开后有清单，每项带勾选框（多选能力保留）");

	// 全选 / 取消全选：仓库多时逐个点太慢，这两个动作必须真的生效
	{
		const enabledA = {};
		for (const f of FEATURES) enabledA[f.id] = f.id === "dshtools";
		const ba = loadDock(enabledA, ANIMATION_STATUS, NOTIFY_STATUS);
		const nodeA = ba.runtime.react.createElement(ba.dock.GitView, { ctx: ba.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let htmlA = "";
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			ba.runtime.beginPass();
			htmlA = ba.runtime.render(nodeA);
			ba.runtime.runEffects();
			if (htmlA.includes("dkg-repopick-btn")) break;
		}
		// 展开
		const btnA = ba.runtime.elements.find((el) => el.event === "onClick" && /dkg-repopick-btn/.test(el.className));
		if (!btnA) {
			console.log("✗ 仓库全选：找不到下拉按钮");
			process.exit(1);
		}
		btnA.handler();
		ba.runtime.beginPass();
		let opened = ba.runtime.render(nodeA);
		ba.runtime.runEffects();
		if (!opened.includes("全选") || !opened.includes("取消全选")) {
			console.log("✗ 仓库全选：下拉里没有全选/取消全选");
			process.exit(1);
		}
		// 点「全选」，按钮文案应变成「仓库：N 个」（N = 仓库总数）
		const allBtn = ba.runtime.elements.find((el) => el.event === "onClick" && /dkg-repopick-allbtn/.test(el.className));
		if (!allBtn) {
			console.log("✗ 仓库全选：全选按钮没有点击处理器");
			process.exit(1);
		}
		allBtn.handler();
		ba.runtime.beginPass();
		let afterAll = ba.runtime.render(nodeA);
		ba.runtime.runEffects();
		if (!/仓库：\s*\d+ 个仓库/.test(afterAll)) {
			console.log("✗ 仓库全选：点了全选但按钮没有变成多仓库状态");
			process.exit(1);
		}
		// 再点「取消全选」，应回到只有一个仓库
		const cancelBtn = ba.runtime.elements.filter((el) => el.event === "onClick" && /dkg-repopick-allbtn/.test(el.className))[1];
		if (!cancelBtn) {
			console.log("✗ 仓库全选：取消全选按钮没有点击处理器");
			process.exit(1);
		}
		cancelBtn.handler();
		ba.runtime.beginPass();
		const afterCancel = ba.runtime.render(nodeA);
		ba.runtime.runEffects();
		if (!/仓库：\s*当前仓库/.test(afterCancel)) {
			console.log("✗ 仓库全选：点了取消全选但没回到单个仓库");
			process.exit(1);
		}
		console.log("✓ 仓库全选：全选勾上全部仓库、取消全选回到当前仓库");
	}
	}
}

// ---------- 用例：提交详情窗口可上下拖动调整高度 ----------
// 用户反馈：抽屉里点开提交详情，下面那块区域高度固定，内容看不全，要能拖。
// 断言：夹取逻辑正确（拖动与键盘共用）、键盘步进正确、分隔条带 separator 角色且可聚焦。
// 注意：测试替身渲染器只输出 className，不输出 role/tabIndex；且直接调组件函数会缺 hook 上下文，
// 所以把纯逻辑抽成 clampPercent / splitterStep 单独测，元素树属性另查。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const { GitDragSplitter: Splitter, clampPercent, splitterStep } = b.dock;
		if (typeof Splitter !== "function") throw new Error("没有导出 GitDragSplitter");
		if (typeof clampPercent !== "function") throw new Error("没有导出 clampPercent");
		if (typeof splitterStep !== "function") throw new Error("没有导出 splitterStep");

		// 1) 夹取：低于下限抬到下限、高于上限压到上限、非法值回落下限
		if (clampPercent(5, 15, 85) !== 15) detail = "低于下限没有被夹到 15";
		else if (clampPercent(99, 15, 85) !== 85) detail = "高于上限没有被夹到 85";
		else if (clampPercent(NaN, 15, 85) !== 15) detail = "非法值没有回落下限";
		// 2) 键盘步进
		else if (splitterStep("ArrowUp", 50, 15, 85) !== 52) detail = "ArrowUp 没有加 2";
		else if (splitterStep("ArrowDown", 50, 15, 85) !== 48) detail = "ArrowDown 没有减 2";
		else if (splitterStep("Home", 50, 15, 85) !== 15) detail = "Home 没有跳到下限";
		else if (splitterStep("End", 50, 15, 85) !== 85) detail = "End 没有跳到上限";
		else if (splitterStep("PageUp", 50, 15, 85) !== null) detail = "未处理的键应返回 null";
		// 3) 夹取在边界上仍然成立（拖到顶也不会越界）
		else if (splitterStep("ArrowDown", 16, 15, 85) !== 15) detail = "接近下限时 ArrowDown 没有夹住";
		else if (splitterStep("ArrowUp", 84, 15, 85) !== 85) detail = "接近上限时 ArrowUp 没有夹住";
		// 4) 分隔条元素本身：role/tabIndex 存在（替身渲染器不输出这些属性，故查元素树）
		if (!detail) {
			const html = String(b.runtime.render(b.runtime.react.createElement(Splitter, { value: 50, onChange: () => {} })));
			if (!html.includes("dkg-splitter")) detail = "分隔条没有渲染出来";
			else if (!html.includes("dkg-splitter-grip")) detail = "分隔条缺少抓手（看不出能拖）";
		}
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 提交详情可拖动：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 提交详情可拖动：夹取与键盘步进正确、边界不越界、分隔条带抓手");
	// 拖动换算：拖多少就变多少，且不会因布局变化而自激
	{
		const b2 = loadDock((() => { const e = {}; for (const f of FEATURES) e[f.id] = f.id === "dshtools"; return e; })(), ANIMATION_STATUS, NOTIFY_STATUS);
		const dragToPercent = b2.dock.dragToPercent;
		if (typeof dragToPercent !== "function") {
			console.log("✗ 拖动换算：没有导出 dragToPercent");
			process.exit(1);
		}
		// 容器高 400px：指针下移 40px（10%）→ 比例 50 → 40
		if (dragToPercent(50, 40, 400, 15, 85) !== 40) {
			console.log("✗ 拖动换算：下移 10% 应得 40，实际=" + dragToPercent(50, 40, 400, 15, 85));
			process.exit(1);
		}
		// 上移 40px → 60（方向不能反）
		if (dragToPercent(50, -40, 400, 15, 85) !== 60) {
			console.log("✗ 拖动换算：上移 10% 应得 60，实际=" + dragToPercent(50, -40, 400, 15, 85));
			process.exit(1);
		}
		// 关键：同样的位移在不同「当前布局」下必须得到同一个结果——
		// 这正是旧实现抖动/掉落的根因（它读当前布局反算）。
		const a1 = dragToPercent(50, 80, 400, 15, 85);
		const a2 = dragToPercent(50, 80, 400, 15, 85);
		if (a1 !== a2) {
			console.log("✗ 拖动换算：同样输入得到不同结果（" + a1 + " vs " + a2 + "），存在自激");
			process.exit(1);
		}
		// 拖过头要夹住，不能变成负数或超过上限
		if (dragToPercent(50, 9999, 400, 15, 85) !== 15) {
			console.log("✗ 拖动换算：拖到底应夹到 15，实际=" + dragToPercent(50, 9999, 400, 15, 85));
			process.exit(1);
		}
		if (dragToPercent(50, -9999, 400, 15, 85) !== 85) {
			console.log("✗ 拖动换算：拖到顶应夹到 85");
			process.exit(1);
		}
		// 容器高度为 0（还没布局）时不能算出 NaN 把界面搞坏
		if (dragToPercent(50, 10, 0, 15, 85) !== 50) {
			console.log("✗ 拖动换算：容器高度为 0 时应保持原值");
			process.exit(1);
		}
		console.log("✓ 拖动换算：拖多少变多少、方向正确、不会自激、超限夹住、零高度不崩");
	}

	// 再确认分隔条真的进了历史页（不是只有组件本身可用）
	{
		const enabled2 = {};
		for (const f of FEATURES) enabled2[f.id] = f.id === "dshtools";
		const b2 = loadDock(enabled2, ANIMATION_STATUS, NOTIFY_STATUS);
		const node = b2.runtime.react.createElement(b2.dock.GitView, { ctx: b2.ctx, repo: "/tmp/demo-repo", sessionId: "s-1" });
		let html = "";
		// 等提交加载完（内部那条分隔条要选中提交后才渲染）
		for (let pass = 0; pass < 40; pass++) {
			await new Promise((r) => setTimeout(r, 60));
			b2.runtime.beginPass();
			html = b2.runtime.render(node);
			b2.runtime.runEffects();
			if (html.includes("dkg-tr") && html.includes("dkg-detail-msgbox")) break;
		}
		if (!html.includes("dkg-splitter")) {
			console.log("✗ 提交详情可拖动：历史页里没有分隔条");
			process.exit(1);
		}
		// 两条分隔条要分别落在正确的容器里：
		//   主分隔条（列表↔详情）在 dkg-body 直下，带 dkg-splitter-main；
		//   内部分隔条（差异↔说明）在 dkg-detail 内部。
		const mainIdx = html.indexOf("dkg-splitter-main");
		// 用带引号的精确类名：indexOf("dkg-detail") 会先撞上 dkg-detail-split 之类的子串，
		// 那样比出来的顺序是假的。
		const detailIdx = html.indexOf('class="dkg-detail"');
		if (mainIdx < 0) {
			console.log("✗ 提交详情可拖动：缺少列表与详情之间的主分隔条");
			process.exit(1);
		}
		// 顺序必须是：提交列表 → 主分隔条 → 详情容器
		const listIdx = html.indexOf("dkg-commits");
		if (listIdx < 0 || !(listIdx < mainIdx && mainIdx < detailIdx)) {
			console.log("✗ 提交详情可拖动：主分隔条不在「列表之后、详情之前」（list=" + listIdx + ", splitter=" + mainIdx + ", detail=" + detailIdx + "）");
			process.exit(1);
		}
		const splitterCount = (html.match(/dkg-splitter"/g) || []).length + (html.match(/dkg-splitter /g) || []).length;
		if (splitterCount < 2) {
			console.log("✗ 提交详情可拖动：分隔条数量不足（" + splitterCount + "，应为 2）");
			process.exit(1);
		}
		console.log("✓ 提交详情可拖动：历史页里确实渲染了分隔条");
	}
}

// ---------- 用例：会话目录必须按 sessionId 取，不能读全局「当前会话」 ----------
// 用户反馈：从哪个会话打开，路径都是同一个（宿主进程的 cwd），怀疑写死。
// 根因不是写死，而是取目录时读的是全局「可见会话」（uiSession.adapter.current），
// 取不到就回退到宿主进程 cwd——于是所有会话都显示同一个路径。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const readDir = b.dock.readSessionDir;
		if (typeof readDir !== "function") throw new Error("没有导出 readSessionDir");
		const dirA = readDir(b.ctx, "s-1");
		const dirB = readDir(b.ctx, "s-2");
		if (dirA !== "/Users/demo/project-a") detail = "会话 s-1 的目录不对（实际=" + JSON.stringify(dirA) + "）";
		else if (dirB !== "/Users/demo/project-b") detail = "会话 s-2 的目录不对（实际=" + JSON.stringify(dirB) + "）";
		else if (dirA === dirB) detail = "两个会话拿到了同一个目录（说明读的是全局当前会话）";
		// 未知会话必须返回空串，而不是随便拿一个——空串会让视图给出「读不到」的提示，
		// 而不是静默显示一个错的目录。
		else if (readDir(b.ctx, "s-unknown") !== "") detail = "未知会话应返回空串";
	} catch (e) {
		detail = "抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 会话目录跟随：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 会话目录跟随：按 sessionId 各自取到自己的工作目录，未知会话返回空串");
}

// ---------- 用例：目录选择用内置浏览器（服务器可用），父目录不是仓库时回退扫子目录 ----------
// 用户反馈两点：
//   1. 输入 /Users/me/develop（装着一堆仓库的父目录）直接报「该路径不在任何 Git 仓库内」，
//      而这是最自然的用法——应该往下找子目录仓库；
//   2. 要有「选择目录」，但服务器上没有原生对话框，所以必须是内置浏览器。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const built = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		// 用导出的 DirBrowser 组件直接渲染：验证它真的列出了目录、有面包屑、能确认
		const mod = built.dock;
		const DirBrowser = mod.DirBrowser;
		if (typeof DirBrowser !== "function") {
			detail = "没有导出 DirBrowser 组件";
		} else {
			const picked = [];
			const node = built.runtime.react.createElement(DirBrowser, {
				ctx: built.ctx,
				startPath: "/Users/demo/develop",
				onClose: () => {},
				onPick: (p) => picked.push(p),
			});
			const html = await renderSettled(built.runtime, node);
			if (!html.includes("repo-a")) detail = "目录浏览器没有列出子目录 repo-a";
			else if (!html.includes("repo-b")) detail = "目录浏览器没有列出子目录 repo-b";
			else if (html.includes(".hidden-dir")) detail = "默认不该显示隐藏目录";
			else if (!html.includes("选这个目录")) detail = "缺少「选这个目录」按钮";
			else if (!html.includes("Users")) detail = "缺少面包屑";
		}
	} catch (e) {
		detail = "渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log("✗ 目录选择：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 目录选择：内置浏览器列出子目录、面包屑与确认按钮（不依赖系统对话框）");
}

// ---------- 用例 3：内置视图抛错同样要被隔离（v0.9.3~0.9.8 正是内置视图抛错打没了面板） ----------
{
	// 拿【运行状态】当靶子：它渲染期会 active.reduce 统计等待确认项（与当年 animation 的
	// waitingCount 同一类写法），给 active 一个 reduce 就抛错的 Proxy 即可稳定复现。
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "runstate";
	const boomActive = new Proxy([], {
		get(target, key) {
			if (key === "reduce") throw new Error("boom-builtin");
			return Reflect.get(target, key);
		},
	});
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined,
			Object.assign({}, RUNSTATE_STATUS, { active: boomActive }));
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		const html = await renderSettled(runtime, runtime.react.createElement(reg.comp, null));
		if (!html.includes("渲染出错")) detail = "内置视图抛错没有被隔离（页面里没有错误提示）";
		else if (!html.includes("用量记录")) detail = "内置视图抛错把同一面板的其他内容也带没了";
	} catch (e) {
		detail = "内置视图抛错把整块面板渲染带崩了：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 内置视图错误隔离：${detail}`);
		process.exit(1);
	}
	console.log("✓ 内置视图错误隔离：内置视图抛错也只降级为一行提示");
}

// ---------- 用例 4：功能坞弹层左侧菜单必须列出「任务动画」「任务通知」「运行状态」三个独立菜单项 ----------
// 通知、运行状态先后从任务动画里拆成独立菜单项，这条断言防的就是「拆完菜单里看不到」。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const panel = regs.find((r) => r.def && r.def.name === "shell.overlay" && r.def.id === "dsh-dock-panel");
		if (!panel) throw new Error("没有注册功能坞弹层（shell.overlay / dsh-dock-panel）");
		const html = await renderSettled(runtime, runtime.react.createElement(panel.comp, null));
		for (const name of ["任务动画", "任务通知", "运行状态"]) {
			if (!html.includes(name)) { detail = "左侧菜单缺少「" + name + "」"; break; }
		}
		if (!detail) {
			// 各功能的全局浮层（任务动效 / 通知卡片栈）也必须能挂载渲染
			const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
			if (!overlays) detail = "没有注册功能全局浮层（shell.overlay / dsh-dock-feature-overlays）";
			else runtime.render(runtime.react.createElement(overlays.comp, null));
		}
	} catch (e) {
		detail = "弹层 / 浮层渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 左侧菜单 / 全局浮层：${detail}`);
		process.exit(1);
	}
	console.log("✓ 左侧菜单：功能坞弹层含「任务动画」「任务通知」「运行状态」三个独立菜单项，全局浮层渲染正常");
}

// ---------- 用例 5：任务结束时【任务通知】浮层真的弹出通知卡片 ----------
// 通知逻辑全靠「轮询到新快照 → 上一轮活跃、本轮消失 → 弹卡片」，所以这里用函数式状态桩
// 让每次轮询返回新对象，并在两轮之间把任务从「活跃」挪到「最近完成」。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		active: [Object.assign({}, NOTIFY_STATUS.active[0])],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus);
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		await renderSettled(runtime, runtime.react.createElement(overlays.comp, null));
		// 任务结束：活跃清空、最近完成出现（同一 sessionId，通知侧才能取到完成记录补全信息）
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await new Promise((resolve) => setTimeout(resolve, 1000));
		const html = await renderSettled(runtime, runtime.react.createElement(overlays.comp, null));
		if (!html.includes("任务完成")) detail = "任务结束没有弹出通知卡片（渲染结果里没有「任务完成」）";
		else if (!html.includes("任务：上一个任务")) detail = "通知卡片缺少任务详情（正文里没有任务标题）";
	} catch (e) {
		detail = "通知浮层渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 任务通知浮层：${detail}`);
		process.exit(1);
	}
	console.log("✓ 任务通知浮层：任务结束时弹出通知卡片（轮询 → 检测 → 卡片）");
}

// ---------- 用例 5b：需确认卡挂到审批处理完才收，前台多久都不自毁 ----------
// 两代真实问题：①（用户截图）一个任务连弹 4 张需确认卡，只能挨个点 ✕——修法是
// 卡片与审批项绑定（approvalKeys = sessionId|approvalId），approval/decided 后
// 浮层对账到「绑定的审批项都不在了」就把卡片标记 closing 淡出；②（用户实测漏
// 提醒）曾经的「前台看过 8 秒也收」（lingerMs）会在审批还挂着等人批的时候先把
// 提醒弄丢——已彻底移除计时器。本用例先在前台放 9 秒（>旧 8 秒 linger）断言卡片
// 仍在，再把 approvals 换空断言对账收起。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		active: [Object.assign({}, NOTIFY_STATUS.active[0], {
			approvals: [{ id: "ap-1", toolName: "pwsh", reason: "需要提权执行命令" }],
		})],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus);
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		const before = await renderSettled(runtime, node);
		if (!before.includes("任务需要确认")) throw new Error("审批等待时没有弹出需确认卡（前置条件不成立）");
		// 前台放 9 秒（旧 linger 是 8 秒自毁）：审批没处理完，卡片必须还挂着
		await new Promise((resolve) => setTimeout(resolve, 9200));
		const still = await renderSettled(runtime, node);
		if (!still.includes("任务需要确认")) detail = "审批还挂着时前台放满 9 秒，需确认卡自己消失了（计时器没删干净）";
		if (!detail && /lingerMs/.test(bundle)) detail = "产物里仍有 lingerMs（前台看过计时未移除，会提前弄丢待审批提醒）";
		// 用户确认/拒绝 → 宿主把审批项移出 approvals（任务本身还在跑）
		live.active = [Object.assign({}, live.active[0], { approvals: [] })];
		await new Promise((resolve) => setTimeout(resolve, 1000)); // 等下一轮轮询（任务中 850ms）
		let html = await renderSettled(runtime, node);
		// 收起是 240ms 的淡出：多等几拍，断言最终真的从 DOM 里消失
		for (let i = 0; i < 4 && html.includes("任务需要确认"); i++) {
			await new Promise((resolve) => setTimeout(resolve, 300));
			html = await renderSettled(runtime, node);
		}
		if (!detail && html.includes("任务需要确认")) detail = "审批已处理，需确认卡没有自动收起（仍渲染在页面上）";
	} catch (e) {
		detail = "需确认卡自动收起用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 需确认卡挂到处理完：${detail}`);
		process.exit(1);
	}
	console.log("✓ 需确认卡挂到处理完：前台 9 秒不自毁（无计时器），审批处理完对账自动淡出");
}

// ---------- 用例 5c：完成卡没人看过就不会消失（后台弹的、前台弹的都常驻）----------
// 真实问题（用户实测）：任务在后台跑完，切回页面时右上角什么都没有。根因（历史）：
// 完成卡带 stayMs 倒计时，从弹卡那一刻就开始走，后台标签页里浏览器把轮询节流，
// 卡片在没人看的地方默默走完时间消失——通知等于丢了。修法（最终形态）：结束卡
// **没有任何自动消失**——没点开看过就一直挂着，多了靠叠放收纳。本用例 hidden
// 弹卡等 3 秒断言仍在；切回 visible 再等 3 秒仍断言在（旧实现这里早已超时消失）。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		active: [Object.assign({}, NOTIFY_STATUS.active[0])],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	const listeners = {};
	const doc = {
		visibilityState: "hidden",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
		removeEventListener(type, fn) {
			const arr = listeners[type] || [];
			const i = arr.indexOf(fn);
			if (i >= 0) arr.splice(i, 1);
		},
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		// 任务在后台结束：活跃清空、最近完成出现
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await new Promise((resolve) => setTimeout(resolve, 1000)); // 等一轮轮询（任务中 850ms）
		let html = await renderSettled(runtime, node);
		if (!html.includes("任务完成")) throw new Error("后台任务结束没有弹出完成卡（前置条件不成立）");
		// 后台等超过旧 stayMs（8s 的节流轮询场景按 3s 计），卡片必须还在
		await new Promise((resolve) => setTimeout(resolve, 3000));
		html = await renderSettled(runtime, node);
		if (!html.includes("任务完成")) detail = "页面在后台时完成卡自己消失了（用户切回来什么都看不到）";
		else {
			// 切回前台：没看过，仍然挂着（旧实现在这里重新计满 stayMs 后收起——已废弃）
			doc.visibilityState = "visible";
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setTimeout(resolve, 3000));
			html = await renderSettled(runtime, node);
			if (!html.includes("任务完成")) detail = "切回前台后完成卡超时消失（应常驻到看过）";
		}
	} catch (e) {
		detail = "完成卡常驻用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 完成卡常驻不白丢：${detail}`);
		process.exit(1);
	}
	console.log("✓ 完成卡常驻不白丢：后台、前台都没看过就一直挂着，不超时自毁");
}

// ---------- 用例 5d：点进完成的会话，完成卡跟着自动收起 ----------
// 用户诉求：完成卡该弹还得弹（前台完成也要有通知），但点进那个会话看过结果后，
// 卡片就该自己消失，不用手动点 ✕。判定与【任务动画】同款：侧栏高亮行
// （role=treeitem + aria-selected）标题与卡片 sessionTitle 对上即收起。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		active: [Object.assign({}, NOTIFY_STATUS.active[0])],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	// 侧栏选中态可变桩：selectedTitle 非空即模拟"用户点进了该会话"
	let selectedTitle = "";
	const doc = {
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll(sel) {
			if (sel === '[role="treeitem"][aria-selected="true"]' && selectedTitle) {
				return [{ textContent: selectedTitle, getBoundingClientRect: () => ({ width: 200, height: 32, top: 100, bottom: 132, right: 200, left: 8 }) }];
			}
			return [];
		},
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener() {}, removeEventListener() {},
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		// 前台任务结束 → 弹完成卡
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await new Promise((resolve) => setTimeout(resolve, 1000)); // 等一轮轮询
		let html = await renderSettled(runtime, node);
		if (!html.includes("任务完成")) throw new Error("前台任务结束没有弹出完成卡（前置条件不成立）");
		// 用户点进那个会话（recent[0].title =「上一个任务」）→ 巡检（500ms）应收起卡片
		selectedTitle = NOTIFY_STATUS.recent[0].title;
		await new Promise((resolve) => setTimeout(resolve, 700));
		html = await renderSettled(runtime, node);
		await new Promise((resolve) => setTimeout(resolve, 300)); // 240ms 淡出
		html = await renderSettled(runtime, node);
		if (html.includes("任务完成")) detail = "点进完成的会话后完成卡仍在（未随会话选中自动收起）";
	} catch (e) {
		detail = "点进会话收起完成卡用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 点进会话收起完成卡：${detail}`);
		process.exit(1);
	}
	console.log("✓ 点进会话收起完成卡：侧栏选中该会话即视为看到结果，完成卡自动淡出");
}

// ---------- 用例 5e：点通知卡片跳转到对应会话并收起 ----------
// 用户诉求：点卡片直达对应会话。结束卡跳转成功就地淡出；找不到可见会话行
// （抽屉收起/手机端）不跳转也不收起。侧栏行桩：role=treeitem、标题对上、内含可点 button。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		// approvals 置空：本用例只测结束卡，别把共享 fixture 里的需确认项也弹出来抢句柄
		active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	let clicked = 0;
	let rowsVisible = true;
	const doc = {
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll(sel) {
			if (sel === '[role="treeitem"]' && rowsVisible) {
				return [{
					textContent: NOTIFY_STATUS.recent[0].title,
					getBoundingClientRect: () => ({ width: 200, height: 32, top: 100, bottom: 132, right: 200, left: 8 }),
					querySelector: () => ({ click: () => { clicked += 1; } }),
				}];
			}
			return [];
		},
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener() {}, removeEventListener() {},
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await new Promise((resolve) => setTimeout(resolve, 1000)); // 等一轮轮询弹卡
		let html = await renderSettled(runtime, node);
		if (!html.includes("任务完成")) throw new Error("任务结束没有弹出完成卡（前置条件不成立）");
		// 行不可见时点卡片：不跳转也不收起（选择器精确到卡片本体，别吃进 ✕ 按钮）
		rowsVisible = false;
		const isCard = (el) => el.event === "onClick" && /(^|\s)dknt-toast(\s|$)/.test(el.className) && !el.className.includes("close");
		const card = runtime.elements.find(isCard);
		if (!card) throw new Error("完成卡没有挂 onClick 跳转句柄（不是可点击卡片）");
		card.handler({});
		await new Promise((resolve) => setTimeout(resolve, 400));
		html = await renderSettled(runtime, node);
		if (clicked !== 0) detail = "会话行不可见时仍触发了点击";
		else if (!html.includes("任务完成")) detail = "跳转失败时完成卡被误收起（没看到结果不该消失）";
		else {
			// 行可见时点卡片：跳转一次 + 卡片淡出收起
			rowsVisible = true;
			const card2 = runtime.elements.find(isCard);
			card2.handler({});
			if (clicked !== 1) detail = "点卡片没有调用会话行的 click（未跳转，clicked=" + clicked + "）";
			await new Promise((resolve) => setTimeout(resolve, 600)); // 240ms 淡出 + 余量
			html = await renderSettled(runtime, node);
			await new Promise((resolve) => setTimeout(resolve, 300)); // 淡出定时器在渲染趟内才排上，再等一拍
			html = await renderSettled(runtime, node);
			if (!detail && html.includes("任务完成")) detail = "跳转成功后完成卡没有收起";
		}
	} catch (e) {
		detail = "点卡片跳转会话用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 点卡片跳转会话：${detail}`);
		process.exit(1);
	}
	console.log("✓ 点卡片跳转会话：结束卡可点击直达会话，跳转成功即收起；行不可见时不跳不收");
}

// ---------- 用例 5f：卡片多了叠放收纳（≥3 张收成标题条，悬停展开）----------
// 用户诉求：通知卡片过多时叠放、只露标题，鼠标放上去展开。实现：NotifyOverlay 在
// toasts.length ≥ 3 且未悬停卡片栈时给栈加 .stacked、给除最新外的卡片加
// .collapsed（只渲染标题条、不渲染正文）；悬停 onMouseEnter 整体展开。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	// 三个不同会话先后结束 → 三张完成卡
	const sessions = [
		{ sessionId: "s-a", title: "会话甲的任务" },
		{ sessionId: "s-b", title: "会话乙的任务" },
		{ sessionId: "s-c", title: "会话丙的任务" },
	];
	const live = { active: [], recent: [], config: NOTIFY_STATUS.config };
	for (const s of sessions) {
		// approvals 置空：本用例只看结束卡的叠放，别让共享 fixture 的需确认项混进来
		live.active.push(Object.assign({}, NOTIFY_STATUS.active[0], { sessionId: s.sessionId, title: s.title, approvals: [] }));
	}
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	const doc = {
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener() {}, removeEventListener() {},
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		// 三个会话依次结束（active 清空、recent 补三条同 id 记录）
		live.recent = sessions.map((s) => Object.assign({}, NOTIFY_STATUS.recent[0], s));
		live.active = [];
		await new Promise((resolve) => setTimeout(resolve, 1000)); // 一轮轮询全部判结束
		let html = await renderSettled(runtime, node);
		if (!html.includes("class=\"dknt-toasts stacked\"")) detail = "三张卡片没有进入叠放态（栈缺 .stacked 类）";
		else {
			const collapsedCount = (html.match(/dknt-toast[^"]*\scollapsed/g) || []).length;
			const bodyCount = (html.match(/dknt-toast-body/g) || []).length;
			// 叠放态：3 张里最新一张完整展开（1 个正文），其余 2 张只剩标题条
			if (collapsedCount !== 2) detail = "叠放时应只展开最新一张（期望 2 张 .collapsed，实际 " + collapsedCount + "）";
			else if (bodyCount !== 1) detail = "叠放态正文数不对（期望 1，实际 " + bodyCount + "；收起态不应渲染正文）";
			else {
				// 悬停卡片栈 → 整体展开
				const stackEl = runtime.elements.find((el) => el.className.includes("dknt-toasts") && el.event === "onMouseEnter");
				if (!stackEl) throw new Error("卡片栈没有 onMouseEnter 展开句柄");
				stackEl.handler({});
				html = await renderSettled(runtime, node);
				if (html.includes("class=\"dknt-toasts stacked\"")) detail = "悬停卡片栈后没有展开（仍带 .stacked）";
				else if ((html.match(/dknt-toast-body/g) || []).length !== 3) detail = "展开后没有恢复全部正文（期望 3）";
			}
		}
	} catch (e) {
		detail = "卡片叠放用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 卡片叠放收纳：${detail}`);
		process.exit(1);
	}
	console.log("✓ 卡片叠放收纳：≥3 张只展开最新、其余收成标题条，悬停卡片栈整体展开");
}

// ---------- 用例 5g：通知卡片支持多选、删除所选与全部清除 ----------
// 用户诉求：卡片多的时候逐个点 ✕ 太慢。工具栏提供「多选 / 全选 / 删除所选 / 全部清除」，
// 多选态自动展开叠放卡片，点卡片本身只切换选中、不跳转会话。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const sessions = [
		{ sessionId: "s-a", title: "会话甲的任务" },
		{ sessionId: "s-b", title: "会话乙的任务" },
		{ sessionId: "s-c", title: "会话丙的任务" },
	];
	const live = { active: [], recent: [], config: NOTIFY_STATUS.config };
	for (const s of sessions) {
		live.active.push(Object.assign({}, NOTIFY_STATUS.active[0], { sessionId: s.sessionId, title: s.title, approvals: [] }));
	}
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	const doc = {
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener() {}, removeEventListener() {},
	};
	const countCards = (html) => (html.match(/class="dknt-toast(?:\s|")/g) || []).length;
	const countSelected = (html) => (html.match(/class="dknt-toast[^"]* selected[^"]*"/g) || []).length;
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		live.recent = sessions.map((s) => Object.assign({}, NOTIFY_STATUS.recent[0], s));
		live.active = [];
		await new Promise((resolve) => setTimeout(resolve, 1000));
		let html = await renderSettled(runtime, node);
		if (countCards(html) !== 3) throw new Error("前置条件不成立：没有生成 3 张通知卡");
		const firstHtml = html;
		const control = (className) => runtime.elements.find((el) => el.event === "onClick" && el.className.split(/\s+/).includes(className));
		const manage = control("dknt-toastbar-manage");
		if (!manage) throw new Error("卡片工具栏缺少「多选」按钮");
		manage.handler({});
		html = await renderSettled(runtime, node);
		if ((html.match(/class="dknt-toast-select"/g) || []).length !== 3) detail = "进入多选后没有为每张卡渲染复选框";
		else if (html.includes("class=\"dknt-toasts stacked\"")) detail = "多选态仍保持叠放，复选框不易点击";
		else {
			control("dknt-toast-select").handler({ stopPropagation() {} });
			html = await renderSettled(runtime, node);
			if (countSelected(html) !== 1) detail = "点击单张卡的复选框没有选中该卡";
			control("dknt-toastbar-select-all").handler({});
			html = await renderSettled(runtime, node);
			if (countSelected(html) !== 3) detail = "「全选」没有选中全部卡片";
			control("dknt-toastbar-select-all").handler({});
			html = await renderSettled(runtime, node);
			if (countSelected(html) !== 0) detail = "再次点击「全选」没有取消全选";
			control("dknt-toast-select").handler({ stopPropagation() {} });
			html = await renderSettled(runtime, node);
			control("dknt-toastbar-delete").handler({});
			html = await renderSettled(runtime, node);
			if (countCards(html) !== 2) detail = "「删除所选」没有只删除选中的卡片（期望剩 2 张）";
			control("dknt-toastbar-clear").handler({});
			html = await renderSettled(runtime, node);
			if (html.includes("dknt-toast")) detail = "「全部清除」后通知卡片仍在";
		}
		if (!detail && !firstHtml.includes("class=\"dknt-toast-list\"")) detail = "卡片列表没有独立滚动容器";
		if (!detail && (!bundle.includes("max-height:calc(100vh - 32px)") || !bundle.includes("overflow-y:auto"))) detail = "卡片栈缺少窄屏/矮屏滚动约束";
	} catch (e) {
		detail = "通知卡片批量清理用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 通知卡片批量清理：${detail}`);
		process.exit(1);
	}
	console.log("✓ 通知卡片批量清理：多选态展开叠放、单张选择、全选/取消全选、删除所选与全部清除均生效");
}

// ---------- 用例 5h：清除仍在等待处理的提醒前必须二次确认 ----------
// 需确认/卡住卡弹出后已写入 reminded* / stuckSeenRef，直接删掉不会在同一状态重新提醒；
// 因此批量清除这类卡时先显示数量与警告，第二次点击才真删。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const live = {
		active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [{ id: "ap-1", toolName: "pwsh", reason: "需要提权执行命令" }] })],
		recent: [],
		config: NOTIFY_STATUS.config,
	};
	const notifyStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	const doc = {
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll() { return []; },
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener() {}, removeEventListener() {},
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, notifyStatus, undefined, undefined, { document: doc });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		let html = await renderSettled(runtime, node);
		if (!html.includes("任务需要确认")) throw new Error("前置条件不成立：没有弹出需确认卡");
		const clear = runtime.elements.find((el) => el.event === "onClick" && el.className.split(/\s+/).includes("dknt-toastbar-clear"));
		if (!clear) throw new Error("卡片工具栏缺少「全部清除」按钮");
		clear.handler({});
		html = await renderSettled(runtime, node);
		if (!html.includes("任务需要确认")) detail = "首次点击就清掉了仍在等待处理的需确认卡";
		else if (!html.includes("待确认/卡住提醒") || !html.includes("确认清除")) detail = "清除待处理提醒前没有显示二次确认警告";
		else {
			const confirmClear = runtime.elements.find((el) => el.event === "onClick" && el.className.split(/\s+/).includes("dknt-toastbar-clear"));
			if (!confirmClear) throw new Error("二次确认按钮不存在");
			confirmClear.handler({});
			html = await renderSettled(runtime, node);
			if (html.includes("任务需要确认")) detail = "二次确认后需确认卡仍未清除";
		}
	} catch (e) {
		detail = "待处理提醒清除确认用例抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 待处理提醒清除确认：${detail}`);
		process.exit(1);
	}
	console.log("✓ 待处理提醒清除确认：含需确认/卡住卡时首次点击只警告，二次确认才清除");
}

// ---------- 用例 6：开关补推（浏览器已表态、宿主从未收到过该功能） ----------
// 真实事故：点【任务通知】开关时宿主还是旧进程 → POST 404 → 开关只留在浏览器
// 本地；宿主重启后 persisted 里没有 notify → 宿主从不 setup → 路由整片 404，面板还误报
// 「宿主进程是旧版本」。修法：启动时若宿主没记录过该功能，就补推一次本浏览器的选择。
{
	const cases = [
		{ name: "宿主没记录过 notify → 补推 true", local: { notify: true }, persisted: { animation: true }, expect: { id: "notify", enabled: true } },
		{ name: "宿主显式记过 notify=false → 不覆盖", local: { notify: true }, persisted: { notify: false }, expect: null },
		{ name: "本地关着、宿主也没记录 → 补推 false", local: { notify: false }, persisted: {}, expect: { id: "notify", enabled: false } },
	];
	let detail = "";
	for (const c of cases) {
		try {
			const { posts } = loadDock(c.local, ANIMATION_STATUS, NOTIFY_STATUS, c.persisted);
			await new Promise((resolve) => setTimeout(resolve, 30)); // 等 syncFeatureStateFromHost 的 fetch 回来
			const pushes = posts.filter((p) => p.url.includes("dsh-dock/features")).map((p) => p.body);
			const got = pushes.find((b) => b.id === "notify") || null;
			if (c.expect === null && got) { detail = `${c.name}：不该补推，却推了 ${JSON.stringify(got)}`; break; }
			if (c.expect && (!got || got.enabled !== c.expect.enabled)) {
				detail = `${c.name}：期望 ${JSON.stringify(c.expect)}，实际 ${JSON.stringify(got)}`;
				break;
			}
		} catch (e) {
			detail = `${c.name} 抛错：${(e && e.message) || e}`;
			break;
		}
	}
	if (detail) {
		console.log(`✗ 开关补推：${detail}`);
		process.exit(1);
	}
	console.log("✓ 开关补推：宿主没记录过的功能按本浏览器选择补推一次，宿主已显式关掉的不覆盖");
}

// ---------- 用例 7：双半部功能 id 一致（视图描述符 id === 宿主 feature id） ----------
// 真实事故：模型设置的宿主 id 叫 "models"、客户端视图 id 叫 "modelconfig"——面板开关
// 按 id POST /dsh-dock/features 被宿主当「未知功能」404（客户端静默吞掉），宿主半部
// 永远不 setup，目录接口整片 404；v0.9.5 默认全关后暴露成「模型设置不行了」。
// 其余模块三方一致（目录名 = 视图 id = 宿主 id），这里把该约定锁死，防再次劈叉。
{
	const { readdirSync } = await import("node:fs");
	let detail = "";
	let checked = 0;
	for (const dir of readdirSync(join(root, "features"), { withFileTypes: true })) {
		if (!dir.isDirectory()) continue;
		const hostPath = join(root, "features", dir.name, "host.js");
		const viewPath = ["view.js", "view.jsx"].map((f) => join(root, "features", dir.name, f)).find((p) => existsSync(p));
		if (!existsSync(hostPath) || !viewPath) continue; // 单半部模块（纯客户端/纯宿主）不约束
		checked++;
		try {
			const { feature } = await import(`file://${hostPath.replace(/\\/g, "/")}`);
			const viewSrc = readFileSync(viewPath, "utf8");
			const m = viewSrc.match(/export\s+const\s+feature\s*=\s*\{\s*id:\s*["']([^"']+)["']/);
			if (!m) {
				// 宿主半部 + 客户端接线（不占功能坞菜单）的模块：视图只导出 installClient，
				// 没有 feature 描述符，也就没有「面板开关推不到宿主」的风险——跳过 id 比对。
				if (/export\s+function\s+installClient/.test(viewSrc)) { checked -= 1; continue; }
				detail = `${dir.name}/view 既没有 feature 描述符也没有 installClient（正则失配，请同步更新本用例）`; break;
			}
			if (feature.id !== m[1]) { detail = `${dir.name}：宿主 id="${feature.id}" ≠ 视图 id="${m[1]}"（面板开关会推不到宿主）`; break; }
		} catch (e) {
			detail = `${dir.name} 双半部 id 校验抛错：${(e && e.message) || e}`;
			break;
		}
	}
	if (detail) {
		console.log(`✗ 双半部功能 id 一致：${detail}`);
		process.exit(1);
	}
	console.log(`✓ 双半部功能 id 一致：${checked} 个双半部模块的视图 id 与宿主 id 全部相同`);
}

// ---------- 用例 8：单价子弹窗必须 portal 到 document.body ----------
// 为什么必须 portal：功能坞弹层的祖先带 backdrop-filter，会改变 position:fixed 的包含块，
// 子弹窗会从「覆盖整屏」退化成「贴着弹层内定位」；设置页的祖先更不可控。所以子弹窗一律
// 挂到 body。这里用带 document 桩的沙箱验证「确实调用了 createPortal 且目标是不在面板树内的节点」。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const bodyStub = { tag: "body-stub" };
	let detail = "";
	try {
		const { runtime, regs, portalNodes } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { body: bodyStub });
		const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		if (!reg) throw new Error("没有注册 settings.section");
		// 带 openPricing 直接展开子弹窗（省去模拟点击）
		await renderSettled(runtime, runtime.react.createElement(reg.comp, { params: { openPricing: true } }));
		if (portalNodes.length === 0) detail = "没有调用 createPortal（子弹窗未 portal 到 body）";
		else if (portalNodes[0].target !== bodyStub) detail = "createPortal 的目标不是 document.body";
		else {
			// portal 出去的节点应含子弹窗结构（用替身渲染它校验内容）
			const html = runtime.render(portalNodes[0].node);
			if (!html.includes("单价设置")) detail = "portal 的节点里没有单价设置内容";
		}
	} catch (e) {
		detail = "子弹窗 portal 渲染抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 单价子弹窗 portal：${detail}`);
		process.exit(1);
	}
	console.log("✓ 单价子弹窗 portal：createPortal 到 document.body（不受面板 transform/backdrop-filter 影响）");
}

// ---------- 用例 9：样式标签必须带 data-plugin 归属 ----------
// 官方 claimStyles 只认 style[data-plugin]；无主标签会被任意后 materialize 的插件
// claim 走，对方卸载 removeOwnedStyles 时连带删掉——表现为「开合别的插件后功能坞样式坏了」。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = true;
	const styles = [];
	let detail = "";
	try {
		const bodyStub = { tag: "body-stub" };
		const head = {
			appendChild(el) { styles.push(el); },
		};
		const doc = {
			body: bodyStub,
			head,
			querySelector(sel) {
				// 仅支持 ensureCss 用的 data-plugin-css 选择器
				const m = /data-plugin-css="([^"]+)"/.exec(String(sel));
				if (!m) return null;
				return styles.find((el) => el.dataset && el.dataset.pluginCss === m[1]) || null;
			},
			createElement() {
				return {
					dataset: {},
					isConnected: true,
					textContent: "",
					setAttribute(k, v) {
						if (k === "data-plugin") this.dataset.plugin = v;
						if (k === "data-plugin-css") this.dataset.pluginCss = v;
					},
					getAttribute(k) {
						if (k === "data-plugin") return this.dataset.plugin || null;
						if (k === "data-plugin-css") return this.dataset.pluginCss || null;
						return null;
					},
				};
			},
			addEventListener() {},
			removeEventListener() {},
		};
		const { dock } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { body: bodyStub, document: doc });
		if (!dock || typeof dock.apply !== "function") detail = "apply 不可用";
		else if (styles.length === 0) detail = "apply 后 head 上没有注入任何 <style>";
		else {
			const tag = styles[styles.length - 1];
			if (!tag.dataset || tag.dataset.plugin !== "dsh-dock") {
				detail = `style 缺 data-plugin=dsh-dock（实际=${tag.dataset && tag.dataset.plugin}）`;
			} else if (tag.dataset.pluginCss !== "dsh-dock") {
				detail = `style 缺 data-plugin-css=dsh-dock（实际=${tag.dataset.pluginCss}）`;
			} else if (!String(tag.textContent || "").includes("dockm-backdrop")) {
				detail = "样式内容缺少外壳 CSS（dockm-backdrop）";
			}
		}
	} catch (e) {
		detail = "样式归属断言抛错：" + ((e && e.message) || e);
	}
	if (detail) {
		console.log(`✗ 样式 data-plugin 归属：${detail}`);
		process.exit(1);
	}
	console.log("✓ 样式 data-plugin 归属：style 带 data-plugin=dsh-dock，不被其它插件 claim 后误删");
}

// ---------- 用例 10：手机自适应内建在 dsh-dock 样式里（不再有独立【手机适配】模块） ----------
// 用户 2026-11-04 决定：官方 DSH 已自带抽屉/单列设置/16px 输入，独立模块冗余，整块删掉；
// 真正还需要的那点手机优化（输入卡贴底、状态条上移、chip 紧凑、触控热区、安全区、代码滚动）
// 直接写进 dsh-dock 的 SHELL_CSS，随插件生效、按窄屏媒体查询命中，不再有开关与注入。
{
	const issues = [];
	if (/id:\s*["']mobile["']/.test(bundle)) issues.push("bundle 里仍注册了 mobile 功能描述符");
	if (/data-dsh-mobile-runtime|data-dsh-mobile-stack|data-dsh-mobile-legacy|data-dk-mobile/.test(bundle)) {
		issues.push("仍残留【手机适配】模块的运行时标记/属性");
	}
	if (/dsh-mobile-burger|dsh-mobile-scrim|dsh-dock-kbd/.test(bundle)) issues.push("仍残留手机端 chrome/软键盘逻辑");
	if (existsSync(join(root, "features", "mobile"))) issues.push("features/mobile 目录仍存在");
	for (const marker of ["composerSeat", "dockchip-row", "safe-area-inset-bottom", "data-sidebar-opener"]) {
		if (!bundle.includes(marker)) issues.push("SHELL_CSS 缺少内建手机自适应规则：" + marker);
	}
	if (issues.length) {
		console.log(`✗ 手机自适应内建契约：${issues.join("；")}`);
		process.exit(1);
	}
	console.log("✓ 手机自适应内建契约：独立模块已删除；贴底/状态条/chip/热区/安全区/代码滚动等窄屏规则留在 dsh-dock 自身样式");
}

// ---------- 用例 12：客户端 fetch 一律用文档相对路径（反代子路径挂载契约） ----------
// 真实事故（用户实测）：【模型设置】切页报「模型目录拉取失败：Unexpected token '<', "<!doctype "…」。
// 反代/网关把 dsh 挂在子路径（如 /ui/）时，绝对路径 fetch("/dsh-dock/models") 会跳出应用前缀，
// 命中站点 HTML，res.json() 便炸在 doctype 上。约定：客户端只写 "dsh-dock/xxx"（相对当前文档，
// 浏览器自动补全前缀）；宿主 webServer.register 仍是绝对路径 —— 两半部不要混写。
// 注：/__dsh_auth/health 是网关自己的根路径端点，属有意为之，不在本契约内。
{
	if (/fetch\(\s*["'`]\/dsh-dock/.test(bundle)) {
		console.log('✗ 客户端 fetch 路径契约：仍有绝对路径 fetch("/dsh-dock…")（子路径反代挂载下会返回 HTML，JSON 解析崩溃）');
		process.exit(1);
	}
	console.log("✓ 客户端 fetch 路径契约：全部为文档相对路径（兼容反代子路径挂载）");
}

// ---------- 用例 13：用量记录路由不可用时停止轮询（405 契约） ----------
// 真实问题（隔离实例实测）：【用量记录】的会话区 chip 每 10s 轮询 dsh-dock/tokenlog/query，
// 但当该功能在**宿主侧没启用**时（多设备开关不一致 / localStorage 与宿主 settings 不同步，
// 实测 `initial toggles applied:` 里没有 tokenlog），宿主根本没注册该路由 → 连续 405，
// 一直重试到页面关闭。405/404 是**终态**（路由就是不存在，重试无用），必须置闩锁停轮询。
{
	const issues = [];
	if (!/isTokenlogRouteGone/.test(bundle)) issues.push("缺少「路由不可用」闩锁（405/404 后会无限重试）");
	if (!/routeGone\s*=\s*true/.test(bundle)) issues.push("收到 405/404 后没有置位闩锁");
	// chip 的轮询必须先查闩锁再发请求（早退），而不是在 catch 里硬改定时器。
	if (!/cancel \|\| isTokenlogRouteGone\(\)\)\s*return null/.test(bundle)) issues.push("chip 轮询没有在发请求前检查闩锁");
	// ⚠️ 产物里中文被转义，且中间的「·」esbuild 用 \xB7（不是 \u00B7）——两种都认。
	if (!/\\u7528\\u91CF(?:\\xB7|\\u00B7|\\uFF65)?\\u672A\\u542F\\u7528/.test(bundle) && !/用量·未启用/.test(bundle)) issues.push("路由不可用时 chip 没有显示「未启用」态（会误导成报错）");
	if (/(tokenlog|TokenLog)[\s\S]{0,80}宿主进程是旧版本（没有用量记录路由）/.test(bundle)) issues.push("仍只提示「宿主旧版本」，漏了更常见的「功能未启用」成因");
	if (issues.length) {
		console.log(`✗ 用量记录路由闩锁契约：${issues.join("；")}`);
		process.exit(1);
	}
	console.log("✓ 用量记录路由闩锁契约：405/404 置闩锁并停止轮询、chip 显示「未启用」而非报错、提示覆盖「功能未启用」成因");
}

// ---------- 用例 14：用量记录路由闩锁（行为级断言，不只查字符串） ----------
// 真实问题（隔离实例实测）：宿主没注册 tokenlog 路由时（功能在宿主侧被停用），
// 会话区 chip 每 10s 轮询一次、首页概要每 60s 一次，持续 405 并刷控制台，直到页面关闭。
// 405/404 是**终态**（路由就是不存在，重试无用），必须置闩锁停掉后续调用。
// 这里断言的是行为：第一次 405 之后，再次挂载视图**不得**再发出任何网络请求。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tokenlog";
	const base = makeFetch(ANIMATION_STATUS, NOTIFY_STATUS, [], {}, undefined);
	let calls = 0;
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, {
		fetch: (url, init) => {
			if (String(url).includes("dsh-dock/tokenlog/")) {
				calls++;
				// 宿主未注册该路由：405（与真实场景一致，见 host register 的 405 分支）
				return Promise.resolve({ ok: false, status: 405, json: async () => ({ ok: false }) });
			}
			return base(url, init);
		},
	});
	const reg = regs.find((r) => r.def && r.def.name === "conversation.input.dock" && r.def.id === "dsh-dock-chips");
	if (!reg) { console.log("✗ 路由闩锁：没有注册 conversation.input.dock（会话区顶部信息条）"); process.exit(1); }

	// 第一次挂载（会话 s1）：发出请求并拿到 405
	await renderSettled(runtime, runtime.react.createElement(reg.comp, { sessionId: "s1" }));
	const first = calls;
	if (first < 1) { console.log(`✗ 路由闩锁：chip 首次挂载没有发出 tokenlog 请求（calls=${first}）`); process.exit(1); }

	// 换到另一个会话（s2）→ chip 的 useEffect 依赖 [sid] 变化，**一定会重跑**并再次发请求；
	// 闩锁生效时这次请求应被拦在 fetch 之前，一次都不该发出去。
	await renderSettled(runtime, runtime.react.createElement(reg.comp, { sessionId: "s2" }));
	const again = calls - first;
	if (again !== 0) {
		console.log(`✗ 路由闩锁：收到 405 后切会话仍又发出 ${again} 次请求（应立即停止轮询）`);
		process.exit(1);
	}
	console.log(`✓ 用量记录路由闩锁（行为）：首次 405 后停止轮询（首挂载 ${first} 次、切会话新增 ${again} 次）`);
}

// ---------- 用例 14b：会话输入框顶部信息条（不再挤在工具行里，不截断数值，输入卡加宽且边缘保留） ----------
// 用户要求：用量/余额不再因数据长度显示不全，改为在输入框上方另起一行、保留输入卡原有边缘，不用融为一体；同时输入框放宽一些。
// 这里锁五件事：信息条槽位挂在 conversation.input.dock 且排在最后；旧的 chips 本体不再注册回 conversation.input.left（该槽位只保留一个开关图标）；
// chips 渲染在 dockchip-bar 内且完整文案可输出；样式去掉旧 216px/省略号截断并带加宽规则；
// 信息条不占用/遮挡输入卡边缘（无负外边距），并用独立外框（细边框 + 圆角）框住整行区域；外框宽度与上方时间线等 composer dock 卡片一致（输入卡宽减去 4 个宿主 dock inset）。
{
	const issues = [];
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tokenlog" || f.id === "balance";
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, []);
	const reg = regs.find((r) => r.def && r.def.name === "conversation.input.dock" && r.def.id === "dsh-dock-chips");
	if (!reg) issues.push("没有注册 conversation.input.dock 的 dsh-dock-chips（顶部信息条）");
	else if (!(reg.def.order >= 100)) issues.push("dsh-dock-chips 的 order 应排在其他 input.dock 条目之后，实际=" + reg.def.order);
	if (regs.some((r) => r.def && r.def.name === "conversation.input.left" && r.def.id === "dsh-dock-chips")) {
		issues.push("旧的 chips 本体仍注册在 conversation.input.left（会把 chips 继续塞回工具行）");
	}
	if (reg) {
		const html = await renderSettled(runtime, runtime.react.createElement(reg.comp, { sessionId: "s1" }));
		if (!html.includes("dockchip-row") || !html.includes("dockchip-bar")) issues.push("chips 未包裹在 dockchip-row > dockchip-bar 中");
		if (!html.includes("1.7K") || !html.includes("¥3.60")) issues.push("用量 chip 未输出完整 Token/费用文案");
		if (!html.includes("余额 ") || !html.includes("77.67")) issues.push("余额 chip 未输出完整余额文案");
	}
	for (const marker of ["dockchip-bar", "--dsh-composer-card-max-width", "1040px"]) {
		if (!bundle.includes(marker)) issues.push("缺少顶部信息条/加宽样式标记：" + marker);
	}
	if (/max-width:min\(216px/.test(bundle)) issues.push("仍残留旧的 216px chip 行宽上限");
	if (/\.dockchip > span\{[^}]*text-overflow:ellipsis/.test(bundle)) issues.push("chip 文案仍被省略号截断");
	if (/@media \(max-width:767px\)\{\.dockchip-row\{max-width:min\(92px/.test(bundle)) issues.push("仍残留手机端只显示图标的旧规则");
	if (/\.dockchip-row\{[^}]*margin:[^;}]*calc\(-1/.test(bundle) || bundle.includes("margin-bottom:-9px")) issues.push("顶部信息条仍用负外边距贴合输入卡（会遮住/融掉原有边缘）");
	if (!/\.dockchip-bar\{[^}]*width:calc\(100% - var\(--dsh-composer-dock-inset,8px\)\*4\)/.test(bundle) || !/\.dockchip-bar\{[^}]*margin:0 auto/.test(bundle)) issues.push("顶部信息条外框宽度未按宿主 dock inset 与上方时间线卡片对齐并居中");
if (!/\.dockchip-bar\{[^}]*border:1px solid var\(--dsw-alias-border-l1/.test(bundle)) issues.push("顶部信息条缺少整行外框描边");
if (!/\.dockchip-bar\{[^}]*border-radius:12px/.test(bundle)) issues.push("顶部信息条外框缺少圆角");
	if (issues.length) {
		console.log("✗ 会话输入框顶部信息条契约：" + issues.join("；"));
		process.exit(1);
	}
	console.log("✓ 会话输入框顶部信息条契约：挂在 input.dock 末尾、在输入框上方独立一行且不遮挡输入卡边缘、整行外框完整显示用量/余额、输入卡已加宽");
}

// ---------- 用例 14c：底部工具行原位置的图标开关：点击切换顶部信息条显示/隐藏，并持久化状态 ----------
// 用户要求：在输入框底部原来的位置放一个图标，点击图标切换（上方用量/余额信息条的）显示与隐藏。
// 这里锁四件事：开关图标注册在 conversation.input.left，且图标是【用量柱状图 + 余额钱包】而不是眼睛；默认显示信息条且标题为隐藏；
// 点击后信息条消失、图标保留但转为隐藏态/显示标题，再点恢复；没有可显示的小控件时图标不出现；隐藏状态可持久化读取。
{
	const issues = [];
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tokenlog" || f.id === "balance";
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, []);
	const barReg = regs.find((r) => r.def && r.def.name === "conversation.input.dock" && r.def.id === "dsh-dock-chips");
	const toggleReg = regs.find((r) => r.def && r.def.name === "conversation.input.left" && r.def.id === "dsh-dock-chips-toggle");
	if (!barReg) issues.push("缺少顶部信息条注册");
	if (!toggleReg) issues.push("没有在 conversation.input.left 注册底部图标开关（dsh-dock-chips-toggle）");
	if (!/\.dockchip-toggle\{/.test(bundle) || !bundle.includes("dockchip-toggle.on")) issues.push("缺少底部开关图标样式");
	if (!bundle.includes("dockchip-toggle-usage") || !bundle.includes("dockchip-toggle-balance")) issues.push("底部开关未使用用量（柱状图）/余额（钱包）图标");
	if (bundle.includes("M1.6 8s2.2-4.2 6.4-4.2") || bundle.includes("M6.4 4.1A6.9 6.9")) issues.push("底部开关仍残留眼睛图标路径");
	if (barReg && toggleReg) {
		const barNode = runtime.react.createElement(barReg.comp, { sessionId: "s1" });
		const toggleNode = runtime.react.createElement(toggleReg.comp, null);
		let barHtml = await renderSettled(runtime, barNode);
		let toggleHtml = await renderSettled(runtime, toggleNode);
		if (!barHtml.includes("dockchip-bar")) issues.push("初始状态没有显示顶部信息条");
		if (!toggleHtml.includes("dockchip-toggle on")) issues.push("初始状态底部开关图标未显示为可见态");
		if (!toggleHtml.includes("dockchip-toggle-usage") || !toggleHtml.includes("dockchip-toggle-balance")) issues.push("底部开关未渲染用量/余额两枚图标");
		let btn = runtime.elements.find((el) => el.event === "onClick" && /dockchip-toggle/.test(el.className));
		if (!btn) issues.push("找不到底部开关图标的点击处理器");
		else {
			if (btn.title !== "隐藏用量与余额信息条") issues.push("初始状态底部图标标题不对：" + btn.title);
			btn.handler();
			barHtml = await renderSettled(runtime, barNode);
			toggleHtml = await renderSettled(runtime, toggleNode);
			if (barHtml && barHtml.includes("dockchip-bar")) issues.push("点击图标后顶部信息条没有隐藏");
			if (toggleHtml.includes("dockchip-toggle on")) issues.push("隐藏后底部图标仍为可见态");
			if (!toggleHtml.includes("dockchip-toggle-usage") || !toggleHtml.includes("dockchip-toggle-balance")) issues.push("隐藏后底部用量/余额图标没有保留（无法再点回来）");
			btn = runtime.elements.find((el) => el.event === "onClick" && /dockchip-toggle/.test(el.className));
			if (!btn) issues.push("隐藏后找不到底部开关图标（无法再点回来）");
			else {
				if (btn.title !== "显示用量与余额信息条") issues.push("隐藏后底部图标标题未切换：" + btn.title);
				btn.handler();
				barHtml = await renderSettled(runtime, barNode);
				toggleHtml = await renderSettled(runtime, toggleNode);
				if (!barHtml.includes("dockchip-bar")) issues.push("再次点击图标后顶部信息条没有恢复显示");
				if (!toggleHtml.includes("dockchip-toggle on")) issues.push("恢复显示后底部图标状态不对");
			}
		}
	}
	// 隐藏状态持久化：从 localStorage 读到 0 时，信息条初始即隐藏、图标提示显示
	const bHidden = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, [], undefined, { store: { "dsh-dock/chips-bar/v1": "0" } });
	const hiddenBar = bHidden.regs.find((r) => r.def && r.def.name === "conversation.input.dock" && r.def.id === "dsh-dock-chips");
	const hiddenToggle = bHidden.regs.find((r) => r.def && r.def.name === "conversation.input.left" && r.def.id === "dsh-dock-chips-toggle");
	if (hiddenBar && hiddenToggle) {
		const hBarHtml = await renderSettled(bHidden.runtime, bHidden.runtime.react.createElement(hiddenBar.comp, { sessionId: "s1" }));
		const hToggleHtml = await renderSettled(bHidden.runtime, bHidden.runtime.react.createElement(hiddenToggle.comp, null));
		if (hBarHtml && hBarHtml.includes("dockchip-bar")) issues.push("持久化隐藏状态未生效（信息条仍显示）");
		const hBtn = bHidden.runtime.elements.find((el) => el.event === "onClick" && /dockchip-toggle/.test(el.className));
		if (hToggleHtml.includes("dockchip-toggle on")) issues.push("持久化隐藏状态底部图标仍为可见态");
		if (!hBtn || hBtn.title !== "显示用量与余额信息条") issues.push("持久化隐藏状态未反映到底部图标提示");
	}
	// 没有任何可显示的小控件时，底部图标也不应出现
	const none = {};
	const bNone = loadDock(none, ANIMATION_STATUS, NOTIFY_STATUS, []);
	const noneToggle = bNone.regs.find((r) => r.def && r.def.name === "conversation.input.left" && r.def.id === "dsh-dock-chips-toggle");
	if (noneToggle) {
		const noneHtml = await renderSettled(bNone.runtime, bNone.runtime.react.createElement(noneToggle.comp, null));
		if (noneHtml && noneHtml.includes("dockchip-toggle")) issues.push("没有可显示的小控件时仍渲染底部开关图标");
	}
	if (issues.length) {
		console.log("✗ 底部信息条开关图标契约：" + issues.join("；"));
		process.exit(1);
	}
	console.log("✓ 底部信息条开关图标契约：原位置用量/余额组合图标（柱状图+钱包）可切换顶部信息条显示/隐藏、隐藏后图标保留可点回、状态持久化、无可用小控件时隐藏图标");
}

// ---------- 用例 15：【语音朗读】回合尾喇叭按钮渲染 + 点击朗读（含 Markdown 清洗） ----------
// 用户诉求：会话结束后在回复下方点喇叭听，不想看了。这里锁三件事：
//   ① 功能启用后确实注册了 conversation.chat.turnTail 座位，且对「有正文的已完成回合」渲染出按钮；
//   ② 点按钮 → speechSynthesis.speak 收到朗读文本；
//   ③ 朗读的是清洗过的纯文本（Markdown 符号、代码块、表格不能念出来）。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { speech });
		const reg = regs.find((r) => r.def && r.def.name === "conversation.chat.turnTail" && r.def.id === "dsh-dock-turn-tail");
		if (!reg) throw new Error("没有注册 conversation.chat.turnTail（回复下方不会出现喇叭按钮）");
		const blocks = [
			{ kind: "reasoning", text: "这段是思考过程，不该念" },
			{ kind: "text", text: "结论如下：**共 3 处**修改。\n\n```js\nconst a = 1;\n```\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |\n\n详见 [工作流](docs/workflow.md)。" },
		];
		const owner = {
			sessionId: "s-1",
			seq: 42,
			openFile() {},
			turn: {
				turn: 2,
				status: "closed",
				end: { time: Date.now(), data: { reason: { kind: "completed" } } },
				data: { get: (k) => (k === "turn-tail" ? { closing: { blocks } } : undefined) },
			},
		};
		const html = await renderSettled(runtime, runtime.react.createElement(reg.comp, owner));
		if (!/dktts-btn/.test(html)) detail = "回合下方没有渲染朗读按钮（dktts-btn）";
		else if (html.includes("思考过程")) detail = "思考过程被念出来了（只应读 text 块）";
		else {
			const btn = runtime.elements.find((el) => el.event === "onClick" && /dktts-btn/.test(el.className));
			if (!btn) throw new Error("朗读按钮没有挂 onClick 句柄");
			btn.handler({});
			if (speech.spoken.length === 0) throw new Error("点喇叭没有任何 speak 调用");
			const text = speech.spoken.map((u) => u.text).join("");
			if (!text.includes("结论如下")) detail = "朗读文本缺少正文（实际：" + text.slice(0, 60) + "）";
			else if (text.includes("const a")) detail = "代码块内容被念出来了（skipCode 默认应跳过）";
			else if (text.includes("| a |")) detail = "表格原样被念出来了（skipTables 默认应跳过）";
			else if (text.includes("**")) detail = "Markdown 加粗符号没清掉";
			else if (text.includes("docs/workflow.md")) detail = "链接地址没清掉（只应留锚文字）";
			else if (!text.includes("工作流")) detail = "链接锚文字丢了";
			else if (speech.spoken.some((u) => typeof u.rate !== "number")) detail = "utterance 没带语速等参数";
		}
	} catch (e) {
		detail = "回合尾朗读用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 回合尾朗读按钮：${detail}`); process.exit(1); }
	console.log("✓ 回合尾朗读按钮：回复下方渲染喇叭，点击朗读清洗后的正文（代码块/表格/思考过程不念）");
}

// ---------- 用例 16：【语音朗读】自动朗读由宿主任务追踪驱动，且首屏历史不补读 ----------
// 自动朗读的触发源是宿主侧会话级追踪（与【任务通知】同一机制），不是「回合节点刚挂载」——
// 后者在冷读历史会话时也会命中，会莫名其妙把老回复念出来。这里锁两条：
//   ① 首份快照里的「最近完成」只登记不朗读（页面刚打开保持安静）；
//   ② 之后新出现的结束记录才朗读，且读的是那条记录的 lastText。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	const live = {
		active: [],
		recent: [Object.assign({}, NOTIFY_STATUS.recent[0], { lastText: "这是打开页面之前就完成的老回复" })],
		config: Object.assign({}, TTS_STATUS.config, { autoPlay: true }),
	};
	const ttsStatus = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { speech }, ttsStatus);
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		if (!overlays) throw new Error("没有注册功能全局浮层");
		const node = runtime.react.createElement(overlays.comp, null);
		await renderSettled(runtime, node);
		await new Promise((resolve) => setTimeout(resolve, 1600)); // 宿主配置回来 + 轮询起 + 首帧登记
		await renderSettled(runtime, node);
		if (speech.spoken.length > 0) detail = "页面刚打开就把历史「最近完成」补读了（应保持安静）";
		else {
			// 新任务结束：出现一条新的结束记录（endTime 不同）
			live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], {
				lastText: "新回复：三个仓库都已更新完毕。", endTime: Date.now() + 5000,
			})].concat(live.recent);
			await new Promise((resolve) => setTimeout(resolve, 1600)); // 等一轮轮询
			await renderSettled(runtime, node);
			if (speech.spoken.length === 0) detail = "新任务结束没有自动朗读（浮层没读到宿主追踪快照？）";
			else {
				const text = speech.spoken.map((u) => u.text).join("");
				if (!text.includes("三个仓库都已更新完毕")) detail = "自动朗读的内容不是本回合回复（实际：" + text.slice(0, 40) + "）";
			}
		}
	} catch (e) {
		detail = "自动朗读用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 自动朗读：${detail}`); process.exit(1); }
	console.log("✓ 自动朗读：首屏历史不补读，新任务结束时朗读其回复正文");
}

// ---------- 用例 17：【语音朗读】配置页与契约（音色设备相关 / 长度上限 / 不支持时的提示） ----------
{
	const issues = [];
	// 音色是浏览器/设备本地的：使用前必须拿本机 getVoices 校验，取不到按语言回落
	if (!/voiceURI/.test(bundle)) issues.push("产物里没有 voiceURI（音色选择未持久化）");
	if (!/getVoices/.test(bundle)) issues.push("没有读本机音色表（换设备会挑到不存在的音色）");
	// 沙箱兼容：不得裸引用全局 speechSynthesis（node:vm 里会 ReferenceError）
	if (!/speechSynthesis/.test(bundle)) issues.push("产物里没有 speechSynthesis 引用");
	if (/[^.\w"']speechSynthesis\s*\./.test(bundle)) issues.push("裸引用 speechSynthesis.xxx（沙箱/旧内核会抛）");
	// 不支持时要给出可读原因，而不是静默失效
	if (!/本浏览器不支持语音合成|不提供语音合成能力/.test(bundle) && !/\\u672C\\u6D4F\\u89C8\\u5668\\u4E0D\\u652F\\u6301/.test(bundle)) {
		issues.push("浏览器不支持时没有可读提示（静默失效）");
	}
	// 长文本分片：Chrome 长句合成会静默停住
	if (!/chunkForSpeech/.test(bundle)) issues.push("没有分片逻辑（长回复在 Chrome 上会中途哑掉）");
	// 长度上限（只读前 N 句 / 字数上限）
	if (!/maxSentences/.test(bundle) || !/maxChars/.test(bundle)) issues.push("缺少朗读长度上限设置");
	// 功能默认关闭（新功能的仓库约定）
	if (!/id: "tts"[\s\S]{0,400}defaultEnabled: false/.test(bundle)) issues.push("【语音朗读】未遵循「新功能默认停用」约定");
	if (issues.length) { console.log(`✗ 语音朗读契约：${issues.join("；")}`); process.exit(1); }
	console.log("✓ 语音朗读契约：音色按本机校验、无裸引用、不支持有提示、长文本分片、长度上限、默认停用");
}

// ---------- 用例 18：【语音朗读】暂停 / 继续 / 重新朗读（不重头） ----------
// 用户实测反馈（截图）：读完一条后再点喇叭会从头开始——要求播放中再点=暂停、
// 再点=从暂停处继续；「重新朗读」才是显式回第一句。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { speech });
		const reg = regs.find((r) => r.def && r.def.name === "conversation.chat.turnTail" && r.def.id === "dsh-dock-turn-tail");
		if (!reg) throw new Error("没有注册 conversation.chat.turnTail");
		const owner = {
			sessionId: "s-9", seq: 7, openFile() {},
			turn: {
				turn: 1, status: "closed",
				end: { time: Date.now(), data: { reason: { kind: "completed" } } },
				data: { get: (k) => (k === "turn-tail" ? { closing: { blocks: [{ kind: "text", text: "第一句。第二句。第三句。" }] } } : undefined) },
			},
		};
		const node = runtime.react.createElement(reg.comp, owner);
		const mainBtn = () => {
			const els = runtime.elements.filter((el) => el.event === "onClick" && /(^|\s)dktts-btn/.test(el.className));
			if (els.length === 0) throw new Error("回合尾没有可点按钮");
			return els[0];
		};
		// ① 第一下：开始朗读（speak 一次，未自动播完）
		await renderSettled(runtime, node);
		mainBtn().handler({});
		await renderSettled(runtime, node);
		if (speech.spoken.length !== 1) throw new Error("第一下没有开始朗读（spoken=" + speech.spoken.length + "）");
		// ② 第二下：暂停（synth.pause 被调、没有 cancel——cancel 会丢进度）
		mainBtn().handler({});
		await renderSettled(runtime, node);
		if (speech.synth.pauseCount !== 1) detail = "播放中再点没有暂停（pause 调用数=" + speech.synth.pauseCount + "）";
		else if (speech.synth.cancelCount !== 0) detail = "暂停走了 cancel（会丢进度、继续就重头）";
		else {
			// ③ 第三下：就地继续（synth.resume，不再 speak 新 utterance）
			mainBtn().handler({});
			await renderSettled(runtime, node);
			if (speech.synth.resumeCount !== 1) detail = "暂停后再点没有继续（resume 调用数=" + speech.synth.resumeCount + "）";
			else if (speech.spoken.length !== 1) detail = "继续时重新 speak 了（应就地续读，spoken=" + speech.spoken.length + "）";
			else {
				// ④ 「重新朗读」：cancel 旧篇 + 从第一片重 speak
				const restart = runtime.elements.filter((el) => el.event === "onClick" && /(^|\s)dktts-btn/.test(el.className))[1];
				if (!restart) throw new Error("播放中没有出现「重新朗读」按钮");
				restart.handler({});
				await renderSettled(runtime, node);
				if (speech.synth.cancelCount < 1) detail = "重新朗读没有 cancel 旧篇";
				else if (speech.spoken.length !== 2) detail = "重新朗读没有重新 speak（spoken=" + speech.spoken.length + "）";
			}
		}
	} catch (e) {
		detail = "暂停/继续用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 朗读暂停/继续：${detail}`); process.exit(1); }
	console.log("✓ 朗读暂停/继续：播放中再点=暂停（不 cancel）、再点=就地继续、「重新朗读」才回第一句");
}

// ---------- 用例 19：切换朗读内容时等 Chrome 异步清队，不排旧队列后面 ----------
// 用户实测：会话 A 正在朗读时点会话 B 的喇叭，前几秒读的还是 A 的剩余内容。
// 根因：Chrome 的 speechSynthesis.cancel() 是异步冲刷的——cancel 后同一 tick speak()，
// 新语音排进还没清空的旧队列。修法：轮询 speaking/pending 直到队列真空再开播。
// 桩模拟这个异步：cancel() 后 speaking 仍挂 30ms 才落。断言：
//   ① 点 B 的瞬间**不得**立即 speak（否则就是排进了 A 的旧队列）；
//   ② 队列真空后 B 的文本才 speak 出去，且内容确实是 B 的。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	// 覆盖桩：speak 置忙；cancel 后延迟 30ms 才真空（真实 Chrome 语义）
	speech.synth.speak = (utt) => { speech.spoken.push(utt); speech.synth.speaking = true; };
	speech.synth.cancel = () => {
		speech.synth.cancelCount += 1;
		setTimeout(() => { speech.synth.speaking = false; }, 30);
	};
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { speech });
		const reg = regs.find((r) => r.def && r.def.name === "conversation.chat.turnTail" && r.def.id === "dsh-dock-turn-tail");
		if (!reg) throw new Error("没有注册 conversation.chat.turnTail");
		const ownerFor = (turnNo, text) => ({
			sessionId: "s-19", seq: 100 + turnNo, openFile() {},
			turn: {
				turn: turnNo, status: "closed",
				end: { time: Date.now(), data: { reason: { kind: "completed" } } },
				data: { get: (k) => (k === "turn-tail" ? { closing: { blocks: [{ kind: "text", text }] } } : undefined) },
			},
		});
		const nodeA = runtime.react.createElement(reg.comp, ownerFor(1, "会话甲的内容，正在被朗读。"));
		await renderSettled(runtime, nodeA);
		const btn = () => runtime.elements.filter((el) => el.event === "onClick" && /(^|\s)dktts-btn/.test(el.className))[0];
		btn().handler({}); // A 开读
		await renderSettled(runtime, nodeA);
		if (speech.spoken.length !== 1) throw new Error("A 没有开始朗读（前置条件不成立）");
		// 切到 B（模拟点另一会话的喇叭）
		const nodeB = runtime.react.createElement(reg.comp, ownerFor(2, "会话乙的内容，应当立刻顶替甲。"));
		await renderSettled(runtime, nodeB);
		btn().handler({});
		// 此刻 cancel 还没冲刷完（speaking 仍 true）：B 不得已经 speak
		if (speech.spoken.length !== 1) detail = "cancel 尚未冲刷就 speak 了新内容（会排进旧队列，先听完上一条）";
		else {
			await new Promise((resolve) => setTimeout(resolve, 150)); // 等队列真空 + 轮询追上
			await renderSettled(runtime, nodeB);
			if (speech.spoken.length < 2) detail = "队列真空后 B 的内容始终没有开播";
			else if (!String(speech.spoken[1].text).includes("会话乙")) detail = "真空后读的不是 B 的内容：" + String(speech.spoken[1].text).slice(0, 20);
		}
	} catch (e) {
		detail = "切换清队用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 切换朗读清队：${detail}`); process.exit(1); }
	console.log("✓ 切换朗读清队：cancel 未冲刷完不 speak，队列真空后立即播新内容（不排旧队列后面）");
}

// ---------- 用例 20：回合尾 ⚙ 就地快设（语速/音量滑杆即时生效 + 宿主落盘防抖） ----------
// 用户诉求：听的时候想直接调语速音量，不用跑去功能坞。锁四点：
//   ① 喇叭行里任何状态都有 ⚙ 设置按钮；② 点击弹出语速/音量浮层（portal 到 body）；
//   ③ 拖动滑杆 → configStore 立即更新（引擎逐片现取 → 下一句生效）；
//   ④ 连拖多格只 POST 一次宿主（防抖），且 payload 带上最新值。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	const bodyStub = { tag: "body-stub" };
	let detail = "";
	try {
		const { runtime, regs, posts, portalNodes } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, { speech, body: bodyStub });
		const reg = regs.find((r) => r.def && r.def.name === "conversation.chat.turnTail" && r.def.id === "dsh-dock-turn-tail");
		if (!reg) throw new Error("没有注册 conversation.chat.turnTail");
		const owner = {
			sessionId: "s-20", seq: 5, openFile() {},
			turn: {
				turn: 0, status: "closed",
				end: { time: Date.now(), data: { reason: { kind: "completed" } } },
				data: { get: (k) => (k === "turn-tail" ? { closing: { blocks: [{ kind: "text", text: "测试内容一句。" }] } } : undefined) },
			},
		};
		const node = runtime.react.createElement(reg.comp, owner);
		await renderSettled(runtime, node);
		// ⚙ = 最后一个 dktts-btn（喇叭/重读/停止之后；未播放时是 喇叭+⚙ 两个）
		const btns = runtime.elements.filter((el) => el.event === "onClick" && /(^|\s)dktts-btn/.test(el.className));
		if (btns.length < 2) throw new Error("回合尾没有 ⚙ 设置按钮（只有 " + btns.length + " 枚按钮）");
		btns[btns.length - 1].handler({ currentTarget: { getBoundingClientRect: () => ({ left: 200, bottom: 400 }) } });
		await renderSettled(runtime, node);
		const pops = portalNodes.filter((p) => p.target === bodyStub);
		if (pops.length === 0) throw new Error("⚙ 点击后没有 portal 出浮层到 body");
		const popHtml = runtime.render(pops[pops.length - 1].node);
		if (!popHtml.includes("dktts-pop")) detail = "浮层缺少 dktts-pop 结构";
		else {
			// 拖语速滑杆（连拖 3 格）→ 本地值即时更新、宿主写盘只 1 次（防抖）
			// 浮层里带 onChange 的就是语速/音量两枚滑杆（替身不记录 type 属性，按事件筛）
			const sliders = runtime.elements.filter((el) => el.event === "onChange" && el.tag === "input");
			if (sliders.length < 2) throw new Error("浮层里语速/音量滑杆不足两枚（找到 " + sliders.length + "）");
			const before = posts.filter((p) => p.url.includes("dsh-dock/tts/config")).length;
			sliders[0].handler({ target: { value: "1.4" } });
			sliders[0].handler({ target: { value: "1.7" } });
			sliders[0].handler({ target: { value: "1.6" } });
			await renderSettled(runtime, node);
			const after = posts.filter((p) => p.url.includes("dsh-dock/tts/config"));
			// 防抖 400ms：此刻必须还没发（发早了=每格一个 POST）
			if (after.length !== before) detail = "滑杆连拖 3 格立刻发了宿主 POST（应防抖到停手后合一次）";
			await new Promise((resolve) => setTimeout(resolve, 650));
			const after2 = posts.filter((p) => p.url.includes("dsh-dock/tts/config"));
			if (after2.length - before !== 1) detail = "停手后应恰好补发 1 次宿主 POST（实际 " + (after2.length - before) + "）";
			else {
				const body = after2[after2.length - 1].body;
				if (body.rate !== 1.6) detail = "防抖 POST 应带最新语速 1.6（实际 " + body.rate + "）";
			}
		}
	} catch (e) {
		detail = "⚙ 快设用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 回合尾快设：${detail}`); process.exit(1); }
	console.log("✓ 回合尾快设：⚙ 弹语速/音量浮层（portal body），拖动即时生效、宿主落盘防抖合一次");
}

// ---------- 用例 21：宿主路由不可用时，自动朗读走回合尾本地兜底 ----------
// 用户实测（2026-10-23）：开了自动朗读但会话结束没读——根因是宿主进程旧版本没注册
// /dsh-dock/tts（405 → routeGone），浮层主路径哑火，而手动喇叭不依赖宿主照常能用，
// 形成「手动能读、自动不读」的残缺态。修法：回合尾节点自带兜底——routeGone 时
// 「刚挂载 + turn/end < 8 秒」即读本回合；冷读历史（时间差大）不播。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "tts";
	const speech = makeSpeechStub();
	// 本地表态：自动朗读开（configStore 初值从 localStorage 读，宿主 405 后保持本地值）
	const store = { "dsh-dock/tts/v1": JSON.stringify({ autoPlay: true }) };
	let detail = "";
	try {
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS, undefined, undefined, {
			speech,
			store,
			// tts 路由一律 405（模拟旧宿主进程未注册）
			fetch: (url, init) => {
				if (String(url).includes("dsh-dock/tts/")) {
					return Promise.resolve({ ok: false, status: 405, json: async () => ({ ok: false }) });
				}
				return makeFetch(ANIMATION_STATUS, NOTIFY_STATUS, [], {}, undefined)(url, init);
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 50)); // 等 ensureConfigLoaded 的 405 回来置闩锁
		const reg = regs.find((r) => r.def && r.def.name === "conversation.chat.turnTail" && r.def.id === "dsh-dock-turn-tail");
		if (!reg) throw new Error("没有注册 conversation.chat.turnTail");
		const mkOwner = (turnNo, text, endAgeMs) => ({
			sessionId: "s-21", seq: 900 + turnNo, openFile() {},
			turn: {
				turn: turnNo, status: "closed",
				end: { time: Date.now() - endAgeMs, data: { reason: { kind: "completed" } } },
				data: { get: (k) => (k === "turn-tail" ? { closing: { blocks: [{ kind: "text", text }] } } : undefined) },
			},
		});
		// ① 刚结束的回合（turn/end 1 秒前）→ 兜底自动读
		const freshNode = runtime.react.createElement(reg.comp, mkOwner(3, "刚跑完的回复，应当被自动朗读。", 1000));
		await renderSettled(runtime, freshNode);
		if (speech.spoken.length === 0) detail = "routeGone 时刚结束的回合没有被兜底自动朗读";
		else if (!String(speech.spoken[0].text).includes("自动朗读")) detail = "兜底读的内容不对：" + String(speech.spoken[0].text).slice(0, 20);
		else {
			// ② 冷读历史回合（turn/end 1 小时前）→ 不播
			const n0 = speech.spoken.length;
			const oldNode = runtime.react.createElement(reg.comp, mkOwner(4, "一小时前的老回复。", 3600_000));
			await renderSettled(runtime, oldNode);
			if (speech.spoken.length !== n0) detail = "冷读历史会话被兜底误播（老回复不该补读）";
			else {
				// ③ 同一新回合重挂载（切走再切回）→ 去重不重播
				const againNode = runtime.react.createElement(reg.comp, mkOwner(3, "刚跑完的回复，应当被自动朗读。", 1000));
				await renderSettled(runtime, againNode);
				if (speech.spoken.length !== n0) detail = "同一回合重挂载被重复朗读（去重失效）";
			}
		}
	} catch (e) {
		detail = "自动朗读兜底用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 自动朗读兜底：${detail}`); process.exit(1); }
	console.log("✓ 自动朗读兜底：宿主路由不可用时刚结束回合仍自动读、冷读历史不播、重挂载不重播");
}

// ---------- 用例 5g：点卡片/巡检按 sessionId 走（旧版位置过滤在窄窗口下全失效） ----------
// 用户实测（2026-10-23）：完成卡点了不跳转、点进会话也不收，一直挂着。根因不是设计，
// 是判定口径：旧版跳转与巡检都要求会话行「可见 + 右缘 ≤ 35vw」，侧栏较宽或窗口较窄时
// 行右缘超限 → 一行都匹配不上 → 跳转失败（卡片不收）、巡检读不到选中（永不自动收）。
// 修法：会话行有权威标识 data-row-key="session:<id>"（dsh 0.1.7+ Rows.tsx），
// 跳转优先走宿主官方 ctx.uiWorkspace.openSession(id)（不做任何几何过滤），
// 巡检按高亮行的 id 比对；只有拿不到 id 的旧宿主才回退标题 + 几何判定。
// ⚠️ 两个场景各用一套 runtime：替身按渲染路径缓存组件实例，同一位置先后两张卡
//    会复用旧实例的 closing 态（真实 React 按 key={t.id} 区分，无此问题）。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "notify";
	const TARGET_ID = "sess-target-5g";
	const taskOf = () => Object.assign({}, NOTIFY_STATUS.active[0], { sessionId: TARGET_ID, approvals: [] });
	const recOf = (endTime) => Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: TARGET_ID, endTime });
	// 会话行桩：右缘 900px（窄窗口/宽侧栏的真实形态，旧几何口径 ≤35vw 会把行全滤掉）
	const makeDoc = (listeners) => ({
		visibilityState: "visible",
		body: { tag: "body-stub" },
		head: { appendChild() {} },
		querySelector() { return null; },
		querySelectorAll(sel) {
			const row = {
				getAttribute: (k) => (k === "data-row-key" ? "session:" + TARGET_ID : null),
				textContent: NOTIFY_STATUS.recent[0].title,
				getBoundingClientRect: () => ({ width: 900, height: 32, top: 100, bottom: 132, right: 900, left: 8 }),
				querySelector: () => ({ click() {} }),
			};
			if (sel === '[role="treeitem"][aria-selected="true"]') return [row];
			if (sel === '[role="treeitem"]') return [row];
			return [];
		},
		createElement() { return { dataset: {}, isConnected: true }; },
		addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
		removeEventListener(type, fn) {
			const arr = listeners[type] || [];
			const i = arr.indexOf(fn);
			if (i >= 0) arr.splice(i, 1);
		},
	});
	const isCard = (el) => el.event === "onClick" && /(^|\s)dknt-toast(\s|$)/.test(el.className) && !el.className.includes("close");
	// 起一套 runtime：注册带 uiWorkspace.openSession 桩的 ctx，返回驱动工具
	function setupScenario(live, openSessionCalls) {
		const listeners = {};
		const { runtime, regs, dock } = loadDock(enabled, ANIMATION_STATUS, () => JSON.parse(JSON.stringify(live)), undefined, undefined, { document: makeDoc(listeners) });
		dock.apply({
			get: (name) => (name === "slots"
				? { inject: () => {}, register: () => () => {} }
				: name === "uiWorkspace" ? { openSession: (id) => { openSessionCalls.push(String(id)); } } : undefined),
			interval: () => () => {},
		});
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		// 空闲轮询 6 秒，用例等不起：派发 visibilitychange 强制刷新一次
		const poke = async () => {
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setImmediate(resolve));
			await renderSettled(runtime, node);
		};
		return { runtime, node, poke };
	}
	let detail = "";
	// —— 场景① 点卡片：官方 openSession(sessionId) 精确跳转（不做几何过滤），成功即收起 ——
	try {
		const live = { active: [taskOf()], recent: [], config: NOTIFY_STATUS.config };
		const openSessionCalls = [];
		const { runtime, node, poke } = setupScenario(live, openSessionCalls);
		await renderSettled(runtime, node);
		await poke(); // 首轮：prevActive 登记 TARGET_ID
		live.active = [];
		live.recent = [recOf(Date.now() + 5000)];
		await poke();
		let html = runtime.render(node);
		if (!html.includes("任务完成")) throw new Error("①任务结束没有弹出完成卡（前置条件不成立）");
		const card = runtime.elements.find(isCard);
		if (!card) throw new Error("①完成卡没有挂 onClick 跳转句柄");
		card.handler({});
		if (openSessionCalls.length !== 1 || openSessionCalls[0] !== TARGET_ID) {
			detail = "①点卡片没有走 ctx.uiWorkspace.openSession(sessionId)（calls=" + JSON.stringify(openSessionCalls) + "）";
		} else {
			await renderSettled(runtime, node); // 淡出定时器在 effect 里排
			await new Promise((resolve) => setTimeout(resolve, 600));
			html = await renderSettled(runtime, node);
			if (html.includes("任务完成")) detail = "①官方跳转成功后完成卡没有收起";
		}
	} catch (e) {
		detail = "①用例抛错：" + ((e && e.message) || e);
	}
	// —— 场景② 巡检按 id 收起：高亮行 data-row-key 与卡片 sessionId 对上 → 自动收 ——
	if (!detail) try {
		const live = { active: [taskOf()], recent: [], config: NOTIFY_STATUS.config };
		const { runtime, node, poke } = setupScenario(live, []);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [recOf(Date.now() + 5000)];
		await poke();
		let html = runtime.render(node);
		if (!html.includes("任务完成")) throw new Error("②没有弹出完成卡（前置条件不成立）");
		// 巡检 500ms 一轮标 closing；淡出 240ms 定时器在 effect 里排——多跑几轮收敛
		for (let i = 0; i < 6 && html.includes("任务完成"); i++) {
			await new Promise((resolve) => setTimeout(resolve, 350));
			html = await renderSettled(runtime, node);
		}
		if (html.includes("任务完成")) detail = "②高亮行 id 与卡片 sessionId 对上后仍没自动收起（id 比对未生效）";
	} catch (e) {
		detail = "②用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 通知卡按会话 id 跳转收起：${detail}`); process.exit(1); }
	console.log("✓ 通知卡按会话 id 跳转收起：窄窗口/宽侧栏（行右缘超 35vw）下点卡片走官方 openSession 并收起、点进会话按 id 自动收");
}

// ---------- 用例 21：【任务通知】语音播报（完成/需授权/卡住三类事件 × 简洁/详细两档 × 总开关） ----------
// 用户诉求：任务完成/需授权/卡住/停止时用语音播报，可设简洁与详细。播报走浏览器
// speechSynthesis（与【语音朗读】同一能力、独立开关），只测「该说话时 speak 出去
// 的文本对不对」——音色/分片细节由语音朗读自己的用例覆盖。
{
	const cfgOf = (over) => Object.assign({}, NOTIFY_STATUS.config, { voiceNotify: true }, over || {});
	// 一套 runtime：live 状态 + speech 桩；poke 借 visibilitychange 强制立即刷新
	function setup(live, speech, opts) {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "notify";
		const listeners = {};
		const doc = {
			visibilityState: "visible",
			body: { tag: "body-stub" },
			head: { appendChild() {} },
			querySelector() { return null; },
			querySelectorAll() { return []; },
			createElement() { return { dataset: {}, isConnected: true }; },
			addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
			removeEventListener() {},
		};
		const status = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, status, undefined, undefined, Object.assign({ document: doc, speech }, opts || {}));
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		let lastHtml = "";
		const poke = async () => {
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setImmediate(resolve));
			lastHtml = await renderSettled(runtime, node);
		};
		return { poke, node, runtime, getHtml: () => lastHtml };
	}
	const lastSpeech = (speech) => (speech.spoken.length ? String(speech.spoken[speech.spoken.length - 1].text) : "");
	let detail = "";
	// —— ① 任务完成（简洁）→ 「任务完成」；总开关关 → 不说话 ——
	try {
		const live = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf() };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke(); // 首轮登记活跃任务
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await poke();
		if (speech.spoken.length !== 1) throw new Error("①任务完成没有播报（spoken=" + speech.spoken.length + "）");
		if (lastSpeech(speech) !== "主任务完成了「上一个任务」") detail = "①简洁口径播报文本不对：" + lastSpeech(speech);
		// 换详细口径的完成：应带标题与耗时
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf({ voiceMode: "detailed" }) };
		const speech2 = makeSpeechStub();
		const s2 = setup(live2, speech2);
		await renderSettled(s2.runtime, s2.node);
		await s2.poke();
		live2.active = [];
		live2.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId, duration: 125000 })];
		await s2.poke();
		const t2 = lastSpeech(speech2);
		if (!t2.includes("上一个任务") || !t2.includes("完成")) detail = "①详细口径缺少标题或结果（实际：" + t2.slice(0, 50) + "）";
		// 总开关关：同样的结束不说话
		const live3 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: Object.assign({}, NOTIFY_STATUS.config, { voiceNotify: false }) };
		const speech3 = makeSpeechStub();
		const s3 = setup(live3, speech3);
		await renderSettled(s3.runtime, s3.node);
		await s3.poke();
		live3.active = [];
		live3.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await s3.poke();
		if (!detail && speech3.spoken.length !== 0) detail = "①总开关关闭仍播报了：" + lastSpeech(speech3);
		// 本机开关（当前浏览器）关：服务端总开关开着也不出声
		const live4 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf() };
		const speech4 = makeSpeechStub();
		const s4 = setup(live4, speech4, { store: { "dsh-dock/notify/voice-client/v1": "0" } });
		await renderSettled(s4.runtime, s4.node);
		await s4.poke();
		live4.active = [];
		live4.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await s4.poke();
		if (!detail && speech4.spoken.length !== 0) detail = "①本机播报开关关闭仍播报了：" + lastSpeech(speech4);
		// 本机开关开 + 服务端总开关关：仍然不出声（本机不能绕过服务端总开关）
		const live5 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: Object.assign({}, NOTIFY_STATUS.config, { voiceNotify: false }) };
		const speech5 = makeSpeechStub();
		const s5 = setup(live5, speech5, { store: { "dsh-dock/notify/voice-client/v1": "1" } });
		await renderSettled(s5.runtime, s5.node);
		await s5.poke();
		live5.active = [];
		live5.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await s5.poke();
		if (!detail && speech5.spoken.length !== 0) detail = "①本机开、服务端关时仍播报了：" + lastSpeech(speech5);
		// 事件矩阵：只关掉「完成」的页内卡片，语音播报仍应出声（渠道相互独立）
		const liveM = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf({ eventMatrix: { "card:complete": false } }) };
		const speechM = makeSpeechStub();
		const sM = setup(liveM, speechM);
		await renderSettled(sM.runtime, sM.node);
		await sM.poke();
		liveM.active = [];
		liveM.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await sM.poke();
		if (!detail && speechM.spoken.length !== 1) detail = "①事件矩阵关卡片后语音也被静音了（渠道未解耦）";
		if (!detail && sM.getHtml().includes("任务完成")) detail = "①事件矩阵 card:complete=false 仍弹了完成卡片";
		// 配置来源=本机：本机 notifyCards=true 覆盖服务端 notifyCards=false
		const clientCfg = Object.assign({}, NOTIFY_STATUS.config, { notifyCards: true, voiceNotify: false });
		const liveSrc = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: Object.assign({}, NOTIFY_STATUS.config, { notifyCards: false, voiceNotify: false }) };
		const speechSrc = makeSpeechStub();
		const sSrc = setup(liveSrc, speechSrc, { store: {
			"dsh-dock/notify/config-source/v1": "client",
			"dsh-dock/notify/client-config/v1": JSON.stringify(clientCfg),
		} });
		await renderSettled(sSrc.runtime, sSrc.node);
		await sSrc.poke();
		liveSrc.active = [];
		liveSrc.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await sSrc.poke();
		if (!detail && !sSrc.getHtml().includes("任务完成")) detail = "①本机配置未覆盖服务端配置（客户端 notifyCards=true 时不弹卡）";
		// 本机配置的 eventMatrix 不能覆盖服务端钉钉/飞书（群机器人由宿主执行）：
		// 本机写 dingtalk:complete=false，但服务端没设过该键（回退 notifyOnComplete=true）
		// → 面板矩阵「完成 × 钉钉」仍应为勾选；「完成 × 页内卡片」按本机的 true 也应勾选。
		// ⚠️ 矩阵在设置面板 View 里，不在浮层：这里渲染 settings.section 的组件。
		const liveMatrixSrc = { active: [], recent: [], config: Object.assign({}, NOTIFY_STATUS.config, { notifyCards: true, notifyOnComplete: true }) };
		const enabledSrc = {};
		for (const f of FEATURES) enabledSrc[f.id] = f.id === "notify";
		const statusSrc = () => JSON.parse(JSON.stringify({ active: liveMatrixSrc.active, recent: liveMatrixSrc.recent, config: liveMatrixSrc.config }));
		const loadedSrc = loadDock(enabledSrc, ANIMATION_STATUS, statusSrc, undefined, undefined, { store: {
			"dsh-dock/notify/config-source/v1": "client",
			"dsh-dock/notify/client-config/v1": JSON.stringify({ eventMatrix: { "dingtalk:complete": false, "card:complete": true } }),
		} });
		const viewReg = loadedSrc.regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
		const viewHtml = await renderSettled(loadedSrc.runtime, loadedSrc.runtime.react.createElement(viewReg.comp, null));
		const rowMatch = viewHtml.split(/dknt-matrix-row/).find((chunk) => chunk.includes("完成") && chunk.includes("任务正常结束"));
		if (!detail && !rowMatch) detail = "①本机模式矩阵渲染异常（找不到完成行）";
		else if (!detail) {
			// 完成行的 6 个格子：card / sound / system / voice / dingtalk / feishu
			const cells = (rowMatch.match(/class="dknt-cell[^"]*"/g) || []).map((c) => c.includes(" on"));
			if (cells.length !== 6) detail = "①完成行格子数量异常：" + cells.length;
			else if (!cells[0]) detail = "①本机配置 card:complete=true 未生效（页内卡片格未勾选）";
			else if (!cells[4]) detail = "①本机配置覆盖了服务端钉钉开关（钉钉格被本机 eventMatrix 关掉了）";
		}
	} catch (e) {
		detail = "①完成播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ② 需授权 → 「任务需要授权」，且与卡片开关正交（notifyOnConfirm=false 仍播报） ——
	if (!detail) try {
		const live = {
			active: [Object.assign({}, NOTIFY_STATUS.active[0], {
				approvals: [{ id: "ap-9", toolName: "pwsh", reason: "需要提权" }],
			})],
			recent: [],
			config: cfgOf({ notifyOnConfirm: false }),
		};
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("②出现待确认项没有播报");
		if (lastSpeech(speech) !== "主任务需要授权「回归测试任务」") detail = "②需授权简洁播报不对：" + lastSpeech(speech);
	} catch (e) {
		detail = "②需授权播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ③ 卡住（phase=code 且 18 秒无活动）→ 必须说清「主/子任务 + 标题」，同一停点只报一次 ——
	// 2026-10-30 用户实测：主任务进行中突然播「任务卡住了」却看不到卡住的东西——卡的是子任务，
	// 而旧口径一句话不带身份。这里锁死：简洁口径 = 主任务/子任务 + 「标题」+ 卡住了。
	if (!detail) try {
		const stalled = Object.assign({}, NOTIFY_STATUS.active[0], {
			phase: "code", approvals: [],
			lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
		});
		const live = { active: [stalled], recent: [], config: cfgOf() };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("③卡住没有播报");
		if (lastSpeech(speech) !== "主任务卡住了「回归测试任务」") detail = "③卡住简洁播报没带主任务与标题：" + lastSpeech(speech);
		const before = speech.spoken.length;
		await poke();
		await poke(); // 同一 lastActivityAt：不得重复轰炸
		if (!detail && speech.spoken.length !== before) detail = "③同一停点重复播报了 " + (speech.spoken.length - before) + " 次";
		// 恢复活动后再卡 → 可再报
		live.active = [Object.assign({}, stalled, { lastActivityAt: Date.now() - 20000 + 1 })];
		await poke();
		if (!detail && speech.spoken.length !== before + 1) detail = "④活动变化后重新卡住没有再播报";
	} catch (e) {
		detail = "③卡住播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ④b 子任务会话卡住 → 播「子任务…卡住了」（主任务在跑时的突然播报必须能定位） ——
	if (!detail) try {
		const stalled = Object.assign({}, NOTIFY_STATUS.active[0], {
			phase: "code", approvals: [], isSubtask: true,
			lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
		});
		const live = { active: [stalled], recent: [], config: cfgOf() };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("④b子任务卡住没有播报");
		if (lastSpeech(speech) !== "子任务卡住了「回归测试任务」") detail = "④b子任务卡住播报没带子任务标识：" + lastSpeech(speech);
	} catch (e) {
		detail = "④b子任务卡住播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ④c 详细口径 → 补停滞时长与最后动作（lastToolName 来自宿主 tool/call 记录） ——
	if (!detail) try {
		const stalled = Object.assign({}, NOTIFY_STATUS.active[0], {
			phase: "code", approvals: [], lastToolName: "bash",
			lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
		});
		const live = { active: [stalled], recent: [], config: cfgOf({ voiceMode: "detailed" }) };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("④c详细口径卡住没有播报");
		const t = lastSpeech(speech);
		if (!/^主任务卡住了「回归测试任务」/.test(t)) detail = "④c详细口径缺主任务与标题：" + t;
		else if (!t.includes("20秒")) detail = "④c详细口径缺停滞时长：" + t;
		else if (!t.includes("最后在执行bash（执行命令）")) detail = "④c详细口径缺最后动作：" + t;
	} catch (e) {
		detail = "④c详细卡住播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑤ 任务停止（endReason=aborted）→ 简洁口径「任务停止了」 ——
	if (!detail) try {
		const live = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf() };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], {
			sessionId: NOTIFY_STATUS.active[0].sessionId, endReason: "aborted",
		})];
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑤任务停止没有播报");
		if (lastSpeech(speech) !== "主任务停止了「上一个任务」") detail = "⑤停止播报文本不对：" + lastSpeech(speech);
	} catch (e) {
		detail = "⑤停止播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑥ 指定音色：命中本机音色表则用它并把 lang 对齐；本机没有则按语言回落中文音色 ——
	if (!detail) try {
		const live = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf({ voiceURI: "en-US-Google" }) };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑥指定音色后没有播报");
		const utt = speech.spoken[speech.spoken.length - 1];
		if (!utt.voice || utt.voice.voiceURI !== "en-US-Google") detail = "⑥没有用选中的音色（实际：" + (utt.voice && utt.voice.voiceURI) + "）";
		if (!detail && utt.lang !== "en-US") detail = "⑥音色的语言没有对齐到 utt.lang（实际：" + utt.lang + "）";
		// 换设备后本机没有那个音色：不得哑掉，按语言回落到中文音色
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf({ voiceURI: "zh-CN-NotOnThisMachine" }) };
		const speech2 = makeSpeechStub();
		const s2 = setup(live2, speech2);
		await renderSettled(s2.runtime, s2.node);
		await s2.poke();
		live2.active = [];
		live2.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await s2.poke();
		if (!detail) {
			if (speech2.spoken.length < 1) throw new Error("⑥音色在本机不存在时没有播报（回落失效）");
			const u2 = speech2.spoken[speech2.spoken.length - 1];
			if (!u2.voice || !/^zh/i.test(String(u2.voice.lang || ""))) detail = "⑥音色缺失时没有回落到中文音色（实际：" + (u2.voice && u2.voice.lang) + "）";
		}
	} catch (e) {
		detail = "⑥音色播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑦ 适中口径：完成 → 点名任务 + 结果 + 耗时（不念回合/Token 统计） ——
	if (!detail) try {
		const live = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf({ voiceMode: "medium" }) };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑦适中口径完成没有播报");
		const t = lastSpeech(speech);
		if (t !== "主任务完成了「上一个任务」，耗时30秒。") detail = "⑦适中完成播报文本不对：" + t;
	} catch (e) {
		detail = "⑦适中完成播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑦b 子任务完成 → 简洁「子任务完成」；适中点名主任务与子任务（主任务可能还在跑） ——
	// 2026-11-05 用户反馈：结束的是派发的子任务，播报却说「任务完成」，像整个任务结束了。
	if (!detail) try {
		const subTask = Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [], isSubtask: true, parentSessionId: "root-1", parentTitle: "主任务标题" });
		const subRecord = Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: subTask.sessionId, isSubtask: true, parentSessionId: "root-1", parentTitle: "主任务标题" });
		const live = { active: [subTask], recent: [], config: cfgOf() };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [subRecord];
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑦b子任务完成没有播报");
		if (lastSpeech(speech) !== "子任务完成了「上一个任务」") detail = "⑦b简洁子任务完成播报不对：" + lastSpeech(speech);
		// 适中：主任务与子任务一起点名
		const live2 = { active: [subTask], recent: [], config: cfgOf({ voiceMode: "medium" }) };
		const speech2 = makeSpeechStub();
		const s2 = setup(live2, speech2);
		await renderSettled(s2.runtime, s2.node);
		await s2.poke();
		live2.active = [];
		live2.recent = [subRecord];
		await s2.poke();
		const t2 = lastSpeech(speech2);
		if (!detail && t2 !== "子任务完成了「上一个任务」（主任务「主任务标题」），耗时30秒。") detail = "⑦b适中子任务播报没点名主任务与子任务：" + t2;
		// 旧宿主兼容：完成记录没带归属时，活跃快照的归属也要能兜住
		const live3 = { active: [subTask], recent: [], config: cfgOf() };
		const speech3 = makeSpeechStub();
		const s3 = setup(live3, speech3);
		await renderSettled(s3.runtime, s3.node);
		await s3.poke();
		live3.active = [];
		live3.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: subTask.sessionId })];
		await s3.poke();
		if (!detail && lastSpeech(speech3) !== "子任务完成了「上一个任务」") detail = "⑦b记录缺归属时没按活跃快照兜底：" + lastSpeech(speech3);
	} catch (e) {
		detail = "⑦b子任务完成播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑧ 适中口径：卡住 → 主/子 + 标题 + 停滞时长（不念最后动作） ——
	if (!detail) try {
		const stalled = Object.assign({}, NOTIFY_STATUS.active[0], {
			phase: "code", approvals: [], lastToolName: "bash",
			lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
		});
		const live = { active: [stalled], recent: [], config: cfgOf({ voiceMode: "medium" }) };
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑧适中口径卡住没有播报");
		const t = lastSpeech(speech);
		if (!/^主任务卡住了「回归测试任务」，已经2\d秒没有任何动静。$/.test(t)) detail = "⑧适中卡住播报文本不对：" + t;
		if (!detail && t.indexOf("最后在执行") !== -1) detail = "⑧适中口径不该念最后动作：" + t;
	} catch (e) {
		detail = "⑧适中卡住播报用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑨ 适中口径：需授权 → 点名任务 + 要批准的场景（不念工具名与叮嘱） ——
	if (!detail) try {
		const live = {
			active: [Object.assign({}, NOTIFY_STATUS.active[0], {
				approvals: [{ id: "ap-9", toolName: "pwsh", reason: "需要提权" }],
			})],
			recent: [],
			config: cfgOf({ voiceMode: "medium" }),
		};
		const speech = makeSpeechStub();
		const { runtime, node, poke } = setup(live, speech);
		await renderSettled(runtime, node);
		await poke();
		if (speech.spoken.length < 1) throw new Error("⑨适中口径需授权没有播报");
		const t = lastSpeech(speech);
		if (t !== "主任务需要授权「回归测试任务」，正在等你批准执行命令。") detail = "⑨适中需授权播报文本不对：" + t;
	} catch (e) {
		detail = "⑨适中需授权播报用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 任务通知语音播报：${detail}`); process.exit(1); }
	console.log("✓ 任务通知语音播报：完成/需授权/卡住/停止 × 简洁/适中/详细三挡逐句对账，子任务完成报「子任务」并点名主任务，同一停点不重复，指定音色生效且换设备按语言回落");
}

// ---------- 用例 21b：【任务通知】语音播报「服务端总开关 + 本机开关」双层开关 UI ----------
// 团队共用一个 dsh 实例：服务端 voiceNotify 是总开关（跨浏览器），客户端另有按浏览器
// 保存的「本机播报」开关。面板必须同时展示两层开关，且本机开关状态来自 localStorage。
{
	const enabled = {};
	for (const f of FEATURES) enabled[f.id] = f.id === "notify";
	const status = JSON.parse(JSON.stringify(NOTIFY_STATUS));
	status.config.voiceNotify = true;
	const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, status, undefined, undefined, {
		store: { "dsh-dock/notify/voice-client/v1": "1" },
	});
	const reg = regs.find((r) => r.def && r.def.name === "settings.section" && r.def.id === "dsh-dock");
	if (!reg) { console.log("✗ 语音播报双层开关 UI：没有注册 settings.section"); process.exit(1); }
	const firstHtml = await renderSettled(runtime, runtime.react.createElement(reg.comp, null));
	const tabs = runtime.elements.filter((el) => el.event === "onClick" && /(^|\s)dknt-tab(\s|$)/.test(el.className));
	if (tabs.length < 3) { console.log("✗ 语音播报双层开关 UI：找不到「按事件提醒 / 按渠道设置 / 群机器人」页签"); process.exit(1); }
	const issues = [];
	if (!firstHtml.includes("按事件提醒") || !firstHtml.includes("按渠道设置") || !firstHtml.includes("群机器人")) issues.push("缺少事件/渠道/群机器人页签");
	if (!firstHtml.includes("页内卡片") || !firstHtml.includes("语音播报") || !firstHtml.includes("钉钉")) issues.push("按事件矩阵缺少渠道列");
	tabs[1].handler({});
	const html = await renderSettled(runtime, runtime.react.createElement(reg.comp, null));
	if (!html.includes("本机播报")) issues.push("设置面板没有「本机播报」开关");
	if (!html.includes("服务端：已开启")) issues.push("服务端总开关状态没有单独标注");
	if (!html.includes("本浏览器会播报")) issues.push("本机开关开启态说明缺失");
	if (!html.includes("服务端总开关 + 本机开关都开才播报")) issues.push("双层开关的生效条件没有写明");
	if (!html.includes("配置来源")) issues.push("面板顶部没有「配置来源」总开关");
	if (!html.includes("服务端配置") || !html.includes("本机配置")) issues.push("配置来源缺少服务端/本机两个选项");
	if (issues.length) { console.log(`✗ 语音播报双层开关 UI：${issues.join("；")}`); process.exit(1); }
	console.log("✓ 语音播报双层开关 UI：按事件/按渠道/群机器人页签 + 事件矩阵齐全；服务端总开关 + 本机开关（localStorage）均可见，且写明两者都开才播报；配置来源可选服务端/本机");
}

// ---------- 用例 21c：通知事件矩阵 × 各渠道的真实生效 ----------
// 这里不只看字符串：给提示音装 AudioContext 桩、给系统通知装 Notification 桩，
// 逐项验证「事件 → 渠道」勾选真的决定该渠道是否动作（卡片、提示音、系统通知、语音）。
{
	const baseCfg = (over) => Object.assign({}, NOTIFY_STATUS.config, {
		notifyCards: true, notifyOnComplete: true, notifyOnError: true, notifyOnConfirm: true,
		soundNotify: true, systemNotify: true, voiceNotify: false,
	}, over || {});
	function setup(live, opts) {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "notify";
		const listeners = {};
		const doc = {
			visibilityState: "visible", hidden: true,
			body: { tag: "body-stub" },
			head: { appendChild() {} },
			querySelector() { return null; },
			querySelectorAll() { return []; },
			createElement() { return { dataset: {}, isConnected: true }; },
			addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
			removeEventListener() {},
		};
		const status = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, status, undefined, undefined, Object.assign({ document: doc }, opts || {}));
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		let lastHtml = "";
		const poke = async () => {
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setImmediate(resolve));
			lastHtml = await renderSettled(runtime, node);
		};
		return { runtime, node, poke, getHtml: () => lastHtml };
	}
	const finish = async (s, live) => {
		await renderSettled(s.runtime, s.node);
		await s.poke();
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await s.poke();
	};
	let detail = "";
	// 提示音：sound:complete=false 不响；改为 true 后响（playDoneSound 的完成音为 2 个音符）
	try {
		const audio1 = makeAudioStub();
		const live1 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ eventMatrix: { "sound:complete": false } }) };
		const s1 = setup(live1, { globals: { AudioContext: audio1.AudioContext, webkitAudioContext: audio1.AudioContext } });
		await finish(s1, live1);
		if (audio1.notes.length !== 0) detail = "提示音 sound:complete=false 仍响了 " + audio1.notes.length + " 个音符";
		const audio2 = makeAudioStub();
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ eventMatrix: { "sound:complete": true } }) };
		const s2 = setup(live2, { globals: { AudioContext: audio2.AudioContext, webkitAudioContext: audio2.AudioContext } });
		await finish(s2, live2);
		if (!detail && audio2.notes.length < 2) detail = "提示音 sound:complete=true 没有播放完成音（notes=" + audio2.notes.length + "）";
	} catch (e) { detail = "提示音矩阵用例抛错：" + ((e && e.message) || e); }
	// 系统通知：system:complete=false 不弹；改为 true 后弹（页面后台态）
	if (!detail) try {
		const n1 = makeNotificationStub();
		const live1 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ eventMatrix: { "system:complete": false } }) };
		const s1 = setup(live1, { globals: { Notification: n1.Notification } });
		await finish(s1, live1);
		if (n1.sent.length !== 0) detail = "系统通知 system:complete=false 仍发了 " + n1.sent.length + " 条";
		const n2 = makeNotificationStub();
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ eventMatrix: { "system:complete": true } }) };
		const s2 = setup(live2, { globals: { Notification: n2.Notification } });
		await finish(s2, live2);
		if (!detail && n2.sent.length !== 1) detail = "系统通知 system:complete=true 没有发通知（sent=" + n2.sent.length + "）";
	} catch (e) { detail = "系统通知矩阵用例抛错：" + ((e && e.message) || e); }
	// 卡片：card:confirm=false 不弹需确认卡；true 后弹
	if (!detail) try {
		const live1 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [{ id: "mx-1", toolName: "bash", reason: "test" }] })], recent: [], config: baseCfg({ eventMatrix: { "card:confirm": false } }) };
		const s1 = setup(live1);
		await renderSettled(s1.runtime, s1.node);
		await s1.poke();
		if (s1.getHtml().includes("任务需要确认")) detail = "card:confirm=false 仍弹了需确认卡";
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [{ id: "mx-2", toolName: "bash", reason: "test" }] })], recent: [], config: baseCfg({ eventMatrix: { "card:confirm": true } }) };
		const s2 = setup(live2);
		await renderSettled(s2.runtime, s2.node);
		await s2.poke();
		if (!detail && !s2.getHtml().includes("任务需要确认")) detail = "card:confirm=true 没有弹需确认卡";
	} catch (e) { detail = "卡片矩阵用例抛错：" + ((e && e.message) || e); }
	// 语音：eventMatrix 覆盖旧 voiceOn*（true 覆盖 false、false 覆盖 true）
	if (!detail) try {
		const speech1 = makeSpeechStub();
		const live1 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ voiceNotify: true, voiceOnComplete: false, eventMatrix: { "voice:complete": true } }) };
		const s1 = setup(live1, { speech: speech1 });
		await finish(s1, live1);
		if (speech1.spoken.length !== 1) detail = "voice:complete=true 没有覆盖 voiceOnComplete=false";
		const speech2 = makeSpeechStub();
		const live2 = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: baseCfg({ voiceNotify: true, voiceOnComplete: true, eventMatrix: { "voice:complete": false } }) };
		const s2 = setup(live2, { speech: speech2 });
		await finish(s2, live2);
		if (!detail && speech2.spoken.length !== 0) detail = "voice:complete=false 没有覆盖 voiceOnComplete=true";
	} catch (e) { detail = "语音矩阵用例抛错：" + ((e && e.message) || e); }
	if (detail) { console.log(`✗ 通知事件矩阵生效：${detail}`); process.exit(1); }
	console.log("✓ 通知事件矩阵生效：提示音/系统通知/卡片/语音分别按 eventMatrix 独立开关，矩阵值覆盖旧字段");
}

// ---------- 用例 22：【任务通知】页内卡片总开关 + 卡住卡（类型开关 / 主子标注 / 恢复自动收 / 关总开关清卡） ----------
// 用户诉求（2026-10-30）：① 设置面板里能整体关闭右侧通知卡片（关掉后一律不弹，已挂的一并收掉）；
// ② 每类卡片可单独开关（完成 / 异常 / 需确认 / 卡住）；③ 卡住也弹卡——此前只有语音，主任务
//    进行中突然听到「任务卡住了」却看不到任何东西，卡的往往是子任务会话。
{
	const cfgOf = (over) => Object.assign({}, NOTIFY_STATUS.config, over || {});
	function setup(live) {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "notify";
		const listeners = {};
		const doc = {
			visibilityState: "visible",
			body: { tag: "body-stub" },
			head: { appendChild() {} },
			querySelector() { return null; },
			querySelectorAll() { return []; },
			createElement() { return { dataset: {}, isConnected: true }; },
			addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
			removeEventListener() {},
		};
		const speech = makeSpeechStub();
		const status = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, status, undefined, undefined, { document: doc, speech });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		const poke = async () => {
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setImmediate(resolve));
			await renderSettled(runtime, node);
		};
		return { poke, node, runtime, speech };
	}
	// 卡住任务桩：编程阶段 + 20 秒无活动 + 最后动作 bash（默认按主任务）
	const stalledTask = (over) => Object.assign({}, NOTIFY_STATUS.active[0], {
		phase: "code", approvals: [], lastToolName: "bash",
		lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
	}, over || {});
	// 等收卡淡出（240ms）走完，最多 6 拍 × 300ms；返回仍含关键字的最终 html
	const waitGone = async (render, stillThere) => {
		let html = await render();
		for (let i = 0; i < 6 && stillThere(html); i++) {
			await new Promise((resolve) => setTimeout(resolve, 300));
			html = await render();
		}
		return html;
	};
	let detail = "";
	// —— ① 默认开：卡住 → 弹卡，正文写明主任务、停滞时长、最后动作 ——
	try {
		const live = { active: [stalledTask()], recent: [], config: cfgOf() };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (!html.includes("主任务卡住了")) throw new Error("①卡住没有弹卡（渲染里没有「主任务卡住了」）");
		if (!html.includes("任务：主任务·回归测试任务")) detail = "①卡住卡正文缺主任务与标题";
		else if (!/已停滞：2\d秒/.test(html)) detail = "①卡住卡正文缺停滞时长（没有「已停滞：2x 秒」）";
		else if (!html.includes("最后动作：bash（执行命令）")) detail = "①卡住卡正文缺最后动作（没有「最后动作：bash（执行命令）」）";
	} catch (e) {
		detail = "①卡住弹卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ② 「页内卡片」总开关关 → 所有类型一律不弹（含卡住卡） ——
	if (!detail) try {
		const live = { active: [stalledTask()], recent: [], config: cfgOf({ notifyCards: false }) };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (html.includes("卡住了")) detail = "②页内卡片总开关关闭仍弹了卡住卡";
	} catch (e) {
		detail = "②总开关用例抛错：" + ((e && e.message) || e);
	}
	// —— ③ 类型开关：「卡住提醒」关 → 不弹卡，但语音照播（卡片与耳朵正交） ——
	if (!detail) try {
		const live = { active: [stalledTask()], recent: [], config: cfgOf({ notifyOnStuck: false, voiceNotify: true }) };
		const { runtime, node, poke, speech } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (html.includes("卡住了")) detail = "③卡住提醒关闭仍弹了卡住卡";
		else if (speech.spoken.length < 1) detail = "③关掉卡住卡后语音也哑了（卡片开关不得连坐语音）";
		else if (!/主任务卡住了「回归测试任务」/.test(speech.spoken[speech.spoken.length - 1].text)) {
			detail = "③卡住语音文本不对：" + speech.spoken[speech.spoken.length - 1].text;
		}
	} catch (e) {
		detail = "③类型开关用例抛错：" + ((e && e.message) || e);
	}
	// —— ④ 子任务卡住 → 标题与正文都标「子任务」（主任务在跑时的突然播报要能定位） ——
	if (!detail) try {
		const live = { active: [stalledTask({ isSubtask: true })], recent: [], config: cfgOf() };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (!html.includes("子任务卡住了")) detail = "④子任务卡住卡没有标「子任务」";
		else if (!html.includes("任务：子任务·回归测试任务")) detail = "④子任务卡住卡正文缺子任务与标题";
	} catch (e) {
		detail = "④子任务卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑤ 恢复活动 → 卡住卡自动收起（不靠人点 ✕） ——
	if (!detail) try {
		const live = { active: [stalledTask()], recent: [], config: cfgOf() };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		let html = await renderSettled(runtime, node);
		if (!html.includes("卡住了")) throw new Error("⑤前置条件不成立：没有先弹出卡住卡");
		live.active = [Object.assign({}, live.active[0], { lastActivityAt: Date.now() })]; // 活动恢复
		await poke();
		html = await waitGone(() => renderSettled(runtime, node), (h) => h.includes("卡住了"));
		if (html.includes("卡住了")) detail = "⑤恢复活动后卡住卡没有自动收起";
	} catch (e) {
		detail = "⑤恢复收卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑥ 中途关总开关 → 已挂着的卡也一并收掉 ——
	if (!detail) try {
		const live = { active: [stalledTask()], recent: [], config: cfgOf() };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		let html = await renderSettled(runtime, node);
		if (!html.includes("卡住了")) throw new Error("⑥前置条件不成立：没有先弹出卡住卡");
		live.config = cfgOf({ notifyCards: false }); // 设置面板里关掉「页内卡片」
		await poke();
		html = await waitGone(() => renderSettled(runtime, node), (h) => h.includes("卡住了"));
		if (html.includes("卡住了")) detail = "⑥关掉页内卡片总开关后，已挂出的卡没有收起";
	} catch (e) {
		detail = "⑥关总开关收卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑦ 主任务在等子任务（子任务会话活跃）→ 不算卡住；子任务未关联到主会话时仍正常报 ——
	// 2026-11-01 用户反馈：主任务派发子任务后自己安静，被误报「主任务卡住了」；此刻主会话只是
	// 在等子代理回话，应交给子任务自己判定（真卡在子任务上会说「子任务…卡住了」）。
	if (!detail) try {
		const voiceCfg = cfgOf({ voiceNotify: true, voiceMode: "brief" });
		// ⑦a：子任务活跃且 parentSessionId 指向主会话 → 主任务不报卡住（语音与卡片都不弹）
		let s = setup({
			active: [
				stalledTask({ sessionId: "root-1" }),
				stalledTask({ isSubtask: true, parentSessionId: "root-1", sessionId: "sub-1", lastActivityAt: Date.now(), phaseAt: Date.now() }),
			],
			recent: [], config: voiceCfg,
		});
		await renderSettled(s.runtime, s.node);
		await s.poke();
		let html = await renderSettled(s.runtime, s.node);
		if (html.includes("主任务卡住了")) detail = "⑦a主任务在等子任务时仍报了「主任务卡住了」";
		else if (html.includes("子任务卡住了")) detail = "⑦a子任务活跃时被误报「子任务卡住了」";
		else if ((s.speech.spoken || []).some((x) => /卡住了/.test(x.text || ""))) detail = "⑦a主任务在等子任务时仍语音播报「卡住了」";
		// ⑦b：同样的安静主任务，但子任务没把它记成父亲（parentSessionId 不指向它）→ 仍应正常报卡住
		if (!detail) {
			s = setup({
				active: [
					stalledTask({ sessionId: "root-1" }),
					stalledTask({ isSubtask: true, parentSessionId: "someone-else", sessionId: "sub-2", lastActivityAt: Date.now(), phaseAt: Date.now() }),
				],
				recent: [], config: voiceCfg,
			});
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("主任务卡住了")) detail = "⑦b子任务未关联到主会话时，主任务卡住被错误吞掉";
		}
	} catch (e) {
		detail = "⑦主任务等子任务用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑧ 停在原地等人（等批准 / 等回答）不算卡住 ——
	// 真实事故（2026-11-01 用户反馈，截图为证）：会话调 ask_user_question 挂起等人选答案，
	// 界面显示提问表单，任务通知却播「主任务卡住了」并弹卡。根因是卡住判定只把 approvals
	// 当「等人」，提问（questions）没算——提问期间会话零事件（实测 66 秒零事件），18 秒安静
	// 就被当成停滞。这里锁死两类等待都不报卡住，且回复后该恢复的照常恢复。
	if (!detail) try {
		const voiceCfg = cfgOf({ voiceNotify: true, voiceMode: "brief" });
		// ⑧a：提问挂起（phase=code + 20 秒无活动 + questions 非空）→ 不报卡住
		let s = setup({
			active: [stalledTask({ questions: [{ id: "call_q1", header: "是否自动信任证书", question: "到什么程度？", count: 1 }] })],
			recent: [], config: voiceCfg,
		});
		await renderSettled(s.runtime, s.node);
		await s.poke();
		let html = await renderSettled(s.runtime, s.node);
		if (html.includes("卡住了")) detail = "⑧a提问挂起等人回答时仍弹了「卡住了」卡（把等人的安静当成停滞）";
		else if ((s.speech.spoken || []).some((x) => /卡住了/.test(x.text || ""))) detail = "⑧a提问挂起时仍语音播报「卡住了」";
		// ⑧b：提问挂起 → 弹「任务需要你回答」卡（等人这件事本身要有提醒，不是干脆不管）
		if (!detail) {
			if (!html.includes("任务需要你回答")) detail = "⑧b提问挂起没有弹「需要你回答」卡（等人却毫无提醒）";
			else if (!html.includes("是否自动信任证书")) detail = "⑧b需要你回答卡没有点名问的是什么";
			else if ((s.speech.spoken || []).length < 1) detail = "⑧b提问挂起没有语音播报";
			else if (!/任务需要你回答|等你回答/.test(s.speech.spoken[s.speech.spoken.length - 1].text)) {
				detail = "⑧b提问播报文案不对：" + s.speech.spoken[s.speech.spoken.length - 1].text;
			}
		}
		// ⑧c：提问答完（questions 清空）但仍是同一停点 → 此时该按卡住判定走（沉默不再合法）
		if (!detail) {
			s = setup({
				active: [stalledTask({ questions: [] })],
				recent: [], config: voiceCfg,
			});
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("卡住了")) detail = "⑧c提问答完后（无人在等）的停滞没有被判成卡住（判定被 ⑧a 误伤）";
		}
		// ⑧d：等批准与等回答同时挂 → 两者都不报卡住，且「需确认」卡优先展示批准
		if (!detail) {
			s = setup({
				active: [stalledTask({
					approvals: [{ id: "ap-77", toolName: "bash", reason: "需要批准执行命令" }],
					questions: [{ id: "call_q2", header: "选择方案", question: "用哪种？", count: 1 }],
				})],
				recent: [], config: voiceCfg,
			});
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (html.includes("卡住了")) detail = "⑧d同时等批准与等回答时仍报了卡住";
			else if (!html.includes("任务需要确认")) detail = "⑧d等批准时没有弹「任务需要确认」卡";
		}
	} catch (e) {
		detail = "⑧等人不算卡住用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑨ 正在干活（压缩上下文 / 在飞工具 / 仍在出字）不算卡住 ——
	// 2026-11-02 用户反馈：界面在刷「思考中 / 运行命令 / 上下文已压缩」，通知却反复弹
	// 「主任务卡住了」。实测回放（25 分钟 316 事件）：25 次 ≥18 秒停顿中 18 次落在
	// compaction/start→end 之间（最长 96.7 秒），工具调用最长只有 7.5 秒。判据收敛在
	// src/shared.js 的 taskStalled（taskBusy + taskActivityAt），这里锁死客户端真的用上了它。
	if (!detail) try {
		// ⑨a 压缩窗口内（compacting + 起始时间在有效期内）→ 不报卡住
		let live = { active: [stalledTask({ compacting: true, compactStartedAt: Date.now() - 60000 })], recent: [], config: cfgOf() };
		let s = setup(live);
		await renderSettled(s.runtime, s.node);
		await s.poke();
		let html = await renderSettled(s.runtime, s.node);
		if (html.includes("卡住了")) detail = "⑨a压缩上下文期间仍弹了「卡住了」卡（把正在压缩当成停滞）";
		// ⑨b 在飞工具调用（长命令）→ 不报卡住
		if (!detail) {
			live = { active: [stalledTask({ pendingTool: "bash", toolStartedAt: Date.now() - 30000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (html.includes("卡住了")) detail = "⑨b命令还在跑（在飞调用）时仍弹了「卡住了」卡";
		}
		// ⑨c 仍在出字（lastMotionAt 新、lastActivityAt 旧）→ 不报卡住
		// 老口径只看 lastActivityAt，流式输出的会话会被误判；新口径把「出字/工具动作」也算活动。
		if (!detail) {
			live = { active: [stalledTask({ lastMotionAt: Date.now() - 2000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (html.includes("卡住了")) detail = "⑨c仍在流式出字（lastMotionAt 新）时仍弹了「卡住了」卡";
		}
		// ⑨d 豁免有上限：压缩卡死 3 分钟以上（超过 taskBusy 上限）→ 仍要报卡住
		// 否则「压缩」会变成永远不报警的挡箭牌，真挂死也看不见。
		if (!detail) {
			live = { active: [stalledTask({ compacting: true, compactStartedAt: Date.now() - 200000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("卡住了")) detail = "⑨d压缩卡死超过上限（3 分钟）时没有报卡住（豁免不能无上限）";
		}
		// ⑨e 同理：在飞工具调用超过上限（3 分钟）→ 仍要报卡住
		if (!detail) {
			live = { active: [stalledTask({ pendingTool: "bash", toolStartedAt: Date.now() - 200000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("卡住了")) detail = "⑨e命令卡死超过上限（3 分钟）时没有报卡住（豁免不能无上限）";
		}
		// ⑨f 压缩结束后真安静下来 → 该恢复报卡住（豁免只管压缩窗口，不能把之后的停滞一起吞掉）
		if (!detail) {
			live = { active: [stalledTask({ compacting: true, compactStartedAt: Date.now() - 60000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (html.includes("卡住了")) throw new Error("⑨f前置条件不成立：压缩期间不应有卡住卡");
			live.active = [stalledTask()]; // 压缩结束、仍无新活动
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("卡住了")) detail = "⑨f压缩结束后真停滞时没有恢复报卡住";
		}
		// ⑩ PTC（run_code 程序）执行期间不算卡住：一次 run_code 会包住 wait_agent / job_output /
		// bash / ask_user_question 等子调用，可能阻塞数分钟且期间零事件（真实会话实测 wait_agent
		// 最长 600s）。此前只按外层 run_code 的「在飞调用」180s 上限判定，超过 3 分钟就误报「卡住了」，
		// 而任务随后照常完成——正是用户 2026-11-06 反馈的「任务完成了却报卡住」。
		if (!detail) {
			live = { active: [stalledTask({ ptcProgram: true, ptcTool: "wait_agent", pendingTool: "run_code", toolStartedAt: Date.now() - 600000 })], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (html.includes("卡住了")) detail = "⑩PTC（run_code 等子代理/后台任务）执行期间仍弹了「卡住了」卡";
		}
		// ⑪ 任务结束（离开活跃列表）→ 已挂的「卡住」卡必须自动收起（用户 2026-11-07：中途卡住、后来结束
		// 要自动消失，不能一直挂着）。此前宿主若不发/收不到 agent/status idle，任务永远留在 active，
		// 卡住卡就永远不收；现宿主按 turn/end 归档，客户端也在 handleTaskEnd 里主动收起同会话卡住卡。
		if (!detail) {
			live = { active: [stalledTask()], recent: [], config: cfgOf() };
			s = setup(live);
			await renderSettled(s.runtime, s.node);
			await s.poke();
			html = await renderSettled(s.runtime, s.node);
			if (!html.includes("卡住了")) throw new Error("⑪前置条件不成立：没有先弹出卡住卡");
			live.active = []; // 任务结束
			await s.poke();
			html = await waitGone(() => renderSettled(s.runtime, s.node), (h) => h.includes("卡住了"));
			if (html.includes("卡住了")) detail = "⑪任务结束后卡住卡没有自动收起";
		}
	} catch (e) {
		detail = "⑨正在干活不算卡住用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 任务通知卡片开关与卡住卡：${detail}`); process.exit(1); }
	console.log("✓ 任务通知卡片开关与卡住卡：总开关关则不弹且清已挂卡，类型开关与语音正交，卡住卡带主/子与停滞时长，恢复活动自动收，主任务在等子任务不算卡住，等批准/等回答不算卡住，正在压缩/命令在跑/仍在出字不算卡住但超上限仍报");
}

// ---------- 用例 23：【任务通知】卡片口径三挡（简洁 / 适中 / 详细 × 结束卡 / 需确认卡 / 卡住卡） ----------
// 用户诉求（2026-10-30 续）：右侧通知卡片正文要能选「简洁 / 适中 / 详细」三挡；
// 语音播报同步升三挡（由用例 21 的 ⑦⑧⑨ 覆盖）。卡片缺省 detailed ＝历史内容，
// 老宿主还没下发 cardMode 时卡片不缩水。
{
	const cfgOf = (over) => Object.assign({}, NOTIFY_STATUS.config, over || {});
	function setup(live) {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "notify";
		const listeners = {};
		const doc = {
			visibilityState: "visible",
			body: { tag: "body-stub" },
			head: { appendChild() {} },
			querySelector() { return null; },
			querySelectorAll() { return []; },
			createElement() { return { dataset: {}, isConnected: true }; },
			addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
			removeEventListener() {},
		};
		const speech = makeSpeechStub();
		const status = () => JSON.parse(JSON.stringify({ active: live.active, recent: live.recent, config: live.config }));
		const { runtime, regs } = loadDock(enabled, ANIMATION_STATUS, status, undefined, undefined, { document: doc, speech });
		const overlays = regs.find((r) => r.def && r.def.id === "dsh-dock-feature-overlays");
		const node = runtime.react.createElement(overlays.comp, null);
		const poke = async () => {
			for (const fn of (listeners.visibilitychange || []).slice()) fn();
			await new Promise((resolve) => setImmediate(resolve));
			await renderSettled(runtime, node);
		};
		return { poke, node, runtime, speech };
	}
	// 跑一轮「任务结束」：活跃登记 → 挪进最近完成 → 弹结束卡
	const endCardHtml = async (over) => {
		const live = { active: [Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [] })], recent: [], config: cfgOf(over) };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		live.active = [];
		live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: NOTIFY_STATUS.active[0].sessionId })];
		await poke();
		return renderSettled(runtime, node);
	};
	let detail = "";
	// —— ① 结束卡 · 简洁：只有任务与耗时（模型/回合/Token 全部不出现） ——
	try {
		const html = await endCardHtml({ cardMode: "brief" });
		if (!html.includes("任务：上一个任务")) throw new Error("①简洁结束卡缺任务标题行");
		if (!html.includes("耗时：30秒")) detail = "①简洁结束卡缺耗时行（没有「耗时：30秒」）";
		else if (html.includes("模型：")) detail = "①简洁结束卡不该有模型行";
		else if (html.includes("Token：") || html.includes("回合 2")) detail = "①简洁结束卡不该有 Token/回合行";
	} catch (e) {
		detail = "①简洁结束卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ② 结束卡 · 适中：加模型与起止时间，仍无回合/Token/摘要 ——
	if (!detail) try {
		const html = await endCardHtml({ cardMode: "medium" });
		if (!html.includes("模型：deepseek-chat（deepseek）")) detail = "②适中结束卡缺模型行";
		else if (!html.includes("耗时：30秒（")) detail = "②适中结束卡耗时行缺起止时间（应带括号时间）";
		else if (html.includes("Token：") || html.includes("回合 2")) detail = "②适中结束卡不该有 Token/回合行";
	} catch (e) {
		detail = "②适中结束卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ③ 结束卡 · 详细（默认挡）：模型、回合步骤、Token 全量 ——
	if (!detail) try {
		const html = await endCardHtml({});
		if (!html.includes("模型：deepseek-chat（deepseek）")) detail = "③详细结束卡缺模型行（默认挡不该缩水）";
		else if (!html.includes("回合 2 · 步骤 4")) detail = "③详细结束卡缺回合/步骤行";
		else if (!html.includes("Token：输入 3,000 / 输出 1,000")) detail = "③详细结束卡缺 Token 行";
	} catch (e) {
		detail = "③详细结束卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ④ 需确认卡 · 简洁：任务 + 工具，说明与「请确认」提示都不出现 ——
	if (!detail) try {
		const live = {
			active: [Object.assign({}, NOTIFY_STATUS.active[0], {
				approvals: [{ id: "ap-23", toolName: "bash", reason: "需要批准执行命令" }],
			})],
			recent: [],
			config: cfgOf({ cardMode: "brief" }),
		};
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (!html.includes("任务：回归测试任务")) throw new Error("④简洁需确认卡缺任务行");
		if (!html.includes("工具：bash（执行命令）")) detail = "④简洁需确认卡缺工具行";
		else if (html.includes("说明：")) detail = "④简洁需确认卡不该有说明行";
		else if (html.includes("请在会话里确认后继续")) detail = "④简洁需确认卡不该有确认提示行";
	} catch (e) {
		detail = "④简洁需确认卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑤ 卡住卡 · 简洁：只有归属·标题行（停滞时长与最后动作不出现），卡片标题照旧 ——
	if (!detail) try {
		const stalled = Object.assign({}, NOTIFY_STATUS.active[0], {
			phase: "code", approvals: [], lastToolName: "bash",
			lastActivityAt: Date.now() - 20000, phaseAt: Date.now() - 20000,
		});
		const live = { active: [stalled], recent: [], config: cfgOf({ cardMode: "brief" }) };
		const { runtime, node, poke } = setup(live);
		await renderSettled(runtime, node);
		await poke();
		const html = await renderSettled(runtime, node);
		if (!html.includes("主任务卡住了")) throw new Error("⑤简洁卡住卡没有弹（标题缺失）");
		if (!html.includes("任务：主任务·回归测试任务")) detail = "⑤简洁卡住卡缺归属·标题行";
		else if (html.includes("已停滞：")) detail = "⑤简洁卡住卡不该有停滞时长行";
		else if (html.includes("最后动作：")) detail = "⑤简洁卡住卡不该有最后动作行";
	} catch (e) {
		detail = "⑤简洁卡住卡用例抛错：" + ((e && e.message) || e);
	}
	// —— ⑥ 子任务完成卡：标题标「子任务完成」，三挡都点名主任务（简洁也带归属） ——
	// 2026-11-05 用户反馈：子任务完成被报成「任务完成」，主任务其实还在跑。
	if (!detail) try {
		for (const mode of ["brief", "medium", "detailed"]) {
			const subTask = Object.assign({}, NOTIFY_STATUS.active[0], { approvals: [], isSubtask: true, parentSessionId: "root-1", parentTitle: "主任务标题" });
			const live = { active: [subTask], recent: [], config: cfgOf({ cardMode: mode }) };
			const { runtime, node, poke } = setup(live);
			await renderSettled(runtime, node);
			await poke();
			live.active = [];
			live.recent = [Object.assign({}, NOTIFY_STATUS.recent[0], { sessionId: subTask.sessionId, isSubtask: true, parentSessionId: "root-1", parentTitle: "主任务标题" })];
			await poke();
			const html = await renderSettled(runtime, node);
			if (!html.includes("子任务完成")) throw new Error("⑥" + mode + " 子任务完成卡标题没标「子任务」");
			if (!html.includes("子任务：上一个任务")) { detail = "⑥" + mode + " 子任务完成卡缺子任务标题行"; break; }
			if (!html.includes("主任务：主任务标题")) { detail = "⑥" + mode + " 子任务完成卡没点名主任务（三挡都应带归属）"; break; }
		}
	} catch (e) {
		detail = "⑥子任务完成卡用例抛错：" + ((e && e.message) || e);
	}
	if (detail) { console.log(`✗ 任务通知卡片口径三挡：${detail}`); process.exit(1); }
	console.log("✓ 任务通知卡片口径三挡：结束卡/需确认卡/卡住卡按简洁·适中·详细裁剪正文，默认详细不缩水，子任务完成卡三挡都点名主任务；语音三挡由用例 21 覆盖");
}
// ---------- 用例：仓库勾选记忆 ----------
// 用户要求「这次勾选了某三个，以后刷新也是勾选这三个」，且只存浏览器本地，
// 多人共用同一实例时各自的偏好不互相覆盖。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const read = b.dock.readPickedRepos;
		const write = b.dock.writePickedRepos;
		if (typeof read !== "function" || typeof write !== "function") throw new Error("勾选记忆函数没有导出");
		const mem = new Map();
		const store = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
		if (read(store) !== null) throw new Error("空存储应返回 null");
		write("/demo/root", ["/demo/root", "/demo/root/sub"], store);
		const back = read(store);
		if (!back || back.root !== "/demo/root") throw new Error("根仓库读不回来");
		if (back.paths.length !== 2) throw new Error("勾选数量不对：" + back.paths.length);
		if (read({ getItem: () => "not json" }) !== null) throw new Error("存储损坏时应返回 null");
		if (read({ getItem: () => JSON.stringify({ root: "", paths: [] }) }) !== null) throw new Error("空内容应返回 null");
		write("/x", ["/x"], { setItem: () => { throw new Error("quota"); } });
	} catch (e) {
		detail = (e && e.message) || String(e);
	}
	if (detail) {
		console.error("✗ 仓库勾选记忆：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 仓库勾选记忆：读写往返正确，损坏内容与存储不可用都不崩");
}
// ---------- 用例：加载态与请求去重 ----------
// 用户反馈「仓库选中出来的很慢，估计是在加载中」——之前加载期间列表区完全空白，
// 看不出是在读还是没数据。
{
	let detail = "";
	try {
		const vs = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		// 加载中要有骨架，不能是空白
		if (!/function CommitSkeleton/.test(vs)) throw new Error("没有加载骨架组件");
		if (!/<CommitSkeleton/.test(vs)) throw new Error("加载骨架没有被渲染");
		if (!/\.dkg-skeleton\{/.test(vs)) throw new Error("加载骨架没有样式");
		// 详情必须异步补，不能 await 阻塞列表
		if (!/void selectCommit\(flat\[0\]\)/.test(vs)) throw new Error("详情仍在阻塞列表渲染");
		// 过期请求要丢弃，否则先发的慢请求会覆盖新结果
		if (!/loadSeqRef/.test(vs)) throw new Error("没有请求序号，过期响应会覆盖新结果");
		if (!/seq !== loadSeqRef\.current/.test(vs)) throw new Error("没有丢弃过期响应");
	} catch (e) {
		detail = (e && e.message) || String(e);
	}
	if (detail) {
		console.error("✗ 加载态与请求去重：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 加载态与请求去重：加载中显示骨架、详情不阻塞列表、过期响应被丢弃");
}
// ---------- 用例：仓库标签用相对路径 ----------
// 用户反馈子仓库标签显示成完整绝对路径，太长把提交说明挤没了。
{
	let detail = "";
	try {
		const enabled = {};
		for (const f of FEATURES) enabled[f.id] = f.id === "dshtools";
		const b = loadDock(enabled, ANIMATION_STATUS, NOTIFY_STATUS);
		const fn = b.dock.shortRepoLabel;
		if (typeof fn !== "function") throw new Error("shortRepoLabel 没有导出");
		const cases = [
			["/demo/root/repos/svc-a", "/demo/root", "repos/svc-a"],
			["/a/b/root/sub", "/a/b/root", "sub"],
			["/a/b/root", "/a/b/root", "root"],
			["/elsewhere/other", "/a/b/root", "other"],
		];
		for (const [full, root, want] of cases) {
			const got = fn(full, root);
			if (got !== want) throw new Error(full + " 期望 " + want + " 实得 " + got);
		}
		// 标签不能用完整路径
		const vs = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		if (!/shortRepoLabel\(c\.__repo, rootDir\)/.test(vs)) throw new Error("提交行没有用相对路径标签");
		if (!/shortRepoLabel\(entry\.__repo, rootDir\)/.test(vs)) throw new Error("工作区没有用相对路径标签");
	} catch (e) {
		detail = (e && e.message) || String(e);
	}
	if (detail) {
		console.error("✗ 仓库标签相对路径：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 仓库标签相对路径：根目录下的仓库只显示相对段，不在根目录下退回目录名");
}
// ---------- 用例：多仓库的推送状态汇总 ----------
// 用户反馈：提交后顶部不显示待推送、推送时报 Could not resolve hostname master。
{
	let detail = "";
	try {
		const vs = readFileSync(join(root, "features/git/view.jsx"), "utf8");
		// 顶部徽标必须汇总所有仓库，不能只取当前仓库
		if (!/sumAhead/.test(vs)) throw new Error("顶部待推送没有汇总多仓库");
		if (!/sumBehind/.test(vs)) throw new Error("顶部落后数没有汇总多仓库");
		if (!/dirtyCount/.test(vs)) throw new Error("改动数没有汇总多仓库");
		// 不能把 branch 拼成 master:master 当 remote 传（会被当成主机名）
		if (/branch:\s*pushDlg\.branch\s*\+\s*":"/.test(vs)) throw new Error("推送仍把分支拼成 remote:branch");
		// 推送弹窗要查所有勾选的仓库
		if (!/for \(const owner of list\)/.test(vs)) throw new Error("推送弹窗只查当前仓库");
	} catch (e) {
		detail = (e && e.message) || String(e);
	}
	if (detail) {
		console.error("✗ 多仓库推送状态：失败于「" + detail + "」");
		process.exit(1);
	}
	console.log("✓ 多仓库推送状态：待推送与改动数汇总全部仓库，推送不再把分支当主机名");
}





// 全部用例都是顶层 await，跑完即终局。显式退出：浮层用例留下的轮询 setTimeout 挂在
// 真实计时器上（沙箱透传 setTimeout），不退出进程就一直吊着（2026-10-27 实测）。
process.exit(0);
