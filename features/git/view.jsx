// dsh-dock · 功能模块【Git 管理】· 客户端视图
//
// 形态（按用户 2026-11-28 的要求重做）：
//   1. **不再是功能坞里的一个菜单**——功能坞面板里没有它；
//   2. 入口在【DSH功能】页里的一个开关「Git 管理面板」：打开后
//      - DSH 右侧抽屉（ui-sidebar-right）里多一个「Git」页签，默认显示**当前会话目录**的仓库；
//      - 「工作区文件」的目录 / 文件右键里多一条「查看 Git 历史」，点了直接定位到那个路径所在的仓库；
//   3. 不依赖任何原生目录选择弹窗——服务器部署（无桌面）同样可用：目录从会话目录与右键路径来，
//      也可以在面板里手填绝对路径。
//
// Host 通信见 features/git/host.js 与 features/git/rpc.js。所有请求都走文档相对路径，
// 兼容反向代理的子路径挂载。
import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { stateOf } from "../../src/shared.js";
import { valueOf, ensureLoaded as ensureDshtoolsLoaded, subscribe as subscribeDshtools } from "../dshtools/view.jsx";
import {
	rpc, fmtAgo, fmtTime, fmtDateTime, truncate, shortRefs, currentSessionDir, pickDirectory,
} from "./rpc.js";

// ---------- 差异渲染 ----------
// 一个 hunk = 头部 + 若干行；行按 kind（+/−/空格）上色，带新旧行号。
function DiffHunk(props) {
	const h = props.hunk;
	let oldNo = h.oldStart;
	let newNo = h.newStart;
	return (
		<div className="dkg-hunk">
			<div className="dkg-hunk-head">{h.header}</div>
			{h.lines.map((line, i) => {
				const isAdd = line.kind === "+";
				const isDel = line.kind === "-";
				const oldLabel = isAdd ? "" : String(oldNo++);
				const newLabel = isDel ? "" : String(newNo++);
				return (
					<div key={i} className={"dkg-line" + (isAdd ? " add" : isDel ? " del" : "")}>
						<span className="dkg-ln">{oldLabel}</span>
						<span className="dkg-ln">{newLabel}</span>
						<span className="dkg-sign">{isAdd ? "+" : isDel ? "−" : " "}</span>
						<span className="dkg-code">{line.text || " "}</span>
					</div>
				);
			})}
		</div>
	);
}

// 单个文件的差异卡：标题（路径 + 状态 + 增删）+ 各 hunk；点标题折叠。
function DiffFile(props) {
	const f = props.file;
	const [open, setOpen] = useState(props.defaultOpen !== false);
	const statusLabel = f.status === "added" ? "新增" : f.status === "deleted" ? "删除" : f.status === "renamed" ? "重命名" : "修改";
	return (
		<div className={"dkg-file" + (open ? " open" : "")}>
			<button type="button" className="dkg-file-head" onClick={() => setOpen((v) => !v)}>
				<span className="dkg-caret">{open ? "▾" : "▸"}</span>
				<span className="dkg-file-path" title={f.path}>{f.path}</span>
				{f.oldPath && f.oldPath !== f.path ? <span className="dkg-file-old" title={f.oldPath}>← {f.oldPath}</span> : null}
				<span className={"dkg-tag " + f.status}>{statusLabel}</span>
				<span className="dkg-add">+{f.additions}</span>
				<span className="dkg-del">−{f.deletions}</span>
			</button>
			{open ? (
				f.binary ? (
					<div className="dkg-note">二进制文件，不显示逐行差异。</div>
				) : f.hunks.length === 0 ? (
					<div className="dkg-note">没有可显示的差异（可能只是文件模式变化）。</div>
				) : (
					<div className="dkg-diff">
						{f.hunks.map((h, i) => <DiffHunk key={i} hunk={h} />)}
					</div>
				)
			) : null}
		</div>
	);
}

// 变更文件树：按目录层级折叠成树，点击选中某个文件。
function buildTree(files) {
	const root = { name: "", path: "", dirs: new Map(), files: [] };
	for (const f of files) {
		const parts = f.path.split("/");
		let node = root;
		for (let i = 0; i < parts.length - 1; i++) {
			const name = parts[i];
			if (!node.dirs.has(name)) {
				node.dirs.set(name, { name, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] });
			}
			node = node.dirs.get(name);
		}
		node.files.push(f);
	}
	return root;
}

function FileTree(props) {
	const tree = useMemo(() => buildTree(props.files || []), [props.files]);
	const [collapsed, setCollapsed] = useState({});
	const toggle = (path) => setCollapsed((prev) => Object.assign({}, prev, { [path]: !prev[path] }));
	const render = (node, depth) => {
		const out = [];
		for (const dir of node.dirs.values()) {
			const key = "d:" + dir.path;
			const isCollapsed = !!collapsed[dir.path];
			out.push(
				<button type="button" key={key} className="dkg-tree-row dir" style={{ paddingLeft: (depth * 12 + 6) + "px" }} onClick={() => toggle(dir.path)}>
					<span className="dkg-caret">{isCollapsed ? "▸" : "▾"}</span>
					<span className="dkg-tree-name">{dir.name}</span>
				</button>,
			);
			if (!isCollapsed) out.push(...render(dir, depth + 1));
		}
		for (const f of node.files) {
			const selected = props.selected === f.path;
			out.push(
				<button type="button" key={"f:" + f.path} className={"dkg-tree-row file" + (selected ? " on" : "")} style={{ paddingLeft: (depth * 12 + 18) + "px" }} onClick={() => props.onSelect(f.path)} title={f.path}>
					<span className="dkg-tree-name">{f.path.split("/").pop()}</span>
					<span className="dkg-add">+{f.additions}</span>
					<span className="dkg-del">−{f.deletions}</span>
				</button>,
			);
		}
		return out;
	};
	return <div className="dkg-tree">{render(tree, 0)}</div>;
}


// ---------- 列定义 ----------
/**
 * 提交表格的列。
 *
 * 为什么要数据驱动：用户要求「列可以勾选，不勾的默认藏起来」。硬编码 6 个 span 的话，
 * 隐藏一列还得同步改 grid-template-columns，否则表头与行会错位。
 * 这里把「标识 / 标题 / 宽度 / 能否隐藏」放一处，渲染与列宽都从它派生。
 *
 * `fixed: true` 的列（分支图与说明）不允许隐藏——说明是主列，藏了表格就没意义了。
 */
export const COMMIT_COLUMNS = [
	{ id: "graph", title: "", width: "12px", fixed: true },
	{ id: "subject", title: "说明", width: "minmax(0,1fr)", fixed: true },
	{ id: "refs", title: "引用", width: "64px" },
	{ id: "author", title: "作者", width: "78px" },
	{ id: "date", title: "日期", width: "56px" },
	{ id: "datetime", title: "日期时间", width: "132px" },
];

/** 默认显示哪些列：用户要「不勾的默认硬藏」，所以日期时间默认不显示。 */
export const DEFAULT_VISIBLE_COLUMNS = ["graph", "subject", "refs", "author", "date"];

/**
 * 由可见列集合算出 grid 列宽。
 * @param {string[]} visible 可见列 id
 * @returns {string} 可直接用于 grid-template-columns 的值
 */
export function columnsTemplate(visible) {
	const set = new Set(Array.isArray(visible) ? visible : []);
	// 固定列始终参与布局，其余按可见性
	const parts = COMMIT_COLUMNS
		.filter((c) => c.fixed || set.has(c.id))
		.map((c) => c.width);
	return parts.join(" ");
}

/**
 * 勾选/取消勾选参与查询的仓库。
 *
 * 关键：允许取消**当前仓库**。用户就是要去掉父仓库只看子仓库；
 * 之前查询列表写成 [当前仓库].concat(勾选的子仓库)，当前仓库被强制包含，取消勾选毫无效果。
 * 但至少要留一个——全空就没东西可查了。
 * @param {string[]} prev 当前选中集合
 * @param {string} path 要切换的仓库
 * @param {string} current 当前仓库（prev 为空时的初始值）
 * @returns {string[]} 新的选中集合
 */
export function toggleRepoSelection(prev, path, current) {
	const list = Array.isArray(prev) && prev.length > 0 ? prev : [current].filter(Boolean);
	if (list.includes(path)) {
		const next = list.filter((p) => p !== path);
		return next.length > 0 ? next : list;
	}
	return list.concat(path);
}

// ---------- 提交列表 ----------
// 提交表格的一行：分支图 | 说明 | 引用 | 作者 | 日期（与表头同列宽，GoLand Log 表格的形态）
function CommitRow(props) {
	const c = props.commit;
	const refs = shortRefs(c.refs);
	// 可见列由调用方决定（列勾选菜单）；未传时全部显示
	const visible = Array.isArray(props.visibleCols) ? props.visibleCols : null;
	const show = (id) => (visible ? visible.includes(id) : true);
	return (
		<div
			className={"dkg-tr" + (props.active ? " on" : "")}
			role="row"
			tabIndex={-1}
			onClick={() => props.onSelect(c)}
			onKeyDown={(ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); props.onSelect(c); } }}
			title={c.subject}
		>
			<span className="dkg-td graph" aria-hidden="true">
				<span className="dkg-graph-line" />
				<span className="dkg-graph-dot" />
			</span>
			<span className="dkg-td subject">
				{/* 多仓库合并展示时标出这条提交属于哪个仓库，否则分不清 */}
				{c.__repo ? <span className="dkg-repo-tag" title={c.__repo}>{c.__repo.split("/").filter(Boolean).pop()}</span> : null}
				<span className="dkg-commit-subject">{c.subject}</span>
				{refs.length > 0 ? (
					<span className="dkg-commit-refs">
						{refs.map((r) => <span key={r} className={"dkg-ref" + (/^(origin|upstream)\//.test(r) ? " remote" : "")}>{r}</span>)}
					</span>
				) : null}
			</span>
			{show("refs") ? (
				<span className="dkg-td refs">
					{refs.length === 0 ? <span className="dkg-muted">—</span> : null}
				</span>
			) : null}
			{show("author") ? <span className="dkg-td author" title={c.authorEmail}>{c.author}</span> : null}
			{show("date") ? <span className="dkg-td date" title={fmtTime(c.authorDate)}>{fmtAgo(c.authorDate)}</span> : null}
			{show("datetime") ? <span className="dkg-td datetime" title={fmtTime(c.authorDate)}>{fmtDateTime(c.authorDate)}</span> : null}
		</div>
	);
}

// ---------- 历史页 ----------
function HistoryPane(props) {
	const { repo, refs } = props;
	const repoOptions = Array.isArray(props.repos) ? props.repos : [];
	// 参与查询的仓库集合（完整，含当前仓库）。
	// 取消勾选当前仓库后它就不该再被查——所以这里直接用选中集合，不再强制拼上 repo。
	const pickedRepos = Array.isArray(props.selectedRepos) && props.selectedRepos.length > 0
		? props.selectedRepos
		: [repo];
	// 用 join 做稳定的依赖键：props.selectedRepos 每次渲染都是新数组，
	// 直接进 useCallback 依赖会让 load 每帧重建、effect 反复触发并互相取消。
	const repoKey = pickedRepos.join("\u0000");
	const [commits, setCommits] = useState([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [search, setSearch] = useState("");
	const [author, setAuthor] = useState("");
	const [path, setPath] = useState(props.initialPath || "");
	const [branch, setBranch] = useState("");
	const [limit, setLimit] = useState(100);
	const [since, setSince] = useState("");
	const [until, setUntil] = useState("");
	// 提交人：下拉候选 + 当前选择（空串表示不限）
	const [authors, setAuthors] = useState([]);
	const [authorPick, setAuthorPick] = useState("");
	// 多仓库时按仓库分组展示
	const [groups, setGroups] = useState([]);
	// 可见列：默认按 DEFAULT_VISIBLE_COLUMNS（日期时间默认藏起来）
	const [visibleCols, setVisibleCols] = useState(DEFAULT_VISIBLE_COLUMNS);
	const [colMenu, setColMenu] = useState(false);
	const showCol = (id) => visibleCols.includes(id);
	const toggleCol = (id) => {
		const col = COMMIT_COLUMNS.find((c) => c.id === id);
		if (!col || col.fixed) return;
		setVisibleCols((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : prev.concat(id));
	};
	const [selected, setSelected] = useState(null);
	const [detail, setDetail] = useState(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [activeFile, setActiveFile] = useState("");

	const load = useCallback(async () => {
		if (!repo) return;
		setLoading(true);
		setError("");
		// 参与查询的仓库：当前仓库 + 勾选的子仓库
		// 查询集合 = 勾选集合。用户取消当前仓库后，历史里就不该再出现它的提交。
		const repoList = repoKey.split("\u0000").filter(Boolean);
		if (repoList.length === 0) { setLoading(false); return; }
		const common = {
			limit, search: search.trim(), author: authorPick || author.trim(),
			path: path.trim(), branch: branch || undefined,
			since: since || undefined, until: until || undefined,
		};
		try {
			// 单仓走 repo 字段只是省一层数组；这里必须用 repoList[0]，
			// 不能写死成当前仓库——用户取消当前仓库后只剩子仓库时，
			// 写死会让历史仍然查父仓库（这就是「取消勾选没反应」的另一半原因）。
			const data = repoList.length === 1
				? await rpc("commits", Object.assign({ repo: repoList[0] }, common))
				: await rpc("commits", Object.assign({ repos: repoList }, common));
			const results = (data && data.results) || [];
			// 单仓失败不拖垮其它仓库：只标记该仓库
			const ok = results.filter((r) => r && r.ok !== false);
			const failed = results.filter((r) => r && r.ok === false);
			setGroups(ok.map((r) => ({ repo: r.repo, commits: r.commits || [] })));
			const flat = [];
			for (const r of ok) {
				for (const c of (r.commits || [])) flat.push(Object.assign({ __repo: r.repo }, c));
			}
			// 多仓合并时按时间倒序，保持「最新在上」的直觉
			if (repoList.length > 1) {
				flat.sort((a, b) => String(b.authorDate).localeCompare(String(a.authorDate)));
			}
			setCommits(flat);
			if (failed.length > 0) setError(failed.map((r) => r.repo + "：" + (r.error || "读取失败")).join("；"));
			if (flat.length > 0) selectCommit(flat[0]);
			else { setSelected(null); setDetail(null); }
		} catch (e) {
			setCommits([]);
			setGroups([]);
			setError((e && e.message) || String(e));
		} finally {
			setLoading(false);
		}
	}, [repo, repoKey, limit, search, author, authorPick, path, branch, since, until]);

	const selectCommit = async (c) => {
		setSelected(c);
		setDetailLoading(true);
		setActiveFile("");
		try {
			// 多仓库合并展示时，每条提交带着自己的仓库（__repo）。
			// 必须用它的仓库，不能写死成当前仓库——取消勾选当前仓库后，
			// 列表里的提交属于子仓库，拿父仓库去查那个提交号会报 fatal: bad object。
			const owner = c.__repo || repo;
			const data = await rpc("commit", { repo: owner, sha: c.sha });
			setDetail(data && data.commit);
		} catch (e) {
			setDetail({ error: (e && e.message) || String(e) });
		} finally {
			setDetailLoading(false);
		}
	};

	useEffect(() => {
		if (!repo) return;
		const timer = setTimeout(() => { load(); }, 200);
		return () => clearTimeout(timer);
	}, [load]);

	// 提交人下拉候选：仓库变了就重新拉一次（失败不影响主流程，退化成手输）
	useEffect(() => {
		if (!repo) return;
		let stopped = false;
		rpc("authors", { repo })
			.then((data) => { if (!stopped) setAuthors((data && data.authors) || []); })
			.catch(() => { if (!stopped) setAuthors([]); });
		return () => { stopped = true; };
	}, [repo]);

	// 键盘上下选提交：表格类界面必须能用方向键走，否则要一直摸鼠标
	const onListKeyDown = (ev) => {
		if (commits.length === 0) return;
		const index = selected ? commits.findIndex((c) => c.sha === selected.sha) : -1;
		if (ev.key === "ArrowDown") {
			ev.preventDefault();
			const next = commits[Math.min(commits.length - 1, index + 1)];
			if (next) selectCommit(next);
		} else if (ev.key === "ArrowUp") {
			ev.preventDefault();
			const prev = commits[Math.max(0, index - 1)];
			if (prev) selectCommit(prev);
		} else if (ev.key === "Home") {
			ev.preventDefault();
			selectCommit(commits[0]);
		} else if (ev.key === "End") {
			ev.preventDefault();
			selectCommit(commits[commits.length - 1]);
		}
	};

	const localBranches = (refs && refs.local) || [];
	const remoteBranches = (refs && refs.remote) || [];
	const tags = (refs && refs.tags) || [];
	const diffFiles = (detail && detail.diff && detail.diff.files) || [];
	const shownFiles = activeFile ? diffFiles.filter((f) => f.path === activeFile) : diffFiles;

	// 两个可拖的比例：
	//   mainPct   —— 列表区与详情区之间（抽屉上下堆叠时决定详情整块多高）
	//   detailPct —— 详情内部「差异 / 说明」之间
	// GoLand 这两处都能拖，用户要的正是这个。
	const [mainPct, setMainPct] = useState(50);
	const [detailPct, setDetailPct] = useState(50);
	// 拖动基准容器：必须精确指给分隔条，让它自己去猜祖先很容易猜错
	// （分隔条外面那层 slot 只有 10px 高，拿它当基准算出来的比例完全失真）。
	const bodyRef = useRef(null);
	const detailRef = useRef(null);

	return (
		<div className="dkg-body" ref={bodyRef} style={{ "--dkg-main-pct": mainPct + "%", "--dkg-detail-pct": detailPct + "%", "--dkg-cols": columnsTemplate(visibleCols) }}>
			{/* 左栏：分支 / 远端 / 标签（GoLand 的 Branches 弹出对应物） */}
			<div className="dkg-side">
				<button type="button" className={"dkg-side-item" + (branch === "" ? " on" : "")} onClick={() => setBranch("")}>
					<span className="dkg-side-icon">◈</span>
					<span className="dkg-ellipsis">HEAD（当前分支）</span>
				</button>
				<div className="dkg-side-group">
					<div className="dkg-side-title">本地</div>
					{localBranches.map((b) => (
						<button type="button" key={b.full} className={"dkg-side-item" + (branch === b.name ? " on" : "")} onClick={() => setBranch(b.name)} title={b.subject}>
							<span className="dkg-side-icon">⎇</span>
							<span className="dkg-ellipsis">{b.name}</span>
						</button>
					))}
				</div>
				{remoteBranches.length > 0 ? (
					<div className="dkg-side-group">
						<div className="dkg-side-title">远端</div>
						{remoteBranches.map((b) => (
							<button type="button" key={b.full} className={"dkg-side-item" + (branch === b.name ? " on" : "")} onClick={() => setBranch(b.name)} title={b.subject}>
								<span className="dkg-side-icon remote">☁</span>
								<span className="dkg-ellipsis">{b.name}</span>
							</button>
						))}
					</div>
				) : null}
				{tags.length > 0 ? (
					<div className="dkg-side-group">
						<div className="dkg-side-title">标签</div>
						{tags.slice().reverse().map((t) => (
							<button type="button" key={t.full} className={"dkg-side-item" + (branch === t.name ? " on" : "")} onClick={() => setBranch(t.name)} title={t.subject}>
								<span className="dkg-side-icon tag">◆</span>
								<span className="dkg-ellipsis">{t.name}</span>
							</button>
						))}
					</div>
				) : null}
			</div>

			{/* 中栏：筛选条 + 提交表格（GoLand 的 Log 表格：分支图 | 说明 | 作者 | 日期） */}
			<div className="dkg-mid">
				<div className="dkg-toolbar">
					<input className="dkg-input" value={search} placeholder="搜索关键词（说明 / 哈希）" onChange={(e) => setSearch(e.target.value)} />
					{/* 提交人：有候选就用下拉，取不到就退化成手输 */}
					{authors.length > 0 ? (
						<select className="dkg-select" value={authorPick} onChange={(e) => setAuthorPick(e.target.value)} title="按提交人筛选">
							<option value="">全部提交人</option>
							{authors.map((a) => (
								<option key={a.name} value={a.name}>{a.name}（{a.count}）</option>
							))}
						</select>
					) : (
						<input className="dkg-input sm" value={author} placeholder="提交人" onChange={(e) => setAuthor(e.target.value)} />
					)}
					<input className="dkg-input sm" value={path} placeholder="路径" onChange={(e) => setPath(e.target.value)} />
					{/* 时间段：两端都可空，只填一端也能用 */}
					<input className="dkg-input sm" type="date" value={since} onChange={(e) => setSince(e.target.value)} title="起始日期（含）" />
					<span className="dkg-hint">→</span>
					<input className="dkg-input sm" type="date" value={until} onChange={(e) => setUntil(e.target.value)} title="结束日期（含）" />
					{/* 子仓库多选：收进下拉，和时间选择器排在一起 */}
					{repoOptions.length > 1 ? (
						<RepoPicker
							repos={repoOptions}
							selected={pickedRepos}
							current={repo}
							onToggle={props.onToggleRepo}
							onOnlyCurrent={props.onOnlyCurrent}
							onSelectAll={props.onSelectAll}
						/>
					) : null}
					<select className="dkg-select" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
						<option value={50}>50</option>
						<option value={100}>100</option>
						<option value={200}>200</option>
						<option value={500}>500</option>
					</select>
					{/* 列勾选：不勾的列直接不渲染（不是隐藏后留白） */}
					<div className="dkg-colpick">
						<button
							type="button"
							className="dkg-icon-btn"
							onClick={() => setColMenu(!colMenu)}
							title="选择要显示的列"
						>▤</button>
						{colMenu ? (
							<div className="dkg-colpick-menu" role="listbox" aria-multiselectable="true">
								{COMMIT_COLUMNS.map((c) => (
									<button
										type="button"
										key={c.id}
										role="option"
										aria-selected={c.fixed || showCol(c.id)}
										disabled={!!c.fixed}
										className={"dkg-colpick-row" + ((c.fixed || showCol(c.id)) ? " on" : "") + (c.fixed ? " locked" : "")}
										title={c.fixed ? "该列不可隐藏" : "点击切换显示"}
										onClick={() => toggleCol(c.id)}
									>
										<span className="dkg-chip-check" aria-hidden="true">{(c.fixed || showCol(c.id)) ? "☑" : "☐"}</span>
										<span>{c.title || "（分支图）"}</span>
									</button>
								))}
							</div>
						) : null}
					</div>
					<button type="button" className="dkg-icon-btn" onClick={load} disabled={loading} title="刷新">{loading ? "…" : "⟳"}</button>
				</div>
				{branch ? (
					<div className="dkg-filter-tag">
						分支：{branch}
						<button type="button" className="dkg-link" onClick={() => setBranch("")}>清除</button>
					</div>
				) : null}
				{error ? <div className="dkg-error">{error}</div> : null}

				{/* 表头：按可见列渲染，与行共用同一套列宽 */}
				<div className="dkg-thead">
					{COMMIT_COLUMNS.filter((c) => c.fixed || showCol(c.id)).map((c) => (
						<span key={c.id} className={"dkg-th " + c.id}>{c.title}</span>
					))}
				</div>
				<div className="dkg-commits" tabIndex={0} onKeyDown={onListKeyDown} role="grid" aria-label="提交列表">
					{commits.length === 0 && !loading ? <div className="dkg-note">没有匹配的提交。</div> : null}
					{commits.map((c, i) => (
						<CommitRow key={c.sha} commit={c} index={i} visibleCols={visibleCols} active={selected && selected.sha === c.sha} onSelect={selectCommit} />
					))}
				</div>
			</div>

			{/* 列表与详情之间的分隔条：抽屉里上下堆叠时，整块详情的高度由它拖动决定 */}
			<div className="dkg-splitter-slot dkg-splitter-main">
				<DragSplitter value={mainPct} onChange={setMainPct} min={20} max={85} containerRef={bodyRef} />
			</div>

			{/* 右栏：详情按上下分区（GoLand 的 Commit 面板：上方差异、下方说明），可拖动 */}
			<div className="dkg-detail" ref={detailRef}>
				{!selected ? <div className="dkg-note">选择左侧一条提交查看详情。</div> : null}
				{selected && detailLoading ? <div className="dkg-note">读取中…</div> : null}
				{detail && detail.error ? <div className="dkg-error">{detail.error}</div> : null}
				{detail && !detail.error && !detailLoading ? (
					<>
						{/* 上方：变更文件与逐行差异 */}
						<div className="dkg-detail-diff">
							{diffFiles.length > 0 ? (
								<div className="dkg-detail-split">
									<FileTree files={diffFiles} selected={activeFile} onSelect={(p) => setActiveFile(activeFile === p ? "" : p)} />
									<div className="dkg-diffs">
										{activeFile ? <button type="button" className="dkg-link" onClick={() => setActiveFile("")}>显示全部文件</button> : null}
										{shownFiles.map((f) => <DiffFile key={f.path} file={f} defaultOpen={!!activeFile || diffFiles.length <= 3} />)}
										{detail.diff && detail.diff.truncated ? <div className="dkg-note">差异过大，已截断显示。</div> : null}
									</div>
								</div>
							) : <div className="dkg-note">这条提交没有可显示的差异。</div>}
						</div>

						{/* 分区条：上下拖动改下方说明区高度 */}
						<div className="dkg-splitter-slot">
							<DragSplitter value={detailPct} onChange={setDetailPct} min={15} max={85} containerRef={detailRef} />
						</div>

						{/* 下方：提交信息（哈希 / 作者 / 时间 / 正文） */}
						<div className="dkg-detail-msgbox">
							<div className="dkg-detail-subject">{detail.subject}</div>
							<div className="dkg-detail-meta">
								<span className="dkg-sha">{detail.sha}</span>
								{detail.parents && detail.parents.length > 1 ? <span className="dkg-tag">合并提交</span> : null}
								<span>{detail.author} &lt;{detail.authorEmail}&gt;</span>
								<span>{fmtTime(detail.authorDate)}</span>
								<span className="dkg-add">+{detail.additions}</span>
								<span className="dkg-del">−{detail.deletions}</span>
							</div>
							{detail.body ? <pre className="dkg-detail-msg">{detail.body}</pre> : null}
						</div>
					</>
				) : null}
			</div>
		</div>
	);
}

// ---------- 工作区页 ----------
// 三组：已暂存 / 未暂存 / 未跟踪。勾选文件加入或移出暂存区；
// 提交前先「预览变更」，看到完整差异再确认提交，提交后可一键推送。
function WorktreePane(props) {
	const { repo, status, onRefresh } = props;
	const [checked, setChecked] = useState({});
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [preview, setPreview] = useState(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const [result, setResult] = useState(null);
	const [activeFile, setActiveFile] = useState("");

	const entries = (status && status.entries) || [];
	const staged = entries.filter((e) => e.staged);
	const unstaged = entries.filter((e) => !e.staged && !e.untracked);
	const untracked = entries.filter((e) => e.untracked);

	const toggle = (path) => setChecked((prev) => Object.assign({}, prev, { [path]: !prev[path] }));
	const toggleAll = (list) => {
		const allOn = list.length > 0 && list.every((e) => checked[e.path]);
		const next = Object.assign({}, checked);
		for (const e of list) next[e.path] = !allOn;
		setChecked(next);
	};

	const doStage = async (paths, unstage) => {
		if (paths.length === 0) return;
		setBusy(unstage ? "取消暂存…" : "暂存中…");
		setError("");
		try {
			await rpc("stage", { repo, paths, unstage: unstage === true, confirm: true });
			setChecked({});
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	const loadPreview = async () => {
		setPreviewLoading(true);
		setError("");
		setActiveFile("");
		try {
			const data = await rpc("diff", { repo, staged: true });
			setPreview(data);
		} catch (e) {
			setError((e && e.message) || String(e));
			setPreview(null);
		} finally {
			setPreviewLoading(false);
		}
	};

	const doCommit = async () => {
		if (!message.trim()) { setError("请先填写提交说明"); return; }
		if (staged.length === 0) { setError("暂存区为空，先勾选要提交的文件"); return; }
		setBusy("提交中…");
		setError("");
		try {
			const data = await rpc("create-commit", { repo, message: message.trim(), confirm: true });
			setResult(data && data.commit);
			setMessage("");
			setPreview(null);
			setChecked({});
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	const doPush = async () => {
		setBusy("推送中…");
		setError("");
		try {
			const data = await rpc("push", { repo, confirm: true });
			setResult({ pushed: true, output: data && data.output });
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	const previewFiles = (preview && preview.files) || [];
	const shownPreview = activeFile ? previewFiles.filter((f) => f.path === activeFile) : previewFiles;

	const group = (title, list, stagedGroup) => (
		<div className="dkg-wt-group">
			<div className="dkg-wt-head">
				<label className="dkg-check">
					<input type="checkbox" checked={list.length > 0 && list.every((e) => checked[e.path])} onChange={() => toggleAll(list)} />
					<span>{title}</span>
					<span className="dkg-hint">{list.length}</span>
				</label>
				{list.length > 0 ? (
					<button type="button" className="dkg-link" disabled={!!busy} onClick={() => {
						const paths = list.filter((e) => checked[e.path]).map((e) => e.path);
						doStage(paths.length > 0 ? paths : list.map((e) => e.path), stagedGroup);
					}}>
						{stagedGroup ? "全部取消暂存" : "全部暂存"}
					</button>
				) : null}
			</div>
			{list.length === 0 ? <div className="dkg-note dkg-wt-empty">无</div> : list.map((e) => (
				<label key={e.path} className={"dkg-wt-item" + (checked[e.path] ? " on" : "")}>
					<input type="checkbox" checked={!!checked[e.path]} onChange={() => toggle(e.path)} />
					<span className="dkg-wt-code">{e.index}{e.worktree}</span>
					<span className="dkg-ellipsis" title={e.origPath ? (e.origPath + " → " + e.path) : e.path}>{e.path}</span>
					<span className="dkg-wt-actions">
						{stagedGroup ? (
							<button type="button" className="dkg-link" disabled={!!busy} onClick={(ev) => { ev.preventDefault(); doStage([e.path], true); }}>取消暂存</button>
						) : (
							<button type="button" className="dkg-link" disabled={!!busy} onClick={(ev) => { ev.preventDefault(); doStage([e.path], false); }}>暂存</button>
						)}
					</span>
				</label>
			))}
		</div>
	);

	return (
		<div className="dkg-wt">
			<div className="dkg-wt-files">
				{group("已暂存", staged, true)}
				{group("未暂存", unstaged, false)}
				{group("未跟踪", untracked, false)}
				{entries.length === 0 ? <div className="dkg-note">工作区干净，没有可提交的改动。</div> : null}
			</div>
			<div className="dkg-wt-commit">
				<textarea
					className="dkg-textarea"
					rows={4}
					value={message}
					placeholder="提交说明（第一行是标题，空一行后可写正文）"
					onChange={(e) => setMessage(e.target.value)}
				/>
				<div className="dkg-wt-actions">
					<button type="button" className="dkg-btn" onClick={loadPreview} disabled={!!busy || staged.length === 0}>
						{previewLoading ? "读取中…" : "预览变更"}
					</button>
					<button type="button" className="dkg-btn primary" onClick={doCommit} disabled={!!busy || staged.length === 0 || !message.trim()}>
						提交
					</button>
					<button type="button" className="dkg-btn" onClick={doPush} disabled={!!busy || (status && status.ahead === 0)} title={status && status.ahead === 0 ? "没有待推送的提交" : "推送到远端"}>
						{status && status.ahead > 0 ? "推送 " + status.ahead + " 个提交" : "推送"}
					</button>
				</div>
				{busy ? <div className="dkg-hint">{busy}</div> : null}
				{error ? <div className="dkg-error">{error}</div> : null}
				{result && result.pushed ? (
					<div className="dkg-ok">
						推送完成{result.output ? "：" + truncate(result.output, 200) : ""}
					</div>
				) : null}
				{result && result.subject ? (
					<div className="dkg-ok">已提交 {result.shortSha}：{truncate(result.subject, 80)}</div>
				) : null}
				{preview ? (
					<div className="dkg-preview">
						<div className="dkg-preview-head">
							<span>提交预览：{previewFiles.length} 个文件</span>
							<button type="button" className="dkg-link" onClick={() => { setPreview(null); setActiveFile(""); }}>收起</button>
						</div>
						<div className="dkg-detail-split">
							<FileTree files={previewFiles} selected={activeFile} onSelect={(p) => setActiveFile(activeFile === p ? "" : p)} />
							<div className="dkg-diffs">
								{shownPreview.map((f) => <DiffFile key={f.path} file={f} defaultOpen={!!activeFile || previewFiles.length <= 3} />)}
							</div>
						</div>
					</div>
				) : null}
			</div>
		</div>
	);
}




/**
 * 把百分比夹到 [min, max]。
 * 单独提出来是为了能脱离 React 直接测——拖动与键盘两条路径都要用它。
 * @param {number} value 目标百分比
 * @param {number} [min] 下限
 * @param {number} [max] 上限
 * @returns {number} 夹取后的值
 */
export function clampPercent(value, min, max) {
	const lo = typeof min === "number" ? min : 15;
	const hi = typeof max === "number" ? max : 85;
	const n = Number(value);
	if (!Number.isFinite(n)) return lo;
	return Math.min(hi, Math.max(lo, Math.round(n)));
}

/**
 * 分隔条的键盘步进：算出按键后的新百分比。
 * @param {string} key 按键名
 * @param {number} value 当前百分比
 * @param {number} [min] 下限
 * @param {number} [max] 上限
 * @returns {number|null} 新值；该键不处理时返回 null
 */
export function splitterStep(key, value, min, max) {
	const lo = typeof min === "number" ? min : 15;
	const hi = typeof max === "number" ? max : 85;
	if (key === "ArrowUp") return clampPercent(value + 2, lo, hi);
	if (key === "ArrowDown") return clampPercent(value - 2, lo, hi);
	if (key === "Home") return lo;
	if (key === "End") return hi;
	return null;
}


/**
 * 拖动换算：根据指针位移算出新的比例。
 *
 * 为什么用**增量**而不是「指针到容器底部的绝对距离」：
 * 绝对距离会读当前布局，而布局又被这次拖动改变，形成反馈环——
 * 拖动改高度 → 布局变 → 量到新高度 → 值再变 → 布局再变，表现为抖动与「自动掉落」。
 * 增量只与指针走了多远有关，与布局此刻长什么样无关，因此不会自激。
 *
 * @param {number} startValue 起拖时的比例（%）
 * @param {number} deltaY 指针相对起点的纵向位移（像素，向下为正）
 * @param {number} containerHeight 起拖时容器的高度（像素）
 * @param {number} [min] 下限
 * @param {number} [max] 上限
 * @returns {number} 新的比例（%），已夹在上下限内
 */
export function dragToPercent(startValue, deltaY, containerHeight, min, max) {
	const lo = typeof min === "number" ? min : 15;
	const hi = typeof max === "number" ? max : 85;
	if (!(containerHeight > 0)) return clampPercent(startValue, lo, hi);
	const deltaPct = (deltaY / containerHeight) * 100;
	// 指针下移 → 下方区域变矮 → 比例减小
	return clampPercent(startValue - deltaPct, lo, hi);
}


/**
 * 子仓库多选下拉。
 *
 * 为什么不做平铺 chips：仓库一多（父目录下十几个）就占掉三四行高度，
 * 把提交列表挤得只剩几条；而且那个位置离筛选器很远，不像一组控件。
 * 收进下拉后只占一个按钮的宽度，展开才看清单。
 *
 * @param {{ repos: Array, selected: string[], current: string, onToggle: (p: string) => void, onOnlyCurrent: () => void }} props
 */
function RepoPicker(props) {
	const { repos, selected, current, onToggle, onOnlyCurrent, onSelectAll } = props;
	const [open, setOpen] = useState(false);
	const rootRef = useRef(null);

	// 点外面关闭：下拉必须能随手关掉，否则挡住列表
	useEffect(() => {
		if (!open) return;
		const onDown = (ev) => {
			const root = rootRef.current;
			if (root && ev.target && !root.contains(ev.target)) setOpen(false);
		};
		const onKey = (ev) => { if (ev.key === "Escape") setOpen(false); };
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const picked = selected.length > 0 ? selected : [current];
	// 标签要说实话：取消当前仓库后只剩子仓库，还说「当前仓库」会误导
	const onlyCurrent = picked.length === 1 && picked[0] === current;
	const label = onlyCurrent ? "当前仓库" : (picked.length + " 个仓库");

	return (
		<div className="dkg-repopick" ref={rootRef}>
			<button
				type="button"
				className={"dkg-repopick-btn" + (picked.length > 1 ? " on" : "")}
				onClick={() => setOpen(!open)}
				title={picked.join("\n")}
			>
				<span>仓库：{label}</span>
				<span className="dkg-caret" aria-hidden="true">{open ? "▴" : "▾"}</span>
			</button>
			{open ? (
				<div className="dkg-repopick-menu" role="listbox" aria-multiselectable="true">
					{/* 全选 / 取消全选：仓库多的时候逐个点太慢，两个动作都得有 */}
					<div className="dkg-repopick-all">
						<button
							type="button"
							className="dkg-repopick-allbtn"
							onClick={() => onSelectAll(repos.map((r) => r.path))}
							title="勾选全部仓库"
						>
							☑ 全选
						</button>
						<button
							type="button"
							className="dkg-repopick-allbtn"
							onClick={() => onSelectAll([current])}
							title="只保留当前仓库"
						>
							☐ 取消全选
						</button>
					</div>
					{repos.map((r) => {
						const checked = picked.includes(r.path);
						return (
							<button
								type="button"
								key={r.path}
								role="option"
								aria-selected={checked}
								className={"dkg-repopick-row" + (checked ? " on" : "")}
								title={r.path}
								onClick={() => onToggle(r.path)}
							>
								<span className="dkg-chip-check" aria-hidden="true">{checked ? "☑" : "☐"}</span>
								<span className="dkg-ellipsis">{r.isRoot ? (r.name + "（当前目录）") : r.relPath}</span>
								<span className="dkg-hint">{r.branch}{r.dirty > 0 ? " · " + r.dirty : ""}</span>
							</button>
						);
					})}
					{picked.length > 1 ? (
						<button type="button" className="dkg-repopick-foot" onClick={onOnlyCurrent}>只看当前仓库</button>
					) : null}
				</div>
			) : null}
		</div>
	);
}

// ---------- 可拖动的分隔条 ----------
/**
 * 一条可拖动的分隔条：按住上下拖，改变上下两块的高度比例。
 *
 * 为什么不用 CSS resize：原生 `resize: vertical` 只对 textarea 这类元素有效，
 * 且样式在各浏览器不一致；这里需要的是「拖动分隔条改布局比例」，所以自己实现。
 *
 * @param {{ value: number, onChange: (next: number) => void, min?: number, max?: number }} props
 *   value 是下方区域的高度百分比（0~100）。
 */
export function DragSplitter(props) {
	const { value, onChange } = props;
	const min = typeof props.min === "number" ? props.min : 15;
	const max = typeof props.max === "number" ? props.max : 85;
	const [dragging, setDragging] = useState(false);
	const boxRef = useRef(null);

	/**
	 * 一次拖动会话的固定基准。
	 *
	 * 关键：**起拖时测一次容器，整个拖动过程不再重新测量**。
	 * 之前每帧都读 getBoundingClientRect 并据此反算比例，形成反馈环：
	 * 拖动改高度 → 布局变 → 量到的新高度又参与计算 → 值再变 → 布局再变。
	 * 表现为抖动、拖不准、松手后位置「自动掉落」。
	 *
	 * 另外也不能用 parentElement：分隔条外面还有一层 .dkg-splitter-slot，
	 * 它的高度只有分隔条本身那么高（约 10px），拿它当基准算出来的比例完全失真。
	 */
	const session = useRef(null);
	const frame = useRef(0);
	const pendingY = useRef(0);
	const latestValue = useRef(value);
	latestValue.current = value;

	/** 找真正参与分配高度的容器：优先用调用方给的 ref，其次向上找有实际高度的祖先。 */
	const resolveContainer = () => {
		const given = props.containerRef && props.containerRef.current;
		if (given) return given;
		let node = boxRef.current;
		while (node && node.parentElement) {
			node = node.parentElement;
			if (node.getBoundingClientRect().height > 60) return node;
		}
		return null;
	};

	const begin = (clientY) => {
		const container = resolveContainer();
		if (!container) return;
		const rect = container.getBoundingClientRect();
		if (rect.height <= 0) return;
		session.current = {
			top: rect.top,
			height: rect.height,
			startY: clientY,
			startValue: clampPercent(latestValue.current, min, max),
		};
		setDragging(true);
	};

	const apply = () => {
		frame.current = 0;
		const s = session.current;
		if (!s) return;
		// 用**位移增量**换算，不用「指针到容器底部的绝对距离」：
		// 增量只跟指针走了多远有关，与布局此刻长什么样无关，因此不会自激。
		// 指针下移 → 下方区域变矮 → 比例减小。
		onChange(dragToPercent(s.startValue, pendingY.current - s.startY, s.height, min, max));
	};

	const moveTo = (clientY) => {
		pendingY.current = clientY;
		// 每帧最多算一次：mousemove 密度远高于渲染帧率，逐条 setState 会明显卡顿
		if (frame.current) return;
		if (typeof requestAnimationFrame === "function") {
			frame.current = requestAnimationFrame(apply);
		} else {
			apply();
		}
	};

	const end = () => {
		session.current = null;
		if (frame.current && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(frame.current);
			frame.current = 0;
		}
		setDragging(false);
	};

	useEffect(() => {
		if (!dragging) return;
		const onMouseMove = (ev) => moveTo(ev.clientY);
		const onTouchMove = (ev) => {
			const t = ev.touches && ev.touches[0];
			if (!t) return;
			// 触摸拖动时阻止页面滚动，否则手指一动页面就跟着滑，分隔条不跟手
			if (typeof ev.preventDefault === "function" && ev.cancelable !== false) ev.preventDefault();
			moveTo(t.clientY);
		};
		const onUp = () => end();
		document.addEventListener("mousemove", onMouseMove);
		document.addEventListener("mouseup", onUp);
		document.addEventListener("touchmove", onTouchMove, { passive: false });
		document.addEventListener("touchend", onUp);
		document.addEventListener("touchcancel", onUp);
		// 拖到窗口外松手、或窗口失焦：必须收尾，否则会一直卡在拖动态
		window.addEventListener("blur", onUp);
		document.body.classList.add("dkg-resizing");
		return () => {
			document.removeEventListener("mousemove", onMouseMove);
			document.removeEventListener("mouseup", onUp);
			document.removeEventListener("touchmove", onTouchMove);
			document.removeEventListener("touchend", onUp);
			document.removeEventListener("touchcancel", onUp);
			window.removeEventListener("blur", onUp);
			document.body.classList.remove("dkg-resizing");
			if (frame.current && typeof cancelAnimationFrame === "function") {
				cancelAnimationFrame(frame.current);
				frame.current = 0;
			}
		};
	}, [dragging, onChange, min, max]);

	// 键盘也能调：可访问性要求分隔条可聚焦、可用方向键调整
	const onKeyDown = (ev) => {
		const next = splitterStep(ev.key, value, min, max);
		if (next === null) return;
		ev.preventDefault();
		onChange(next);
	};

	return (
		<div
			ref={boxRef}
			className={"dkg-splitter" + (dragging ? " dragging" : "")}
			role="separator"
			aria-orientation="horizontal"
			aria-valuenow={value}
			aria-valuemin={min}
			aria-valuemax={max}
			tabIndex={0}
			title="拖动调整高度（也可用方向键）"
			onMouseDown={(ev) => { ev.preventDefault(); begin(ev.clientY); }}
			onTouchStart={(ev) => { const t = ev.touches && ev.touches[0]; if (t) begin(t.clientY); }}
			onKeyDown={onKeyDown}
			onDoubleClick={() => onChange(50)}
		>
			<span className="dkg-splitter-grip" aria-hidden="true" />
		</div>
	);
}

// ---------- 目录浏览器 ----------
// 为什么不直接用系统对话框：uiWorkspace.pickDirectory() 走的是原生 picker，
// 装在服务器上（没有桌面环境）时它根本弹不出来。这里改用 uiWorkspace.listDirectory()，
// 它只需要 Host 有目录读取能力，服务器部署同样可用。
//
// 交互：从当前目录或家目录起浏览 → 点目录进入 → 「上一级」/ 面包屑跳转 →
// 「选这个目录」确认。只列目录，不列文件（我们要的是仓库或父目录）。
export function DirBrowser(props) {
	const ctx = props.ctx;
	const [listing, setListing] = useState(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [showHidden, setShowHidden] = useState(false);
	const [input, setInput] = useState(props.startPath || "");

	const load = useCallback(async (path) => {
		setLoading(true);
		setError("");
		try {
			const uiw = ctx && typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null;
			if (!uiw || typeof uiw.listDirectory !== "function") {
				throw new Error("当前环境没有目录浏览能力（uiWorkspace.listDirectory 不可用）");
			}
			const data = await uiw.listDirectory(path || undefined);
			setListing(data);
			setInput(data && data.path ? data.path : "");
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setLoading(false);
		}
	}, [ctx]);

	useEffect(() => {
		load(props.startPath || "");
	}, [load, props.startPath]);

	const entries = ((listing && listing.entries) || []).filter((e) => showHidden || !e.hidden);
	const crumbs = (listing && listing.crumbs) || [];

	return (
		<div className="dkg-picker">
			<div className="dkg-picker-head">
				<span className="dkg-picker-title">选择目录</span>
				<button type="button" className="dkg-link" onClick={props.onClose}>关闭</button>
			</div>

			{/* 面包屑：从根到当前目录，每一级都可点 */}
			<div className="dkg-crumbs">
				{crumbs.map((c, i) => (
					<button
						type="button"
						key={c.path}
						className={"dkg-crumb" + (i === crumbs.length - 1 ? " on" : "")}
						title={c.path}
						onClick={() => load(c.path)}
					>
						{i === 0 ? (c.name || "/") : c.name}
					</button>
				))}
			</div>

			<div className="dkg-picker-bar">
				<input
					className="dkg-input"
					value={input}
					placeholder="绝对路径"
					spellCheck={false}
					onChange={(e) => setInput(e.target.value)}
					onKeyDown={(e) => { if (e.key === "Enter") load(input.trim()); }}
				/>
				<button type="button" className="dkg-btn" onClick={() => load(input.trim())} disabled={loading}>前往</button>
				<label className="dkg-check">
					<input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
					<span>隐藏项</span>
				</label>
			</div>

			{error ? <div className="dkg-error">{error}</div> : null}

			<div className="dkg-picker-list">
				{loading ? <div className="dkg-note">读取中…</div> : null}
				{!loading && entries.length === 0 && !error ? <div className="dkg-note">这个目录下没有子目录。</div> : null}
				{entries.map((entry) => (
					<button
						type="button"
						key={entry.path}
						className="dkg-picker-row"
						title={entry.path}
						onClick={() => load(entry.path)}
					>
						<span className="dkg-folder">▸</span>
						<span className="dkg-ellipsis">{entry.name}</span>
					</button>
				))}
				{listing && listing.truncated ? <div className="dkg-note">目录过多，只显示了前面一部分。</div> : null}
			</div>

			<div className="dkg-picker-foot">
				<span className="dkg-hint" title={listing && listing.path}>{listing && listing.path ? truncate(listing.path, 60) : ""}</span>
				<button
					type="button"
					className="dkg-btn primary"
					disabled={!listing || loading}
					onClick={() => { if (listing && listing.path) props.onPick(listing.path); }}
				>
					选这个目录
				</button>
			</div>
		</div>
	);
}

// ---------- 主视图（抽屉页签 / 也可独立使用） ----------
// props：
//   repo        直接指定仓库（右键入口传进来，跳过发现）
//   initialPath 仓库内相对路径（右键某个文件时用它预填路径过滤）
//   compact    抽屉里为 true：省掉「包含子目录仓库」那一段，布局更紧凑
export function GitView(props) {
	const ctx = props && props.ctx;
	const [dir, setDir] = useState(props && props.repo ? props.repo : "");
	// 默认开启：当前目录装着一堆仓库（父目录场景）时，子仓库列表要直接可勾选，
	// 否则用户得先找到一个开关才知道「还能一起看」。只有单个仓库时它不产生任何多余 UI。
	const [includeSubdirs, setIncludeSubdirs] = useState(true);
	const [repos, setRepos] = useState([]);
	// 勾选参与历史查询的仓库集合：当前仓库总是包含在内
	// 勾选参与历史查询的仓库集合。
	// 注意：初值必须是空数组而不是 [repo]——repo 此刻还没初始化，
	// 真正参与查询的集合在下面 activeRepos 里派生。
	const [selectedRepos, setSelectedRepos] = useState([]);
	// 全选 / 取消全选：paths 为空或只有当前仓库时即「取消全选」
	const setAllRepos = (paths) => {
		const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
		setSelectedRepos(list.length > 0 ? list : [repo]);
	};
	// 勾选/取消勾选参与查询的仓库。
	// 允许取消当前仓库——用户就是要去掉它只看子仓库；
	// 但至少要留一个，全空就没东西可查了。
	const toggleRepo = (path) => setSelectedRepos((prev) => toggleRepoSelection(prev, path, repo));
	const [repo, setRepo] = useState(props && props.repo ? props.repo : "");
	const [refs, setRefs] = useState(null);
	const [status, setStatus] = useState(null);
	const [tab, setTab] = useState("history");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [note, setError2] = useState("");
	const booted = useRef(false);

	// 首次进入：有 props.repo 就直接用；否则取**本会话**的工作目录
	// （不弹选择框，服务器上也能用）。宿主进程 cwd 只作为最后的兜底。
	useEffect(() => {
		if (booted.current) return;
		booted.current = true;
		let stopped = false;
		rpc("info").then((info) => {
			if (stopped) return;
			const given = props && props.repo;
			const sessionDir = currentSessionDir(ctx, props && props.sessionId);
			// 兜底到宿主进程 cwd 时必须说明，否则用户会以为「路径被写死了」：
			// 面板默认应该跟着会话走，落到进程目录只说明没读到会话目录。
			const start = given || sessionDir || (info && info.defaultDir) || "";
			setDir(start);
			// 调用方已经指定了仓库路径：直接采用，不必再绕一次 resolve。
			// 少了这步的话，repo 要等 resolve 回来才有值，
			// 历史页会先空一屏，resolve 失败时更是彻底空白。
			if (given) setRepo(given);
			if (!given && !sessionDir) {
				setError("没能读到当前会话的工作目录，先显示宿主进程的目录。可以在上方手动填写仓库路径，或点「选择目录…」。");
			}
			if (info && info.available === false) {
				setError("本机没有可用的 git 命令（PATH 里找不到 git），无法读取提交记录。");
			}
		}).catch((e) => { if (!stopped) setError((e && e.message) || String(e)); });
		return () => { stopped = true; };
	}, []);

	// 目录 → 仓库：先尝试把目录本身解析成仓库（右键入口的路径可能就在仓库里）
	/**
	 * 把输入路径解析成仓库。
	 *
	 * 关键行为：目录**本身不是仓库**时不直接报错，而是往下找子目录仓库——
	 * 用户填 /Users/me/develop（一个装着多个仓库的父目录）是常见用法，
	 * 以前这里直接抛「该路径不在任何 Git 仓库内」，等于把最自然的用法堵死了。
	 * 只有「自己不是仓库、下面也没有仓库」才报错。
	 */
	const resolveAndSet = useCallback(async (target) => {
		if (!target) return;
		setLoading(true);
		setError("");
		try {
			const resolved = await rpc("resolve", { path: target });
			setRepo(resolved.repo);
			if (!props || !props.repo) setDir(resolved.repo);
		} catch (e) {
			// 自己不是仓库：扫一遍子目录，有仓库就用第一个，没有才报错
			try {
				const scanned = await rpc("repos", { dir: target, includeSubdirs: true, depth: 3 });
				const list = (scanned && scanned.repos) || [];
				setRepos(list);
				if (list.length > 0) {
					const first = list[0];
					setRepo(first.path);
					if (!props || !props.repo) setDir(first.path);
					return;
				}
			} catch {
				// 扫描也失败：往下走，报原始错误
			}
			setRepos([]);
			setRepo("");
			setError((e && e.message) || String(e));
		} finally {
			setLoading(false);
		}
	}, []);

	// 目录变化后解析仓库（防抖；输入到一半不刷）
	useEffect(() => {
		if (!dir) return;
		let stopped = false;
		const timer = setTimeout(() => { if (!stopped) resolveAndSet(dir); }, 200);
		return () => { stopped = true; clearTimeout(timer); };
	}, [dir, resolveAndSet]);

	// 「包含子目录仓库」时才扫描多仓库
	const scanRepos = useCallback(async (target) => {
		if (!target || !includeSubdirs) { setRepos([]); return; }
		try {
			const data = await rpc("repos", { dir: target, includeSubdirs: true, depth: 3 });
			setRepos((data && data.repos) || []);
		} catch { setRepos([]); }
	}, [includeSubdirs]);

	useEffect(() => { scanRepos(dir); }, [dir, scanRepos]);

	// 仓库变化后拉引用与工作区状态
	const refreshRepo = useCallback(async () => {
		if (!repo) { setRefs(null); setStatus(null); return; }
		try {
			const [r, s] = await Promise.all([rpc("refs", { repo }), rpc("status", { repo })]);
			setRefs(r);
			setStatus(s);
		} catch (e) {
			setError((e && e.message) || String(e));
			setRefs(null);
			setStatus(null);
		}
	}, [repo]);

	useEffect(() => { refreshRepo(); }, [refreshRepo]);

	// 目录选择：优先用内置目录浏览器（服务器也能用），没有该能力时退回原生对话框
	const [picking, setPicking] = useState(false);
	const canBrowse = (() => {
		try {
			const uiw = ctx && typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null;
			return !!(uiw && typeof uiw.listDirectory === "function");
		} catch {
			return false;
		}
	})();
	const pick = async () => {
		if (canBrowse) { setPicking(true); return; }
		// 没有目录浏览能力（旧宿主 / 极简环境）：退回原生对话框
		const chosen = await pickDirectory(ctx);
		if (chosen) setDir(chosen);
	};

	const branch = (refs && refs.branch) || "";
	const ahead = (status && status.ahead) || 0;
	const behind = (status && status.behind) || 0;
	const dirty = status ? (status.stagedCount + status.unstagedCount + status.untrackedCount) : 0;
	const compact = props && props.compact === true;

	return (
		<div className={"dkg" + (compact ? " dkg-compact" : "")}>
			{/* 仓库条：手填路径 + 目录浏览（内置浏览器不依赖系统对话框，服务器也能用） */}
			<div className="dkg-bar">
				<input className="dkg-input" value={dir} placeholder="仓库或父目录的绝对路径" spellCheck={false} onChange={(e) => setDir(e.target.value)} />
				<button type="button" className="dkg-btn" onClick={() => resolveAndSet(dir)} disabled={!dir || loading}>{loading ? "…" : "打开"}</button>
				<button type="button" className="dkg-btn" onClick={pick} title={canBrowse ? "浏览目录（服务器可用）" : "打开系统目录对话框"}>
					{picking ? "浏览中…" : "选择目录…"}
				</button>
			</div>

			{picking ? (
				<DirBrowser
					ctx={ctx}
					startPath={dir}
					onClose={() => setPicking(false)}
					onPick={(chosen) => { setPicking(false); setDir(chosen); resolveAndSet(chosen); }}
				/>
			) : null}

			{!compact ? (
				<div className="dkg-bar">
					<label className="dkg-check">
						<input type="checkbox" checked={includeSubdirs} onChange={(e) => setIncludeSubdirs(e.target.checked)} />
						<span>包含子目录仓库</span>
					</label>
					<span className="dkg-hint">{loading ? "正在解析…" : (repos.length > 0 ? (repos.length + " 个仓库") : "")}</span>
				</div>
			) : null}

			{error ? <div className="dkg-error">{error}</div> : null}

			{repo ? (
				<>
					{/* 当前仓库 + 页签 */}
					<div className="dkg-tabbar">
						<span className="dkg-repo-name" title={repo}>{repo}</span>
						<span className="dkg-badge">{branch || "(分离 HEAD)"}</span>
						{behind > 0 ? <span className="dkg-badge warn">落后 {behind}</span> : null}
						{ahead > 0 ? <span className="dkg-badge ok">待推送 {ahead}</span> : null}
						{dirty > 0 ? <span className="dkg-badge">{dirty} 处改动</span> : null}
						<div className="dkg-tabs">
							<button type="button" className={"dkg-tab" + (tab === "history" ? " on" : "")} onClick={() => setTab("history")}>历史</button>
							<button type="button" className={"dkg-tab" + (tab === "worktree" ? " on" : "")} onClick={() => setTab("worktree")}>工作区{dirty > 0 ? " (" + dirty + ")" : ""}</button>
						</div>
						<button type="button" className="dkg-btn" onClick={refreshRepo}>刷新</button>
					</div>

					{tab === "history"
						? <HistoryPane
							repo={repo}
							repos={repos}
							// 选中集合就是查询集合：取消当前仓库时它真的不查了
							selectedRepos={selectedRepos.length > 0 ? selectedRepos : [repo]}
							currentRepo={repo}
							onToggleRepo={toggleRepo}
							onOnlyCurrent={() => setSelectedRepos([repo])}
							onSelectAll={setAllRepos}
							refs={refs}
							initialPath={props && props.initialPath}
						/>
						: <WorktreePane repo={repo} status={status} onRefresh={refreshRepo} />}
				</>
			) : (
				<div className="dkg-note">正在解析目录所在的仓库…（也可以在上面填一个绝对路径后点「打开」）</div>
			)}
		</div>
	);
}

// ---------- 抽屉页签的对外入口 ----------
/** 页签类型 id：注册 sidebarRightTabs 与 tab body/title 都用它。 */
export const GIT_TAB_ID = "dsh-dock.git";
/** 页签类型 kind：openTab("dsh-dock-git") 用它。 */
export const GIT_TAB_KIND = "dsh-dock-git";
/** 右键菜单图标的插槽键：菜单项的 icon.key 只是索引，图标本身要注册到 contextMenu.icon。 */
export const GIT_ICON_KEY = "dsh-dock.git";
/** 面板名：抽屉页签标题与引导卡片共用。 */
export const GIT_PANEL_NAME = "Git仓库操作";

/**
 * 打开 Git 页签（抽屉里）。
 * @param {object} ctx 客户端 context
 * @param {{ repo?: string, path?: string, sessionId?: string }} target 仓库或路径
 */
export function openGitTab(ctx, target) {
	if (!ctx) return false;
	const sidebar = typeof ctx.get === "function" ? ctx.get("sidebarRight") : ctx.sidebarRight;
	if (!sidebar || typeof sidebar.openTab !== "function") return false;
	const params = {};
	if (target && target.repo) params.repo = target.repo;
	if (target && target.path) params.path = target.path;
	try {
		// openTabIn 能指定会话；没有就退回 openTab（当前会话）
		if (target && target.sessionId && typeof sidebar.openTabIn === "function") {
			sidebar.openTabIn(target.sessionId, GIT_TAB_KIND, { params });
		} else {
			sidebar.openTab(GIT_TAB_KIND, { params });
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * 抽屉页签的正文：从 navigation.params 读 repo / path，交给 GitView。
 * 用 PropsRuntime 的 useTabInfo 拿参数（与官方页签写法一致）。
 */
/**
 * 装配时捕获的客户端 context。
 *
 * 页签正文的 props 里**没有 ctx**（slot 的 GlobalStandardProps 是空接口），
 * 但视图要它去读当前会话目录。所以 installClient 时把 ctx 存下来，正文从这里取。
 */
let dockCtx = null;

export function GitTabBody(props) {
	const tab = props.useTabInfo();
	const params = (tab && tab.tab && tab.tab.navigation && tab.tab.navigation.params) || {};
	const repo = typeof params.repo === "string" ? params.repo : "";
	const path = typeof params.path === "string" ? params.path : "";
	const [target, setTarget] = useState({ repo, path });

	// 同一页签换参数（右键了另一个仓库）时重新定位
	useEffect(() => {
		setTarget({ repo, path });
	}, [repo, path]);

	// ctx 优先用 props 里透传的（测试/独立使用），否则用装配时捕获的
	const ctx = props.ctx || dockCtx;
	// 作用域是 session 的页签，props 里直接有 sessionId——用它查目录，
	// 不能靠「界面上当前那个会话」，否则从不同会话打开会显示同一个目录。
	return <GitView ctx={ctx} repo={target.repo} initialPath={target.path} sessionId={props.sessionId} compact />;
}

/** 页签标题：显示仓库名，没有就显示「Git」。 */
export function GitTabTitle(props) {
	const tab = props.useTabInfo();
	const params = (tab && tab.tab && tab.tab.navigation && tab.tab.navigation.params) || {};
	const repo = typeof params.repo === "string" ? params.repo : "";
	const name = repo ? repo.split("/").filter(Boolean).pop() : "";
	// 有仓库名就显示仓库名（页签上更有辨识度），没有就显示面板名
	return <span title={repo}>{name || GIT_PANEL_NAME}</span>;
}

// ---------- 样式（dkg- 前缀；全部走主题变量，暗/亮色自适应） ----------
export const css = [
	".dkg{display:flex;flex-direction:column;gap:8px;min-height:0;height:100%;}",
	".dkg.dkg-compact{gap:6px;padding:0;}",
	".dkg-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
	".dkg-input{flex:1;min-width:120px;box-sizing:border-box;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:4px 8px;}",
	".dkg-input.sm{min-width:70px;flex:0 1 100px;}",
	".dkg-input:focus{outline:none;border-color:var(--dk-accent);}",
	".dkg-select{flex:none;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:4px 6px;}",
	".dkg-btn{flex:none;cursor:pointer;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:3px 9px;}",
	".dkg-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-btn:disabled{opacity:.45;cursor:default;}",
	".dkg-btn.primary{border-color:var(--dk-accent);color:var(--dk-accent);}",
	".dkg-btn.primary:hover:not(:disabled){background:var(--dk-accent-soft);}",
	".dkg-link{cursor:pointer;font-family:inherit;font-size:11px;color:var(--dk-accent);background:transparent;border:0;padding:0;}",
	".dkg-link:disabled{opacity:.5;cursor:default;}",
	".dkg-check{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;}",
	".dkg-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);}",
	".dkg-note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;}",
	".dkg-error{border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);border-radius:8px;padding:6px 10px;font-size:12px;line-height:1.6;word-break:break-all;}",
	".dkg-ok{border:1px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent);color:var(--dsw-alias-state-success-primary);border-radius:8px;padding:6px 10px;font-size:12px;line-height:1.6;word-break:break-all;}",

	// 子仓库多选下拉
	".dkg-repopick{position:relative;flex:0 1 auto;}",
	".dkg-repopick-btn{display:flex;align-items:center;gap:4px;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 8px;white-space:nowrap;}",
	".dkg-repopick-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dkg-repopick-btn.on{border-color:var(--dk-accent);color:var(--dk-accent);}",
	".dkg-caret{font-size:9px;opacity:.8;}",
	".dkg-repopick-menu{position:absolute;top:calc(100% + 4px);right:0;z-index:20;min-width:260px;max-width:min(420px,90vw);max-height:300px;overflow:auto;display:flex;flex-direction:column;gap:1px;padding:4px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.28);}",
	".dkg-repopick-row{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid transparent;border-radius:5px;padding:4px 6px;min-width:0;}",
	".dkg-repopick-row:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-repopick-row.on{color:var(--dsw-alias-label-primary);}",
	".dkg-repopick-all{display:flex;gap:4px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l1);padding:2px 2px 5px;margin-bottom:2px;}",
	".dkg-repopick-allbtn{flex:1;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dk-accent);background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;padding:3px 6px;}",
	".dkg-repopick-allbtn:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dk-accent);}",
	".dkg-repopick-foot{flex:none;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dk-accent);background:transparent;border:0;border-top:1px solid var(--dsw-alias-border-l1);padding:5px 6px;margin-top:2px;text-align:left;}",
	".dkg-repopick-foot:hover{text-decoration:underline;}",
	".dkg-tabbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:5px;}",
	".dkg-repo-name{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);max-width:42%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;direction:rtl;text-align:left;}",
	".dkg-badge{font-size:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 8px;color:var(--dsw-alias-label-tertiary);}",
	".dkg-badge.ok{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}",
	".dkg-badge.warn{color:var(--dk-warn);border-color:currentColor;}",
	".dkg-tabs{display:flex;gap:4px;margin-left:auto;}",
	".dkg-tab{cursor:pointer;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid transparent;border-radius:8px;padding:2px 9px;}",
	".dkg-tab.on{color:var(--dk-accent);border-color:currentColor;background:var(--dk-accent-soft);}",
	// 抽屉里三栏改为上下堆叠，宽度不够时更可用
	".dkg-body{display:flex;gap:6px;min-height:0;flex:1;overflow:hidden;}",
	".dkg-compact .dkg-body{flex-direction:column;}",
	".dkg-side{flex:none;width:150px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:5px;display:flex;flex-direction:column;gap:1px;}",
	".dkg-compact .dkg-side{width:auto;max-height:110px;flex-direction:row;flex-wrap:wrap;align-items:center;}",
	".dkg-compact .dkg-side-group{flex-direction:row;flex-wrap:wrap;margin-top:0;}",
	".dkg-compact .dkg-side-title{display:none;}",
	".dkg-compact .dkg-side-item{width:auto;flex:none;max-width:180px;}",
	".dkg-side-group{display:flex;flex-direction:column;gap:1px;margin-top:4px;}",
	".dkg-side-title{font-size:10px;text-transform:uppercase;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary);padding:4px 6px 2px;}",
	".dkg-side-item{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid transparent;border-radius:6px;padding:2px 6px;min-width:0;}",
	".dkg-side-item:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-side-item.on{color:var(--dk-accent);background:var(--dk-accent-soft);border-color:color-mix(in srgb,var(--dk-accent) 35%,transparent);}",
	".dkg-branch-icon{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary);}",
	".dkg-branch-icon.remote{color:var(--dsw-alias-label-secondary);}",
	".dkg-branch-icon.tag{color:var(--dk-warn);}",
	".dkg-ellipsis{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-mid{flex:1 1 40%;min-width:0;min-height:0;display:flex;flex-direction:column;gap:5px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px;}",
	".dkg-compact .dkg-mid{flex:1 1 auto;min-height:80px;overflow:hidden;}",
	".dkg-filters{display:flex;flex-direction:column;gap:5px;}",
	".dkg-filter-row{display:flex;gap:5px;flex-wrap:wrap;align-items:center;}",
	".dkg-filter-tag{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--dk-accent);}",
	".dkg-commits{flex:1;min-height:60px;overflow:auto;display:flex;flex-direction:column;gap:1px;}",
	".dkg-commit{display:grid;grid-template-columns:12px minmax(0,1fr) auto;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid transparent;border-radius:6px;padding:3px 5px;}",
	".dkg-commit:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-commit.on{background:var(--dk-accent-soft);border-color:color-mix(in srgb,var(--dk-accent) 35%,transparent);}",
	".dkg-graph{display:flex;align-items:center;justify-content:center;position:relative;height:100%;}",
	".dkg-graph::before{content:'';position:absolute;top:-4px;bottom:-4px;width:1px;background:var(--dsw-alias-border-l2);}",
	".dkg-graph-dot{position:relative;width:6px;height:6px;border-radius:50%;background:var(--dk-accent);box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1);}",
	".dkg-commit-subject{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-commit-refs{display:none;}",
	".dkg-compact .dkg-commit-refs{display:none;}",
	".dkg-commit-meta-line{display:flex;align-items:center;gap:6px;font-size:10px;color:var(--dsw-alias-label-tertiary);overflow:hidden;}",
	".dkg-ref{font-size:10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:0 6px;color:var(--dsw-alias-label-secondary);}",
	".dkg-ref.remote{color:var(--dsw-alias-label-tertiary);}",
	".dkg-commit-author{font-size:11px;color:var(--dsw-alias-label-secondary);flex:none;max-width:80px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-commit-time{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none;min-width:58px;text-align:right;}",
	".dkg-detail{flex:1 1 46%;min-width:0;min-height:0;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:8px;display:flex;flex-direction:column;gap:4px;}",
	".dkg-compact .dkg-detail{flex:none;height:var(--dkg-main-pct,50%);max-height:none;min-height:80px;}",

	// 拖动分隔条：只在上下堆叠（抽屉）时占位，宽屏三栏下隐藏
	// 列表↔详情 的分隔条：只在抽屉（上下堆叠）时出现；宽屏三栏时详情在右侧，不需要它
	".dkg-splitter-main{display:none;}",
	".dkg-compact .dkg-splitter-main{display:block;flex:none;}",
	// 详情内部（差异↔说明）的分隔条：任何布局都显示

	// 拖动期间：全局光标改成上下调整，并禁止选中文字
	// （不禁止的话拖快了会连带选中面板里的文本，出现蓝色选区，视觉上就是「闪」）
	"body.dkg-resizing{cursor:row-resize !important;user-select:none !important;}",
	"body.dkg-resizing *{cursor:row-resize !important;user-select:none !important;}",
	// 拖动期间禁用过渡/动画：任何过渡都会让高度变化「追」不上指针，看起来像抖
	"body.dkg-resizing *{transition:none !important;animation:none !important;}",
	".dkg-splitter{will-change:transform;}",
	".dkg-splitter-slot{display:block;flex:none;}",
	".dkg-splitter{display:flex;align-items:center;justify-content:center;height:10px;cursor:row-resize;border-radius:4px;background:transparent;touch-action:none;}",
	".dkg-splitter:hover,.dkg-splitter.dragging{background:var(--dk-accent-soft);}",
	".dkg-splitter:focus-visible{outline:2px solid var(--dk-accent);outline-offset:-2px;}",
	".dkg-splitter-grip{display:block;width:36px;height:2px;border-radius:1px;background:var(--dsw-alias-border-l2);}",
	".dkg-splitter:hover .dkg-splitter-grip,.dkg-splitter.dragging .dkg-splitter-grip{background:var(--dk-accent);}",

	// ---- GoLand 风格提交表格 ----
	".dkg-toolbar{display:flex;align-items:center;gap:4px;flex-wrap:wrap;flex:none;}",
	".dkg-toolbar .dkg-input{flex:1 1 120px;min-width:80px;}",
	".dkg-toolbar .dkg-input.sm{flex:0 1 84px;min-width:60px;}",
	".dkg-icon-btn{flex:none;cursor:pointer;font-family:inherit;font-size:13px;line-height:1;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:4px 7px;}",
	".dkg-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dkg-icon-btn:disabled{opacity:.5;cursor:default;}",
	".dkg-colpick{position:relative;flex:none;}",
	".dkg-colpick-menu{position:absolute;top:calc(100% + 4px);right:0;z-index:20;min-width:150px;display:flex;flex-direction:column;gap:1px;padding:4px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.28);}",
	".dkg-colpick-row{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);background:transparent;border:1px solid transparent;border-radius:5px;padding:4px 6px;}",
	".dkg-colpick-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-colpick-row.on{color:var(--dsw-alias-label-primary);}",
	".dkg-colpick-row.locked{opacity:.55;cursor:default;}",

	// 表头与行共用同一套列宽：图 14px / 说明 1fr / 引用 88px / 作者 96px / 日期 64px
	".dkg-thead,.dkg-tr{display:grid;grid-template-columns:var(--dkg-cols,12px minmax(0,1fr) 64px 78px 56px);align-items:center;gap:5px;}",
	".dkg-thead{flex:none;padding:3px 6px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-tertiary);user-select:none;}",
	".dkg-th.date,.dkg-td.date{text-align:right;}",
	".dkg-th.refs,.dkg-td.refs{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-tr{cursor:default;padding:3px 6px;border-radius:4px;font-size:12px;color:var(--dsw-alias-label-primary);border:1px solid transparent;}",
	".dkg-tr:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-tr.on{background:var(--dk-accent-soft);border-color:var(--dk-accent);}",
	".dkg-td{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-td.subject{display:flex;align-items:center;gap:5px;min-width:0;}",
	".dkg-td.author{font-size:11px;color:var(--dsw-alias-label-secondary);}",
	".dkg-td.date{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;}",
	".dkg-td.datetime{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap;}",
	".dkg-th.datetime{white-space:nowrap;}",
	// 抽屉很窄时先牺牲「引用」列：它多数行是空的，说明与时间更要紧


	".dkg-muted{color:var(--dsw-alias-label-tertiary);}",
	".dkg-repo-tag{flex:none;font-size:10px;padding:0 4px;border-radius:3px;background:var(--dk-accent-soft);color:var(--dk-accent);white-space:nowrap;}",
	".dkg-chip-check{flex:none;font-size:11px;line-height:1;}",
	".dkg-toolbar input[type=date]{flex:0 1 120px;min-width:100px;}",

	// 分支图：一条竖线 + 一个点，像 IDE 的 Log 图列
	".dkg-td.graph{position:relative;display:flex;align-items:center;justify-content:center;height:100%;}",
	".dkg-graph-line{position:absolute;top:0;bottom:0;left:50%;width:1px;background:var(--dsw-alias-border-l2);transform:translateX(-50%);}",
	".dkg-graph-dot{position:relative;width:6px;height:6px;border-radius:50%;background:var(--dk-accent);box-shadow:0 0 0 2px var(--dsw-alias-bg-layer-1);}",

	// 右栏详情：上下分区（上方差异 / 下方说明），可拖动
	".dkg-detail-diff{flex:1 1 0;min-height:60px;overflow:auto;display:flex;flex-direction:column;gap:6px;}",
	".dkg-detail-msgbox{flex:0 0 auto;overflow:auto;display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;height:var(--dkg-detail-pct,50%);}",
	".dkg-detail .dkg-splitter-slot{display:block;flex:none;}",
	".dkg-detail-head{display:flex;flex-direction:column;gap:5px;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:6px;}",
	".dkg-detail-subject{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);word-break:break-word;}",
	".dkg-detail-meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);word-break:break-all;}",
	".dkg-sha{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dk-accent);}",
	".dkg-detail-msg{margin:0;font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;max-height:120px;overflow:auto;background:var(--dsw-alias-bg-layer-2);border-radius:6px;padding:6px 8px;}",
	".dkg-detail-split{display:flex;gap:6px;min-height:0;}",
	".dkg-compact .dkg-detail-split{flex-direction:column;}",
	".dkg-diffs{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px;}",
	".dkg-tree{flex:none;width:150px;max-height:280px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:3px;display:flex;flex-direction:column;gap:1px;}",
	".dkg-compact .dkg-tree{width:auto;max-height:110px;flex-direction:row;flex-wrap:wrap;}",
	".dkg-tree-row{display:flex;align-items:center;gap:5px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dsw-alias-label-secondary);background:transparent;border:0;border-radius:5px;padding:1px 4px;min-width:0;}",
	".dkg-tree-row:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-tree-row.file.on{background:var(--dk-accent-soft);color:var(--dk-accent);}",
	".dkg-tree-row.dir{color:var(--dsw-alias-label-tertiary);}",
	".dkg-tree-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-file{border:1px solid var(--dsw-alias-border-l1);border-radius:6px;overflow:hidden;background:var(--dsw-alias-bg-layer-2);}",
	".dkg-file-head{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:11px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:0;padding:4px 6px;min-width:0;}",
	".dkg-file-head:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-file-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;}",
	".dkg-file-old{font-size:10px;color:var(--dsw-alias-label-tertiary);max-width:30%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-caret{flex:none;font-size:9px;color:var(--dsw-alias-label-tertiary);width:10px;}",
	".dkg-tag{flex:none;font-size:10px;border-radius:999px;padding:0 6px;color:var(--dsw-alias-label-tertiary);border:1px solid var(--dsw-alias-border-l2);}",
	".dkg-tag.added{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}",
	".dkg-tag.deleted{color:var(--dsw-alias-state-error-primary);border-color:currentColor;}",
	".dkg-add{color:var(--dsw-alias-state-success-primary);flex:none;font-size:11px;}",
	".dkg-del{color:var(--dsw-alias-state-error-primary);flex:none;font-size:11px;}",
	".dkg-diff{max-height:320px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.5;}",
	".dkg-hunk-head{color:var(--dk-accent);background:color-mix(in srgb,var(--dk-accent) 8%,transparent);padding:2px 6px;font-size:10px;white-space:pre;}",
	".dkg-line{display:flex;align-items:flex-start;gap:0;white-space:pre;}",
	".dkg-line.add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);}",
	".dkg-line.del{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);}",
	".dkg-ln{flex:none;width:34px;text-align:right;padding-right:5px;color:var(--dsw-alias-label-tertiary);user-select:none;}",
	".dkg-sign{flex:none;width:10px;color:var(--dsw-alias-label-tertiary);}",
	".dkg-code{flex:1;min-width:0;overflow-x:auto;color:var(--dsw-alias-label-primary);}",
	".dkg-wt{display:flex;gap:6px;min-height:0;flex:1;overflow:hidden;}",
	".dkg-compact .dkg-wt{flex-direction:column;}",
	".dkg-wt-files{flex:1 1 48%;min-width:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px;display:flex;flex-direction:column;gap:6px;}",
	".dkg-compact .dkg-wt-files{max-height:44%;}",
	".dkg-wt-group{display:flex;flex-direction:column;gap:1px;}",
	".dkg-wt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:2px;}",
	".dkg-wt-empty{padding-left:22px;font-size:11px;}",
	".dkg-wt-item{display:flex;align-items:center;gap:6px;padding:2px 5px;border-radius:5px;cursor:pointer;font-size:12px;min-width:0;color:var(--dsw-alias-label-secondary);}",
	".dkg-wt-item:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-wt-item.on{background:var(--dk-accent-soft);}",
	".dkg-wt-code{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px;color:var(--dk-warn);width:20px;}",
	".dkg-wt-actions{flex:none;}",
	".dkg-wt-commit{flex:1 1 52%;min-width:0;display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px;overflow:auto;}",
	".dkg-textarea{width:100%;box-sizing:border-box;font-family:inherit;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:6px 8px;resize:vertical;}",
	".dkg-textarea:focus{outline:none;border-color:var(--dk-accent);}",
	".dkg-wt-actions{display:flex;gap:5px;flex-wrap:wrap;}",
	".dkg-preview{border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;display:flex;flex-direction:column;gap:5px;}",
	".dkg-preview-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--dsw-alias-label-primary);}",

	// 目录浏览器
	".dkg-picker{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);padding:8px;max-height:340px;overflow:hidden;}",
	".dkg-picker-head{display:flex;align-items:center;justify-content:space-between;gap:8px;}",
	".dkg-picker-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary);}",
	".dkg-crumbs{display:flex;align-items:center;gap:2px;flex-wrap:wrap;font-size:11px;max-height:48px;overflow:auto;}",
	".dkg-crumb{cursor:pointer;font-family:inherit;font-size:11px;color:var(--dk-accent);background:transparent;border:0;padding:1px 4px;border-radius:4px;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-crumb:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-crumb.on{color:var(--dsw-alias-label-primary);font-weight:600;}",
	".dkg-picker-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}",
	".dkg-picker-list{flex:1;min-height:80px;overflow:auto;display:flex;flex-direction:column;gap:1px;}",
	".dkg-picker-row{display:flex;align-items:center;gap:6px;width:100%;box-sizing:border-box;text-align:left;cursor:pointer;font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);background:transparent;border:1px solid transparent;border-radius:6px;padding:3px 6px;min-width:0;}",
	".dkg-picker-row:hover{background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l1);}",
	".dkg-folder{flex:none;font-size:10px;color:var(--dk-warn);}",
	".dkg-picker-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;}",
].join("\n");

// 样式随功能坞的统一 <style data-plugin="dsh-dock"> 注入（见 src/client.jsx 的 fullDockCss）：
// 本模块只在功能坞里启用时才注入，不额外挂一个无主 <style> 标签——否则会被别的插件 claim 走。

// ---------- 客户端接线：抽屉页签 + 工作区右键 ----------
// 由 src/client.jsx 的 apply() 调一次。开关在【DSH功能】页的「界面增强 → Git 管理面板」，
// 关掉后页签与右键入口都不出现（已经打开的页签保持可用，避免把人正在看的内容抽走）。
//
// 依赖用 ctx.inject 延迟获取：功能坞可能先于 ui-sidebar-right / ui-context-menu 加载。

/**
 * 取服务：先试 get()，再退回属性访问。
 *
 * 顺序很关键：Cordis 对**没在 inject 里声明的**属性访问会直接抛
 * `cannot get property "x" without inject`，而不是返回 undefined。
 * 所以不能先写 `scope[name]`——那在缺少声明的上下文里是个异常源。
 * ctx.get() 只对已 provide 的服务返回实例，取不到就是 undefined，安全。
 */
function serviceOf(scope, name) {
	if (!scope) return undefined;
	try {
		if (typeof scope.get === "function") {
			const viaGet = scope.get(name);
			if (viaGet !== undefined) return viaGet;
		}
	} catch {
		// get() 在个别精简 ctx 上不可用：继续尝试属性访问
	}
	try {
		return scope[name];
	} catch {
		// 属性访问需要 inject 声明；没声明时 Cordis 抛错，这里按「取不到」处理
		return undefined;
	}
}

/** 在依赖服务就绪后执行；没有 ctx.inject（测试桩）时直接尝试一次。 */
function onServices(ctx, names, run) {
	if (typeof ctx.inject === "function") {
		try {
			ctx.inject(names, (scope) => run(scope));
			return;
		} catch (e) {
			// 桩 ctx 的 inject 不可用时退回直接取服务
		}
	}
	run(ctx);
}

/** 开关是否打开（未取到配置时按关闭处理，避免宿主旧版本上突然多出入口）。 */
export function gitPanelEnabled() {
	try {
		const state = stateOf("dshtools");
		if (!state || state.enabled !== true) return false;
		return valueOf("interface", "gitPanel") === true;
	} catch {
		return false;
	}
}

/** 解析目标路径：交给宿主判断它属于哪个仓库（服务器上没有原生选目录也能用）。 */
async function resolveTarget(path) {
	try {
		const data = await rpc("resolve", { path });
		return data && data.repo ? data : null;
	} catch {
		return null;
	}
}

/**
 * 打开 Git 页签：有仓库就带上，没有就打开当前会话目录的。
 *
 * 整段（含取服务）都必须在 try 里：菜单项的 run() 一旦抛错，
 * ui-context-menu 会统一弹「操作失败，请重试」，把真实原因盖掉。
 * 这里取不到抽屉服务就返回 false，由调用方给出可读提示。
 * @returns {boolean} 是否成功发起了打开
 */
function openGit(ctx, target) {
	try {
		const sidebar = serviceOf(ctx, "sidebarRight");
		if (!sidebar) return false;
		const params = {};
		if (target && target.repo) params.repo = target.repo;
		if (target && target.path) params.path = target.path;
		if (target && target.sessionId && typeof sidebar.openTabIn === "function") {
			sidebar.openTabIn(target.sessionId, GIT_TAB_KIND, { params });
		} else if (typeof sidebar.openTab === "function") {
			sidebar.openTab(GIT_TAB_KIND, { params });
		} else {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * 客户端装配：注册抽屉页签与右键入口。
 * @param {object} ctx 客户端 context
 */
export function installClient(ctx) {
	if (!ctx || typeof ctx !== "object") return;
	// 页签正文拿不到 ctx，装配时存一份给 GitTabBody 用
	dockCtx = ctx;
	// 先把 DSH功能 的配置拉一次：开关值决定入口出不出现。
	// 这是**异步**的：同步读到的还是空 store，直接判断会把开关当成关着，
	// 页签永远不注册。所以加载落定后要统一重跑一次 sync。
	/** 各挂载点的 sync 函数，加载完成后统一重跑。 */
	const syncers = [];
	function syncAll() {
		for (const fn of syncers) { try { fn(); } catch { /* 单个失败不影响其它 */ } }
	}
	try {
		const pending = ensureDshtoolsLoaded();
		if (pending && typeof pending.then === "function") pending.then(syncAll, syncAll);
		else syncAll();
	} catch { /* 旧宿主/桩：按关闭处理 */ }

	// ---- 1. 抽屉页签：类型 + 正文 + 标题 ----
	onServices(ctx, ["sidebarRightTabs", "slots"], (scope) => {
		const tabs = serviceOf(scope, "sidebarRightTabs");
		const slots = serviceOf(scope, "slots");
		if (!tabs || typeof tabs.register !== "function") return;
		if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
		/**
		 * 注册抽屉页签与引导卡片。
		 *
		 * 开关关着时必须**什么都不注册**：用户明确要求「没勾选就啥都不显示」，
		 * 引导卡片是总入口，之前这里无条件注册，导致刚装好、还没勾选就能在入口列表里看到它。
		 */
		const mount = () => {
			const disposers = [];
			disposers.push(tabs.register({
				id: GIT_TAB_ID,
				kind: GIT_TAB_KIND,
				priority: "extension",
				// 页签标题与引导卡片统一叫「Git仓库操作」：只写 Git 会被当成 Git 客户端/工具入口，
				// 这个名字说明它是「对仓库做操作」的面板。
				title: () => GIT_PANEL_NAME,
				guide: [{
					id: "git",
					order: 40,
					title: () => GIT_PANEL_NAME,
					description: () => "查看当前目录的提交历史与工作区，支持提交与推送",
					icon: GitGuideArtwork,
				}],
			}));
			disposers.push(slots.inject("sidebar.right.pane.tab", () => slots.register(
				{ name: "sidebar.right.pane.tab", key: GIT_TAB_ID },
				GitTabBody,
			)));
			disposers.push(slots.inject("sidebar.right.pane.tab.title", () => slots.register(
				{ name: "sidebar.right.pane.tab.title", key: GIT_TAB_ID },
				GitTabTitle,
			)));
			return () => {
				for (const dispose of disposers) {
					try { dispose(); } catch { /* 已卸载 */ }
				}
			};
		};
		/**
		 * 按当前开关状态挂载或卸载。
		 *
		 * 关掉时不仅要注销注册，还要把已经打开的页签关掉——否则用户取消勾选后，
		 * 抽屉里那个页签还在，只是点进去报错。
		 */
		let unmount = null;
		const sync = () => {
			const want = gitPanelEnabled();
			if (want && !unmount) {
				unmount = mount();
			} else if (!want && unmount) {
				try { unmount(); } catch { /* 已卸载 */ }
				unmount = null;
			}
		};
		syncers.push(sync);
		const start = () => {
			sync();
			// 开关变化时重新对齐：勾上就出现，取消就消失
			return subscribeDshtools(sync);
		};
		if (typeof scope.effect === "function") {
			scope.effect(() => {
				const stop = start();
				return () => {
					try { stop(); } catch { /* 已卸载 */ }
					if (unmount) { try { unmount(); } catch { /* 已卸载 */ } unmount = null; }
				};
			}, "dsh-dock: Git 抽屉页签");
		} else {
			start();
		}
	});

	// ---- 2. 右键菜单图标：菜单项的 icon.key 只是索引，必须注册到 contextMenu.icon 插槽才有图标 ----
	onServices(ctx, ["slots"], (scope) => {
		const slots = serviceOf(scope, "slots");
		if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;
		const register = () => {
			const disposers = [];
			disposers.push(slots.inject("contextMenu.icon", function* () {
				yield slots.register({ name: "contextMenu.icon", key: GIT_ICON_KEY }, GitHistoryIcon);
			}));
			return () => {
				for (const dispose of disposers) {
					try { dispose(); } catch { /* 已卸载 */ }
				}
			};
		};
		if (typeof scope.effect === "function") scope.effect(register, "dsh-dock: Git 菜单图标");
		else register();
	});

	// ---- 3. 工作区文件右键：查看 Git 历史 ----
	// 依赖里必须同时声明 sidebarRight：菜单项点击后要打开抽屉页签。
	// 只声明 contextMenus 的话，run 里拿不到抽屉服务——点击只会弹「操作失败」。
	onServices(ctx, ["contextMenus", "sidebarRight"], (scope) => {
		const menus = serviceOf(scope, "contextMenus");
		if (!menus || typeof menus.register !== "function") return;
		const makeResolve = (kind) => async (target, signal) => {
			if (!gitPanelEnabled()) return [];
			// 目录与文件都先解析成仓库；解析不到就不出现这一项
			const resolved = await resolveTarget(target.path);
			if (signal && typeof signal.throwIfAborted === "function") signal.throwIfAborted();
			if (!resolved) return [];
			return [{
				id: "git-history",
				label: kind === "directory" ? "查看 Git 历史" : "查看该文件的 Git 历史",
				icon: { key: GIT_ICON_KEY },
				// run 绝不抛错：抛了 ui-context-menu 只会弹「操作失败，请重试」，把真实原因盖掉。
				// 打不开时自己用菜单的通知通道说清楚原因。
				run: () => {
					// 用注入到的 scope（含 sidebarRight），不是外层 ctx
					const ok = openGit(scope, {
						repo: resolved.repo,
						path: resolved.relPath === "." ? "" : resolved.relPath,
						sessionId: target.sessionId,
					});
					if (!ok) {
						try {
							menus.notify("Git 面板未就绪：请确认「DSH功能 → 界面增强 → Git 管理面板」已打开，并重启过 dsh web", false);
						} catch { /* 通知通道不可用就算了，至少不抛错 */ }
					}
				},
			}];
		};
		const register = () => {
			const disposers = [
				menus.register({ id: "dsh-dock.git.directory", target: "directory", order: 220, resolve: makeResolve("directory") }),
				menus.register({ id: "dsh-dock.git.file", target: "file", order: 220, resolve: makeResolve("file") }),
			];
			return () => {
				for (const dispose of disposers) {
					try { dispose(); } catch { /* 已卸载 */ }
				}
			};
		};
		if (typeof scope.effect === "function") scope.effect(register, "dsh-dock: Git 右键入口");
		else register();
	});
}


/**
 * 抽屉引导卡片的插图（与 DSH 自带条目同款风格：36px 画布、固定配色）。
 *
 * 不提供 icon 时引导页会画一个占位方块——用户截图里那个方块就是它。
 * 这里画分支图形：两个提交点 + 一个分叉点 + 连线。
 * @param {{ size?: number, className?: string }} props 画布尺寸与布局类
 */
export function GitGuideArtwork({ size = 36, className } = {}) {
	return (
		<svg width={size} height={size} className={className} aria-hidden="true" viewBox="0 0 36 36" fill="none" xmlns="http://www.w3.org/2000/svg">
			<circle cx="11" cy="8" r="3" stroke="#F97316" strokeWidth="2" />
			<circle cx="11" cy="28" r="3" stroke="#F97316" strokeWidth="2" />
			<circle cx="25" cy="18" r="3" stroke="#F97316" strokeWidth="2" />
			<path d="M11 11v14" stroke="#F97316" strokeWidth="2" strokeLinecap="square" />
			<path d="M14 8h4a4 4 0 0 1 4 4v2M14 28h4a4 4 0 0 0 4-4v-2" stroke="#F97316" strokeWidth="2" strokeLinecap="square" />
		</svg>
	);
}

/** 给右键菜单用的图标（分支样式）。 */
export function GitHistoryIcon() {
	return (
		<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
			<circle cx="4" cy="3.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
			<circle cx="4" cy="12.5" r="1.6" stroke="currentColor" strokeWidth="1.3" />
			<circle cx="12" cy="8" r="1.6" stroke="currentColor" strokeWidth="1.3" />
			<path d="M4 5.1v5.8M5.6 3.5h2.6a2.2 2.2 0 0 1 2.2 2.2v.7M5.6 12.5h2.6a2.2 2.2 0 0 0 2.2-2.2v-.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
		</svg>
	);
}
