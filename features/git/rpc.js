// dsh-dock · 功能模块【Git 管理】· 客户端 Host 通信
//
// 路由一律用文档相对路径（不带前导斜杠）：DSH 的 index.html 带 <base href="./">，
// 子路径反代（如 /ui/）下自动解析为 /ui/dsh-dock/...，根挂载下即 dsh-dock/...。
// 写死前导斜杠会绕过反代挂载前缀，请求被 302 打回应用入口。

/** 调一条 git 路由；失败时抛带宿主错误说明的 Error。 */
export async function rpc(method, body) {
	// 序列化放在前面单独做：请求体里混进 DOM 事件这类对象时，
	// JSON.stringify 会抛「Converting circular structure to JSON」，
	// 那个堆栈对使用者毫无意义（只看到一堆 _reactFiber 字段）。
	// 这里换成一句能直接指向病因的提示。
	let payload;
	if (body !== undefined) {
		try {
			payload = JSON.stringify(body);
		} catch {
			throw new Error("请求体无法序列化：" + method + " 的参数里混进了 DOM 事件或循环引用对象（检查事件处理函数是否把 event 直接传了进来）");
		}
	}
	const res = await fetch("dsh-dock/git/" + method, {
		method: body === undefined ? "GET" : "POST",
		headers: body === undefined ? undefined : { "content-type": "application/json" },
		body: payload,
	});
	const data = await res.json().catch(() => ({}));
	if (res.ok && data && data.ok === true) return data.data;
	if (res.status === 404 || res.status === 405) {
		throw new Error("宿主侧没有「Git 管理」接口：宿主进程可能是旧版本，或该功能在宿主侧未启用（重启 dsh web，或把功能坞里的开关关掉再打开）");
	}
	const message = data && data.error && data.error.message;
	throw new Error(message || ("HTTP " + res.status));
}

/** 时间格式：列表里用相对时间更好扫读，悬停再给完整时间。 */
export function fmtAgo(iso) {
	if (!iso) return "";
	const t = new Date(iso).getTime();
	if (Number.isNaN(t)) return "";
	const diff = Math.max(0, Date.now() - t);
	const min = Math.floor(diff / 60000);
	if (min < 1) return "刚刚";
	if (min < 60) return min + " 分钟前";
	const hour = Math.floor(min / 60);
	if (hour < 24) return hour + " 小时前";
	const day = Math.floor(hour / 24);
	if (day < 30) return day + " 天前";
	const month = Math.floor(day / 30);
	if (month < 12) return month + " 个月前";
	return Math.floor(month / 12) + " 年前";
}

/** 完整时间：YYYY-MM-DD HH:mm。 */
export function fmtTime(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso);
	const p = (x) => String(x).padStart(2, "0");
	return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

/**
 * 完整时间：年月日时分秒，形如 2026-11-26 23:26:32。
 *
 * 为什么单独一个函数：列表里的「13 分钟前」适合扫读，但排查问题、对日志、写记录时要的是
 * 精确到秒的绝对时间。两者都留，各管一种场景。
 * @param {string} iso ISO 时间字符串
 * @returns {string} 本地时间；无效输入原样返回
 */
export function fmtDateTime(iso) {
	if (!iso) return "";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return String(iso);
	const p = (x) => String(x).padStart(2, "0");
	return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate())
		+ " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

/** 截断长串（保留结尾省略号）。 */
export function truncate(str, max) {
	if (!str) return "";
	const s = String(str);
	return s.length > max ? s.slice(0, max) + "…" : s;
}

/** 引用标签精简：HEAD -> main 只留 HEAD；tag: xxx 去掉前缀。 */
export function shortRefs(refs) {
	if (!Array.isArray(refs) || refs.length === 0) return [];
	const out = [];
	for (const raw of refs) {
		const ref = String(raw).trim();
		if (!ref) continue;
		if (ref.indexOf("HEAD -> ") === 0) { out.push("HEAD"); continue; }
		out.push(ref.replace(/^tag:\s*/, ""));
	}
	return out.slice(0, 3);
}

/** 从一个会话的行数据里读工作目录：投影优先，其次 cwd。 */
function dirOfSessionState(state, sessionId) {
	if (!state || !sessionId) return "";
	const projected = state.projectionsBySession && state.projectionsBySession[sessionId]
		? state.projectionsBySession[sessionId].values
		: undefined;
	if (projected && typeof projected.workingDirectory === "string" && projected.workingDirectory) {
		return projected.workingDirectory;
	}
	const row = state.byId ? state.byId[sessionId] : undefined;
	if (row) {
		const rowProjected = row.projectionValues;
		if (rowProjected && typeof rowProjected.workingDirectory === "string" && rowProjected.workingDirectory) {
			return rowProjected.workingDirectory;
		}
		if (typeof row.cwd === "string" && row.cwd) return row.cwd;
	}
	return "";
}

/**
 * 指定会话的工作目录。
 *
 * **必须按 sessionId 查，不能读「界面上当前那个会话」**：
 * 抽屉页签的作用域就是它所属的会话，而 uiSession.adapter.current 是全局的
 * 「当前可见会话」——在侧栏里切换、或同时开多个面板时，两者会不一致，
 * 表现为「从哪个会话打开都显示同一个目录」。
 *
 * @param {object} ctx 客户端 context
 * @param {string} [sessionId] 目标会话；不传才退回全局当前会话
 * @returns {string} 绝对路径；取不到返回空串
 */
export function currentSessionDir(ctx, sessionId) {
	if (!ctx || typeof ctx.get !== "function") return "";
	try {
		const sessions = ctx.get("sessions");
		if (!sessions || typeof sessions.list.getSnapshot !== "function") return "";
		const state = sessions.list.getSnapshot();

		// 1) 调用方明确给了会话：直接按 id 取（正确路径）
		if (sessionId) {
			const direct = dirOfSessionState(state, sessionId);
			if (direct) return direct;
		}

		// 2) 没给会话：退回「当前可见会话」
		let fallbackId = "";
		try {
			const uiSession = ctx.get("uiSession");
			const snap = uiSession && uiSession.adapter && uiSession.adapter.current
				? uiSession.adapter.current.getSnapshot()
				: null;
			fallbackId = snap && snap.props ? snap.props.sessionId : "";
		} catch {
			fallbackId = "";
		}
		return dirOfSessionState(state, fallbackId);
	} catch {
		return "";
	}
}

/** 原生选目录：uiWorkspace.pickDirectory()。服务缺失（桌面端 / 测试桩）返回 null。 */
export async function pickDirectory(ctx) {
	if (!ctx || typeof ctx.get !== "function") return null;
	let uiw = null;
	try { uiw = ctx.get("uiWorkspace"); } catch { return null; }
	if (!uiw || typeof uiw.pickDirectory !== "function") return null;
	try { return await uiw.pickDirectory(); } catch { return null; }
}
