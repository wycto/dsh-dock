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
import { Fragment, useState, useEffect, useRef, useCallback, useMemo } from "react";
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
				<>
					{f.__truncated ? <div className="dkg-note">差异过大，已截断；请打开浮窗查看或提交前确认。</div> : null}
					{f.binary ? (
						<div className="dkg-note">二进制文件，不显示逐行差异。</div>
					) : f.hunks.length === 0 ? (
						<div className="dkg-note">没有可显示的差异（可能只是文件模式变化）。</div>
					) : (
						<div className="dkg-diff">
							{f.hunks.map((h, i) => <DiffHunk key={i} hunk={h} />)}
						</div>
					)}
				</>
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
			const key = f.__key || f.path;
			const selected = props.selected === key;
			out.push(
				<div key={"f:" + key} className={"dkg-tree-row file" + (selected ? " on" : "")} style={{ paddingLeft: (depth * 12 + 18) + "px" }} title={f.path}>
					{props.checked ? <input type="checkbox" className="dkg-tree-check" aria-label={"选择 " + f.path} checked={!!props.checked(key)} disabled={props.checkDisabled ? !!props.checkDisabled(key) : false}
						onClick={(ev) => ev.stopPropagation()} onDoubleClick={(ev) => ev.stopPropagation()}
						onChange={(ev) => props.onCheck && props.onCheck(key, ev.target.checked)} /> : null}
					<button
						type="button"
						className="dkg-tree-open"
						onClick={() => props.onSelect(key)}
						onDoubleClick={() => props.onOpen && props.onOpen(key)}
					>
						<span className="dkg-tree-name">{f.path.split("/").pop()}</span>
						<span className="dkg-add">+{f.additions}</span>
						<span className="dkg-del">−{f.deletions}</span>
					</button>
					{/* 「查看」按钮：一眼能看出 +/−，点它直接打开变更浮窗 */}
					<button type="button" className="dkg-tree-view" onClick={() => props.onOpen && props.onOpen(key)} title="查看变更">查看</button>
				</div>,
			);
		}
		return out;
	};
	return <div className="dkg-tree">{render(tree, 0)}</div>;
}

function isTestPath(path) {
	return /(^|\/)(__tests__|tests?|specs?)(\/|$)|(\.|\/)(test|spec)\.[^/]+$/i.test(String(path || ""));
}

function fileGlyph(path) {
	const name = String(path || "").split("/").pop() || "";
	const ext = name.includes(".") ? name.split("/").pop().split(".").pop().toUpperCase() : "FILE";
	const label = ext.length <= 4 ? ext : ext.slice(0, 4);
	const tone = /^(MD|MARKDOWN)$/.test(label) ? "md" : /^(JS|JSX|TS|TSX|MJS|CJS)$/.test(label) ? "js" : /^(JSON|YAML|YML|TOML)$/.test(label) ? "data" : /^(CSS|SCSS|LESS)$/.test(label) ? "css" : "plain";
	return { label, tone };
}

function ChangeFileCard(props) {
	const entry = props.entry;
	const cardRef = useRef(null);
	const [nearViewport, setNearViewport] = useState(false);
	const [file, setFile] = useState(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => {
		if (!props.open) return;
		if (typeof IntersectionObserver === "undefined" || !cardRef.current) { setNearViewport(true); return; }
		const observer = new IntersectionObserver((items) => {
			if (items.some((item) => item.isIntersecting)) { setNearViewport(true); observer.disconnect(); }
		}, { rootMargin: "400px 0px" });
		observer.observe(cardRef.current);
		return () => observer.disconnect();
	}, [props.open]);
	useEffect(() => {
		if (!props.open || !nearViewport) return;
		let stopped = false;
		setLoading(true);
		setError("");
		Promise.resolve(props.loadFile(entry)).then((next) => {
			if (!stopped) setFile(next);
		}).catch((e) => {
			if (!stopped) { setFile(null); setError((e && e.message) || String(e)); }
		}).finally(() => { if (!stopped) setLoading(false); });
		return () => { stopped = true; };
	}, [props.open, nearViewport, props.loadFile, props.revision, entry.__repo, entry.path, entry.staged, entry.untracked, entry.index, entry.worktree, entry.additions, entry.deletions]);
	const glyph = fileGlyph(entry.path);
	const status = entry.untracked ? "A"
		: entry.origPath && entry.origPath !== entry.path ? "R"
			: String(entry.index || "").includes("D") || String(entry.worktree || "").includes("D") ? "D"
				: String(entry.index || "").includes("A") ? "A" : "M";
	const repoLabel = props.repoLabel || "";
	return (
		<section ref={cardRef} className={"dkg-changes-file" + (props.open ? " open" : "")} data-change-key={props.fileKey}>
			<div className="dkg-changes-file-head">
				<button type="button" className="dkg-changes-file-toggle" aria-label={(props.open ? "折叠文件 " : "展开文件 ") + entry.path} aria-expanded={props.open} onClick={props.onToggle}>
					<span className={"dkg-changes-caret" + (props.open ? " open" : "")}>▾</span>
				</button>
				<span className={"dkg-changes-file-icon " + glyph.tone} aria-hidden="true">{glyph.label}</span>
				<div className="dkg-changes-file-title" title={entry.origPath && entry.origPath !== entry.path ? (entry.origPath + " → " + entry.path) : entry.path}>
					{repoLabel ? <span className="dkg-changes-repo-tag" title={entry.__repo}>{repoLabel}</span> : null}
					<span className="dkg-changes-file-path">{entry.path}</span>
				</div>
				<span className={"dkg-changes-status " + status.toLowerCase()}>{status}</span>
				<span className="dkg-changes-counts"><span className="dkg-add">+{entry.additions || 0}</span><span className="dkg-del">−{entry.deletions || 0}</span></span>
				<button type="button" className="dkg-changes-stage" aria-label={(entry.staged ? "取消暂存 " : "暂存 ") + entry.path} disabled={props.busy} onClick={props.onStage}>{entry.staged ? "取消暂存" : "暂存"}</button>
				<label className={"dkg-changes-viewed" + (props.viewed ? " on" : "")}>
					<input type="checkbox" aria-label={"标记 " + entry.path + " 为已审阅"} checked={!!props.viewed} onChange={props.onToggleViewed} />
					<span className="dkg-changes-viewed-mark" aria-hidden="true">{props.viewed ? "✓" : "○"}</span>
					<span className="dkg-changes-viewed-label">已审阅</span>
				</label>
				<button type="button" className="dkg-changes-file-open" title="在浮窗中打开" aria-label={"在浮窗中打开 " + entry.path} onClick={props.onOpenModal}>↗</button>
			</div>
			{props.open ? (
				<div className={"dkg-changes-file-body" + (props.wrap ? " wrap" : "") + (props.split ? " split" : "")} tabIndex={0} aria-label={entry.path + " 差异内容"}>
					{!nearViewport ? <div className="dkg-changes-file-note">滚动到此处后加载差异…</div>
						: loading ? <div className="dkg-changes-file-note">正在读取差异…</div>
						: error ? <div className="dkg-error">{error}</div>
							: !file ? <div className="dkg-changes-file-note">没有可显示的差异。</div>
								: file.binary ? <div className="dkg-changes-file-note">二进制文件，不显示逐行差异。</div>
								: props.split ? <SideBySideDiff file={file} />
									: (file.hunks || []).length === 0 ? <div className="dkg-changes-file-note">没有可显示的差异（可能只是文件模式变化）。</div>
									: <><div className="dkg-diff">{(file.hunks || []).map((h, i) => <DiffHunk key={i} hunk={h} />)}</div>{file.__truncated ? <div className="dkg-changes-file-note">差异过大，已截断；请打开浮窗查看或提交前确认。</div> : null}</>}
				</div>
		) : null}
		</section>
	);
}


// ---------- 并排对比（IDE 那种左右两栏） ----------
// 用户要的是 PhpStorm「并排查看器」的样子：左边旧版本、右边新版本，同一行对齐，
// 中间用连接线标出增删。单栏的 DiffHunk 是「流水账」，读不出「这一行改成了什么」。
//
// 对齐规则（这是并排对比的关键，做错了会比单栏更难读）：
// 一个 hunk 里连续的 - 行与 + 行视为「一段替换」，按行数逐行配对；
// 多出来的部分单独占一边，另一边留空。这样同一行的前后内容总是横向对齐。

/**
 * 把一个 hunk 的行整理成并排的行对。
 *
 * @param {Array<{kind: string, text: string}>} lines hunk 里的行（kind: '+' / '-' / ' '）
 * @param {number} oldStart 旧文件起始行号
 * @param {number} newStart 新文件起始行号
 * @returns {Array<{old: object|null, new: object|null, kind: string}>} 行对
 */
export function pairHunkLines(lines, oldStart, newStart) {
	const out = [];
	let oldNo = oldStart;
	let newNo = newStart;
	const list = Array.isArray(lines) ? lines : [];
	let i = 0;
	while (i < list.length) {
		const line = list[i];
		if (line.kind === "-") {
			// 收集连续删除
			const dels = [];
			while (i < list.length && list[i].kind === "-") { dels.push(list[i]); i += 1; }
			// 紧跟的连续新增与它们配对
			const adds = [];
			while (i < list.length && list[i].kind === "+") { adds.push(list[i]); i += 1; }
			const n = Math.max(dels.length, adds.length);
			for (let k = 0; k < n; k += 1) {
				const d = dels[k];
				const a = adds[k];
				out.push({
					kind: d && a ? "change" : d ? "del" : "add",
					old: d ? { no: oldNo++, text: d.text } : null,
					new: a ? { no: newNo++, text: a.text } : null,
				});
			}
		} else if (line.kind === "+") {
			out.push({ kind: "add", old: null, new: { no: newNo++, text: line.text } });
			i += 1;
		} else {
			out.push({ kind: "same", old: { no: oldNo++, text: line.text }, new: { no: newNo++, text: line.text } });
			i += 1;
		}
	}
	return out;
}

/** 单侧的一行：行号 + 内容。空行对（null）渲染成占位，保持两侧等高。 */
function SideLine(props) {
	const cell = props.cell;
	const kind = props.kind;
	const cls = "dkg-sd-line" + (cell === null ? " blank" : kind === "same" ? "" : kind === "add" ? " add" : kind === "del" ? " del" : " change");
	return (
		<div className={cls}>
			<span className="dkg-sd-ln">{cell === null ? "" : String(cell.no)}</span>
			<span className="dkg-sd-code">{cell === null ? "" : (cell.text || " ")}</span>
		</div>
	);
}

/**
 * 并排对比视图：左右两栏，逐行对齐。
 *
 * 只读展示——不做编辑，所以不需要双向绑定，纯函数式渲染即可。
 */
export function SideBySideDiff(props) {
	const file = props.file;
	const hunks = (file && file.hunks) || [];
	if (file && file.binary) return <div className="dkg-note">二进制文件，不显示逐行差异。</div>;
	if (hunks.length === 0) return <div className="dkg-note">没有可显示的差异（可能只是文件模式变化）。</div>;
	return (
		<div className="dkg-sd">
			<div className="dkg-sd-head">
				<span>旧版本</span>
				<span>新版本</span>
			</div>
			{hunks.map((h, hi) => {
				const rows = pairHunkLines(h.lines, h.oldStart, h.newStart);
				return (
					<div key={hi} className="dkg-sd-hunk">
						<div className="dkg-sd-hunk-head">{h.header}</div>
						{rows.map((row, ri) => (
							<div key={ri} className="dkg-sd-row">
								<SideLine cell={row.old} kind={row.kind} />
								<SideLine cell={row.new} kind={row.kind} />
							</div>
						))}
					</div>
				);
			})}
		</div>
	);
}
// ---------- 全文件对比 ----------
// 用户要求：差异视图只显示改动的几段，想连上下文一起读，需要能切到「看全文件」。
//
// 做法：把新版本整个文件按行铺开，再用 diff 的 hunk 信息标出哪些行是新增/修改的。
// 不重新做一次 diff——hunk 里的 newStart 已经是新文件行号，直接拿来定位。

/**
 * 把 hunk 信息摊平成「新文件里哪些行是改动」的集合。
 *
 * 只关心新版本：用户在浮窗里读的是「现在的代码长什么样」。
 * 被删除的行在新版本里没有位置，所以不进这个集合（删除只在差异视图里有意义）。
 *
 * @param {Array} hunks 差异片段
 * @returns {{changed: Set<number>, added: Set<number>}} 行号从 1 开始
 */
export function changedLinesOf(hunks) {
	const changed = new Set();
	const added = new Set();
	for (const h of hunks || []) {
		let lineNo = Number(h && h.newStart) || 0;
		for (const ln of (h && h.lines) || []) {
			if (ln.kind === "+") { changed.add(lineNo); added.add(lineNo); lineNo += 1; }
			else if (ln.kind === " ") { lineNo += 1; }
			// 删除行（-）在新文件里不占行号，跳过
		}
	}
	return { changed, added };
}

/**
 * 双栏全文件对比：左右都是完整文件，改动行高亮。
 *
 * 与 SideBySideDiff 的区别：那个只铺开 hunk（改动片段），这个铺开整个文件。
 * 用户的原话是「就像是差异的时候代码不全，我要全的」。
 *
 * 对齐方式：以新文件为基准逐行走，改动行用差异信息标注。
 * 不做逐行配对——全文件场景下配对会让两侧行号大段错开，反而更难读。
 */
export function FullFileView(props) {
	const { oldContent, newContent, hunks, truncated } = props;
	const oldLines = useMemo(() => String(oldContent || "").split("\n"), [oldContent]);
	const newLines = useMemo(() => String(newContent || "").split("\n"), [newContent]);
	const marks = useMemo(() => changedLinesOf(hunks), [hunks]);
	// 删除行在旧文件里的位置：从 hunk 的 oldStart 推
	const removedOld = useMemo(() => {
		const set = new Set();
		for (const h of hunks || []) {
			let no = Number(h && h.oldStart) || 0;
			for (const ln of (h && h.lines) || []) {
				if (ln.kind === "-") { set.add(no); no += 1; }
				else if (ln.kind === " ") { no += 1; }
			}
		}
		return set;
	}, [hunks]);
	return (
		<div className="dkg-ff">
			{truncated ? <div className="dkg-note">文件较大，只显示前一部分。</div> : null}
			<div className="dkg-ff-head">
				<span>改动前（{oldLines.length} 行）</span>
				<span>改动后（{newLines.length} 行）</span>
			</div>
			<div className="dkg-ff-cols">
				<div className="dkg-ff-col">
					{oldLines.map((text, i) => {
						const no = i + 1;
						const hit = removedOld.has(no);
						return (
							<div key={no} className={"dkg-ff-row" + (hit ? " del" : "")}>
								<span className="dkg-ff-ln">{no}</span>
								<span className="dkg-ff-code">{text || " "}</span>
							</div>
						);
					})}
				</div>
				<div className="dkg-ff-col">
					{newLines.map((text, i) => {
						const no = i + 1;
						const hit = marks.changed.has(no);
						return (
							<div key={no} className={"dkg-ff-row" + (hit ? " changed" : "")}>
								<span className="dkg-ff-ln">{no}</span>
								<span className="dkg-ff-code">{text || " "}</span>
							</div>
						);
					})}
				</div>
			</div>
		</div>
	);
}
// ---------- 面板内弹窗 ----------
// 用户明确要求：不要浏览器原生弹窗（丑、样式不可控、还会显示域名）。
// 这里给一个统一的确认框：标题 + 内容 + 主次按钮，Esc 取消、回车确认。
//
// 用 position:fixed + 自己的遮罩层，挂到面板内部即可，不需要 portal——
// 抽屉本身就是宿主的层，挂到 body 反而会跑出抽屉的边界。
export function DockDialog(props) {
	const { title, children, confirmText, cancelText, danger, busy, onConfirm, onCancel } = props;
	useEffect(() => {
		const onKey = (ev) => {
			if (ev.key === "Escape") { ev.stopPropagation(); if (onCancel) onCancel(); }
			// 回车确认：多行输入框里回车要换行，所以只在非 textarea 时生效
			else if (ev.key === "Enter" && !ev.shiftKey) {
				const tag = ev.target && ev.target.tagName;
				if (tag === "TEXTAREA") return;
				if (onConfirm) { ev.preventDefault(); onConfirm(); }
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onConfirm, onCancel]);
	return (
		<div className="dkg-dlg-mask" onClick={onCancel}>
			<div className="dkg-dlg" onClick={(ev) => ev.stopPropagation()}>
				<div className="dkg-dlg-head">
					<span className="dkg-dlg-title">{title}</span>
					<button type="button" className="dkg-dlg-x" onClick={onCancel} title="关闭（Esc）">✕</button>
				</div>
				<div className="dkg-dlg-body">{children}</div>
				<div className="dkg-dlg-foot">
					<button type="button" className="dkg-btn" onClick={onCancel} disabled={busy}>{cancelText || "取消"}</button>
					<button
						type="button"
						className={"dkg-btn" + (danger ? " danger" : " primary")}
						onClick={onConfirm}
						disabled={busy}
					>
						{busy ? "处理中…" : (confirmText || "确定")}
					</button>
				</div>
			</div>
		</div>
	);
}
// ---------- 仓库勾选：记住上次的选择 ----------
// 用户要求「这次勾选了某三个，以后刷新也是勾选这三个」。
// 存 localStorage（每浏览器独立）：多人共用同一实例时各自的偏好不同，
// 存到服务端会互相覆盖。
const PICKED_REPOS_KEY = "dsh-dock.git.pickedRepos";

/**
 * 读上次记住的仓库勾选。
 *
 * 存的是 { root, paths }：root 是「哪个主仓库下的选择」。
 * 换了主仓库就不能沿用旧选择——路径根本对不上。
 *
 * @param {object} [storage] 可注入的存储对象（测试用），默认取 localStorage
 * @returns {{root: string, paths: string[]}|null}
 */
export function readPickedRepos(storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return null;
	try {
		const raw = store.getItem(PICKED_REPOS_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		const root = typeof (parsed && parsed.root) === "string" ? parsed.root : "";
		const paths = Array.isArray(parsed && parsed.paths) ? parsed.paths.filter((p) => typeof p === "string" && p) : [];
		if (!root || paths.length === 0) return null;
		return { root, paths };
	} catch {
		return null;
	}
}

/** 写仓库勾选。失败不影响功能（仅本次会话生效）。 */
export function writePickedRepos(root, paths, storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return;
	try {
		const list = Array.isArray(paths) ? paths.filter((p) => typeof p === "string" && p) : [];
		store.setItem(PICKED_REPOS_KEY, JSON.stringify({ root: root || "", paths: list }));
	} catch { /* 存不下就只生效这一次 */ }
}
// ---------- 浮窗尺寸：拖动调整 + 记忆 ----------
// 用户要求「窗口支持拖动大小，且大小保留记录，不要每次都设置」。
// 尺寸存 localStorage（每浏览器独立）：这是「我这台机器上读代码舒服多大」，
// 不该跨设备同步，也不该进宿主的 settings。
const MODAL_SIZE_KEY = "dsh-dock.git.modalSize";
const MODAL_MIN_W = 420;
const MODAL_MIN_H = 260;

/**
 * 读上次记住的浮窗尺寸。
 *
 * 存的是 { w, h } 像素值；取不到或格式不对时返回 null，交给调用方用默认尺寸。
 * 单独提出来是为了能脱离 React 直接测——解析与校验是容易出错的地方。
 *
 * @param {object} [storage] 可注入的存储对象（测试用），默认取 localStorage
 * @returns {{w: number, h: number}|null}
 */
export function readModalSize(storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return null;
	try {
		const raw = store.getItem(MODAL_SIZE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		const w = Number(parsed && parsed.w);
		const h = Number(parsed && parsed.h);
		if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
		// 存进去的值可能来自更大/更小的屏幕，读回时要夹到当前窗口能容纳的范围
		return { w: clampModalSize(w, "w"), h: clampModalSize(h, "h") };
	} catch {
		return null;
	}
}

/** 写浮窗尺寸。失败不影响功能（仅本次会话生效）。 */
export function writeModalSize(size, storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return;
	try { store.setItem(MODAL_SIZE_KEY, JSON.stringify(size)); } catch { /* 存不下就只生效这一次 */ }
}

/**
 * 把尺寸夹到可用范围。
 *
 * 上限取窗口的 96%，避免换到小屏后浮窗比屏幕还大、拖都拖不动。
 *
 * @param {number} value 目标值（像素）
 * @param {"w"|"h"} axis 方向
 * @param {{innerWidth?: number, innerHeight?: number}} [win] 可注入的窗口尺寸（测试用）
 * @returns {number}
 */
export function clampModalSize(value, axis, win) {
	const w = win || (typeof window !== "undefined" ? window : { innerWidth: 1200, innerHeight: 800 });
	const vw = Number(w.innerWidth) || 1200;
	const vh = Number(w.innerHeight) || 800;
	const min = axis === "w" ? MODAL_MIN_W : MODAL_MIN_H;
	const max = Math.max(min, Math.floor((axis === "w" ? vw : vh) * 0.96));
	const n = Number(value);
	if (!Number.isFinite(n)) return min;
	return Math.min(max, Math.max(min, Math.round(n)));
}
// ---------- 浮窗位置：拖动移动 + 记忆 ----------
// 用户要求「变更预览窗口需要支持拖动，比如可以往上下左右移动」。
// 位置同样存本机：这是「我这台机器上习惯把窗口放哪」。
const MODAL_POS_KEY = "dsh-dock.git." + "modalPos";

/**
 * 把位置夹到可视范围内。
 *
 * 至少留 `keep` 像素在视口内——否则窗口被拖到屏幕外就再也抓不回来了。
 * 这是拖动窗口最常见的坑：允许完全移出视口 = 允许用户把窗口弄丢。
 *
 * @param {{x: number, y: number}} pos 目标位置（左上角，像素）
 * @param {{w: number, h: number}} size 窗口尺寸
 * @param {{innerWidth?: number, innerHeight?: number}} [win] 可注入的窗口尺寸（测试用）
 * @param {number} [keep] 至少保留多少像素在视口内
 * @returns {{x: number, y: number}}
 */
export function clampModalPos(pos, size, win, keep) {
	const w = win || (typeof window !== "undefined" ? window : { innerWidth: 1200, innerHeight: 800 });
	const vw = Number(w.innerWidth) || 1200;
	const vh = Number(w.innerHeight) || 800;
	const nw = Math.max(120, Number(size && size.w) || 600);
	const nh = Math.max(80, Number(size && size.h) || 400);
	const k = typeof keep === "number" ? keep : 80;
	// 左边界：窗口右边缘至少留 k 像素在视口内 → x >= k - 宽度
	const minX = k - nw;
	const maxX = vw - k;
	const minY = 0;
	const maxY = vh - k;
	const x = Number(pos && pos.x);
	const y = Number(pos && pos.y);
	return {
		x: Math.min(maxX, Math.max(minX, Math.round(Number.isFinite(x) ? x : 0))),
		y: Math.min(maxY, Math.max(minY, Math.round(Number.isFinite(y) ? y : 0))),
	};
}

/**
 * 读上次记住的浮窗位置。取不到或格式不对返回 null（调用方自己居中）。
 *
 * @param {object} [storage] 可注入的存储对象（测试用）
 * @param {{w: number, h: number}} [size] 窗口尺寸，用于夹取
 * @returns {{x: number, y: number}|null}
 */
export function readModalPos(storage, size) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return null;
	try {
		const raw = store.getItem(MODAL_POS_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		const x = Number(parsed && parsed.x);
		const y = Number(parsed && parsed.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
		// 存的是旧屏幕上的位置，换屏后可能落在视口外，读回时重新夹一次
		return clampModalPos({ x, y }, size || { w: 900, h: 600 });
	} catch {
		return null;
	}
}

/** 写浮窗位置。失败不影响功能（仅本次会话生效）。 */
export function writeModalPos(pos, storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return;
	try { store.setItem(MODAL_POS_KEY, JSON.stringify(pos)); } catch { /* 存不下就只生效这一次 */ }
}
// ---------- 浮窗磁吸：贴在 Git 面板左侧 ----------
// 用户要求：变更窗口能吸附在历史记录面板左侧，这样看完一个文件可以直接双击下一个，
// 不用先关窗口。关键是**不能有拦截点击的遮罩**，否则右侧面板点不动。

/**
 * 算出「贴在面板左侧」时浮窗的左上角坐标。
 *
 * 优先贴左侧；左侧空间不够就退到右侧；两边都放不下就贴住屏幕左缘
 * （宁可盖住面板一部分，也不要把窗口推到屏幕外）。
 *
 * @param {{left: number, top: number, width: number, height: number}} panel 面板在视口中的矩形
 * @param {{w: number, h: number}} size 浮窗尺寸
 * @param {{innerWidth?: number, innerHeight?: number}} [win] 可注入的窗口尺寸（测试用）
 * @param {number} [gap] 与面板之间的间距
 * @returns {{x: number, y: number}}
 */
export function snapToPanel(panel, size, win, gap) {
	const w = win || (typeof window !== "undefined" ? window : { innerWidth: 1200, innerHeight: 800 });
	const vw = Number(w.innerWidth) || 1200;
	const g = typeof gap === "number" ? gap : 12;
	const nw = Math.max(200, Number(size && size.w) || 900);
	const pl = Number(panel && panel.left) || 0;
	const pt = Number(panel && panel.top) || 0;
	const pw = Number(panel && panel.width) || 0;
	// 贴左侧：右边缘留 g 的间隙
	let x = pl - nw - g;
	// 左边放不下：退到右侧
	if (x < 8) {
		const rightX = pl + pw + g;
		// 右边也放不下：贴住屏幕左缘（重叠总比跑出屏幕好）
		x = rightX + nw <= vw - 8 ? rightX : 8;
	}
	return clampModalPos({ x, y: pt }, size, win);
}

const MODAL_DOCK_KEY = "dsh-dock.git.modalDock";

/**
 * 读「是否默认贴边」。用户要求贴边一次后记住，后续打开都贴边。
 *
 * @param {object} [storage] 可注入的存储对象（测试用）
 * @returns {boolean}
 */
export function readModalDock(storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return false;
	try { return store.getItem(MODAL_DOCK_KEY) === "1"; } catch { return false; }
}

/** 写「是否默认贴边」。 */
export function writeModalDock(on, storage) {
	const store = storage || (typeof localStorage !== "undefined" ? localStorage : null);
	if (!store) return;
	try { store.setItem(MODAL_DOCK_KEY, on ? "1" : "0"); } catch { /* 存不下只影响本次 */ }
}
/**
 * 算出「铺满面板左侧」时浮窗的矩形（贴边用）。
 *
 * 用户要求：紧贴面板左缘、左侧整块铺满，且面板左右拖动时浮窗跟着缩放。
 * 所以这里返回的不是位置而是**完整矩形**——宽度由面板左缘决定，高度铺满视口。
 *
 * 面板贴到最左边（左侧没有空间）时，退化成「至少留一点宽度」，
 * 否则宽度会算成 0，浮窗直接消失。
 *
 * @param {{left: number, top: number, width: number, height: number}} panel 面板在视口中的矩形
 * @param {{innerWidth?: number, innerHeight?: number}} [win] 可注入的窗口尺寸（测试用）
 * @param {number} [gap] 与面板之间的间距
 * @param {number} [minW] 最小宽度（面板拖到最左时保底）
 * @returns {{x: number, y: number, w: number, h: number}}
 */
export function dockToPanel(panel, win, gap, minW) {
	const w = win || (typeof window !== "undefined" ? window : { innerWidth: 1200, innerHeight: 800 });
	const vw = Number(w.innerWidth) || 1200;
	const vh = Number(w.innerHeight) || 800;
	const g = typeof gap === "number" ? gap : 6;
	const lo = typeof minW === "number" ? minW : 240;
	const pl = Number(panel && panel.left);
	// 面板位置取不到时按「没有面板」处理：铺满整屏，总比算出一个怪尺寸好
	const left = Number.isFinite(pl) ? Math.max(0, Math.round(pl)) : vw;
	// 紧贴面板左缘：从 0 铺到面板左边，中间留 g 的缝（不留缝会与面板边框粘成一块）
	const width = Math.max(lo, left - g);
	// 纵向铺满整个视口：之前跟着面板顶部对齐，结果上方留一截空白。
	// 用户要的是「左侧全部铺满」，所以 y 固定为 0、高度取满屏。
	return { x: 0, y: 0, w: width, h: Math.max(120, vh) };
}
// ---------- 差异浮窗（可最大化） ----------
// 用户要求：详情区先只显示文件树，点某个文件才看变更；变更放在可最大化的浮窗里，
// 否则挤在抽屉侧栏里读代码体验很差。
//
// 浮窗挂在面板内部（不 portal 到 body）：抽屉本身是宿主的层，挂到外面会跑出抽屉的边界。
function DiffModal(props) {
	const { file, files, onClose, onPick } = props;
	const [max, setMax] = useState(false);
	// 上次记住的尺寸；没记过就用 CSS 里的默认值
	const [size, setSize] = useState(() => readModalSize());
	// 位置：null 表示「还没定位过」，此时用 CSS 居中；拖动后变成绝对坐标
	const [pos, setPos] = useState(() => readModalPos(null, readModalSize()));
	// 磁吸：贴在 Git 面板左侧。开着时不显示遮罩，右侧面板照常可点，
	// 于是看完一个文件能直接双击下一个，不用先关窗口。
	// 默认贴边状态从本机存储恢复：用户贴边一次后，之后打开都贴边。
	// 之前写死 false，导致每点一个文件都回到不贴边，用户抱怨「点下个文件又不贴边了」。
	const [docked, setDocked] = useState(() => readModalDock());
	// 视图模式："diff" 只看改动，"full" 看整个文件（改动行高亮）
	const [mode, setMode] = useState("diff");
	const [full, setFull] = useState(null);   // { content, truncated }
	// 双栏全文件：old 是改动前、new 是改动后，两个都是完整文件
	const [both, setBoth] = useState(null);   // { old, new, truncated }
	const [fullLoading, setFullLoading] = useState(false);
	const [fullError, setFullError] = useState("");
	// 贴边会把尺寸改成铺满左侧，取消贴边时恢复原来的大小
	const freeSizeRef = useRef(null);
	const boxRef = useRef(null);
	// 拖动中的临时基准：起拖时记一次，整个拖动过程不再重新测量（避免反馈环）
	const dragRef = useRef(null);

	// Esc 关闭 / F 切换最大化：读代码时手不用离开键盘
	useEffect(() => {
		const onKey = (ev) => {
			if (ev.key === "Escape") { ev.stopPropagation(); onClose(); }
			else if (ev.key === "f" || ev.key === "F") setMax((v) => !v);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	/**
	 * 切到「看全文件」时按需拉取整个文件内容。
	 *
	 * 按需而不是一开始就拉：绝大多数时候用户只看差异，多读一个文件是浪费；
	 * 大文件尤其明显（上限 512KB）。
	 */
	/**
	 * 加载「改动前 + 改动后」两份完整内容。
	 *
	 * 用户要求：左右两栏都是全文件，改动区域高亮——不是只看单侧。
	 * 改动前用 `sha^`（父提交）取，改动后用 `sha`（或工作区当前内容）。
	 * 新文件没有父版本、删除文件没有新版本，都按空内容处理。
	 */
	const loadFull = async () => {
		if (both || fullLoading) return;
		setFullLoading(true);
		setFullError("");
		try {
			const target = props.sha || "";
			// 有提交哈希时看「父提交 → 该提交」；工作区没有哈希，
			// 左栏用 HEAD 版本——否则「改动前」整栏是空的，看不到原文。
			const beforeReq = target
				? rpc("file", { repo: props.repo, path: file.path, rev: target + "^" }).catch(() => null)
				: rpc("file", { repo: props.repo, path: file.path, rev: "HEAD" }).catch(() => null);
			// 两次读取并行：串行会让大文件明显变慢
			const [newSide, oldSide] = await Promise.all([
				rpc("file", { repo: props.repo, path: file.path, sha: target }).catch(() => null),
				beforeReq,
			]);
			setBoth({
				old: (oldSide && oldSide.content) || "",
				new: (newSide && newSide.content) || "",
				truncated: !!((oldSide && oldSide.truncated) || (newSide && newSide.truncated)),
			});
		} catch (e) {
			setFullError((e && e.message) || String(e));
		} finally {
			setFullLoading(false);
		}
	};
	/** 切换视图；切到全文件时触发一次加载。 */
	const switchMode = (next) => {
		setMode(next);
		if (next === "full") loadFull();
	};

	/**
	 * 开始拖动标题栏移动窗口。
	 *
	 * 和调整大小一样：起拖时记一次基准（指针位置 + 当前左上角），之后只按位移算。
	 * 按钮上的按下不算拖动——否则点「关闭」时手一抖就把窗口挪走了。
	 */
	const startMove = (ev) => {
		if (ev.target && ev.target.closest && ev.target.closest("button, select, input")) return;
		ev.preventDefault();
		const box = ev.currentTarget && ev.currentTarget.parentElement;
		if (!box) return;
		const rect = box.getBoundingClientRect();
		const base = { x: ev.clientX, y: ev.clientY, left: rect.left, top: rect.top };
		const move = (e) => {
			const next = clampModalPos(
				{ x: base.left + (e.clientX - base.x), y: base.top + (e.clientY - base.y) },
				{ w: rect.width, h: rect.height },
			);
			setPos(next);
		};
		const up = () => {
			document.removeEventListener("mousemove", move);
			document.removeEventListener("mouseup", up);
			// 松手才写存储，拖动过程中不写
			setPos((cur) => { if (cur) writeModalPos(cur); return cur; });
		};
		document.addEventListener("mousemove", move);
		document.addEventListener("mouseup", up);
	};

	/**
	 * 开始拖动右下角（或任一边）调整大小。
	 *
	 * 关键：起拖时把「当前尺寸 + 指针位置」记成固定基准，之后只按位移增量算。
	 * 每帧重新读 DOM 尺寸会形成反馈环——拖动改尺寸 → 布局变 → 量到的新尺寸又参与计算。
	 */
	const startResize = (ev, dir) => {
		ev.preventDefault();
		ev.stopPropagation();
		const box = ev.currentTarget && ev.currentTarget.parentElement;
		const rect = box ? box.getBoundingClientRect() : { width: 900, height: 600 };
		dragRef.current = {
			x: ev.clientX, y: ev.clientY,
			w: rect.width, h: rect.height,
			dir: dir || "se",
		};
		const onMove = (e) => {
			const base = dragRef.current;
			if (!base) return;
			const dx = e.clientX - base.x;
			const dy = e.clientY - base.y;
			// 只有带对应方向时才改那一维：拉右边只改宽，拉下边只改高
			const nextW = base.dir.includes("e") || base.dir.includes("w")
				? clampModalSize(base.w + (base.dir.includes("w") ? -dx : dx), "w")
				: base.w;
			const nextH = base.dir.includes("s") || base.dir.includes("n")
				? clampModalSize(base.h + (base.dir.includes("n") ? -dy : dy), "h")
				: base.h;
			setSize({ w: nextW, h: nextH });
		};
		const onUp = () => {
			document.removeEventListener("mousemove", onMove);
			document.removeEventListener("mouseup", onUp);
			dragRef.current = null;
			// 松手才写存储：拖动过程中每帧写会把 localStorage 打爆。
			// 写的是 setSize 算出的值，不重新量 DOM——量到的可能还是拖动前的尺寸。
			setSize((cur) => { if (cur) writeModalSize(cur); return cur; });
		};
		document.addEventListener("mousemove", onMove);
		document.addEventListener("mouseup", onUp);
	};

	if (!file) return null;
	// 尺寸 + 位置一起给：位置为 null 时不设 left/top，交给 CSS 居中
	// 贴边：铺满面板左侧，并随面板左右拖动实时缩放。
	//
	// 面板宽度是拖出来的，window 的 resize 事件收不到——必须直接观察面板元素。
	// ResizeObserver 能同时覆盖「窗口变了」和「面板被拖动」两种情况。
	useEffect(() => {
		if (!docked) return;
		// 进贴边前先把当前尺寸记下来，取消贴边时还原
		if (freeSizeRef.current === null && size) freeSizeRef.current = size;
		const panel = document.querySelector(".dkg");
		if (!panel) return;
		const apply = () => {
			const rect = panel.getBoundingClientRect();
			const box = dockToPanel(rect);
			setPos({ x: box.x, y: box.y });
			setSize({ w: box.w, h: box.h });
		};
		apply();
		window.addEventListener("resize", apply);
		let observer = null;
		if (typeof ResizeObserver === "function") {
			observer = new ResizeObserver(apply);
			observer.observe(panel);
		}
		return () => {
			window.removeEventListener("resize", apply);
			if (observer) observer.disconnect();
		};
	}, [docked]);

	// 取消贴边：把尺寸还原成贴边前的大小，否则会留下一个铺满左侧的巨型窗口
	useEffect(() => {
		if (docked) return;
		if (freeSizeRef.current) {
			setSize(freeSizeRef.current);
			freeSizeRef.current = null;
		}
	}, [docked]);

	const style = {};
	if (!max) {
		if (size) { style.width = size.w + "px"; style.height = size.h + "px"; }
		if (pos) { style.left = pos.x + "px"; style.top = pos.y + "px"; }
	}
	return (
	// 不要遮罩：遮罩会拦掉右侧面板的点击，导致必须先关窗口才能选下一个文件。
	// 关闭走标题栏的「关闭」按钮或 Esc。
	<div className={"dkg-modal-layer" + (docked ? " docked" : "")}>
			<div className={"dkg-modal" + (max ? " max" : "")} style={style} onClick={(ev) => ev.stopPropagation()}>
				<div className="dkg-modal-head" onMouseDown={max ? undefined : startMove} title={max ? undefined : "拖动标题栏可移动窗口"}>
					<span className="dkg-modal-title" title={file.path}>{file.path}</span>
					<span className="dkg-add">+{file.additions}</span>
					<span className="dkg-del">−{file.deletions}</span>
					{Array.isArray(files) && files.length > 1 ? (
						<select
							className="dkg-modal-pick"
						value={file.__key || file.path}
							onChange={(ev) => onPick(ev.target.value)}
							title="切换到其它文件"
						>
						{files.map((f) => <option key={f.__key || f.path} value={f.__key || f.path}>{f.__repo && f.__repo !== props.repo ? (shortRepoLabel(f.__repo, props.rootDir || "") + " · ") : ""}{f.path}</option>)}
						</select>
					) : null}
					{/* 看差异 / 看全文件：差异只显示改动，全文件带上下文 */}
					<div className="dkg-modal-modes">
						<button type="button" className={"dkg-btn sm" + (mode === "diff" ? " on" : "")} onClick={() => switchMode("diff")} title="只看改动的片段">差异</button>
						<button type="button" className={"dkg-btn sm" + (mode === "full" ? " on" : "")} onClick={() => switchMode("full")} title="显示整个文件，改动行高亮">全文件</button>
					</div>
					<button
						type="button"
						className={"dkg-btn" + (docked ? " on" : "")}
						onClick={() => setDocked((v) => { const next = !v; writeModalDock(next); return next; })}
						title="贴住面板左侧（不挡右侧文件树，可直接双击下一个文件）"
					>
						{docked ? "取消贴边" : "贴边"}
					</button>
					<button type="button" className="dkg-btn" onClick={() => setMax((v) => !v)} title="最大化 / 还原（F）">
						{max ? "还原" : "最大化"}
					</button>
					<button type="button" className="dkg-btn" onClick={onClose} title="关闭（Esc）">关闭</button>
				</div>
				<div className="dkg-modal-body">
					{file.__truncated ? <div className="dkg-note">差异过大，已截断；请谨慎确认提交内容。</div> : null}
					{mode === "full" ? (
						fullLoading ? <div className="dkg-note">读取文件…</div>
						: fullError ? <div className="dkg-error">{fullError}</div>
						: both ? <FullFileView oldContent={both.old} newContent={both.new} hunks={file.hunks} truncated={both.truncated} />
						: <div className="dkg-note">没有读到文件内容。</div>
					) : <SideBySideDiff file={file} />}
				</div>
				{max || docked ? null : (
					<Fragment>
						{/* 四边 + 四角都能拖：右下角最常用，边留给「只想调一维」的场景 */}
						<span className="dkg-rz n" onMouseDown={(e) => startResize(e, "n")} />
						<span className="dkg-rz s" onMouseDown={(e) => startResize(e, "s")} />
						<span className="dkg-rz e" onMouseDown={(e) => startResize(e, "e")} />
						<span className="dkg-rz w" onMouseDown={(e) => startResize(e, "w")} />
						<span className="dkg-rz ne" onMouseDown={(e) => startResize(e, "ne")} />
						<span className="dkg-rz nw" onMouseDown={(e) => startResize(e, "nw")} />
						<span className="dkg-rz se" onMouseDown={(e) => startResize(e, "se")} />
						<span className="dkg-rz sw" onMouseDown={(e) => startResize(e, "sw")} />
					</Fragment>
				)}
			</div>
		</div>
	);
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

/**
 * 提交列表的加载骨架。
 *
 * 为什么需要：仓库多时（几十个）读取要几秒，之前这段时间列表区是**完全空白**——
 * 用户看不出是在读、还是读完了没数据。骨架行能说明「正在读」。
 *
 * @param {{rows?: number}} props 骨架行数
 */
function CommitSkeleton({ rows = 6 }) {
	const count = Math.max(1, Math.min(Number(rows) || 6, 20));
	return (
		<div className="dkg-skeleton" aria-hidden="true">
			{Array.from({ length: count }, (_, i) => (
				<div key={i} className="dkg-skeleton-row">
					<span className="dkg-skeleton-dot" />
					<span className="dkg-skeleton-bar" style={{ width: (72 - (i % 4) * 12) + "%" }} />
				</div>
			))}
		</div>
	);
}
/**
 * 把仓库绝对路径压成「相对根目录」的短标签。
 *
 * 用户反馈：子仓库标签显示成「根目录 + repos + 仓库名」的完整路径，
 * 太长把提交说明挤没了。改成相对打开时的根目录，只留 `repos/<仓库名>`。
 *
 * 不是根目录下的（用户单独勾了别处的仓库）就退回目录名，至少比全路径短。
 *
 * @param {string} repoPath 仓库绝对路径
 * @param {string} rootPath 打开时的根目录
 * @returns {string} 短标签
 */
export function shortRepoLabel(repoPath, rootPath) {
	const full = String(repoPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
	const root = String(rootPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
	if (!full) return "";
	if (root && full.startsWith(root + "/")) {
		const rel = full.slice(root.length + 1);
		if (rel) return rel;
	}
	// 根目录自己：显示目录名
	const parts = full.split("/").filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1] : full;
}
// ---------- 提交列表 ----------
// 提交表格的一行：分支图 | 说明 | 引用 | 作者 | 日期（与表头同列宽，GoLand Log 表格的形态）
function CommitRow(props) {
	const c = props.commit;
	const rootDir = props.rootDir;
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
				{c.__repo ? <span className="dkg-repo-tag" title={c.__repo}>{shortRepoLabel(c.__repo, rootDir)}</span> : null}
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
	const { repo, refs, rootDir } = props;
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
	// 文件树的选中态与「打开的浮窗」分开：单击只选中，双击或点「查看」才开浮窗。
	// 合并成一个状态的话，单击就会弹窗——用户明确要求双击才开。
	const [treeSel, setTreeSel] = useState("");
	// 浮窗自己保存一份「当前打开的文件」快照，不跟着 detail 走。
	// 用户要求：点右侧提交记录时不要关掉左侧预览，只有双击文件才更新。
	// 若直接用 detail 派生，切提交时内容会跟着变（或变空导致浮窗消失）。
	const [openFile, setOpenFile] = useState(null);
	const [activeFile, setActiveFile] = useState("");

	// 请求序号：快速切筛选/切仓库时会连着发几个请求，只认最后一个的结果。
	// 不这么做的话，先发的慢请求后返回，会把新结果覆盖成旧数据。
	const loadSeqRef = useRef(0);

	const load = useCallback(async (silent) => {
		if (!repo) return;
		const seq = loadSeqRef.current + 1;
		loadSeqRef.current = seq;
		// 静默刷新（自动轮询）不显示加载态：否则每 30 秒列表闪一次
		if (silent !== true) setLoading(true);
		setError("");
		// 参与查询的仓库：当前仓库 + 勾选的子仓库
		// 查询集合 = 勾选集合。用户取消当前仓库后，历史里就不该再出现它的提交。
		const repoList = repoKey.split("\u0000").filter(Boolean);
		if (repoList.length === 0) { if (seq === loadSeqRef.current) setLoading(false); return; }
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
			// 过期响应直接丢掉：期间用户又改了筛选或换了仓库
			if (seq !== loadSeqRef.current) return;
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
			// 列表先渲染，详情异步补：不 await，否则仓库多时要等详情读完才看到列表，像卡住
			if (flat.length > 0) { void selectCommit(flat[0]); }
			else { setSelected(null); setDetail(null); }
		} catch (e) {
			// 过期请求的报错也不该盖掉新结果
			if (seq !== loadSeqRef.current) return;
			setCommits([]);
			setGroups([]);
			setError((e && e.message) || String(e));
		} finally {
			// 只有最新那次请求才关掉加载态：否则旧请求先结束会让骨架提前消失
			if (seq === loadSeqRef.current) setLoading(false);
		}
	}, [repo, repoKey, limit, search, author, authorPick, path, branch, since, until]);

	const selectCommit = async (c) => {
		// 手机端：选中后整屏看详情（桌面端由 CSS 忽略这个状态）
		setMobileDetail(true);
		setSelected(c);
		setDetailLoading(true);
		// 不清 activeFile / treeSel：切提交时左侧预览要留着，双击文件才换内容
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

	// 自动刷新：提交列表要能自己更新。
	//
	// 用户反馈「提交记录没有自动刷新」——之前只在筛选条件变化时加载一次，
	// 别人推了新提交就得手动点「刷新」。
	//
	// 两条触发路径：
	//   1. 定时轮询（面板开着就跟着更新）
	//   2. 窗口重新可见时立即刷一次（切走再回来不该看到旧数据）
	useEffect(() => {
		if (!repo) return;
		const tick = () => {
			// 详情正在读、或正在做写操作时跳过：避免和用户的动作打架
			if (detailLoading || loading) return;
			load(true);
		};
		const timer = setInterval(tick, 30000);
		const onVisible = () => { if (document.visibilityState === "visible") tick(); };
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [repo, load, detailLoading, loading]);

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
	// 打开某个文件的变更：从当前 detail 里取一份快照存进 openFile。
	//
	// 存快照而不是存路径：切到别的提交后 diffFiles 整个换了，
	// 只存路径的话浮窗会查不到内容而消失——而用户要的正是「切提交时浮窗留着」。
	const openFileAt = (path) => {
		setTreeSel(path);
		setActiveFile(path);
		const hit = diffFiles.find((f) => f.path === path);
		if (hit) setOpenFile(hit);
	};
	// 浮窗顶部下拉的候选：优先当前提交的文件，切提交后仍保留原文件的上下文
	const openFileList = useMemo(() => {
		const list = diffFiles.slice();
		if (openFile && !list.some((f) => f.path === openFile.path)) list.unshift(openFile);
		return list;
	}, [diffFiles, openFile]);

	// 两个可拖的比例：
	//   mainPct   —— 列表区与详情区之间（抽屉上下堆叠时决定详情整块多高）
	//   detailPct —— 详情内部「差异 / 说明」之间
	// GoLand 这两处都能拖，用户要的正是这个。
	// 手机端：筛选条默认折叠，否则一屏全是输入框（用户反馈「没有手机端的感觉」）
	const [filtersOpen, setFiltersOpen] = useState(false);
	// 手机端：历史页两级导航——先列表，点一条后整屏看详情
	const [mobileDetail, setMobileDetail] = useState(false);
	const [mainPct, setMainPct] = useState(50);
	const [detailPct, setDetailPct] = useState(50);
	// 拖动基准容器：必须精确指给分隔条，让它自己去猜祖先很容易猜错
	// （分隔条外面那层 slot 只有 10px 高，拿它当基准算出来的比例完全失真）。
	const bodyRef = useRef(null);
	const detailRef = useRef(null);

	return (
		<div className={"dkg-body" + (mobileDetail ? " dkg-mobile-detail" : " dkg-mobile-list")} ref={bodyRef} style={{ "--dkg-main-pct": mainPct + "%", "--dkg-detail-pct": detailPct + "%", "--dkg-cols": columnsTemplate(visibleCols) }}>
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
				<div className="dkg-toolbar-toggle">
					<button type="button" className="dkg-btn" onClick={() => setFiltersOpen(!filtersOpen)}>
						{filtersOpen ? "收起筛选" : "筛选"}
					</button>
				</div>
				<div className={"dkg-toolbar" + (filtersOpen ? " open" : "")}>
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
					{/* 加载中给骨架而不是空白：空白看起来像卡住，用户不知道是在读还是没数据 */}
					{loading && commits.length === 0 ? <CommitSkeleton rows={6} /> : null}
					{commits.length === 0 && !loading ? <div className="dkg-note">没有匹配的提交。</div> : null}
					{commits.map((c, i) => (
						<CommitRow key={c.sha} commit={c} index={i} rootDir={rootDir} visibleCols={visibleCols} active={selected && selected.sha === c.sha} onSelect={selectCommit} />
					))}
				</div>
			</div>

			{/* 列表与详情之间的分隔条：抽屉里上下堆叠时，整块详情的高度由它拖动决定 */}
			<div className="dkg-splitter-slot dkg-splitter-main">
				<DragSplitter value={mainPct} onChange={setMainPct} min={20} max={85} containerRef={bodyRef} />
			</div>

			{/* 右栏：详情按上下分区（GoLand 的 Commit 面板：上方差异、下方说明），可拖动 */}
			<div className="dkg-detail" ref={detailRef}>
				{/* 手机端返回列表：两级导航的出口 */}
				<div className="dkg-mobile-back">
					<button type="button" className="dkg-btn" onClick={() => setMobileDetail(false)}>← 返回列表</button>
				</div>
				{!selected ? <div className="dkg-note">选择左侧一条提交查看详情。</div> : null}
				{selected && detailLoading ? <div className="dkg-note">读取中…</div> : null}
				{detail && detail.error ? <div className="dkg-error">{detail.error}</div> : null}
				{detail && !detail.error && !detailLoading ? (
					<>
						{/* 上方：变更文件与逐行差异 */}
						<div className="dkg-detail-diff">
							{/* 先只给文件树：点文件（或后面的「查看」）才打开变更浮窗，
							    不再把逐行差异直接铺在侧栏里——侧栏太窄，读代码很难受。 */}
							{diffFiles.length > 0 ? (
								<div className="dkg-tree-only">
									<div className="dkg-tree-hint">共 {diffFiles.length} 个文件，双击文件名或点「查看」打开变更</div>
									<FileTree
										files={diffFiles}
										selected={treeSel}
										onSelect={(p) => setTreeSel(treeSel === p ? "" : p)}
										onOpen={(p) => openFileAt(p)}
									/>
								</div>
							) : <div className="dkg-note">这条提交没有可显示的差异。</div>}
							{detail.diff && detail.diff.truncated ? <div className="dkg-note">差异过大，已截断显示。</div> : null}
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

				{/* 变更浮窗：放在 detailLoading 分支**外面**。
				    切提交时 detailLoading 会变 true，放在里面会导致浮窗被卸载再重挂——
				    用户看到的就是「闪一下、位置跳回默认」。 */}
				{openFile ? (
					<DiffModal
						key={openFile.__key || ((selected && selected.sha ? selected.sha + ":" : "") + openFile.path)}
						file={openFile}
						files={openFileList}
						repo={selected && (selected.__repo || repo)}
						sha={selected && selected.sha}
						onPick={(p) => openFileAt(p)}
						onClose={() => { setOpenFile(null); setActiveFile(""); }}
					/>
				) : null}
			</div>
		</div>
	);
}

// ---------- 工作区页 ----------
// 三组：已暂存 / 未暂存 / 未跟踪。勾选文件加入或移出暂存区；
// 提交前先「预览变更」，看到完整差异再确认提交，提交后可一键推送。
function WorktreePane(props) {
	const { repo, status, onRefresh, groups, repos, selectedRepos, onToggleRepo, onOnlyCurrent, onSelectAll, rootDir } = props;
	const [checked, setChecked] = useState({});
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState("");
	const [error, setError] = useState("");
	const [preview, setPreview] = useState(null);
	const [hunkPreview, setHunkPreview] = useState(null);
	const [previewLoading, setPreviewLoading] = useState(false);
	const previewSeqRef = useRef(0);
	const compareSeqRef = useRef(0);
	const [contentVersion, setContentVersion] = useState(0);
	const [restoreConfirm, setRestoreConfirm] = useState(false);
	// 片段级勾选：键是「文件路径#片段序号」，值是是否勾选。
	// 用户要求「甚至可以勾选文件中的部分变更提交」。
	const [hunkPick, setHunkPick] = useState({});
	const [result, setResult] = useState(null);
	const [activeFile, setActiveFile] = useState("");
	// 双击打开的前后对比：{ path, file }，file 是宿主返回的单文件差异
	const [compare, setCompare] = useState(null);
	// DSH 内置 Git 变更面板风格：文件树、筛选、隐藏测试、展开/折叠、分栏与换行。
	const [fileFilter, setFileFilter] = useState("");
	const [hideTests, setHideTests] = useState(false);
	const [splitDiff, setSplitDiff] = useState(false);
	const [wrapDiff, setWrapDiff] = useState(false);
	const [treeOpen, setTreeOpen] = useState(true);
	const [openKeys, setOpenKeys] = useState(() => new Set());
	const [viewedKeys, setViewedKeys] = useState(() => new Set());
	const [selectedKey, setSelectedKey] = useState("");
	const [commitOpen, setCommitOpen] = useState(false);
	const repoSelectionKey = (Array.isArray(selectedRepos) ? selectedRepos : []).join("\u0000");
	useEffect(() => {
		previewSeqRef.current += 1;
		compareSeqRef.current += 1;
		setPreview(null);
		setHunkPreview(null);
		setHunkPick({});
		setCompare(null);
		setChecked({});
		setOpenKeys(new Set());
		setViewedKeys(new Set());
		setSelectedKey("");
		setRestoreConfirm(false);
	}, [repo, repoSelectionKey]);
	useEffect(() => {
		setContentVersion((value) => value + 1);
		setHunkPick({});
		// 状态刷新没有内容 digest，保守清空已审阅，避免同行数修改被误认为已审阅。
		setViewedKeys(new Set());
	}, [groups]);

	// 多仓库：把每个仓库的条目拍平并标上来源仓库；单仓库时就是当前仓库的一份
	const repoGroups = Array.isArray(groups) && groups.length > 0
		? groups
		: [{ repo, ok: true, status }];
	const multi = repoGroups.length > 1;
	const entries = [];
	for (const g of repoGroups) {
		const list = (g && g.status && g.status.entries) || [];
		for (const e of list) entries.push(Object.assign({ __repo: g.repo, __failed: g.ok === false, __error: g.error }, e));
	}
	const failedRepos = repoGroups.filter((g) => g && g.ok === false);
	const staged = entries.filter((e) => e.staged);
	const untracked = entries.filter((e) => e.untracked);

	// 多仓库时同名文件会撞车，勾选键带上仓库前缀
	const keyOf = (e) => (e.__repo || repo) + "\u0000" + e.path;
	const viewedKeyOf = (e) => keyOf(e) + "#" + (Number(e.additions) || 0) + ":" + (Number(e.deletions) || 0);
	const visibleEntries = entries.filter((e) => {
		const query = fileFilter.trim().toLowerCase();
		if (query && !String(e.path || "").toLowerCase().includes(query)) return false;
		if (hideTests && isTestPath(e.path)) return false;
		return true;
	});
	const allOpen = visibleEntries.length > 0 && visibleEntries.every((e) => openKeys.has(keyOf(e)));
	const allChecked = visibleEntries.length > 0 && visibleEntries.every((e) => e.staged || checked[keyOf(e)]);
	const firstVisibleKey = visibleEntries.length > 0 ? keyOf(visibleEntries[0]) : "";
	const currentGroup = repoGroups.find((g) => g && g.repo === repo) || repoGroups[0] || null;
	const currentStatus = (currentGroup && currentGroup.status) || status || {};
	const totalAdd = visibleEntries.reduce((n, e) => n + (Number(e.additions) || 0), 0);
	const totalDel = visibleEntries.reduce((n, e) => n + (Number(e.deletions) || 0), 0);
	const viewedCount = visibleEntries.filter((e) => viewedKeys.has(viewedKeyOf(e))).length;
	const toggleFile = (entry) => {
		const key = keyOf(entry);
		setSelectedKey(key);
		setOpenKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key); else next.add(key);
			return next;
		});
	};
	const selectTreeFile = (key) => {
		const entry = visibleEntries.find((e) => keyOf(e) === key);
		if (!entry) return;
		setSelectedKey(key);
		setOpenKeys((prev) => new Set(prev).add(key));
	};
	const openTreeFile = (key) => {
		const entry = visibleEntries.find((e) => keyOf(e) === key);
		if (entry) compareFile(entry);
	};
	const toggleAllFiles = () => {
		setOpenKeys(allOpen ? new Set() : new Set(visibleEntries.map(keyOf)));
	};
	const toggleAllChecked = () => {
		setChecked((prev) => {
			const next = Object.assign({}, prev);
			for (const entry of visibleEntries) if (!entry.staged) next[keyOf(entry)] = !allChecked;
			return next;
		});
	};
	const toggleViewed = (entry) => {
		const key = viewedKeyOf(entry);
		setViewedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key); else next.add(key);
			return next;
		});
	};
	useEffect(() => {
		const live = new Set(entries.map(keyOf));
		setOpenKeys((prev) => {
			const next = new Set(Array.from(prev).filter((key) => live.has(key)));
			return next.size === prev.size ? prev : next;
		});
		setViewedKeys((prev) => {
			const viewedLive = new Set(entries.map(viewedKeyOf));
			const next = new Set(Array.from(prev).filter((key) => viewedLive.has(key)));
			return next.size === prev.size ? prev : next;
		});
		setSelectedKey((prev) => live.has(prev) ? prev : "");
	}, [entries]);
	useEffect(() => {
		if (firstVisibleKey && openKeys.size === 0) setOpenKeys(new Set([firstVisibleKey]));
	}, [firstVisibleKey]);
	// 勾选但还没暂存的文件：用户勾了复选框就该能直接提交，
	// 不能要求「先点暂存再点提交」——截图里就是这个坑，按钮一直灰着。
	const pickedUnstaged = entries.filter((e) => !e.staged && checked[keyOf(e)]);
	const pickedHunkFileKeys = new Set(Object.keys(hunkPick).filter((key) => hunkPick[key]).map((key) => key.slice(0, key.lastIndexOf("#"))));
	const wholeFilesToStage = pickedUnstaged.filter((e) => !pickedHunkFileKeys.has(keyOf(e)));
	const commitCount = staged.length + wholeFilesToStage.length + pickedHunkFileKeys.size;
	const unstaged = entries.filter((e) => !e.staged && !e.untracked);
	const toggle = (e) => setChecked((prev) => Object.assign({}, prev, { [keyOf(e)]: !prev[keyOf(e)] }));

	/**
	 * 暂存 / 取消暂存。
	 *
	 * 多仓库时 paths 可能跨仓库，必须按所属仓库分开调用——
	 * 拿一个仓库去暂存另一个仓库的文件，git 会直接报「不在仓库内」。
	 */
	const doStage = async (items, unstage) => {
		if (!items || items.length === 0) return;
		setBusy(unstage ? "取消暂存…" : "暂存中…");
		setError("");
		try {
			const byRepo = new Map();
			for (const entry of items) {
				const owner = entry.__repo || repo;
				if (!byRepo.has(owner)) byRepo.set(owner, []);
				byRepo.get(owner).push(entry.path);
			}
			for (const [owner, list] of byRepo) {
				await rpc("stage", { repo: owner, paths: list, unstage: unstage === true, confirm: true });
			}
			setChecked({});
			setHunkPick({});
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	const loadPreview = async () => {
		const seq = ++previewSeqRef.current;
		setHunkPick({});
		setPreviewLoading(true);
		setError("");
		setActiveFile("");
		try {
			const owners = repoGroups.filter((g) => g && g.ok !== false && g.repo).map((g) => g.repo);
			const list = owners.length > 0 ? owners : [repo];
			const failures = [];
			const results = await Promise.all(list.map(async (owner) => {
				const [staged, worktree] = await Promise.all([
					rpc("diff", { repo: owner, staged: true }).catch((e) => { failures.push(owner + "：" + ((e && e.message) || e)); return { files: [] }; }),
					rpc("diff", { repo: owner }).catch((e) => { failures.push(owner + "：" + ((e && e.message) || e)); return { files: [] }; }),
				]);
				return { staged, worktree };
			}));
			if (seq !== previewSeqRef.current) return;
			const files = [];
			const hunkFiles = [];
			for (let i = 0; i < results.length; i++) {
					for (const file of ((results[i].staged && results[i].staged.files) || [])) files.push(Object.assign({}, file, { __repo: list[i], __truncated: !!results[i].staged.truncated }));
					for (const file of ((results[i].worktree && results[i].worktree.files) || [])) hunkFiles.push(Object.assign({}, file, { __repo: list[i], __truncated: !!results[i].worktree.truncated }));
			}
			setPreview({ files });
			setHunkPreview({ files: hunkFiles });
			if (failures.length > 0) setError("部分仓库差异读取失败：" + failures.join("；"));
		} catch (e) {
			if (seq !== previewSeqRef.current) return;
			setError((e && e.message) || String(e));
			setPreview(null);
			setHunkPreview(null);
		} finally {
			if (seq === previewSeqRef.current) setPreviewLoading(false);
		}
	};

	const hunkKeyOf = (file, index) => (file.__repo || repo) + "\u0000" + file.path + "#" + index;
	const parseHunkKey = (key) => {
		const sep = key.lastIndexOf("#");
		const head = key.slice(0, sep);
		const idx = Number(key.slice(sep + 1));
		const nul = head.indexOf("\u0000");
		return nul >= 0
			? { repo: head.slice(0, nul), path: head.slice(nul + 1), idx }
			: { repo, path: head, idx };
	};
	/** 把 hunkPick 解析成「仓库 + 文件 → 片段序号数组」。 */
	const groupPickedHunks = () => {
		const byFile = new Map();
		for (const key of Object.keys(hunkPick)) {
			if (!hunkPick[key]) continue;
			const item = parseHunkKey(key);
			const fileKey = item.repo + "\u0000" + item.path;
			if (!byFile.has(fileKey)) byFile.set(fileKey, { repo: item.repo, path: item.path, idxs: [] });
			byFile.get(fileKey).idxs.push(item.idx);
		}
		return byFile;
	};

	/**
	 * 还原勾选的片段：丢弃这些改动，其余改动原样保留。
	 *
	 * 用户要求「像 PhpStorm 这样，局部代码还原」。宿主侧用 `git apply -R` 反向应用，
	 * 只影响选中的那几段。
	 */
	const restorePickedHunks = async () => {
		const byFile = groupPickedHunks();
		if (byFile.size === 0) { setError("先勾选要还原的片段"); return; }
		setBusy("还原中…");
		setError("");
		try {
			for (const item of byFile.values()) {
				await rpc("restore-hunks", { repo: item.repo, path: item.path, hunks: item.idxs, confirm: true });
			}
			setHunkPick({});
			await onRefresh();
			await loadPreview();
			setResult({ ok: true, message: "已还原 " + byFile.size + " 个文件的选中片段" });
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	/**
	 * 把勾选的片段加入暂存区。
	 *
	 * 按文件分组调用：每个文件一次 `stage-hunks`，片段序号是该文件 diff 里的下标。
	 * 全部勾选的文件直接整文件 add 更稳（避免 patch 拼装出错）。
	 */
	const stagePickedHunks = async () => {
		const byFile = groupPickedHunks();
		if (byFile.size === 0) { setError("先勾选要提交的片段"); return; }
		setBusy("暂存中…");
		setError("");
		try {
			for (const item of byFile.values()) {
				await rpc("stage-hunks", { repo: item.repo, path: item.path, hunks: item.idxs, confirm: true });
			}
			setHunkPick({});
			await onRefresh();
			await loadPreview();
			setResult({ ok: true, message: "已把 " + byFile.size + " 个文件的选中片段加入暂存区" });
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	// 顶部「提交」按钮跳过来时自动展开提交预览：
	// 用户要的是「点提交先看到改了什么」，而不是直接提交。
	useEffect(() => {
		if (!props.autoPreview) return;
		// 只消费一次，之后用户自己操作
		if (typeof props.onAutoPreviewDone === "function") props.onAutoPreviewDone();
		setCommitOpen(true);
		loadPreview();
	}, [props.autoPreview]);

	/**
	 * 拉单个文件的差异。
	 *
	 * 未跟踪文件走 untracked（宿主用 --no-index 对空文件比，得到整份内容）；
	 * 已暂存的看暂存区版本，其余看工作区版本——这样「看到的」和「将要提交的」一致。
	 */
	const loadOne = useCallback(async (entry) => {
		if (!entry || !entry.path) return null;
		const body = { repo: entry.__repo || repo, path: entry.path };
		if (entry.untracked) body.untracked = true;
		else if (entry.staged && entry.worktree === " ") body.staged = true;
		else if (entry.staged) body.combined = true;
		const data = await rpc("diff", body);
		return data && data.files && data.files[0] ? Object.assign({}, data.files[0], { __truncated: !!data.truncated }) : null;
	}, [repo]);

	/** 双击：打开前后并排对比（IDE 那种左右两栏）。 */
	const compareFile = async (entry) => {
		if (!entry || !entry.path) return;
		const seq = ++compareSeqRef.current;
		setError("");
		try {
			const file = await loadOne(entry);
			if (seq !== compareSeqRef.current) return;
			setCompare({ path: entry.path, file: Object.assign({}, file, { __key: keyOf(entry), __repo: entry.__repo || repo }), repo: entry.__repo || repo, key: keyOf(entry) });
		} catch (e) {
			if (seq !== compareSeqRef.current) return;
			setError((e && e.message) || String(e));
		}
	};

	// 浮窗顶部下拉的候选：当前所有变更文件（按路径去重），方便连续看下一个
	const compareList = useMemo(() => {
		const seen = new Set();
		const list = [];
		for (const e of entries) {
			if (!e || !e.path) continue;
			const key = keyOf(e);
			if (seen.has(key)) continue;
			seen.add(key);
			list.push({ path: e.path, additions: e.additions || 0, deletions: e.deletions || 0, __key: key, __repo: e.__repo || repo });
		}
		// 当前打开的文件用真实数据（带增删行数），其余用占位——下拉只需要 path
		if (compare && compare.file) {
			const current = Object.assign({}, compare.file, { __key: compare.key, __repo: compare.repo });
			const idx = list.findIndex((f) => f.__key === compare.key);
			if (idx >= 0) list[idx] = current;
			else list.unshift(current);
		}
		return list;
	}, [entries, compare, repo, multi]);

	/**
	 * 提交。
	 *
	 * 提交是「每个仓库一条」：多仓库勾选时逐仓提交，用同一段说明。
	 * 逐仓提交而不是合并，是因为 git 的提交本来就属于某个仓库，
	 * 跨仓库没法合成一条——硬合只会让人以为它们是一个提交。
	 */
	const doCommit = async () => {
		if (!message.trim()) { setError("请先填写提交说明"); return; }
		// 勾了片段就只提交这些片段：先把它们暂存进来，其余改动留在工作区。
		// 用户要求「提交的时候还支持勾选部分提交，不勾选的不提交」。
		const pickedHunks = groupPickedHunks();
		if (commitCount === 0 && pickedHunks.size === 0) {
			setError("没有可提交的内容：勾选要提交的文件，或在下面按片段勾选");
			return;
		}
		setBusy("提交中…");
		setError("");
		try {
			// 勾选了但还没暂存的文件先自动暂存：勾选框就是「要提交」的意思，
			// 不该再要求用户先手动点一次「暂存」。
			if (wholeFilesToStage.length > 0) {
				const byRepo = new Map();
				for (const e of wholeFilesToStage) {
					const owner = e.__repo || repo;
					if (!byRepo.has(owner)) byRepo.set(owner, []);
					byRepo.get(owner).push(e.path);
				}
				for (const [owner, list] of byRepo) {
					await rpc("stage", { repo: owner, paths: list, confirm: true });
				}
			}
			// 先按片段暂存（只暂存选中的部分）
			for (const item of pickedHunks.values()) {
				await rpc("stage-hunks", { repo: item.repo, path: item.path, hunks: item.idxs, confirm: true });
			}
			// 暂存后再查一次状态，拿到真正要提交的文件
			let toCommit = staged;
			if (pickedHunks.size > 0 || wholeFilesToStage.length > 0) {
				const owners = repoGroups.filter((g) => g && g.ok !== false && g.repo).map((g) => g.repo);
				const ownerList = owners.length > 0 ? owners : [repo];
				const fresh = await Promise.all(ownerList.map((owner) => rpc("status", { repo: owner })));
				toCommit = [];
				for (let i = 0; i < fresh.length; i++) {
					for (const entry of ((fresh[i] && fresh[i].entries) || [])) {
						if (entry.staged) toCommit.push(Object.assign({}, entry, { __repo: ownerList[i] }));
					}
				}
			}
			if (toCommit.length === 0) { setError("没有可提交的内容"); return; }
			const owners = [];
			for (const e of toCommit) {
				const owner = e.__repo || repo;
				if (!owners.includes(owner)) owners.push(owner);
			}
			const done = [];
			const failures = [];
			for (const owner of owners) {
				try {
					const data = await rpc("create-commit", { repo: owner, message: message.trim(), confirm: true });
					if (data && data.commit) done.push(data.commit);
				} catch (e) {
					failures.push(owner + "：" + ((e && e.message) || e));
				}
			}
			if (failures.length > 0) {
				setResult({ partial: true, count: done.length, subjects: done.map((c) => c.shortSha + " " + c.subject), failures });
				setError("部分仓库提交失败，请刷新后重试其余仓库：" + failures.join("；"));
			} else {
				setResult(done.length === 1 ? done[0] : { multi: true, count: done.length, subjects: done.map((c) => c.shortSha + " " + c.subject) });
				setMessage("");
			}
			setPreview(null);
			setHunkPreview(null);
			setHunkPick({});
			setChecked({});
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	/** 推送：有未推送提交的仓库逐个推，一个仓库失败不牵连其它。 */
	const doPush = async () => {
		setBusy("推送中…");
		setError("");
		try {
			const targets = repoGroups
				.filter((g) => g && g.ok !== false && g.status && g.status.ahead > 0)
				.map((g) => g.repo);
			if (targets.length === 0) targets.push(repo);
			const outputs = [];
			for (const owner of targets) {
				const data = await rpc("push", { repo: owner, confirm: true });
				if (data && data.output) outputs.push(data.output);
			}
			setResult({ pushed: true, output: outputs.join("；") });
			await onRefresh();
		} catch (e) {
			setError((e && e.message) || String(e));
		} finally {
			setBusy("");
		}
	};

	const previewFiles = (preview && preview.files) || [];
	const hunkPreviewFiles = (hunkPreview && hunkPreview.files) || [];
	const previewKeyOf = (f) => (f.__repo || repo) + "\u0000" + f.path;
	const shownPreview = activeFile ? previewFiles.filter((f) => previewKeyOf(f) === activeFile) : previewFiles;

	return (
		<div className="dkg-wt dkg-changes">
			<div className="dkg-changes-header">
				<div className="dkg-changes-repo">
					<span className="dkg-changes-repo-icon" aria-hidden="true">⑂</span>
					<span className="dkg-changes-repo-name" title={repo}>{multi ? String(rootDir || repo).split("/").filter(Boolean).pop() : String(repo).split("/").filter(Boolean).pop()}</span>
					{Array.isArray(repos) && repos.length > 1 ? <RepoPicker repos={repos} selected={selectedRepos} current={repo} onToggle={onToggleRepo} onOnlyCurrent={onOnlyCurrent} onSelectAll={onSelectAll} /> : null}
				</div>
				<div className="dkg-changes-branch" title={currentStatus.upstream || ""}>
					<span>{currentStatus.branch || "(分离 HEAD)"}</span>
					{currentStatus.upstream ? <><span className="dkg-changes-arrow">→</span><span>{currentStatus.upstream}</span></> : null}
				</div>
				<span className="dkg-changes-dirty">{entries.length} 处未提交</span>
				<div className="dkg-changes-header-actions">
					<button type="button" className="dkg-changes-tool" title="刷新" aria-label="刷新" onClick={onRefresh}>⟳</button>
					<button type="button" className="dkg-changes-commit-button" onClick={() => setCommitOpen((v) => !v)}>{commitOpen ? "收起提交" : "提交"}</button>
				</div>
			</div>
			{failedRepos.map((g) => <div key={g.repo} className="dkg-error">{shortRepoLabel(g.repo, rootDir)}：{g.error || "读取失败"}</div>)}
			{error ? <div className="dkg-changes-notice error" role="alert">{error}</div> : null}
			<div className="dkg-changes-toolbar">
				<button type="button" className="dkg-changes-files-toggle" aria-pressed={treeOpen} onClick={() => setTreeOpen((v) => !v)}><span aria-hidden="true">☰</span> 全部文件 {visibleEntries.length}</button>
				<label className="dkg-changes-switch"><input type="checkbox" checked={allChecked} disabled={visibleEntries.length === 0} onChange={toggleAllChecked} /><span>全选</span></label>
				<label className="dkg-changes-switch"><input type="checkbox" checked={hideTests} onChange={(e) => setHideTests(e.target.checked)} /><span>隐藏测试文件</span></label>
				<span className="dkg-changes-spacer" />
				<span className="dkg-changes-reviewed" role="status" aria-live="polite">已审阅 {viewedCount}/{visibleEntries.length}</span>
				<span className="dkg-changes-totals"><span className="dkg-add">+{totalAdd}</span><span className="dkg-del">−{totalDel}</span></span>
				<span className="dkg-changes-tools">
					<button type="button" className="dkg-changes-tool" title="刷新" aria-label="刷新" onClick={onRefresh}>⟳</button>
					<button type="button" className="dkg-changes-tool" title={allOpen ? "折叠全部" : "展开全部"} aria-label={allOpen ? "折叠全部" : "展开全部"} aria-pressed={allOpen} disabled={visibleEntries.length === 0} onClick={toggleAllFiles}>⇅</button>
					<button type="button" className="dkg-changes-tool" title={splitDiff ? "统一视图" : "分栏视图"} aria-label={splitDiff ? "统一视图" : "分栏视图"} aria-pressed={splitDiff} onClick={() => setSplitDiff((v) => !v)}>◫</button>
					<button type="button" className="dkg-changes-tool" title={wrapDiff ? "取消自动换行" : "自动换行"} aria-label={wrapDiff ? "取消自动换行" : "自动换行"} aria-pressed={wrapDiff} onClick={() => setWrapDiff((v) => !v)}>↵</button>
				</span>
			</div>
			<div className={"dkg-changes-body" + (treeOpen ? "" : " tree-hidden")}>
				<aside className="dkg-changes-tree">
					<div className="dkg-changes-search"><input value={fileFilter} onChange={(e) => setFileFilter(e.target.value)} placeholder="筛选文件…" aria-label="筛选变更文件" /></div>
					<div className="dkg-changes-tree-rows">
						{repoGroups.map((g) => {
							const list = visibleEntries.filter((e) => e.__repo === g.repo);
							if (list.length === 0) return null;
							return <div key={g.repo} className="dkg-changes-tree-group">
								{multi ? <div className="dkg-changes-tree-repo"><span title={g.repo}>{shortRepoLabel(g.repo, rootDir)}</span><span>{list.length}</span></div> : null}
							<FileTree files={list.map((e) => Object.assign({}, e, { __key: keyOf(e) }))} selected={selectedKey} onSelect={selectTreeFile} onOpen={openTreeFile}
							checked={(key) => { const entry = entries.find((e) => keyOf(e) === key); return !!(entry && (entry.staged || checked[key])); }}
							checkDisabled={(key) => { const entry = entries.find((e) => keyOf(e) === key); return !!(entry && entry.staged); }}
								onCheck={(key, on) => { const entry = entries.find((e) => keyOf(e) === key); if (entry && !entry.staged) setChecked((prev) => Object.assign({}, prev, { [key]: on })); }} />
							</div>;
						})}
						{visibleEntries.length === 0 ? <div className="dkg-changes-empty">没有匹配的变更文件</div> : null}
					</div>
				</aside>
				<main className="dkg-changes-files">
					{visibleEntries.map((entry) => <ChangeFileCard key={keyOf(entry)} fileKey={keyOf(entry)} entry={entry} revision={contentVersion} busy={!!busy} onStage={() => doStage([entry], entry.staged)}
					repoLabel={multi ? shortRepoLabel(entry.__repo, rootDir) : ""} open={openKeys.has(keyOf(entry))} onToggle={() => toggleFile(entry)}
						loadFile={loadOne} split={splitDiff} wrap={wrapDiff} viewed={viewedKeys.has(viewedKeyOf(entry))} onToggleViewed={() => toggleViewed(entry)} onOpenModal={() => compareFile(entry)} />)}
					{visibleEntries.length === 0 ? <div className="dkg-changes-centered"><div className="dkg-changes-empty-icon">✓</div><div>工作区干净或没有匹配的改动。</div></div> : null}
				</main>
			</div>
			{commitOpen ? <div className="dkg-wt-commit dkg-changes-commit">
				<div className="dkg-changes-commit-head"><span>提交更改</span><button type="button" className="dkg-link" onClick={() => setCommitOpen(false)}>收起</button></div>
				<textarea className="dkg-textarea" rows={3} value={message} placeholder="提交说明（第一行是标题，空一行后可写正文）" onChange={(e) => setMessage(e.target.value)} />
				<div className="dkg-wt-actions">
					<button type="button" className="dkg-btn" onClick={() => doStage(visibleEntries.filter((e) => !e.staged), false)} disabled={!!busy || visibleEntries.every((e) => e.staged)}>暂存可见文件</button>
					<button type="button" className="dkg-btn" onClick={() => doStage(visibleEntries.filter((e) => e.staged), true)} disabled={!!busy || visibleEntries.every((e) => !e.staged)}>取消暂存可见文件</button>
					<button type="button" className="dkg-btn" onClick={loadPreview} disabled={!!busy || commitCount === 0}>{previewLoading ? "读取中…" : "预览变更"}</button>
					<button type="button" className="dkg-btn primary" onClick={doCommit} disabled={!!busy || commitCount === 0 || !message.trim()}>提交</button>
					<button type="button" className="dkg-btn" onClick={doPush} disabled={!!busy || (status && status.ahead === 0)} title={status && status.ahead === 0 ? "没有待推送的提交" : "推送到远端"}>{status && status.ahead > 0 ? "推送 " + status.ahead + " 个提交" : "推送"}</button>
				</div>
				<div className="dkg-hint">提交包含全部已暂存文件、勾选的未暂存文件与单独勾选的片段；同一文件只勾片段时不会整文件暂存。</div>
				{busy ? <div className="dkg-hint">{busy}</div> : null}
				{error ? <div className="dkg-error">{error}</div> : null}
				{result && result.pushed ? <div className="dkg-ok">推送完成{result.output ? "：" + truncate(result.output, 200) : ""}</div> : null}
				{result && result.partial ? <div className="dkg-error">已提交 {result.count} 个仓库；失败：{result.failures.join("；")}</div> : result && result.multi ? <div className="dkg-ok">已在 {result.count} 个仓库分别提交：{result.subjects.join("；")}</div> : result && result.subject ? <div className="dkg-ok">已提交 {result.shortSha}：{truncate(result.subject, 80)}</div> : null}
				{preview ? <div className="dkg-preview">
					<div className="dkg-preview-head"><span>提交预览：{previewFiles.length} 个文件</span><button type="button" className="dkg-link" onClick={() => { setPreview(null); setHunkPreview(null); setHunkPick({}); setActiveFile(""); }}>收起</button></div>
					{hunkPreviewFiles.length > 0 ? <div className="dkg-hunk-pick">
						<div className="dkg-hunk-head"><span>按片段提交（勾选的才提交，不勾选的不提交）</span><button type="button" className="dkg-btn danger" disabled={!!busy} onClick={() => setRestoreConfirm(true)} title="丢弃选中片段里的改动（其余改动不受影响）">还原选中</button><button type="button" className="dkg-btn" disabled={!!busy} onClick={stagePickedHunks}>暂存选中片段</button></div>
							{hunkPreviewFiles.map((f) => <div key={previewKeyOf(f)} className="dkg-hunk-file"><div className="dkg-hunk-filehead">{multi ? shortRepoLabel(f.__repo, rootDir) + " · " : ""}{f.path}</div>{(f.hunks || []).map((h, hi) => {
							const key = hunkKeyOf(f, hi);
							return <label key={key} className="dkg-hunk-item"><input type="checkbox" checked={!!hunkPick[key]} onChange={(ev) => setHunkPick({ ...hunkPick, [key]: ev.target.checked })} /><span className="dkg-hunk-header" title={h.header}>{h.header}</span></label>;
						})}</div>)}
					</div> : null}
					<div className="dkg-detail-split"><FileTree files={previewFiles.map((f) => Object.assign({}, f, { __key: previewKeyOf(f) }))} selected={activeFile} onSelect={(key) => setActiveFile(activeFile === key ? "" : key)} /><div className="dkg-diffs">{shownPreview.map((f) => <DiffFile key={previewKeyOf(f)} file={f} defaultOpen={!!activeFile || previewFiles.length <= 3} />)}</div></div>
				</div> : null}
			</div> : null}
			{compare && compare.file ? <DiffModal key={compare.key} file={compare.file} files={compareList} repo={compare.repo} rootDir={rootDir} onPick={(key) => { const hit = entries.find((e) => keyOf(e) === key); if (hit) compareFile(hit); }} onClose={() => setCompare(null)} /> : null}
			{restoreConfirm ? <DockDialog title="还原选中片段" confirmText="确认还原" onCancel={() => setRestoreConfirm(false)} onConfirm={async () => { setRestoreConfirm(false); await restorePickedHunks(); }}><div className="dkg-note">将丢弃勾选的未暂存片段，其余改动不受影响。此操作不可撤销。</div></DockDialog> : null}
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
	// 菜单默认左对齐；右侧空间不够时翻转，避免被面板边界裁掉
	const [flip, setFlip] = useState(false);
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
	// 打开后量一次：菜单若超出视口右边，改成右对齐
	useEffect(() => {
		if (!open) return;
		const root = rootRef.current;
		if (!root) return;
		const menu = root.querySelector(".dkg-repopick-menu");
		if (!menu) return;
		const box = menu.getBoundingClientRect();
		if (box.right > window.innerWidth - 8) setFlip(true);
		else setFlip(false);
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
				<div className={"dkg-repopick-menu" + (flip ? " flip" : "")} role="listbox" aria-multiselectable="true">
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
	// 初始值取上次记住的勾选：多人共用同一实例时，每个人的偏好各自存在自己的浏览器里
	const [selectedRepos, setSelectedRepos] = useState(() => {
		const saved = readPickedRepos();
		return saved ? saved.paths : [];
	});
	// 默认全选（当前仓库 + 全部子仓库）。
	// 一旦用户手动改过勾选，就不再自动覆盖——否则他取消一个，下次扫描又勾回来。
	const userPickedRef = useRef(false);
	// 记住这份勾选属于哪个主仓库：换仓库时路径对不上，不能沿用
	const savedRootRef = useRef(readPickedRepos() || null);
	// 全选 / 取消全选：paths 为空或只有当前仓库时即「取消全选」
	const setAllRepos = (paths) => {
		userPickedRef.current = true;
		const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
		setSelectedRepos(list.length > 0 ? list : [repo]);
	};
	// 勾选/取消勾选参与查询的仓库。
	// 允许取消当前仓库——用户就是要去掉它只看子仓库；
	// 但至少要留一个，全空就没东西可查了。
	const toggleRepo = (path) => {
		userPickedRef.current = true;
		setSelectedRepos((prev) => toggleRepoSelection(prev, path, repo));
	};
	const [repo, setRepo] = useState(props && props.repo ? props.repo : "");
	const [refs, setRefs] = useState(null);
	const [status, setStatus] = useState(null);
	// 工作区的多仓库状态：[{ repo, ok, status }]。与历史页的 groups 分开，避免语义串味。
	const [statusGroups, setStatusGroups] = useState([]);
	// 顶部三个操作按钮的忙碌态与结果提示（更新 / 提交 / 推送）
	const [opBusy, setOpBusy] = useState("");
	const [opMsg, setOpMsg] = useState("");
	const [opError, setOpError] = useState("");
	// 弹窗状态：null 表示关闭。用户明确不要浏览器原生弹窗。
	const [pushDlg, setPushDlg] = useState(null);   // 推送确认：列出未推送提交
	const [pullDlg, setPullDlg] = useState(null);   // 更新冲突：三选一
	const [dlgBusy, setDlgBusy] = useState(false);
	const [diag, setDiag] = useState(null);
	const [diagBusy, setDiagBusy] = useState(false);
	// 工作区的「提交预览」是否被顶部「提交」按钮唤起（跳转过去后自动展开）
	const [autoPreview, setAutoPreview] = useState(false);
	// 参与工作区查询的仓库集合。用 join 做稳定键：数组每次渲染都是新引用，
	// 直接进 useCallback 依赖会让 refresh 每帧重建、请求互相取消。
	const activeRepoKey = (selectedRepos.length > 0 ? selectedRepos : (repo ? [repo] : [])).join("\u0000");
	const [tab, setTab] = useState("history");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [note, setError2] = useState("");
	const booted = useRef(false);
	const refreshSeqRef = useRef(0);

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

	// 扫描到子仓库后决定默认勾选：
	// 有保存过的偏好就沿用它，没有才全选（当前仓库 + 全部子仓库）。
	// 匹配用 realpath 归一化后再比：macOS 上 /tmp 是 /private/tmp 的符号链接，
	// 直接比字符串会把「同一个目录」判成不同。
	useEffect(() => {
		if (userPickedRef.current) return;
		if (!repos || repos.length === 0) return;
		const all = repos.map((r) => r.path).filter(Boolean);
		if (all.length === 0) return;
		const saved = savedRootRef.current;
		if (saved && saved.paths.length > 0) {
			// 归一化后比较：只保留仍然存在的仓库（目录可能被删、被改名）
			const norm = (p) => String(p).replace(/\/private\/tmp\//, "/tmp/");
			const allNorm = new Map(all.map((p) => [norm(p), p]));
			const valid = saved.paths.map((p) => allNorm.get(norm(p))).filter(Boolean);
			if (valid.length > 0) { setSelectedRepos(valid); return; }
		}
		if (all.length <= 1) return;
		setSelectedRepos(all);
	}, [repos]);

	// 勾选变化时写回浏览器：刷新后沿用这次的选择。
	// 只在用户手动改过之后写——自动全选的结果也写，但那样会覆盖掉
	// 「用户上次只选了三个」的偏好，所以这里按 userPickedRef 判断。
	useEffect(() => {
		if (!userPickedRef.current) return;
		if (!repo) return;
		writePickedRepos(repo, selectedRepos);
	}, [selectedRepos, repo]);

	// 仓库变化后拉引用与工作区状态。
	//
	// 工作区与历史页共用同一套仓库勾选：选中多个时逐仓读状态，
	// 面板按仓库分组显示，这样「当前目录 + 子仓库」的改动能一次看全。
	const refreshRepo = useCallback(async () => {
		const seq = ++refreshSeqRef.current;
		if (!repo) { setRefs(null); setStatus(null); setStatusGroups([]); return; }
		const list = activeRepoKey ? activeRepoKey.split("\u0000").filter(Boolean) : [repo];
		try {
			if (list.length <= 1) {
				const only = list[0] || repo;
				const [r, s] = await Promise.all([rpc("refs", { repo: only }), rpc("status", { repo: only })]);
				if (seq !== refreshSeqRef.current) return;
				setRefs(r);
				setStatus(s);
				setStatusGroups([{ repo: only, ok: true, status: s }]);
			} else {
				const data = await rpc("status", { repos: list });
				if (seq !== refreshSeqRef.current) return;
				const results = (data && data.results) || [];
				setStatusGroups(results);
				// 顶部的引用条仍看当前仓库：它是「你在哪个分支上」，不该随勾选漂移
				try {
					const r = await rpc("refs", { repo });
					if (seq !== refreshSeqRef.current) return;
					setRefs(r);
				} catch { if (seq === refreshSeqRef.current) setRefs(null); }
				// 顶部徽标要汇总所有仓库：只在当前仓库上取 ahead 的话，
				// 提交发生在子仓库时顶部永远显示「无待推送」。
				const ok = results.filter((x) => x && x.ok && x.status);
				const base = (ok.find((x) => x.repo === repo) || ok[0] || {}).status || null;
				if (base) {
					const sumAhead = ok.reduce((n, x) => n + (Number(x.status.ahead) || 0), 0);
					const sumBehind = ok.reduce((n, x) => n + (Number(x.status.behind) || 0), 0);
					const dirtyTotal = ok.reduce((n, x) => n + ((x.status.entries || []).length), 0);
					setStatus(Object.assign({}, base, { ahead: sumAhead, behind: sumBehind, dirtyCount: dirtyTotal }));
				} else {
					setStatus(null);
				}
			}
		} catch (e) {
			if (seq !== refreshSeqRef.current) return;
			setError((e && e.message) || String(e));
			setRefs(null);
			setStatus(null);
			setStatusGroups([]);
		}
	}, [repo, activeRepoKey]);

	useEffect(() => { refreshRepo(); }, [refreshRepo]);

	/** 统一的写操作执行器：忙碌态、结果提示、出错都在一处处理。 */
	const runOp = async (label, fn) => {
		if (opBusy) return;
		setOpBusy(label);
		setOpMsg("");
		setOpError("");
		try {
			const text = await fn();
			setOpMsg(text || (label + "完成"));
			await refreshRepo();
		} catch (e) {
			setOpError((e && e.message) || String(e));
		} finally {
			setOpBusy("");
		}
	};

	/**
	 * 诊断推送环境。
	 *
	 * 用户反馈「同一台机器 AI 能推，面板不能」——差别只在执行环境。
	 * 这个按钮把宿主进程看到的 HOME / SSH 文件 / 连通性都列出来，不用猜。
	 * 连通性由宿主端用 git ls-remote 实测（与推送同一条路），不用系统 ssh 假装通过。
	 */
	const runDiagnose = async () => {
		if (diagBusy) return;
		setDiagBusy(true);
		setOpError("");
		try {
			const data = await rpc("diagnose", { repo });
			setDiag(data);
		} catch (e) {
			setOpError((e && e.message) || String(e));
		} finally {
			setDiagBusy(false);
		}
	};

	/** 更新代码：fetch + 快进；遇到冲突时弹窗三选一。 */
	const doPull = (strategy) => runOp("更新", async () => {
		// 只接受已知策略：直接把事件对象传进来会污染请求体，序列化时报循环引用
		const safe = strategy === "ours" || strategy === "theirs" ? strategy : "";
		const data = await rpc("pull", { repo, strategy: safe, confirm: true });
		if (data && data.conflict) {
			// 冲突：弹出三选一，让用户决定怎么处理
			setPullDlg({ conflictFiles: data.conflictFiles || [], behind: data.behind || 0 });
			return "更新遇到冲突，请选择处理方式";
		}
		if (!data || data.pulled === false) return "已是最新版本";
		return "已更新：落后 " + data.behind + " 个提交";
	});

	/** 冲突弹窗里选了一个策略：先回滚本次合并，再按策略重来。 */
	const resolveConflict = async (strategy) => {
		setDlgBusy(true);
		try {
			await rpc("abort-merge", { repo, confirm: true });
			setPullDlg(null);
			setDlgBusy(false);
			await doPull(strategy);
		} catch (e) {
			setOpError((e && e.message) || String(e));
			setDlgBusy(false);
		}
	};

	/**
	 * 提交：不再直接提交，而是跳到工作区并展开提交预览。
	 *
	 * 用户要求「点击提交的时候不是直接提交了，要跳转到工作区预览提交，可以勾选部分文件提交，
	 * 甚至可以勾选文件中的部分变更提交」——提交前必须先看到改了什么。
	 */
	const doCommitAll = () => {
		setTab("worktree");
		setAutoPreview(true);
		setOpMsg("已切到工作区，勾选要提交的改动后点「提交」");
		setOpError("");
	};

	/** 推送：先弹窗列出未推送的提交，让用户确认后再推。 */
	const doPushAll = async () => {
		if (opBusy) return;
		setOpMsg("");
		setOpError("");
		setDlgBusy(true);
		try {
			// 多仓库时逐个查：提交可能发生在任何一个勾选的子仓库里，
			// 只查当前仓库会出现「明明提交了，推送弹窗说没有待推送」。
			const list = selectedRepos.length > 0 ? selectedRepos : (repo ? [repo] : []);
			const all = [];
			const reasons = [];
			let upstream = "";
			let branch = "";
			for (const owner of list) {
				try {
					const data = await rpc("unpushed", { repo: owner });
					if (owner === repo) {
						upstream = (data && data.upstream) || "";
						branch = (data && data.branch) || "";
					}
					for (const c of ((data && data.commits) || [])) {
						all.push(Object.assign({ __repo: owner }, c));
					}
					if (data && data.reason && owner === repo) reasons.push(data.reason);
				} catch (e) {
					// 单仓失败不挡其它仓库
					reasons.push(owner + "：" + ((e && e.message) || String(e)));
				}
			}
			setPushDlg({
				upstream,
				branch,
				commits: all,
				reason: reasons.join("；"),
				picked: all.map((c) => c.sha),
			});
		} catch (e) {
			setOpError((e && e.message) || String(e));
		} finally {
			setDlgBusy(false);
		}
	};

	/** 确认推送：把选中的提交推上去（不选全部时逐个推，选全部时一次推）。 */
	const confirmPush = async () => {
		if (!pushDlg) return;
		const all = pushDlg.commits.map((c) => c.sha);
		const picked = pushDlg.picked.filter((sha) => all.includes(sha));
		if (picked.length === 0) { setOpError("至少选择一条要推送的记录"); return; }
		setDlgBusy(true);
		setOpError("");
		try {
			// 按仓库分组推：选中的提交可能来自多个仓库。
			// 只对「有选中提交」的仓库推，没选的一个都不动。
			// 部分选时也只能推到选中里最旧那条为止——git 不支持跳过中间提交。
			const owners = [];
			for (const c of pushDlg.commits) {
				if (!picked.includes(c.sha)) continue;
				const owner = c.__repo || repo;
				if (!owners.includes(owner)) owners.push(owner);
			}
			if (owners.length === 0) owners.push(repo);
			const outputs = [];
			for (const owner of owners) {
				// 只推当前分支到它的上游：边界由提交本身决定，
				// 不能把 branch 拼成 "master:master" 当 remote 传（会被当成主机名）。
				const data = await rpc("push", { repo: owner, confirm: true });
				if (data && data.output) outputs.push(data.output);
			}
			const suffix = outputs.length > 0 ? "：" + String(outputs.join("；")).slice(0, 120) : "";
			setOpMsg(picked.length === all.length
				? "已推送 " + picked.length + " 条" + suffix
				: "已推送（含 " + picked.length + " 条选中的记录）" + suffix);
			setPushDlg(null);
			await refreshRepo();
		} catch (e) {
			setOpError((e && e.message) || String(e));
		} finally {
			setDlgBusy(false);
		}
	};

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
	// 多仓库时用汇总值：只算当前仓库会让「N 处改动」少报子仓库的改动
	const dirty = status
		? (typeof status.dirtyCount === "number"
			? status.dirtyCount
			: (status.stagedCount + status.unstagedCount + status.untrackedCount))
		: 0;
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
						{/* 三个常用写操作：更新 / 提交 / 推送（对应 IDE 里的 Pull / Commit / Push） */}
						<button type="button" className={"dkg-btn write" + (opBusy === "更新" ? " busy" : "")} disabled={!repo || !!opBusy} data-busy={opBusy === "更新" ? "1" : undefined} onClick={() => doPull()} title="拉取远端更新（快进合并）">
							{opBusy === "更新" ? "更新中…" : "更新"}
						</button>
						<button type="button" className={"dkg-btn write" + (opBusy === "提交" ? " busy" : "")} disabled={!repo || !!opBusy} data-busy={opBusy === "提交" ? "1" : undefined} onClick={doCommitAll} title="提交暂存区的改动">
							{opBusy === "提交" ? "提交中…" : "提交"}
						</button>
						<button type="button" className={"dkg-btn write" + (opBusy === "推送" ? " busy" : "")} disabled={!repo || !!opBusy} data-busy={opBusy === "推送" ? "1" : undefined} onClick={doPushAll} title="推送到远端">
							{opBusy === "推送" ? "推送中…" : "推送"}
						</button>
						{/* 诊断：推送失败时看看宿主进程的 SSH 环境到底缺什么 */}
						<button type="button" className="dkg-btn" disabled={!repo || diagBusy} onClick={runDiagnose} title="检查推送环境（SSH 密钥、known_hosts、连通性）">
							{diagBusy ? "检查中…" : "诊断"}
						</button>
					</div>
					{/* 操作结果：成功绿字、失败红字，点一下可以关掉 */}
					{opMsg || opError ? (
						<div className={opError ? "dkg-error" : "dkg-ok"} onClick={() => { setOpMsg(""); setOpError(""); }} style={{ cursor: "pointer" }}>
							{opError || opMsg}
						</div>
					) : null}

					{/* 推送确认：列出未推送的提交，支持单选/全选 */}
					{pushDlg ? (
						<DockDialog
							title={"推送到 " + (pushDlg.upstream || "远端")}
							confirmText={"推送（" + pushDlg.picked.length + " 条）"}
							busy={dlgBusy}
							onConfirm={confirmPush}
							onCancel={() => { if (!dlgBusy) setPushDlg(null); }}
						>
							{/* 推送失败的原因显示在弹窗里：外面的提示被遮罩挡住，用户看不到 */}
							{opError ? <div className="dkg-error">{opError}</div> : null}
							{pushDlg.reason ? <div className="dkg-note">{pushDlg.reason}</div> : null}
							{pushDlg.commits.length === 0 ? (
								<div className="dkg-note">没有未推送的提交。</div>
							) : (
								<>
									<div className="dkg-dlg-row">
										<label className="dkg-check">
											<input
												type="checkbox"
												checked={pushDlg.picked.length === pushDlg.commits.length}
												onChange={(ev) => setPushDlg({ ...pushDlg, picked: ev.target.checked ? pushDlg.commits.map((c) => c.sha) : [] })}
											/>
											<span>全选（{pushDlg.commits.length} 条）</span>
										</label>
									</div>
									<div className="dkg-dlg-list">
										{pushDlg.commits.map((c) => (
											<label key={c.sha} className="dkg-dlg-item">
												<input
													type="checkbox"
													checked={pushDlg.picked.includes(c.sha)}
													onChange={(ev) => {
														const next = ev.target.checked
															? pushDlg.picked.concat([c.sha])
															: pushDlg.picked.filter((s) => s !== c.sha);
														setPushDlg({ ...pushDlg, picked: next });
													}}
												/>
												{/* 多仓库时标出属于哪个仓库，否则分不清在推哪里 */}
												{c.__repo ? <span className="dkg-repo-tag" title={c.__repo}>{shortRepoLabel(c.__repo, dir)}</span> : null}
												<span className="dkg-sha">{c.shortSha}</span>
												<span className="dkg-dlg-subject" title={c.subject}>{c.subject}</span>
												<span className="dkg-dlg-meta">{c.author}</span>
											</label>
										))}
									</div>
									<div className="dkg-note">
										说明：Git 只能推到某一条为止，不能跳过中间提交。勾选的记录会与它之前的所有提交一起推送。
									</div>
								</>
							)}
						</DockDialog>
					) : null}

					{/* 诊断结果：把宿主进程看到的 SSH 环境逐项列出来 */}
					{diag ? (
						<DockDialog
							title="推送环境诊断"
							confirmText="关闭"
							cancelText="重新检查"
							onConfirm={() => setDiag(null)}
							onCancel={runDiagnose}
						>
							<div className="dkg-diag">
								<div className="dkg-diag-sec">检查项</div>
								{(diag.checks || []).map((c) => (
									<div key={c.name} className="dkg-diag-row">
										<span className={c.ok ? "dkg-diag-ok" : "dkg-diag-bad"}>{c.ok ? "✓" : "✗"}</span>
										<span className="dkg-diag-name">{c.name}</span>
										<span className="dkg-diag-detail">{c.detail}</span>
									</div>
								))}
								<div className="dkg-diag-sec">宿主进程环境</div>
								<div className="dkg-diag-row"><span className="dkg-diag-name">生效 HOME</span><span className="dkg-diag-detail">{diag.env && diag.env.HOME}</span></div>
								<div className="dkg-diag-row"><span className="dkg-diag-name">原始 HOME</span><span className="dkg-diag-detail">{diag.env && diag.env.HOME_原始}</span></div>
								<div className="dkg-diag-row"><span className="dkg-diag-name">USERPROFILE</span><span className="dkg-diag-detail">{diag.env && diag.env.USERPROFILE}</span></div>
								<div className="dkg-diag-row"><span className="dkg-diag-name">SSH_AUTH_SOCK</span><span className="dkg-diag-detail">{diag.env && diag.env.SSH_AUTH_SOCK}</span></div>
								<div className="dkg-diag-row"><span className="dkg-diag-name">远端地址</span><span className="dkg-diag-detail">{diag.remote}</span></div>
								{Object.keys(diag.files || {}).length > 0 ? (
									<>
										<div className="dkg-diag-sec">找到的 .ssh 目录</div>
										{Object.entries(diag.files).map(([dir, files]) => (
											<div key={dir} className="dkg-diag-row">
												<span className="dkg-diag-name">{dir}</span>
												<span className="dkg-diag-detail">{(files || []).join(", ") || "(空)"}</span>
											</div>
										))}
									</>
								) : null}
								<div className="dkg-note">
									「git 读取远端」用的是和推送完全相同的 git / ssh / known_hosts 路径：它通过而推送仍失败时，问题在远端权限或分支保护，不在 SSH 环境。
								</div>
							</div>
						</DockDialog>
					) : null}

					{/* 更新冲突：合并 / 接受本地 / 接受远端 */}
					{pullDlg ? (
						<DockDialog
							title="更新遇到冲突"
							confirmText="合并（保留冲突标记）"
							busy={dlgBusy}
							onConfirm={() => resolveConflict("")}
							onCancel={async () => {
								if (dlgBusy) return;
								setDlgBusy(true);
								try { await rpc("abort-merge", { repo, confirm: true }); } catch { /* 回滚失败也让用户能关掉 */ }
								setPullDlg(null);
								setDlgBusy(false);
							}}
						>
							<div className="dkg-note">
								远端有 {pullDlg.behind} 个提交，与本地改动冲突。请选择处理方式：
							</div>
							<div className="dkg-dlg-actions">
								<button type="button" className="dkg-btn" disabled={dlgBusy} onClick={() => resolveConflict("")}>合并（保留冲突标记，手动解决）</button>
								<button type="button" className="dkg-btn" disabled={dlgBusy} onClick={() => resolveConflict("ours")}>接受本地（保留我的改动）</button>
								<button type="button" className="dkg-btn" disabled={dlgBusy} onClick={() => resolveConflict("theirs")}>接受远端（采用远端版本）</button>
							</div>
							{pullDlg.conflictFiles.length > 0 ? (
								<div className="dkg-dlg-list">
									{pullDlg.conflictFiles.map((f) => <div key={f} className="dkg-dlg-item"><span className="dkg-dlg-subject">{f}</span></div>)}
								</div>
							) : null}
						</DockDialog>
					) : null}
					{tab === "history"
						? <HistoryPane
							repo={repo}
							repos={repos}
							rootDir={dir}
							// 选中集合就是查询集合：取消当前仓库时它真的不查了
							selectedRepos={selectedRepos.length > 0 ? selectedRepos : [repo]}
							currentRepo={repo}
							onToggleRepo={toggleRepo}
							onOnlyCurrent={() => setSelectedRepos([repo])}
							onSelectAll={setAllRepos}
							refs={refs}
							initialPath={props && props.initialPath}
						/>
						: <WorktreePane
						repo={repo}
						status={status}
						groups={statusGroups}
						rootDir={dir}
						repos={repos}
						selectedRepos={selectedRepos.length > 0 ? selectedRepos : [repo]}
						onToggleRepo={toggleRepo}
						onOnlyCurrent={() => setSelectedRepos([repo])}
						onSelectAll={setAllRepos}
						onRefresh={refreshRepo}
						autoPreview={autoPreview}
						onAutoPreviewDone={() => setAutoPreview(false)}
					/>}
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
	// 按下与键盘聚焦：只有 hover 的话，点下去没有反馈，键盘用户也不知道焦点在哪
	// 主题里没有 pressed 变量，用 hover 底色 + 内阴影表达「按下去」
	".dkg-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);box-shadow:inset 0 1px 3px rgba(0,0,0,.28);transform:translateY(1px);}",
	".dkg-btn:focus-visible{outline:2px solid var(--dk-accent);outline-offset:1px;}",
	// 处理中的按钮：显示进度感而不是死灰
	// 处理中：保留强调色并显示进度光标，与「不可用」区分开
	".dkg-btn.busy{opacity:.85;cursor:progress;border-color:var(--dk-accent);color:var(--dk-accent);background:var(--dk-accent-soft);}",
	".dkg-btn.busy::after{content:'';display:inline-block;width:8px;height:8px;margin-left:6px;border:2px solid currentColor;border-top-color:transparent;border-radius:50%;animation:dkg-spin .7s linear infinite;vertical-align:-1px;}",
	"@keyframes dkg-spin{to{transform:rotate(360deg);}}",
	".dkg-btn:disabled{opacity:.45;cursor:default;}",
	// 写操作（更新 / 提交 / 推送）与只读操作（刷新 / 诊断）在视觉上分开：
	// 这四个按钮以前长得一模一样，用户分不清哪个会改仓库。
	".dkg-btn.write{border-color:color-mix(in srgb,var(--dk-accent) 60%,transparent);color:var(--dk-accent);}",
	".dkg-btn.write:hover:not(:disabled){border-color:var(--dk-accent);background:var(--dk-accent-soft);}",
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
	".dkg-repopick-menu{position:absolute;top:calc(100% + 4px);left:0;z-index:20;min-width:260px;max-width:min(420px,90vw);max-height:300px;overflow:auto;display:flex;flex-direction:column;gap:1px;padding:4px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.28);}",
	// 按钮贴在工具栏左端，菜单再右对齐就会顶出面板左边界被裁掉；
	// 靠近右边界时用 .flip 改回右对齐。
	".dkg-repopick-menu.flip{left:auto;right:0;}",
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
	// 加载骨架：仓库多时读取要几秒，空白看起来像卡住
	".dkg-skeleton{display:flex;flex-direction:column;gap:1px;padding:3px 6px;}",
	".dkg-skeleton-row{display:flex;align-items:center;gap:6px;padding:4px 0;}",
	".dkg-skeleton-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-border-l2);}",
	".dkg-skeleton-bar{display:block;height:9px;border-radius:4px;background:var(--dsw-alias-border-l1);animation:dkg-pulse 1.4s ease-in-out infinite;}",
	"@keyframes dkg-pulse{0%,100%{opacity:.45;}50%{opacity:.9;}}",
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
	// 只显示文件树时的提示与布局
	".dkg-tree-only{display:flex;flex-direction:column;gap:4px;min-height:0;flex:1;overflow:auto;}",
	".dkg-tree-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);padding:2px 4px;}",
	// 文件树行：文件名区 + 后面的「查看」按钮
	".dkg-tree-row.file{display:flex;align-items:center;gap:4px;padding-right:4px;}",
	".dkg-tree-open{flex:1;min-width:0;display:flex;align-items:center;gap:6px;background:none;border:none;padding:0;cursor:pointer;color:inherit;font:inherit;text-align:left;}",
	".dkg-tree-view{flex:none;font-size:10px;padding:0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;}",
	".dkg-tree-view:hover{border-color:var(--dk-accent);color:var(--dk-accent);}",
	// 差异浮窗（可最大化）
	// 遮罩只负责盖住和拦截点击；定位交给浮窗自己（要能拖动到任意位置）
	// 浮窗层：不拦截点击（pointer-events:none），只有浮窗自身接收事件。
	// 这样浮窗开着时右侧的文件树、提交列表都照常可点。
	// 面板内弹窗（替代浏览器原生 prompt/confirm）
	".dkg-dlg-mask{position:fixed;inset:0;z-index:80;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:24px;}",
	".dkg-dlg{display:flex;flex-direction:column;width:min(560px,92vw);max-height:min(80vh,640px);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 16px 48px rgba(0,0,0,.45);overflow:hidden;}",
	".dkg-dlg-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);flex:none;}",
	".dkg-dlg-title{flex:1;min-width:0;font-size:13px;font-weight:600;}",
	".dkg-dlg-x{flex:none;background:none;border:none;color:var(--dsw-alias-label-tertiary);cursor:pointer;font-size:13px;padding:0 4px;}",
	".dkg-dlg-x:hover{color:var(--dsw-alias-label-primary);}",
	".dkg-dlg-body{flex:1;min-height:0;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px;}",
	".dkg-dlg-foot{display:flex;justify-content:flex-end;gap:8px;padding:10px 12px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);flex:none;}",
	".dkg-textarea{width:100%;min-height:96px;resize:vertical;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:8px;font:inherit;font-size:12px;box-sizing:border-box;}",
	".dkg-btn.danger{border-color:#c0392b;color:#c0392b;}",
	".dkg-btn.danger:hover{background:rgba(192,57,43,.12);}",
	".dkg-dlg-row{display:flex;align-items:center;gap:8px;padding-bottom:6px;border-bottom:1px solid var(--dsw-alias-border-l1);}",
	".dkg-dlg-list{display:flex;flex-direction:column;gap:2px;max-height:260px;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:4px;}",
	".dkg-dlg-item{display:flex;align-items:center;gap:8px;padding:4px 6px;border-radius:4px;cursor:pointer;font-size:12px;}",
	".dkg-dlg-item:hover{background:var(--dsw-alias-bg-layer-2);}",
	".dkg-dlg-subject{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-dlg-meta{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;}",
	".dkg-dlg-actions{display:flex;flex-direction:column;gap:6px;}",
	".dkg-dlg-actions .dkg-btn{justify-content:flex-start;text-align:left;}",
	// 错误提示可能是多行（含排查步骤），保留换行与缩进
	".dkg-error{white-space:pre-wrap;word-break:break-word;line-height:1.5;font-family:inherit;}",
	// 诊断面板
	".dkg-diag{display:flex;flex-direction:column;gap:4px;font-size:12px;}",
	".dkg-diag-sec{margin-top:8px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);}",
	".dkg-diag-sec:first-child{margin-top:0;}",
	".dkg-diag-row{display:flex;gap:6px;align-items:flex-start;padding:2px 0;line-height:1.5;}",
	".dkg-diag-ok{flex:none;color:#2ea043;}",
	".dkg-diag-bad{flex:none;color:#c0392b;}",
	".dkg-diag-name{flex:none;min-width:160px;color:var(--dsw-alias-label-primary);}",
	".dkg-diag-detail{flex:1;min-width:0;color:var(--dsw-alias-label-tertiary);word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;}",
	// 片段级勾选
	".dkg-hunk-pick{display:flex;flex-direction:column;gap:6px;padding:6px 8px;border-bottom:1px solid var(--dsw-alias-border-l1);max-height:180px;overflow:auto;flex:none;}",
	".dkg-hunk-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary);}",
	".dkg-hunk-file{display:flex;flex-direction:column;gap:2px;}",
	".dkg-hunk-filehead{font-size:11px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-secondary);padding:2px 0;}",
	".dkg-hunk-item{display:flex;align-items:center;gap:6px;font-size:11px;padding:1px 0 1px 10px;cursor:pointer;}",
	".dkg-hunk-header{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	// 视图模式切换（差异 / 全文件）
	".dkg-modal-modes{display:flex;gap:2px;flex:none;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;overflow:hidden;}",
	".dkg-btn.sm{font-size:11px;padding:2px 8px;border:none;border-radius:0;background:transparent;}",
	".dkg-btn.sm.on{background:var(--dk-accent-soft);color:var(--dk-accent);}",
	// 全文件视图
	// 双栏全文件：左右都是完整文件，改动行高亮
	".dkg-ff{display:flex;flex-direction:column;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.5;min-height:0;flex:1;}",
	".dkg-ff-head{display:flex;gap:0;border-bottom:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);flex:none;position:sticky;top:0;z-index:1;}",
	".dkg-ff-head>span{flex:1;padding:4px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);border-right:1px solid var(--dsw-alias-border-l1);}",
	".dkg-ff-cols{display:flex;gap:0;min-height:0;flex:1;overflow:auto;}",
	".dkg-ff-col{flex:1;min-width:0;border-right:1px solid var(--dsw-alias-border-l1);}",
	".dkg-ff-col:last-child{border-right:none;}",
	".dkg-ff-row{display:flex;gap:8px;padding:0 8px;white-space:pre;}",
	".dkg-ff-row.changed{background:rgba(46,160,67,.14);}",
	".dkg-ff-row.del{background:rgba(200,60,60,.14);}",
	".dkg-ff-ln{flex:none;width:44px;text-align:right;color:var(--dsw-alias-label-tertiary);user-select:none;}",
	".dkg-ff-code{flex:1;min-width:0;overflow-x:auto;}",
	".dkg-modal-layer{position:fixed;inset:0;z-index:60;pointer-events:none;}",
	".dkg-modal{pointer-events:auto;}",
	// 贴边时给个明显的左侧强调，表明它是吸附状态
	".dkg-modal-layer.docked .dkg-modal{box-shadow:0 16px 48px rgba(0,0,0,.4),0 0 0 1px var(--dk-accent);}",
	".dkg-btn.on{background:var(--dk-accent-soft);color:var(--dk-accent);border-color:var(--dk-accent);}",
	// 默认居中：用 left/top 50% + translate；一旦有记住的位置就改成绝对像素
	".dkg-modal{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);display:flex;flex-direction:column;width:min(1100px,92vw);height:min(80vh,760px);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 16px 48px rgba(0,0,0,.4);overflow:hidden;}",
	".dkg-modal.max{left:50%;top:50%;transform:translate(-50%,-50%);width:96vw;height:92vh;}",
	// 有明确坐标时不再居中：内联 left/top 会覆盖上面的 50%，但 translate 还在，
	// 所以这里用属性选择器把它清掉。
	".dkg-modal[style*='left:']{transform:none;}",
	".dkg-modal-head{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);flex:none;cursor:grab;user-select:none;}",
	".dkg-modal-head:active{cursor:grabbing;}",
	// 标题栏里的按钮/下拉要保留正常光标，别让人以为整条都能拖
	".dkg-modal-head button,.dkg-modal-head select{cursor:pointer;}",
	".dkg-modal-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;}",
	".dkg-modal-pick{flex:none;max-width:280px;font-size:11px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:2px 4px;}",
	".dkg-modal-body{flex:1;min-height:0;overflow:auto;padding:0;}",
	// 浮窗拖拽调整大小：四边 + 四角
	".dkg-modal{position:relative;}",
	".dkg-rz{position:absolute;z-index:2;}",
	".dkg-rz.n{top:-3px;left:8px;right:8px;height:6px;cursor:ns-resize;}",
	".dkg-rz.s{bottom:-3px;left:8px;right:8px;height:6px;cursor:ns-resize;}",
	".dkg-rz.e{top:8px;bottom:8px;right:-3px;width:6px;cursor:ew-resize;}",
	".dkg-rz.w{top:8px;bottom:8px;left:-3px;width:6px;cursor:ew-resize;}",
	".dkg-rz.ne{top:-3px;right:-3px;width:14px;height:14px;cursor:nesw-resize;}",
	".dkg-rz.nw{top:-3px;left:-3px;width:14px;height:14px;cursor:nwse-resize;}",
	".dkg-rz.se{bottom:-3px;right:-3px;width:14px;height:14px;cursor:nwse-resize;}",
	".dkg-rz.sw{bottom:-3px;left:-3px;width:14px;height:14px;cursor:nesw-resize;}",
	// 右下角给个视觉提示：告诉用户这里能拖
	".dkg-rz.se::after{content:\"\";position:absolute;right:4px;bottom:4px;width:7px;height:7px;border-right:2px solid var(--dsw-alias-label-tertiary);border-bottom:2px solid var(--dsw-alias-label-tertiary);opacity:.7;}",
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
	// DSH 内置 Git 变更面板风格：头部、工具栏、文件树与差异卡列表。
	".dkg-changes{container:dkg-changes / inline-size;--dkg-changes-bg:var(--dsw-alias-bg-base);--dkg-changes-fill:var(--dsw-alias-card-fill);display:flex;flex-direction:column;gap:0;height:100%;min-height:0;overflow:hidden;background:var(--dkg-changes-bg);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;}",
	".dkg-changes-header{display:flex;flex:none;align-items:center;gap:8px;box-sizing:border-box;min-height:44px;padding:0 8px 0 14px;border-bottom:.5px solid var(--dsw-alias-border-l3);}",
	".dkg-changes-repo{display:flex;align-items:center;gap:6px;min-width:0;}",
	".dkg-changes-repo-icon{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary);font-size:16px;}",
	".dkg-changes-repo-name{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:500;}",
	".dkg-changes-branch{display:inline-flex;align-items:center;gap:5px;min-width:0;color:var(--dsw-alias-label-secondary);font-family:var(--ds-font-family-code);font-size:11px;white-space:nowrap;}",
	".dkg-changes-branch span{overflow:hidden;text-overflow:ellipsis;}",
	".dkg-changes-arrow{color:var(--dsw-alias-label-tertiary);}",
	".dkg-changes-dirty{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap;}",
	".dkg-changes-notice{padding:6px 12px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px;}",
	".dkg-changes-header-actions{display:inline-flex;align-items:center;gap:4px;margin-left:auto;}",
	".dkg-changes-commit-button{cursor:pointer;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);padding:4px 10px;font:inherit;font-size:12px;white-space:nowrap;}",
	".dkg-changes-commit-button:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-changes-toolbar{display:flex;flex:none;align-items:center;gap:4px;box-sizing:border-box;min-height:38px;padding:5px 8px;border-bottom:.5px solid var(--dsw-alias-border-l3);}",
	".dkg-changes-files-toggle{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;white-space:nowrap;cursor:pointer;}",
	".dkg-changes-files-toggle:hover,.dkg-changes-files-toggle[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-changes-switch{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-secondary);font-size:11px;white-space:nowrap;cursor:pointer;}",
	".dkg-changes-switch input{width:13px;height:13px;margin:0;accent-color:var(--dk-accent);}",
	".dkg-changes-spacer{flex:1;}",
	".dkg-changes-totals{display:inline-flex;gap:6px;font-family:var(--ds-font-family-code);font-size:11px;}",
	".dkg-changes-reviewed{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;white-space:nowrap;}",
	".dkg-changes-tools{display:inline-flex;align-items:center;gap:2px;}",
	".dkg-changes-tool{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:15px;cursor:pointer;}",
	".dkg-changes-tool:hover:not(:disabled),.dkg-changes-tool[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dkg-changes-tool:disabled{opacity:.4;cursor:default;}",
	".dkg-changes-tool:focus-visible,.dkg-changes-files-toggle:focus-visible,.dkg-changes-stage:focus-visible,.dkg-changes-file-open:focus-visible,.dkg-changes-file-toggle:focus-visible,.dkg-changes-commit-button:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;}",
	".dkg-changes-body{display:flex;flex:1;min-height:0;overflow:hidden;}",
	".dkg-changes-tree{display:flex;flex:none;flex-direction:column;width:240px;min-width:0;min-height:0;border-inline-end:.5px solid var(--dsw-alias-border-l3);background:var(--dkg-changes-bg);}",
	".dkg-changes-body.tree-hidden .dkg-changes-tree{display:none;}",
	".dkg-changes-search{padding:8px;}",
	".dkg-changes-search input{box-sizing:border-box;width:100%;height:28px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;outline:none;}",
	".dkg-changes-search input:focus{border-color:var(--dk-accent);}",
	".dkg-changes-search input::placeholder{color:var(--dsw-alias-label-tertiary);}",
	".dkg-changes-tree-rows{flex:1;min-height:0;overflow:auto;padding:0 4px 8px;}",
	".dkg-changes-tree-group + .dkg-changes-tree-group{margin-top:6px;}",
	".dkg-changes-tree-repo{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px 3px;color:var(--dsw-alias-label-tertiary);font-size:10px;}",
	".dkg-changes-tree-repo span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-changes-tree .dkg-tree{width:100%;max-height:none;overflow:visible;border:0;padding:0;}",
	".dkg-changes-tree .dkg-tree-row{min-height:30px;padding:4px 6px;font-size:12px;}",
	".dkg-changes-tree .dkg-tree-row.file{align-items:center;}",
	".dkg-tree-check{flex:none;width:13px;height:13px;margin:0 2px 0 0;accent-color:var(--dk-accent);}",
	".dkg-changes-empty{padding:12px 8px;color:var(--dsw-alias-label-secondary);font-size:12px;}",
	".dkg-changes-files{flex:1;min-width:0;min-height:0;overflow:auto;padding:10px;}",
	".dkg-changes-file{overflow:clip;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-lg);background:var(--dkg-changes-bg);}",
	".dkg-changes-file + .dkg-changes-file{margin-top:12px;}",
	".dkg-changes-file-head{position:sticky;top:-10px;z-index:2;display:flex;align-items:center;gap:6px;box-sizing:border-box;min-height:36px;padding:0 4px 0 8px;border-bottom:.5px solid var(--dsw-alias-border-l3);background:linear-gradient(var(--dsw-alias-interactive-bg-hover),var(--dsw-alias-interactive-bg-hover)),var(--dkg-changes-bg);}",
	".dkg-changes-file:not(.open) .dkg-changes-file-head{border-bottom:0;}",
	".dkg-changes-file-toggle{display:inline-flex;flex:none;align-items:center;justify-content:center;width:20px;height:24px;padding:0;border:0;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;}",
	".dkg-changes-caret{display:inline-block;transition:transform 120ms ease;}",
	".dkg-changes-caret.open{transform:rotate(0deg);}",
	".dkg-changes-file:not(.open) .dkg-changes-caret{transform:rotate(-90deg);}",
	".dkg-changes-file-icon{display:inline-flex;flex:none;align-items:center;justify-content:center;min-width:24px;height:20px;padding:0 4px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:9px;font-weight:700;line-height:1;}",
	".dkg-changes-file-icon.md{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 14%,transparent);color:var(--dsw-alias-state-business-primary);}",
	".dkg-changes-file-icon.js{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary) 14%,transparent);color:var(--dsw-alias-state-warning-primary);}",
	".dkg-changes-file-icon.data{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary);}",
	".dkg-changes-file-title{display:flex;flex:1;align-items:center;gap:6px;min-width:0;overflow:hidden;}",
	".dkg-changes-repo-tag{flex:none;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 5px;border-radius:4px;background:var(--dkg-changes-fill);color:var(--dsw-alias-label-secondary);font-size:10px;line-height:16px;}",
	".dkg-changes-file-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code);font-size:12px;}",
	".dkg-changes-status{display:inline-flex;flex:none;align-items:center;justify-content:center;width:18px;height:18px;border-radius:4px;background:var(--dkg-changes-fill);color:var(--dsw-alias-label-secondary);font-size:10px;font-weight:600;}",
	".dkg-changes-status.a{color:var(--dsw-alias-state-success-primary);}",
	".dkg-changes-status.d{color:var(--dsw-alias-state-error-primary);}",
	".dkg-changes-status.r{color:var(--dsw-alias-state-business-primary);}",
	".dkg-changes-counts{display:inline-flex;flex:none;gap:5px;font-family:var(--ds-font-family-code);font-size:11px;}",
	".dkg-changes-stage{flex:none;height:24px;padding:0 7px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:10px;white-space:nowrap;cursor:pointer;}",
	".dkg-changes-stage:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dkg-changes-stage:disabled{opacity:.4;cursor:default;}",
	".dkg-changes-viewed{position:relative;display:inline-flex;flex:none;align-items:center;gap:4px;height:24px;padding:0 7px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);font-size:10px;white-space:nowrap;cursor:pointer;user-select:none;}",
	".dkg-changes-viewed input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer;}",
	".dkg-changes-viewed.on,.dkg-changes-viewed:has(input:checked){background:var(--dsw-alias-interactive-bg-hover);}",
	".dkg-changes-viewed-mark{color:var(--dsw-alias-label-tertiary);}",
	".dkg-changes-viewed.on .dkg-changes-viewed-mark{color:var(--dsw-alias-state-business-primary);}",
	".dkg-changes-viewed:has(input:focus-visible){outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-1px;}",
	".dkg-changes-file-open{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;}",
	".dkg-changes-file-open:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dkg-changes-file-body{min-width:0;}",
	".dkg-changes-file-body:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px;}",
	".dkg-changes-file-note{padding:16px;color:var(--dsw-alias-label-secondary);font-size:12px;text-align:center;}",
	".dkg-changes-file-body .dkg-diff{max-height:none;overflow:visible;font:var(--dsw-font-markdown-code-block);font-size:12px;line-height:22px;}",
	".dkg-changes-file-body .dkg-hunk-head{padding:2px 12px;background:var(--dkg-changes-fill);color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code);font-size:11px;}",
	".dkg-changes-file-body .dkg-line{display:grid;grid-template-columns:3.5em 3.5em 1.4em minmax(0,1fr);box-sizing:border-box;min-height:22px;line-height:22px;white-space:pre;}",
	".dkg-changes-file-body.wrap .dkg-line{white-space:pre-wrap;}",
	".dkg-changes-file-body .dkg-ln{box-sizing:border-box;padding-right:6px;color:var(--dsw-alias-label-tertiary);text-align:right;user-select:none;}",
	".dkg-changes-file-body .dkg-sign{text-align:center;user-select:none;}",
	".dkg-changes-file-body .dkg-code{padding:0 16px 0 6px;}",
	".dkg-changes-file-body .dkg-line.add{background:var(--dsw-alias-file-diff-added-bg);}",
	".dkg-changes-file-body .dkg-line.del{background:var(--dsw-alias-file-diff-deleted-bg);}",
	".dkg-changes-file-body .dkg-line.add .dkg-ln{background:var(--dsw-alias-file-diff-added-gutter);color:var(--dsw-alias-file-diff-added-marker);}",
	".dkg-changes-file-body .dkg-line.del .dkg-ln{background:var(--dsw-alias-file-diff-deleted-gutter);color:var(--dsw-alias-file-diff-deleted-marker);}",
	".dkg-changes-file-body .dkg-sd{font:var(--dsw-font-markdown-code-block);font-size:12px;}",
	".dkg-changes-file-body.wrap .dkg-sd-row,.dkg-changes-file-body.wrap .dkg-sd-code{white-space:pre-wrap;overflow-wrap:anywhere;}",
	".dkg-changes-centered{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;min-height:180px;color:var(--dsw-alias-label-secondary);font-size:13px;}",
	".dkg-changes-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:50%;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary);font-size:18px;}",
	".dkg-changes-commit{flex:none;max-height:46%;overflow:auto;border-top:.5px solid var(--dsw-alias-border-l3);background:var(--dsw-alias-bg-layer-1);}",
	".dkg-changes-commit-head{display:flex;align-items:center;justify-content:space-between;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:12px;font-weight:600;}",
	"@container dkg-changes (max-width:720px){.dkg-changes-header{flex-wrap:wrap;padding:6px 8px;}.dkg-changes-repo-name{max-width:140px;}.dkg-changes-branch{order:3;flex-basis:100%;}.dkg-changes-body{flex-direction:column;}.dkg-changes-tree{width:100%;max-height:180px;border-inline-end:0;border-bottom:.5px solid var(--dsw-alias-border-l3);}.dkg-changes-files{padding:6px;}.dkg-changes-file + .dkg-changes-file{margin-top:8px;}.dkg-changes-viewed-label{display:none;}}",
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
	".dkg-wt-pick{display:flex;align-items:center;gap:6px;padding-bottom:4px;border-bottom:1px solid var(--dsw-alias-border-l1);margin-bottom:4px;}",
	".dkg-wt-repo{flex:none;font-size:10px;color:var(--dk-accent);border:1px solid currentColor;border-radius:999px;padding:0 5px;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dkg-wt-commit{flex:1 1 52%;min-width:0;display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);padding:6px;overflow:hidden;}",
	// 说明框与按钮区固定高度，不被预览挤压
	".dkg-wt-commit>.dkg-textarea,.dkg-wt-commit>.dkg-wt-actions,.dkg-wt-commit>.dkg-hint,.dkg-wt-commit>.dkg-error,.dkg-wt-commit>.dkg-ok{flex:none;}",
	".dkg-textarea{width:100%;box-sizing:border-box;font-family:inherit;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:6px 8px;resize:vertical;}",
	".dkg-textarea:focus{outline:none;border-color:var(--dk-accent);}",
	".dkg-wt-actions{display:flex;gap:5px;flex-wrap:wrap;}",
	// 并排对比（双击文件打开）
	".dkg-cmp{display:flex;flex-direction:column;gap:6px;flex:1;min-height:0;overflow:hidden;}",
	".dkg-cmp-head{display:flex;align-items:center;gap:8px;padding:4px 6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}",
	".dkg-cmp-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--dsw-alias-label-primary);}",
	".dkg-cmp-body{flex:1;min-height:0;overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}",
	// 并排对比的两栏
	".dkg-sd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.55;min-width:0;}",
	".dkg-sd-head{display:flex;position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1);}",
	".dkg-sd-head>span{flex:1 1 50%;min-width:0;padding:3px 8px;font-size:10px;color:var(--dsw-alias-label-tertiary);border-right:1px solid var(--dsw-alias-border-l1);}",
	".dkg-sd-head>span:last-child{border-right:none;}",
	".dkg-sd-hunk-head{color:var(--dk-accent);background:color-mix(in srgb,var(--dk-accent) 8%,transparent);padding:2px 8px;font-size:10px;white-space:pre;border-top:1px solid var(--dsw-alias-border-l1);border-bottom:1px solid var(--dsw-alias-border-l1);}",
	".dkg-sd-row{display:flex;align-items:stretch;min-width:0;}",
	".dkg-sd-line{flex:1 1 50%;min-width:0;display:flex;align-items:flex-start;border-right:1px solid var(--dsw-alias-border-l1);}",
	".dkg-sd-line:last-child{border-right:none;}",
	".dkg-sd-line.blank{background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 6%,transparent);}",
	".dkg-sd-line.add{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);}",
	".dkg-sd-line.del{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent);}",
	".dkg-sd-line.change{background:color-mix(in srgb,var(--dk-warn) 10%,transparent);}",
	".dkg-sd-ln{flex:none;width:38px;text-align:right;padding-right:6px;color:var(--dsw-alias-label-tertiary);user-select:none;}",
	".dkg-sd-code{flex:1;min-width:0;white-space:pre;overflow-x:auto;color:var(--dsw-alias-label-primary);padding-right:6px;}",
	// 单击预览的单文件卡
	// 单击预览：限高 + 内部滚动，避免把提交说明和按钮挤出去
	".dkg-peek{border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;display:flex;flex-direction:column;gap:4px;min-height:0;flex:1 1 auto;overflow:hidden;}",
	".dkg-peek-head{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary);}",
	".dkg-peek .dkg-diff{flex:1 1 auto;min-height:0;overflow:auto;max-height:none;}",
	".dkg-wt-item.peek{outline:1px solid var(--dk-accent);outline-offset:-1px;}",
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
	// ---------- 手机端适配 ----------
	// 断点选 720px：抽屉面板在手机上大约 360-430 逻辑像素宽，
	// 而桌面侧栏最窄也有 300 左右——720 能覆盖「窄窗口」与「手机」两类场景。
	"@media (max-width:720px){",
	// 三栏全部纵向堆叠：横排在窄屏里每栏都只剩几十像素，没法用
	"	.dkg-body,.dkg-compact .dkg-body{flex-direction:column;gap:4px;overflow:auto;}",
	"	.dkg-wt{flex-direction:column;gap:4px;overflow:auto;}",
	"	.dkg-wt-files,.dkg-wt-commit{flex:1 1 auto;min-height:0;}",
	"	.dkg-mid{flex:1 1 auto;min-height:140px;}",
	"	.dkg-detail{flex:1 1 auto;min-height:180px;}",
	// 分隔条在纵向堆叠里没有意义，还会占掉本就紧张的高度
	"	.dkg-splitter-slot{display:none;}",
	// 仓库路径栏：输入框单独一行，按钮均分第二行
	"	.dkg-bar{flex-wrap:wrap;gap:4px;}",
	"	.dkg-bar>.dkg-input{flex:1 1 100%;}",
	"	.dkg-bar>.dkg-btn{flex:1 1 0;}",
	// 标签栏：标题独占一行，页签与操作按钮换行
	"	.dkg-tabbar{flex-wrap:wrap;gap:4px;}",
	"	.dkg-tabbar>.dkg-repo-name{flex:1 1 100%;}",
	"	.dkg-tabs{margin-left:0;flex:1 1 100%;}",
	"	.dkg-tabbar>.dkg-btn{flex:1 1 0;min-width:0;}",
	// 触控目标：手机上的手指比鼠标指针粗得多，按钮与行都要加高
	"	.dkg-btn,.dkg-tab,.dkg-icon-btn{padding:7px 10px;font-size:13px;}",
	"	.dkg-tr{padding:8px 6px;font-size:13px;}",
	"	.dkg-side-item{padding:6px;font-size:13px;}",
	"	.dkg-wt-item{padding:8px 6px;}",
	"	.dkg-wt-item .dkg-btn{padding:5px 8px;}",
	"	.dkg-tree-row{padding-top:6px;padding-bottom:6px;}",
	// 提交表格只留分支图与说明：作者、日期、引用在手机上挤成一条线没法看
	"	.dkg-thead>.dkg-th.author,.dkg-thead>.dkg-th.date,.dkg-thead>.dkg-th.refs,",
	"	.dkg-tr>.dkg-td.author,.dkg-tr>.dkg-td.date,.dkg-tr>.dkg-td.refs{display:none;}",
	"	.dkg-thead,.dkg-tr{grid-template-columns:12px minmax(0,1fr);}",
	// 并排差异在手机上宽度不够，改为单栏（只显示新版本，靠颜色区分增删）
	"	.dkg-sd-head{display:none;}",
	"	.dkg-sd-row{grid-template-columns:minmax(0,1fr);}",
	"	.dkg-sd-line.blank{display:none;}",
	// 差异浮窗：全屏，否则在手机上只剩一条缝
	"	.dkg-modal{left:0;top:0;width:100vw;height:100vh;max-width:none;max-height:none;border-radius:0;transform:none;}",
	"	.dkg-modal.max{width:100vw;height:100vh;transform:none;left:0;top:0;}",
	"	.dkg-modal-head{flex-wrap:wrap;gap:4px;padding:6px;}",
	"	.dkg-modal-title{flex:1 1 100%;}",
	"	.dkg-modal-modes,.dkg-modal-pick{flex:1 1 auto;}",
	"	.dkg-modal-head>.dkg-btn{flex:1 1 0;}",
	// 拖拽调整大小在触屏上不好用，直接隐藏手柄
	"	.dkg-rz{display:none;}",
	// 确认弹窗：全宽贴底，接近手机原生的弹层形态
	"	.dkg-dlg{width:100vw;max-width:none;max-height:88vh;border-radius:12px 12px 0 0;}",
	"	.dkg-dlg-mask{align-items:flex-end;padding:0;}",
	"	.dkg-dlg-foot>.dkg-btn{flex:1 1 0;}",
	// 全文件双栏在窄屏放不下，改为上下两段
	"	.dkg-ff-cols{flex-direction:column;}",
	"	.dkg-ff-col{flex:none;border-right:none;border-bottom:1px solid var(--dsw-alias-border-l1);}",
	// 文件树与差异区并排改为上下
	"	.dkg-detail-split{flex-direction:column;}",
	// 结果提示与错误：允许换行，别把按钮挤出去
	"	.dkg-error,.dkg-ok{word-break:break-word;}",
	// 筛选条折叠：默认只露一个「筛选」按钮，展开才占高度
	"	.dkg-toolbar-toggle{display:flex;gap:4px;flex:none;}",
	"	.dkg-toolbar-toggle>.dkg-btn{flex:1 1 0;}",
	"	.dkg-toolbar{display:none;flex-wrap:wrap;gap:4px;}",
	"	.dkg-toolbar.open{display:flex;}",
	// 筛选条里的输入框各占半行，避免一行挤五个控件
	"	.dkg-toolbar>.dkg-input,.dkg-toolbar>.dkg-select{flex:1 1 calc(50% - 4px);min-width:0;}",
	// 分支侧栏在手机上改横向滚动条，不占纵向高度
	"	.dkg-side{max-height:none;overflow-x:auto;flex-wrap:nowrap;}",
	"	.dkg-side-group{flex-wrap:nowrap;}",
	// 历史页两级导航：列表与详情互斥显示
	"	.dkg-mobile-list .dkg-detail{display:none;}",
	"	.dkg-mobile-detail .dkg-mid{display:none;}",
	"	.dkg-mobile-detail .dkg-detail{display:flex;flex:1 1 auto;min-height:0;}",
	// 详情里返回按钮
	"	.dkg-mobile-back{display:flex;}",
	// 操作按钮吸底：手机上滚到列表深处也能一键推送，不用先滚回顶部
	"	.dkg-tabbar{position:sticky;bottom:0;background:var(--dsw-alias-bg-layer-1);z-index:5;border-top:1px solid var(--dsw-alias-border-l1);padding-top:5px;}",
	// 仓库路径与徽标在手机上占太多行，收紧
	"	.dkg-repo-name{font-size:12px;}",
	"	.dkg-badge{font-size:10px;}",
	// 提交行：说明占满，隐藏图形列的小方块避免挤压
	"	.dkg-tr .dkg-graph{display:none;}",
	"	.dkg-thead,.dkg-tr{grid-template-columns:minmax(0,1fr);}",
	"}",
	// 手机端返回按钮：桌面端不显示（两级导航只在窄屏生效）
	".dkg-mobile-back{display:none;flex:none;}",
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
