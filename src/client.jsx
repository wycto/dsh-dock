// dsh-dock · Client 半部（浏览器外壳，源码入口；构建为根目录 client.js）
//
// v0.4.0 模块化架构：外壳只负责面板本身（入口按钮/居中弹窗/设置页/首页总揽），
// 每个功能是一个 features/<id>/view.js(x) 模块（自带描述符 + 视图 + 样式），在此 import 组装。
// 菜单次序由各模块 order 字段决定（首页固定第一，tokenlog=10 → 第二个菜单）。
//
// 外部功能桥（dockBridge）：独立发布的功能包（scripts/extract-feature.mjs 生成的骨架）
// 在浏览器端 require("dsh-dock").dockBridge.register(def) 把自己的视图注册进本面板；
// dock 未安装时该包走自己的独立面板——「单独成包发布」与「完美集成功能坞」两全。
//
// 面板挂载在 settings.section：设置 → 功能坞；侧栏底部另有「功能坞」入口按钮
// （sidebar.footer.action），点击弹出居中功能面板（shell.overlay）。
// 弹层窗口：默认大窗，支持最大化/最小化、标题栏拖动、右下角缩放（几何页内记忆）。
import react from "react";
import {
	FeatureBoundary,
	initFeatureState, stateOf, toggleFeature, subscribeFeatureState,
	chipShown, setChipShown,
	chipBarShown, toggleChipBar,
	panelNav, openPanel, setPanelOpen, navigatePanel, subscribePanel,
} from "./shared.js";
import { feature as fTokenlog } from "../features/tokenlog/view.jsx";
import { feature as fModelconfig } from "../features/modelconfig/view.js";
import { feature as fProviderConfig } from "../features/providerconfig/view.js";
import { feature as fBalance } from "../features/balance/view.js";
import { feature as fAnimation } from "../features/animation/view.jsx";
import { feature as fNotify } from "../features/notify/view.jsx";
import { feature as fRunState } from "../features/runstate/view.jsx";
import { feature as fTts } from "../features/tts/view.jsx";
import { feature as fGames } from "../features/games/view.jsx";
import { feature as fMobileRelay } from "../features/mobile-relay/view.jsx";
import { feature as fMcpConfig } from "../features/mcpconfig/view.js";
import { feature as fDshTools, installClient as installDshTools } from "../features/dshtools/view.jsx";
import { installClient as installGit, css as GIT_CSS, DirBrowser as GitDirBrowser, GitView as GitPanelView } from "../features/git/view.jsx";

const name = "dsh-dock";
const DOCK_VERSION = "0.27.0";

// ---- 内置功能注册表：新功能 = features/<id>/ 加模块 + 这里 import 一行 ----
const BUILTIN_FEATURES = [fTokenlog, fModelconfig, fProviderConfig, fMcpConfig, fBalance, fAnimation, fNotify, fRunState, fTts, fGames, fMobileRelay, fDshTools];
// 规划占位（路线图）：接入后移除并建 features/<id>/ 模块
const PLANNED_FEATURES = [];
const PLANNED_NOTES = {};

// ---- 外部功能注册表（dockBridge 回装通道） ----
const externalDefs = [];
const externalListeners = new Set();
function notifyExternal() {
	for (const fn of externalListeners) fn();
}
/**
 * 外部功能桥：独立功能包经 require("dsh-dock").dockBridge 注册视图。
 * def: { id, name, order?, accent?, description?, css?, View, HomeStat?, Overlay?, package? }
 * 返回注销函数。重复 id 视为更新（HMR/重注册场景）。
 */
const dockBridge = {
	version: DOCK_VERSION,
	register(def) {
		if (!def || typeof def !== "object" || typeof def.id !== "string" || !def.id || typeof def.View !== "function") {
			console.error("[dsh-dock] dockBridge.register 参数不符（需 { id, name, View }）:", def);
			return () => {};
		}
		const entry = {
			id: def.id,
			name: String(def.name || def.id),
			order: typeof def.order === "number" ? def.order : 500,
			accent: typeof def.accent === "string" ? def.accent : "#94a3b8",
			description: String(def.description || ""),
			css: typeof def.css === "string" ? def.css : "",
			View: def.View,
			HomeStat: typeof def.HomeStat === "function" ? def.HomeStat : null,
			Overlay: typeof def.Overlay === "function" ? def.Overlay : null,
			external: true,
			package: typeof def.package === "string" ? def.package : "",
		};
		const i = externalDefs.findIndex((x) => x.id === entry.id);
		if (i >= 0) externalDefs[i] = entry;
		else externalDefs.push(entry);
		if (entry.css) ensureCss(); // 外部样式后到：重算并更新已注入的 <style>
		notifyExternal();
		return () => {
			const j = externalDefs.indexOf(entry);
			if (j >= 0) { externalDefs.splice(j, 1); notifyExternal(); }
		};
	},
	features() {
		return externalDefs.map((x) => Object.assign({}, x));
	},
};

// ---- 菜单模块表（内置 + 外部，按 order 升序；同序稳定保持注册顺序） ----
function allModules() {
	return BUILTIN_FEATURES.concat(PLANNED_FEATURES, externalDefs)
		.slice()
		.sort((a, b) => ((a.order || 500) - (b.order || 500)));
}

// ---- 开关状态与面板导航总线在 src/shared.js（会话区 chips 与面板共用，避免外壳↔模块循环依赖） ----

// ---- 样式：外壳样式 + 各功能模块自带样式（css 字段）合并注入一个 <style> ----
// ⚠️ 变量名不得用 CSS：浏览器存在全局 window.CSS 命名空间，bundle 任何作用域解析歧义
// 都会把标识符解析成该全局对象（无 .join），曾导致插件应用失败、整页启动崩溃。
const SHELL_CSS = [
	// ---- 主题桥接层（亮色适配的根基）----
	// dsh 宿主没有 --dsw-alias-accent，也没有 --dsw-alias-state-warning-primary（正确名是 state-warn-primary），
	// 旧写法全部落到暗色系回退值（浅蓝/琥珀），亮色白底下看不清。这里在 body 上按宿主主题
	// （body / body[data-ds-dark-theme]）声明两套 dock 语义变量，各模块统一引用：
	//   --dk-accent 主强调色（亮色用深蓝保证对比度，暗色用亮蓝）
	//   --dk-warn   警告色（亮色用深琥珀，暗色用亮琥珀）
	//   --dk-ok/--dk-err 成功/错误（亮色取宿主深色值，暗色保持宿主亮色值）
	//   --dk-tdim   表格分隔线/弱边框（亮色用中性灰蓝、暗色用白透明）
	"body{--dk-accent:#2f6fed;--dk-accent-soft:color-mix(in srgb,#2f6fed 12%,transparent);--dk-warn:#b45309;--dk-ok:var(--dsw-alias-state-success-primary,#16a34a);--dk-err:var(--dsw-alias-state-error-primary,#dc2626);--dk-tdim:rgba(100,116,139,.22);--dk-hover-tint:rgba(47,111,237,.08);--dk-games-accent:#7c3aed;}",
	"body[data-ds-dark-theme]{--dk-accent:#4d9fff;--dk-accent-soft:color-mix(in srgb,#4d9fff 12%,transparent);--dk-warn:#fbbf24;--dk-ok:var(--dsw-alias-state-success-primary,#34d399);--dk-err:var(--dsw-alias-state-error-primary,#f87171);--dk-tdim:rgba(122,132,152,.14);--dk-hover-tint:rgba(80,110,180,.12);--dk-games-accent:#a78bfa;}",
	// 宿主语义变量兜底别名（部分模块引用了宿主不存在的名字，统一在此补齐，取值随主题自动切换）
	"body{--dsw-alias-accent:var(--dk-accent);--dsw-alias-accent-soft:var(--dk-accent-soft);--dsw-alias-state-warning-primary:var(--dk-warn);}",
	".dock-root{display:flex;flex-direction:column;gap:12px;padding:4px 0;color:var(--dsw-alias-label-primary);font-size:13px;}",
	".dock-intro{color:var(--dsw-alias-label-secondary);line-height:1.6;}",
	".dock-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;}",
	".dock-card-head{display:flex;align-items:center;gap:8px;}",
	".dock-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-secondary);flex:none;}",
	".dock-dot.on{background:var(--dsw-alias-state-success-primary);}",
	".dock-dot.err{background:var(--dsw-alias-state-error-primary);}",
	".dock-name{font-weight:600;flex:none;}",
	".dock-desc{color:var(--dsw-alias-label-secondary);flex:1;}",
	".dock-switch{flex:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:3px 10px;cursor:pointer;font-size:12px;}",
	".dock-switch.on{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary);}",
	".dock-badge{flex:none;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:3px 10px;font-size:12px;}",
	".dock-body{border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:4px;}",
	// 侧栏入口按钮（docke2- 前缀）+ 功能坞弹出面板（dockm- 前缀，仿 dsh 设置的居中模态：遮罩 + 对话框，左导航 + 右内容）
	// 侧栏入口按钮（docke2- 前缀）：与 dsh 设置按钮（.VOzbGW_trigger）几何逐条对齐——
	// 宽栏同为整宽左对齐行按钮（高 42、margin 4/-2、padding 0 10px 0 8px、圆角 12），窄栏同为 36 圆钮居中，
	// 使两按钮上下成列、左右边缘完全对齐（此前右对齐/叠放都会错位）。
	".docke2-btn{box-sizing:border-box;cursor:pointer;display:flex;align-items:center;gap:8px;border:none;background:transparent;color:var(--dsw-alias-label-primary);border-radius:12px;width:calc(100% + 4px);height:42px;margin:4px -2px;padding:0 10px 0 8px;font-family:inherit;font-size:14px;line-height:22px;transition:background .15s var(--ds-ease-in-out),color .15s var(--ds-ease-in-out);}",
	".docke2-btn:hover{background:var(--dsw-alias-interactive-bg-hover);}",
	".docke2-btn.docke2-on{color:var(--dk-accent);background:var(--dk-accent-soft);}",
	".docke2-btn.docke2-rail{width:36px;height:36px;margin:8px 0 10px;padding:0;border-radius:50%;justify-content:center;gap:0;}",
	".docke2-label{white-space:nowrap;overflow:hidden;}",
	// 遮罩固定用深色半透明：亮色主题下宿主 bg-layer-1 是纯白，白底遮罩会让弹窗与页面完全无层次
	".dockm-backdrop{position:fixed;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:rgba(15,17,21,.45);backdrop-filter:blur(4px);pointer-events:auto;animation:dockm-fade .15s var(--ds-ease-in-out);}",
	"@keyframes dockm-fade{from{opacity:0}to{opacity:1}}",
	".dockm-dialog{box-sizing:border-box;position:relative;width:min(1080px,calc(100vw - 32px));height:min(700px,calc(100vh - 32px));display:flex;flex-direction:column;border-radius:16px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:0 20px 64px rgb(0 0 0 / .32);overflow:hidden;animation:dockm-pop .18s var(--ds-ease-in-out);}",
	"@keyframes dockm-pop{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}",
	".dockm-head{flex:none;display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l1);cursor:move;user-select:none;touch-action:none;}",
	".dockm-title{font-weight:600;font-size:14px;}",
	".dockm-sub{color:var(--dsw-alias-label-tertiary);font-size:12px;}",
	".dockm-ctrls{margin-left:auto;flex:none;display:flex;align-items:center;gap:2px;}",
	".dockm-close{cursor:pointer;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);border-radius:8px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;font-size:14px;}",
	".dockm-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dockm-win{cursor:pointer;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);border-radius:8px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;font-size:13px;}",
	".dockm-win:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dockm-dialog.dockm-max{border-radius:12px;}",
	".dockm-dialog.dockm-min{height:auto;min-height:0;}",
	".dockm-dialog.dockm-min .dockm-body{display:none;}",
	".dockm-resize{position:absolute;right:0;bottom:0;width:16px;height:16px;cursor:nwse-resize;z-index:3;touch-action:none;}",
	".dockm-body{flex:1;min-height:0;display:flex;}",
	".dockm-nav{flex:none;width:176px;display:flex;flex-direction:column;gap:2px;padding:10px 8px;overflow-y:auto;border-right:1px solid var(--dsw-alias-border-l1);}",
	".dockm-nav-item{display:flex;align-items:center;gap:8px;padding:8px 10px;border:none;background:transparent;border-radius:10px;cursor:pointer;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;text-align:left;transition:background .15s var(--ds-ease-in-out),color .15s var(--ds-ease-in-out);}",
	".dockm-nav-item:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dockm-nav-item.on{background:var(--dk-accent-soft);color:var(--dsw-alias-label-primary);font-weight:600;}",
	".dockm-nav-item .dockm-badge{margin-left:auto;}",
	".dockm-dot{width:8px;height:8px;border-radius:50%;flex:none;}",
	".dockm-badge{flex:none;font-size:11px;border-radius:999px;padding:0 8px;color:var(--dsw-alias-label-tertiary);border:1px solid var(--dsw-alias-border-l2);}",
	".dockm-content{flex:1;min-width:0;display:flex;flex-direction:column;gap:12px;padding:16px 18px;overflow-y:auto;}",
	".dockm-content-head{display:flex;flex-direction:column;gap:4px;}",
	".dockm-name{display:flex;align-items:center;gap:8px;font-weight:600;font-size:15px;}",
	".dockm-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;}",
	".dockm-view{display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;}",
	".dockm-page{box-sizing:border-box;height:100%;display:flex;flex-direction:column;overflow:hidden;padding:16px 20px 0;}",
	".dockm-page-head{flex:none;display:flex;align-items:flex-start;gap:10px;padding-bottom:12px;border-bottom:1px solid var(--dsw-alias-border-l1);}",
	".dockm-page-body{flex:1;min-height:0;display:flex;}",
	".dockm-page-wide-btn{flex:none;margin-left:auto;display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;cursor:pointer;}",
	".dockm-page-wide-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	/* 面板页的左侧菜单收窄：给右侧列表/表格让出宽度，别留大片空白 */
	// 左侧菜单列：内容只有 8px 圆点 + 4 字标签，140px 会留一大条空白（用户反馈「这个宽度可以缩小点」）。
	// 用 border-box 收到 110px（含内距）：既够放最长标签「MCP管理 / 远程访问」，又把右侧死区收掉，正文区更宽。
	".dockm-page .dockm-nav{box-sizing:border-box;width:110px;padding:8px 7px;}",
	".dockm-page .dockm-nav-item{padding:7px 8px;font-size:12.5px;gap:6px;overflow:hidden;}",
	".dockm-page-body>.dockm-body{flex:1;min-height:0;}",
	".dockm-page-icon{flex:none;display:flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}",
	".dockm-page-titles{min-width:0;}",
	".dockm-page-title{font-size:17px;font-weight:600;color:var(--dsw-alias-label-primary);line-height:1.3;}",
	".dockm-page-sub{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-top:2px;}",
	".dockm-note{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;}",
	".dockm-err{color:var(--dsw-alias-state-error-primary);}",
	".dockm-foot{margin-top:auto;display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-tertiary);font-size:11px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;flex-wrap:wrap;}",
	".dockm-switch{cursor:pointer;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:4px 12px;font-family:inherit;font-size:12px;margin-left:auto;}",
	".dockm-switch:hover{color:var(--dsw-alias-label-primary);}",
	".dockm-switch.on{color:var(--dsw-alias-state-success-primary);border-color:currentColor;}",
	// 首页总揽（dockh- 前缀）：导航首项图标 + 模块卡片网格
	".dockm-navhome{display:inline-flex;align-items:center;color:var(--dk-accent);flex:none;}",
	".dockh-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;}",
	".dockh-card{display:flex;flex-direction:column;gap:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:10px 12px;cursor:pointer;transition:border-color .15s var(--ds-ease-in-out);}",
	".dockh-card:hover,.dockh-card:focus-visible{border-color:var(--dk-accent);outline:none;}",
	".dockh-head{display:flex;align-items:center;gap:8px;}",
	".dockh-name{font-weight:600;flex:none;}",
	".dockh-badge{flex:none;font-size:11px;border-radius:999px;padding:0 8px;color:var(--dsw-alias-label-tertiary);border:1px solid var(--dsw-alias-border-l2);}",
	// 状态标识（非交互：圆点+文字，与可点的开关一眼区分）
	".dockh-status{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;}",
	".dockh-sdot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-state-success-primary,#34d399);box-shadow:0 0 4px color-mix(in srgb,var(--dsw-alias-state-success-primary,#34d399) 55%,transparent);}",
	".dockh-status.off .dockh-sdot{background:transparent;border:1.5px solid var(--dsw-alias-label-tertiary);box-shadow:none;opacity:.75;}",
	".dockh-status.plan .dockh-sdot{background:transparent;border:1.5px dashed var(--dsw-alias-label-tertiary);box-shadow:none;}",
	// iOS 风滑动开关（首页卡片 / 弹层页脚 / 设置页共用的启停控件）
	".dock-sw{flex:none;position:relative;width:34px;height:19px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer;padding:0;transition:background .18s var(--ds-ease-in-out),border-color .18s var(--ds-ease-in-out);}",
	".dock-sw::after{content:\"\";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgb(0 0 0 / .35);transition:transform .18s var(--ds-ease-in-out);}",
	".dock-sw:hover{border-color:var(--dk-accent);}",
	".dock-sw.on{background:var(--dsw-alias-state-success-primary,#34d399);border-color:transparent;}",
	".dock-sw.on::after{transform:translateX(15px);}",
	// 弹层页脚：文字标签 + 开关 成组
	".dockm-foot-sw{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:8px;}",
	".dockm-foot-swlabel{font-size:11px;color:var(--dsw-alias-label-tertiary);}",
".dockm-foot-swlabel.on{color:var(--dsw-alias-state-success-primary);}",
	// 窄屏：功能坞是一级工作台而不是被压扁的桌面弹窗。全屏承接安全区，导航改横向，
	// 禁用桌面拖拽/缩放，所有导航和关闭动作保持至少 44px 的可点击面积。
	"@media (max-width:680px){.dockm-backdrop{align-items:stretch;justify-content:stretch;background:var(--dsw-alias-bg-layer-2);backdrop-filter:none}.dockm-dialog,.dockm-dialog.dockm-max{position:fixed!important;left:0!important;top:0!important;right:auto!important;bottom:auto!important;width:100dvw!important;height:100dvh!important;min-height:100dvh;border:0;border-radius:0;box-shadow:none}.dockm-dialog.dockm-min .dockm-body{display:flex}.dockm-head{min-height:60px;box-sizing:border-box;padding:calc(env(safe-area-inset-top) + 8px) 12px 8px;cursor:default;touch-action:manipulation}.dockm-sub,.dockm-win,.dockm-resize{display:none}.dockm-title{font-size:16px}.dockm-close{width:44px;height:44px;font-size:17px}.dockm-body{flex-direction:column;min-height:0}.dockm-nav{box-sizing:border-box;width:auto;max-width:100%;min-height:56px;flex-direction:row;gap:6px;padding:6px 10px;overflow-x:auto;overflow-y:hidden;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1);scrollbar-width:none;overscroll-behavior-x:contain}.dockm-nav::-webkit-scrollbar{display:none}.dockm-nav-item{flex:none;min-height:44px;padding:0 12px;font-size:13px;touch-action:manipulation}.dockm-nav-item .dockm-badge{display:none}.dockm-content{padding:16px max(16px,env(safe-area-inset-right)) calc(20px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));gap:14px;overscroll-behavior:contain}.dockm-content-head{gap:5px}.dockm-name{font-size:16px}.dockm-desc{font-size:13px;line-height:1.55}.dockm-foot{padding-top:12px;font-size:11px}.dockm-foot-sw{width:100%;margin-left:0;justify-content:space-between}.dock-sw{width:44px;height:26px}.dock-sw::after{top:3px;left:3px;width:18px;height:18px}.dock-sw.on::after{transform:translateX(18px)}.dockh-grid{grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}.dockh-card{padding:12px;box-sizing:border-box;min-width:0}.dockh-desc{font-size:13px}.dockh-go{font-size:12px}}",
	/* 手机端：功能坞弹层挂在 .overlayLayer(z20) 内，会被 z71 的侧栏抽屉盖住（只剩右侧一条）。\n	   把 overlayLayer 在窄屏抬到抽屉之上，面板才能全屏覆盖——且不依赖【手机适配】模块是否启用。 */
	/* 只在「功能坞弹层真的打开」时抬 z 序（:has 精确到 .dockm-dialog），其余时候不碰 DSH 原生浮层 */
	"@media (max-width:767px){body:has(.dockm-dialog) [class*=\"overlayLayer\"]{z-index:100 !important}}",
	/* 手机：功能坞面板页的左侧菜单改成横向可滚动条，占满整行；页头与内边距收紧，「全屏」按钮在手机上无意义（侧栏本就是抽屉）故隐藏 */
	"@media (max-width:767px){.dockm-page{padding:12px 12px 0}.dockm-page-head{gap:8px;padding-bottom:10px}.dockm-page-sub{display:none}.dockm-page-wide-btn{display:none}.dockm-page .dockm-nav{width:auto;max-width:100%;flex-direction:row;gap:6px;padding:8px 0;overflow-x:auto;overflow-y:hidden;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1);scrollbar-width:none}.dockm-page .dockm-nav::-webkit-scrollbar{display:none}.dockm-page .dockm-nav-item{flex:none;min-height:40px;padding:0 10px;font-size:12.5px}.dockm-page .dockm-page-body{flex-direction:column}.dockm-page .dockm-body{flex-direction:column;min-height:0}.dockm-page .dockm-content{padding:12px 0 16px;gap:12px}}",
	/* 手机自适应（≤767px，始终生效，不依赖任何功能开关）：
	   · 输入卡贴底（空会话时不再垂直居中留大片空白）；
	   · 输入卡里的「轮/步/token/缓存」状态条移到输入框上方，压成一行不溢出。 */
	"@media (max-width:767px){[class*=\"scrollBody\"]>[class*=\"composerSeat\"]{margin-top:auto!important;padding-bottom:0!important}[class*=\"composerSeat\"] [class*=\"_dock\"]{order:-1!important;width:100%!important;max-width:100%!important;box-sizing:border-box!important;padding:0 2px 6px!important;gap:6px!important;font-size:10px!important;overflow:hidden!important;flex-wrap:nowrap!important;white-space:nowrap!important}[class*=\"composerSeat\"] [class*=\"_dock\"]>*{min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}[class*=\"composerSeat\"] [class*=\"_dock\"]>*:first-child{flex:0 0 auto}[class*=\"composerSeat\"] [class*=\"_row\"]{gap:4px!important}}",
	/* 手机自适应：设置弹层内容给安全区内边距、会话滚动体留底部安全区、代码块横向滚动、
	   行内代码可断行（窄屏不撑破版面）。 */
	"@media (max-width:767px){[role=\"dialog\"][class*=\"panel\"] [class*=\"options\"]{padding-left:max(16px,env(safe-area-inset-left,0px))!important;padding-right:max(16px,env(safe-area-inset-right,0px))!important}[class*=\"scrollBody\"]{padding-bottom:env(safe-area-inset-bottom,0px)!important}pre{max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}code{overflow-wrap:anywhere}pre code{overflow-wrap:normal}}",
	"@media (prefers-reduced-motion:reduce){.dockm-backdrop,.dockm-dialog{animation:none}.dockm-nav-item,.dockm-close,.dockm-win,.dock-sw{transition:none}}",
	".dockh-desc{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;}",
	".dockh-stat{color:var(--dsw-alias-label-tertiary);font-size:12px;border-top:1px solid var(--dsw-alias-border-l1);padding-top:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
	".dockh-foot{display:flex;align-items:center;gap:8px;}",
	".dockh-go{color:var(--dsw-alias-label-tertiary);font-size:11px;}",
	// 会话输入区顶部信息条（dockchip- 前缀）：余额/用量不再挤在工具行里，改为挂在
	// conversation.input.dock 槽位、输入框上方的独立一行——保持输入卡原有圆角边缘与阴影，
	// 不与输入卡融为一体；行宽与输入卡对齐，数值完整显示，超长自动换行（不再省略号截断）。
	// 宿主默认内容宽偏窄（0.64 列宽、最大 880），按用户反馈把输入卡放宽到 0.78 列宽、
	// 上限 1040（+32 = 卡宽），仍尊重用户手动拖过的 --dsh-chat-user-width。
	"[data-conversation-content]:not([data-conversation-variant=\"embedded\"]){--dsh-composer-card-max-width:calc(var(--dsh-chat-user-width, clamp(760px, calc(var(--dsh-conversation-column-width) * .78), 1040px)) + 32px)!important;}",
	// .dockchip-row 是排版行：与输入卡等宽，靠宿主 composer stack 的自然 gap 与输入卡分开（不再用负外边距贴合/遮挡卡沿）。
	".dockchip-row{box-sizing:border-box;display:flex;align-items:stretch;justify-content:flex-start;flex:none;gap:0;width:calc(100% - var(--dsh-composer-side-clearance,16px)*2);max-width:var(--dsh-composer-card-max-width,912px);min-width:0;margin:0 auto;padding:0;pointer-events:none;}",
	// 信息条本体：独立整行外框（细边框 + 圆角 + 浅底色），与输入卡之间留 gap、不遮挡输入卡原有描边与圆角；
	// 宽度与上方时间线/待办等 composer dock 卡片一致：输入卡宽再减去 4 个宿主 dock inset（默认 8px，即左右各缩进 16px），手机端同样居中。
	".dockchip-bar{pointer-events:auto;box-sizing:border-box;display:flex;flex-wrap:wrap;align-items:center;gap:0 2px;width:calc(100% - var(--dsh-composer-dock-inset,8px)*4);min-height:30px;margin:0 auto;padding:2px 8px;max-width:100%;background:var(--dsw-alias-bg-layer-1,#1c1c1e);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));border-radius:12px;}",
	".dockchip{display:inline-flex;align-items:center;gap:5px;cursor:pointer;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);border-radius:8px;padding:2px 6px;font-family:inherit;font-size:11px;line-height:18px;white-space:nowrap;flex:none;min-width:0;overflow:visible;transition:background .15s var(--ds-ease-in-out),color .15s var(--ds-ease-in-out);}",
	".dockchip > span{white-space:nowrap;}",
	".dockchip:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dockchip .dockchip-dot{width:6px;height:6px;border-radius:50%;flex:none;}",
	".dockchip.err{color:var(--dsw-alias-state-error-primary);}",
	".dockchip-pre-s{display:none;}",
	".dockchip-svg{display:none;align-items:center;justify-content:center;}",
	// 输入卡底部工具行原位置：单个眼睛图标开关，点击切换上方用量/余额信息条的显示与隐藏。
	".dockchip-toggle{display:inline-flex;align-items:center;justify-content:center;gap:3px;flex:none;height:28px;padding:0 5px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;transition:background .15s var(--ds-ease-in-out),color .15s var(--ds-ease-in-out),opacity .15s var(--ds-ease-in-out);}",
	".dockchip-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);}",
	".dockchip-toggle.on{color:var(--dsw-alias-label-secondary);}",
	".dockchip-toggle:not(.on){opacity:.72;}",
	/* 窄屏：顶部信息条同样保留完整文案（可换行）与整行外框，不再隐藏成图标；不干预宿主原有输入区/状态条布局。 */
	"@media (max-width:767px){.dockchip-row{width:calc(100% - var(--dsh-composer-side-clearance,16px)*2)}.dockchip-bar{padding:2px 6px;}}",
	/* 手机触控基础：去点按蓝块、消双击缩放判定延迟；原生侧栏开关热区扩到 44×44（视觉不变）。 */
	"@media (max-width:767px){:is(button,[role=\"button\"]){-webkit-tap-highlight-color:transparent;touch-action:manipulation}[data-sidebar-opener]{position:relative}[data-sidebar-opener]::after{content:'';position:absolute;left:50%;top:50%;width:44px;height:44px;transform:translate(-50%,-50%)}}",
].join("\n");

let dockCssTag = null;
let initialCssSchedule = null;
function cancelInitialCssSchedule() {
	if (!initialCssSchedule || typeof window === "undefined") return;
	if (initialCssSchedule.type === "idle" && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(initialCssSchedule.id);
	if (initialCssSchedule.type === "timer") window.clearTimeout(initialCssSchedule.id);
	initialCssSchedule = null;
}
function fullDockCss() {
	const parts = [SHELL_CSS];
	for (const f of BUILTIN_FEATURES) if (f.css) parts.push(f.css);
	// Git 面板不再是功能坞里的功能项（改成 DSH功能 的开关 + 抽屉页签），
	// 但样式仍并入这同一个 <style data-plugin="dsh-dock">：单独注入会被别的插件 claim 走。
	if (GIT_CSS) parts.push(GIT_CSS);
	for (const f of externalDefs) if (f.css) parts.push(f.css);
	return parts.join("\n");
}
// 样式全局注入一次（入口按钮与右下角浮层挂在设置页之外，不能依赖页内 <style>）。
// 这里用 SHELL_CSS 唯一命名，并做防御：注入永不抛错、失败只降级不打断启动；
// 外部功能注册携带样式时可重算更新（外部样式后到）。
//
// ⚠️ 必须同时打 data-plugin="dsh-dock"（官方 claimStyles/removeOwnedStyles 归属协议）：
// 只有 data-plugin-css 的无主 <style> 会被任意后 materialize 的插件 claim 走，
// 对方卸载时 removeOwnedStyles 会连带删掉功能坞样式——表现为「开关别的插件后样式坏了、
// 要手动刷新才正常」。见 packages/client/modules claimStyles。
function ensureCss() {
	if (typeof document === "undefined") return;
	cancelInitialCssSchedule();
	try {
		if (!dockCssTag || !dockCssTag.isConnected) {
			if (document.querySelector('style[data-plugin-css="dsh-dock"]')) {
				dockCssTag = document.querySelector('style[data-plugin-css="dsh-dock"]');
			} else {
				dockCssTag = document.createElement("style");
				document.head.appendChild(dockCssTag);
			}
		}
		// 归属与标识：缺 data-plugin 的旧标签/被 claim 走的标签一律改回本插件
		dockCssTag.dataset.plugin = "dsh-dock";
		dockCssTag.dataset.pluginCss = "dsh-dock";
		dockCssTag.textContent = fullDockCss();
	} catch (e) {
		console.error("[dsh-dock] ensureCss failed:", e && e.message ? e.message : String(e));
	}
}
// 首次注入延后到浏览器空闲期：功能坞样式很大，首帧同步解析会让整页短暂停顿。
// 之后的外部模块注册仍走 ensureCss() 立即更新；apply() 另有同步一击（见下）。
function scheduleInitialCss() {
	if (typeof document === "undefined" || initialCssSchedule || (dockCssTag && dockCssTag.isConnected && dockCssTag.dataset.plugin === "dsh-dock")) return;
	const run = () => {
		initialCssSchedule = null;
	ensureCss();
	};
	if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
		initialCssSchedule = { type: "idle", id: window.requestIdleCallback(run, { timeout: 350 }) };
	} else {
		initialCssSchedule = { type: "timer", id: setTimeout(run, 48) };
	}
}

// ---- 外部功能变化订阅 hook（弹层/设置页重渲染用） ----
function useExternalVersion() {
	const [, bump] = react.useReducer((n) => n + 1, 0);
	react.useEffect(() => {
		externalListeners.add(bump);
		return () => { externalListeners.delete(bump); };
	}, []);
}

// ---- 弹层窗口几何记忆（页面生命周期内）：拖动/缩放后记住位置与尺寸，重开还原 ----
let lastGeom = { x: null, y: null, w: null, h: null };

function DockIcon(props) {
	const size = (props && props.size) || 16;
	return react.createElement("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.3, "aria-hidden": true },
		react.createElement("rect", { x: 2.5, y: 2.5, width: 4.4, height: 4.4, rx: 1.2 }),
		react.createElement("rect", { x: 9, y: 2.5, width: 4.4, height: 4.4, rx: 1.2 }),
		react.createElement("rect", { x: 2.5, y: 9, width: 4.4, height: 4.4, rx: 1.2 }),
		react.createElement("rect", { x: 9, y: 9, width: 4.4, height: 4.4, rx: 1.2 }));
}

function DockEntry(props) {
	const wide = !!props.wide;
	const [open, setOpen] = react.useState(panelNav.open);
	react.useEffect(() => subscribePanel(() => setOpen(panelNav.open)), []);
	return react.createElement("button", {
		type: "button",
		className: "docke2-btn" + (open ? " docke2-on" : "") + (wide ? "" : " docke2-rail"),
		title: "功能坞",
		"aria-label": "功能坞",
		"aria-expanded": open,
		onClick: () => setPanelOpen(!open)
	}, react.createElement(DockIcon, { size: wide ? 16 : 18 }), wide ? react.createElement("span", { className: "docke2-label" }, "功能坞") : null);
}

// ---- 功能坞工作区：左侧导航（首页总揽 + 各功能模块）+ 右侧内容区 ----
// 弹层（shell.overlay 的 DockModal）与侧栏面板页（main 的 DockPage）**共用这一套**，
// 两处界面保持一致：都有自己的左侧菜单，不再把各功能页揉成一整页。
function DockWorkspace() {
	const [nav, setNav] = react.useState({ open: panelNav.open, active: panelNav.active, params: panelNav.params });
	react.useEffect(() => subscribePanel(() => setNav({ open: panelNav.open, active: panelNav.active, params: panelNav.params })), []);
	const active = nav.active;
	const navParams = nav.params;
	const setActive = navigatePanel;
	const [, force] = react.useReducer((n) => n + 1, 0);
	useExternalVersion();
	const contentRef = react.useRef(null);
	// 切换左侧模块时总是从新页面顶部开始，避免把上一页的滚动位置带进小游戏等短页面。
	react.useEffect(() => {
		if (contentRef.current) contentRef.current.scrollTop = 0;
	}, [active]);
	const MODULES = allModules();
	const isHome = active === "home";
	const mod = isHome ? null : (MODULES.find((m) => m.id === active) || MODULES[0]);
	const st = mod ? stateOf(mod.id) : null;
	// 视图统一收到 { ctx, feature, params } props
	//（params 来自导航总线：如 { provider } 高亮余额行、{ sessionId } 按会话筛选用量）
	const View = mod ? mod.View : null;
	// 所有视图都包错误边界（含内置）：视图抛错只降级为一行提示，不能把整块面板打没。
	// key 用 mod.id：切换功能时重建边界，避免上一个功能的错误态留在新页面上。
	const viewNode = mod && View
		? react.createElement("div", { className: "dockm-view" },
			react.createElement(FeatureBoundary, { key: mod.id, label: mod.name },
				react.createElement(View, { ctx: ctxRef.current, feature: mod, params: navParams })))
		: null;
	const enabledCount = MODULES.filter((m) => { const s = stateOf(m.id); return !!(s && s.enabled); }).length;
	return react.createElement("div", { className: "dockm-body" },
		react.createElement("nav", { className: "dockm-nav", "aria-label": "功能模块" },
			react.createElement("button", {
				type: "button",
				key: "home",
				className: "dockm-nav-item" + (isHome ? " on" : ""),
				onClick: () => setActive("home")
			},
				react.createElement("span", { className: "dockm-navhome" }, react.createElement(DockIcon, null)),
				react.createElement("span", null, "首页")),
			MODULES.map((m) =>
				react.createElement("button", {
					type: "button",
					key: m.id,
					className: "dockm-nav-item" + (m.id === active ? " on" : ""),
					onClick: () => setActive(m.id)
				},
					react.createElement("span", { className: "dockm-dot", style: { background: m.accent } }),
					react.createElement("span", null, m.name),
					m.planned ? react.createElement("span", { className: "dockm-badge" }, "规划中") : null,
					m.external ? react.createElement("span", { className: "dockm-badge" }, "外部") : null))),
		react.createElement("div", { className: "dockm-content", ref: contentRef },
			react.createElement("div", { className: "dockm-content-head" },
				react.createElement("div", { className: "dockm-name" },
					isHome
						? react.createElement("span", { className: "dockm-navhome" }, react.createElement(DockIcon, null))
						: react.createElement("span", { className: "dockm-dot", style: { background: mod.accent } }),
					isHome ? "首页" : mod.name,
					!isHome && mod.planned ? react.createElement("span", { className: "dockm-badge" }, "规划中") : null,
					!isHome && mod.external ? react.createElement("span", { className: "dockm-badge" }, "外部包" + (mod.package ? " · " + mod.package : "")) : null),
				react.createElement("div", { className: "dockm-desc" },
					isHome
						? "所有子功能总揽：运行状态、概要与快捷开关，点击卡片进入对应功能页。"
						: mod.description)),
			isHome
				? react.createElement("div", { className: "dockm-view" }, react.createElement(HomeView, { ctx: ctxRef.current, onOpen: setActive, onToggle: force }))
				: mod.planned
					? react.createElement("div", { className: "dockm-note" }, PLANNED_NOTES[mod.id] || "待接入：见 README 路线图")
					: st && st.enabled && viewNode
						? viewNode
				: st && st.error
					? react.createElement("div", { className: "dockm-note dockm-err" }, "功能出错：" + st.error)
					: react.createElement("div", { className: "dockm-note" }, "该功能当前为停用状态（开关已持久化，重启后保持）"),
			react.createElement("div", { className: "dockm-foot" },
				react.createElement("span", null, isHome
					? "功能坞 v" + DOCK_VERSION + " · 共 " + MODULES.length + " 个功能模块，" + enabledCount + " 个已启用"
					: "功能坞 v" + DOCK_VERSION + " · 新功能按路线图追加"),
				!isHome && mod && !mod.planned && st
					? react.createElement("span", { className: "dockm-foot-sw" },
						react.createElement("span", { className: "dockm-foot-swlabel" + (st.enabled ? " on" : "") }, st.enabled ? "已启用" : "已停用"),
						react.createElement("button", {
							type: "button",
							className: "dock-sw" + (st.enabled ? " on" : ""),
							role: "switch",
							"aria-checked": !!st.enabled,
							"aria-label": (st.enabled ? "停用" : "启用") + mod.name,
							title: st.enabled ? "停用「" + mod.name + "」" : "启用「" + mod.name + "」",
							onClick: () => { toggleFeature(mod.id); force(); }
						}))
					: null,
				!isHome && mod && typeof mod.Chip === "function"
					? react.createElement("span", { className: "dockm-foot-sw" },
						react.createElement("span", { className: "dockm-foot-swlabel" + (chipShown(mod.id) ? " on" : "") }, "会话页小控件"),
						react.createElement("button", {
							type: "button",
							className: "dock-sw" + (chipShown(mod.id) ? " on" : ""),
							role: "switch",
							"aria-checked": chipShown(mod.id),
							"aria-label": (chipShown(mod.id) ? "隐藏" : "显示") + mod.name + "的会话页小控件",
							title: "控制会话输入框顶部信息条是否显示本功能的随身小控件",
							onClick: () => { setChipShown(mod.id, !chipShown(mod.id)); force(); }
						}))
					: null)));
}

// ---- 功能坞弹出面板：shell.overlay（仿 dsh 设置：居中模态 = 遮罩 + 对话框） ----
function DockModal() {
	// 默认关闭；SSR/无浏览器环境下默认展开内容（便于冒烟测试渲染整棵弹层树）
	const [nav, setNav] = react.useState({ open: panelNav.open });
	react.useEffect(() => subscribePanel(() => setNav({ open: panelNav.open })), []);
	const open = nav.open || typeof document === "undefined";
	// ---- 窗口几何：普通（默认居中大窗）/最大化/最小化；拖动标题栏移动、右下角缩放 ----
	// lastGeom 记住本页生命周期内最后一次几何，重开弹层时还原
	const [win, setWin] = react.useState(() => ({ mode: "normal", x: null, y: null, w: null, h: null }));
	const dlgRef = react.useRef(null);
	react.useEffect(() => {
		if (lastGeom.w) setWin({ mode: "normal", x: lastGeom.x, y: lastGeom.y, w: lastGeom.w, h: lastGeom.h });
	}, []);
	function beginDrag(e, type) {
		if (win.mode !== "normal" || e.button !== 0) return;
		if (type === "move" && e.target && e.target.closest && e.target.closest("button,select,input")) return;
		const node = dlgRef.current;
		if (!node || typeof window === "undefined") return;
		const rect = node.getBoundingClientRect();
		const startX = e.clientX, startY = e.clientY;
		const origin = { left: rect.left, top: rect.top, w: rect.width, h: rect.height };
		const clampX = (v) => Math.min(Math.max(8, v), window.innerWidth - origin.w - 8);
		const clampY = (v) => Math.min(Math.max(8, v), window.innerHeight - origin.h - 8);
		const onMove = (ev) => {
			const dx = ev.clientX - startX, dy = ev.clientY - startY;
			if (type === "move") setWin((s) => Object.assign({}, s, { x: clampX(origin.left + dx), y: clampY(origin.top + dy) }));
			else setWin((s) => Object.assign({}, s, {
				w: Math.max(640, Math.min(origin.w + dx, window.innerWidth - 16)),
				h: Math.max(420, Math.min(origin.h + dy, window.innerHeight - 16))
			}));
		};
		const onUp = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			setWin((s) => { lastGeom = { x: s.x, y: s.y, w: s.w, h: s.h }; return s; });
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	}
	if (!open) return null;
	// 最大化：铺满视口（留 10px 边）；被拖过/缩放过：固定坐标；否则 CSS 默认居中
	const dialogStyle = win.mode === "max"
		? { position: "fixed", left: 10, top: 10, right: 10, bottom: 10, width: "auto", height: "auto" }
		: (win.x != null || win.y != null || win.w != null || win.h != null)
			? {
				position: "fixed",
				left: win.x != null ? win.x : undefined,
				top: win.y != null ? win.y : undefined,
				width: win.w != null ? win.w : undefined,
				height: win.mode === "min" ? "auto" : (win.h != null ? win.h : undefined)
			}
			: null;
	return react.createElement("div", { className: "dockm-backdrop", onClick: () => setPanelOpen(false) },
		react.createElement("div", {
			className: "dockm-dialog" + (win.mode === "max" ? " dockm-max" : "") + (win.mode === "min" ? " dockm-min" : ""),
			style: dialogStyle,
			ref: dlgRef,
			onClick: (e) => e.stopPropagation()
		},
			react.createElement("div", {
				className: "dockm-head",
				onPointerDown: (e) => beginDrag(e, "move"),
				onDoubleClick: () => setWin((s) => Object.assign({}, s, { mode: s.mode === "max" ? "normal" : "max" }))
			},
				react.createElement(DockIcon, null),
				react.createElement("span", { className: "dockm-title" }, "功能坞"),
				react.createElement("span", { className: "dockm-sub" }, "dsh-dock · 也可在 设置 → 功能坞 打开管理页"),
				react.createElement("span", { className: "dockm-ctrls" },
					react.createElement("button", {
						type: "button",
						className: "dockm-win",
						title: win.mode === "min" ? "还原" : "最小化",
						onClick: () => setWin((s) => Object.assign({}, s, { mode: s.mode === "min" ? "normal" : "min" }))
					}, "▁"),
					react.createElement("button", {
						type: "button",
						className: "dockm-win",
						title: win.mode === "max" ? "还原" : "最大化",
						onClick: () => setWin((s) => Object.assign({}, s, { mode: s.mode === "max" ? "normal" : "max" }))
					}, win.mode === "max" ? "❐" : "▢"),
					react.createElement("button", { type: "button", className: "dockm-close", "aria-label": "关闭", title: "关闭", onClick: () => setPanelOpen(false) }, "✕"))),
			react.createElement(DockWorkspace, null),
			win.mode === "normal"
				? react.createElement("div", { className: "dockm-resize", onPointerDown: (e) => beginDrag(e, "size") })
				: null));
}

// ---- 首页总揽：每个功能模块一张卡片（状态标识 + 运行概要 + 启停开关），点卡片进对应功能 ----
// 交互约定：状态是「圆点+文字」纯标识（不可点）；启停是 iOS 滑动开关（明显可点）；点卡片其余区域跳详情页。
function HomeView(props) {
	const ctx = props && props.ctx;
	const [, force] = react.useReducer((n) => n + 1, 0);
	useExternalVersion();
	const open = (id) => { if (props && typeof props.onOpen === "function") props.onOpen(id); };
	return react.createElement("div", { className: "dockh-grid" },
		allModules().map((m) => {
			const st = stateOf(m.id);
			const enabled = !!(st && st.enabled);
			const Stat = m.HomeStat;
			const statNode = m.planned
				? react.createElement("span", null, PLANNED_NOTES[m.id] || "待接入：见 README 路线图")
				: enabled && Stat
					? react.createElement(FeatureBoundary, { key: m.id, label: m.name },
						react.createElement(Stat, { ctx: ctx }))
					: react.createElement("span", null, "已停用，启用后在此展示运行概要");
			return react.createElement("div", {
				key: m.id,
				className: "dockh-card",
				role: "button",
				tabIndex: 0,
				onClick: () => open(m.id),
				onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(m.id); } }
			},
				react.createElement("div", { className: "dockh-head" },
					react.createElement("span", { className: "dockm-dot", style: { background: m.accent } }),
					react.createElement("span", { className: "dockh-name" }, m.name),
					m.external ? react.createElement("span", { className: "dockh-badge", title: m.package || undefined }, "外部") : null,
					// 状态标识：圆点 + 文字（纯展示，与开关视觉区分）
					react.createElement("span", { className: "dockh-status" + (m.planned ? " plan" : enabled ? "" : " off") },
						react.createElement("span", { className: "dockh-sdot" }),
						react.createElement("span", null, m.planned ? "规划中" : enabled ? "运行中" : "已停用")),
					// 启停开关（规划中的功能不显示）
					m.planned ? null : react.createElement("button", {
						type: "button",
						className: "dock-sw" + (enabled ? " on" : ""),
						role: "switch",
						"aria-checked": enabled,
						"aria-label": (enabled ? "停用" : "启用") + m.name,
						title: enabled ? "停用「" + m.name + "」" : "启用「" + m.name + "」",
						onClick: (e) => {
							e.stopPropagation();
							toggleFeature(m.id);
							// onToggle = DockModal 的 force：连带刷新弹层脚注的「N 个已启用」统计
							if (props && typeof props.onToggle === "function") props.onToggle();
							force();
						}
					})),
				react.createElement("div", { className: "dockh-desc" }, m.description),
				react.createElement("div", { className: "dockh-stat" }, statNode),
				react.createElement("div", { className: "dockh-foot" },
					react.createElement("span", { className: "dockh-go" }, "查看详情 →")));
		}));
}

// ---- 设置页管理面板（settings.section）：所有功能模块卡片一览 ----
// props.params 由插槽透传（设置页链接可能带 deep-link 参数，如用量记录的 openPricing）。
function DockPanel(props) {
	const ctx = ctxRef.current;
	const [, force] = react.useReducer((n) => n + 1, 0);
	useExternalVersion();
	const toggle = (id) => {
		toggleFeature(id);
		force();
	};
	return react.createElement("div", { className: "dock-root" },
		react.createElement("div", { className: "dock-intro" },
			"功能坞（dsh-dock）· 所有小功能集中在这一个面板里管理。v0.4.0 起每个功能是独立模块（features/<id>/），",
			"可单独提取打包发布（scripts/extract-feature.mjs）；独立发布的功能包装回后经 dockBridge 注册进本面板。"),
		allModules().map((f) => {
			const st = stateOf(f.id);
			const View = f.View;
			const viewNode = (!f.planned && st.enabled && View)
				? react.createElement("div", { className: "dock-body" },
					react.createElement(FeatureBoundary, { key: f.id, label: f.name },
						react.createElement(View, { ctx: ctx, feature: f, params: props && props.params })))
				: null;
			return react.createElement("div", { className: "dock-card", key: f.id },
				react.createElement("div", { className: "dock-card-head" },
					react.createElement("span", { className: "dock-dot" + (st.error ? " err" : st.enabled ? " on" : "") }),
					react.createElement("span", { className: "dock-name" }, f.name),
					react.createElement("span", { className: "dock-desc" }, f.description + (f.external ? "（来自外部包" + (f.package ? " " + f.package : "") + "）" : "")),
				f.planned
					? react.createElement("span", { className: "dock-badge" }, "规划中")
					: react.createElement("button", {
						type: "button",
						className: "dock-sw" + (st.enabled ? " on" : ""),
						role: "switch",
						"aria-checked": st.enabled,
						"aria-label": (st.enabled ? "停用" : "启用") + f.name,
						title: st.enabled ? "停用「" + f.name + "」" : "启用「" + f.name + "」",
						onClick: () => toggle(f.id)
					}),
					!f.planned && typeof f.Chip === "function"
						? react.createElement("span", { className: "dockm-foot-sw" },
							react.createElement("span", { className: "dockm-foot-swlabel" + (chipShown(f.id) ? " on" : "") }, "会话页小控件"),
							react.createElement("button", {
								type: "button",
								className: "dock-sw" + (chipShown(f.id) ? " on" : ""),
								role: "switch",
								"aria-checked": chipShown(f.id),
								"aria-label": (chipShown(f.id) ? "隐藏" : "显示") + f.name + "的会话页小控件",
								title: "控制会话输入区（模型选择器左侧）是否显示本功能的随身小控件",
								onClick: () => { setChipShown(f.id, !chipShown(f.id)); force(); }
							}))
						: null),
				f.planned
					? react.createElement("div", { className: "dock-body" }, PLANNED_NOTES[f.id] || "待接入：见 README 路线图")
					: st.error ? react.createElement("div", { className: "dock-body dockm-err" }, "功能出错：" + st.error) : null,
				viewNode);
		}));
}

// ---- 功能坞主面板页（sidebar.panellist 一级入口 → main 面板） ----
// 作为侧栏面板入口注册后，DSH 自带的入口自定义（Pin/更多）即可让用户把它固定在侧栏顶部
// （“放到上面”），或取消固定收进侧栏「更多」菜单（“放到更多里”）。
function DockPage() {
	const ctx = ctxRef.current;
	// 「全屏」= 收起 DSH 左侧栏，把整幅宽度让给功能坞内容（列表页列多时太窄）。
	// 用官方 layout.toggleSidebar()，再点一次即还原，不直接改 DOM。
	const [wide, setWide] = react.useState(false);
	const toggleWide = () => {
		try {
			const layout = ctx && typeof ctx.get === "function" ? ctx.get("layout") : null;
			if (layout && typeof layout.toggleSidebar === "function") {
				layout.toggleSidebar();
				setWide((v) => !v);
			}
		} catch (e) { /* layout 服务不可用时保持原样 */ }
	};
	return react.createElement("div", { className: "dockm-page" + (wide ? " dockm-page-wide" : "") },
		react.createElement("div", { className: "dockm-page-head" },
			react.createElement("span", { className: "dockm-page-icon" }, react.createElement(DockIcon, { size: 20 })),
			react.createElement("div", { className: "dockm-page-titles" },
				react.createElement("div", { className: "dockm-page-title" }, "功能坞"),
				react.createElement("div", { className: "dockm-page-sub" }, "所有小功能集中在这里管理。侧栏图标可在「更多」菜单里 Pin 到顶部，或取消固定收进更多。")),
			react.createElement("button", {
				type: "button",
				className: "dockm-page-wide-btn",
				title: wide ? "还原侧栏宽度" : "收起左侧栏，全屏显示功能坞",
				"aria-label": wide ? "还原宽度" : "全屏",
				onClick: toggleWide
			}, wide ? "❐ 还原" : "▢ 全屏")),
		react.createElement("div", { className: "dockm-page-body" }, react.createElement(DockWorkspace, null)));
}

// ---- 会话输入框顶部信息条：已启用功能的随身小控件（输入卡上方独立一行、贴在卡顶） ----
// 功能模块在 feature 描述符上挂可选 Chip 组件（props: { ctx, session, sessionId, input, feature }），
// 启用即在 conversation.input.dock 渲染；点击通常经 openPanel(...) 打开功能坞定位到对应功能页。
function DockChips(props) {
	const [, force] = react.useReducer((n) => n + 1, 0);
	react.useEffect(() => subscribeFeatureState(() => force()), []);
	if (!chipBarShown()) return null;
	const items = [];
	for (const f of allModules()) {
		if (f.planned || !stateOf(f.id).enabled || !chipShown(f.id) || typeof f.Chip !== "function") continue;
		items.push(react.createElement(FeatureBoundary, { key: f.id, label: f.name },
			react.createElement(f.Chip, {
				ctx: props.ctx, feature: f,
				session: props.session, sessionId: props.sessionId, input: props.input,
			})));
	}
	if (items.length === 0) return null;
	return react.createElement("div", { className: "dockchip-row" },
		react.createElement("div", { className: "dockchip-bar" }, items));
}

// ---- 输入卡底部工具行原位置：用量/余额组合图标开关（切换顶部信息条显示/隐藏） ----
// 图标沿用会话小控件的两枚形状：柱状图 = 用量，钱包 = 余额（不再是眼睛图标）。
// 没有可显示的小控件（功能都停用或各自「会话页显示」都关掉）时图标也不出现；
// 一旦有可显示的小控件，图标始终留在原位置，即使信息条已被隐藏也能点回来（隐藏态仅降低不透明度）。
function DockChipToggle() {
	const [, force] = react.useReducer((n) => n + 1, 0);
	react.useEffect(() => subscribeFeatureState(() => force()), []);
	const hasItems = allModules().some((f) =>
		!f.planned && stateOf(f.id).enabled && chipShown(f.id) && typeof f.Chip === "function");
	if (!hasItems) return null;
	const visible = chipBarShown();
	const label = visible ? "隐藏用量与余额信息条" : "显示用量与余额信息条";
	return react.createElement("button", {
		type: "button",
		className: "dockchip-toggle" + (visible ? " on" : ""),
		title: label,
		"aria-label": label,
		"aria-pressed": visible,
		onClick: () => toggleChipBar(),
	},
	// 用量：柱状图（与【用量记录】会话小控件同一枚图标）
	react.createElement("svg", { className: "dockchip-toggle-usage", width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", "aria-hidden": true },
		react.createElement("path", { key: "bar1", d: "M3.5 12.5V9" }),
		react.createElement("path", { key: "bar2", d: "M8 12.5V4.5" }),
		react.createElement("path", { key: "bar3", d: "M12.5 12.5V7" })),
	// 余额：钱包（与【模型余额】会话小控件同一枚图标）
	react.createElement("svg", { className: "dockchip-toggle-balance", width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
		react.createElement("path", { key: "wallet", d: "M2.8 6.2h10.4v6.3a1 1 0 0 1-1 1H3.8a1 1 0 0 1-1-1z" }),
		react.createElement("path", { key: "handle", d: "M5.4 6.2V4.6a2.6 2.6 0 0 1 5.2 0v1.6" })));
}

// ---- 功能全局浮层：模块可在描述符上挂 Overlay 组件（props: { ctx, feature }） ----
// 与 Chip（会话输入区小控件）不同，Overlay 是常驻整页挂载的全局 UI（如任务动画的动效、任务通知的卡片栈），
// 只要所属功能启用就渲染（功能停用即卸载，浮层自身负责按数据状态决定显示什么）。
function FeatureOverlays() {
	const [, force] = react.useReducer((n) => n + 1, 0);
	useExternalVersion();
	react.useEffect(() => subscribeFeatureState(() => force()), []);
	const items = [];
	for (const f of allModules()) {
		if (f.planned || !stateOf(f.id).enabled || typeof f.Overlay !== "function") continue;
		items.push(react.createElement(FeatureBoundary, { key: f.id, label: f.name },
			react.createElement(f.Overlay, { ctx: ctxRef.current, feature: f })));
	}
	if (items.length === 0) return null;
	return react.createElement(react.Fragment, null, items);
}

// ---- 回合尾（会话每条回复下方）：已启用功能挂在这儿的组件（如【语音朗读】的喇叭按钮） ----
// 宿主 ui-chat 的 conversation.chat.turnTail 是 list 座位，只对「已完成回合」渲染，
// 每个条目收到 { turn, seq, openFile } + 会话标准 kit（sessionId / useChat ...）。
// 组件自己判断有没有内容可渲染，没内容返回 null（宿主不会留空隙）。
function FeatureTurnTail(props) {
	const [, force] = react.useReducer((n) => n + 1, 0);
	react.useEffect(() => subscribeFeatureState(() => force()), []);
	const items = [];
	for (const f of allModules()) {
		if (f.planned || !stateOf(f.id).enabled || typeof f.TurnTail !== "function") continue;
		items.push(react.createElement(FeatureBoundary, { key: f.id, label: f.name },
			react.createElement(f.TurnTail, Object.assign({}, props, { ctx: ctxRef.current, feature: f }))));
	}
	if (items.length === 0) return null;
	return react.createElement(react.Fragment, null, items);
}

// ---- 插件应用：注册四处 UI（入口按钮 / 弹层 / 设置页 / 会话区 chips），注入样式 ----
// ctx 以 ref 供视图组件使用（timer/theme 等服务按需自取；重装/HMR 时更新）
const ctxRef = { current: null };

export function apply(ctx) {
	ctxRef.current = ctx;
	// 同步注入归属完整的样式：插件开关/HMR 重进 apply 时若只靠 idle，
	// 窗口期内其它插件 materialize 会 claim 走无主标签（或标签已被对方删掉）。
	// 首屏成本可接受（textContent 写入），换「开合插件样式不坏」。
	ensureCss();
	initFeatureState(BUILTIN_FEATURES.concat(PLANNED_FEATURES));
	const slots = ctx.get("slots");
	if (slots === undefined) return;

	// 侧栏一级入口（sidebar.panellist）+ 对应主面板（main）：注册成面板入口后，DSH 自带的
	// 入口自定义可以「固定到左侧栏」= 显示在顶部图标区；取消固定 = 收进侧栏「更多」菜单。
	slots.inject("sidebar.panellist", () => slots.register(
		{ name: "sidebar.panellist", id: "dsh-dock", order: 30, label: "功能坞" },
		(props) => react.createElement(DockIcon, { size: (props && props.size) || 18 })));
	slots.inject("main", () => slots.register(
		{ name: "main", key: "dsh-dock", label: "功能坞" },
		() => react.createElement(DockPage, null)));
	slots.inject("shell.overlay", () => slots.register(
		{ name: "shell.overlay", id: "dsh-dock-panel", order: 21, label: "功能坞面板" },
		() => react.createElement(DockModal, null)));
	// 功能全局浮层（任务动画的动效与通知等）：已启用功能的 Overlay 常驻挂载
	slots.inject("shell.overlay", () => slots.register(
		{ name: "shell.overlay", id: "dsh-dock-feature-overlays", order: 22, label: "功能坞全局浮层" },
		() => react.createElement(FeatureOverlays, null)));
	slots.inject("settings.section", () => slots.register(
		{ name: "settings.section", id: "dsh-dock", order: 90, label: "功能坞" },
		(props) => react.createElement(DockPanel, props)));
	// 会话输入卡上方（conversation.input.dock 槽位最后一项，紧挨输入卡上沿）：已启用功能的随身小控件
	slots.inject("conversation.input.dock", () => slots.register(
		{ name: "conversation.input.dock", id: "dsh-dock-chips", order: 1000, label: "功能坞" },
		(zone) => react.createElement(DockChips, Object.assign({}, zone, { ctx: ctxRef.current }))));
	// 输入卡底部工具行原位置（权限模式之后、模型选择器之前）：单个眼睛图标，点击切换上方信息条显示/隐藏
	slots.inject("conversation.input.left", () => slots.register(
		{ name: "conversation.input.left", id: "dsh-dock-chips-toggle", order: 10, label: "用量余额信息条开关" },
		() => react.createElement(DockChipToggle, null)));
	// 已完成回合的下方（回复动作区之前）：已启用功能挂的组件（【语音朗读】的喇叭）
	slots.inject("conversation.chat.turnTail", () => slots.register(
		{ name: "conversation.chat.turnTail", id: "dsh-dock-turn-tail", order: 40, label: "功能坞" },
		(owner) => react.createElement(FeatureTurnTail, owner)));
	// 【DSH功能】的全局接线（右键菜单等）：模块自带延迟注入，功能开关在菜单解析时判断
	installDshTools(ctx);
	installGit(ctx);
}

export const inject = ["timer"];
export { dockBridge };
// 测试探针：目录浏览器单独导出，便于用例直接渲染校验（不参与运行逻辑）
export { GitDirBrowser as DirBrowser };
// 测试探针：Git 面板开关（验证「没勾选就不注册入口」）
export { gitPanelEnabled } from "../features/git/view.jsx";
export { GitPanelView as GitView };
// 测试探针：会话目录读取函数（验证按 sessionId 取值，而非全局当前会话）
export { currentSessionDir as readSessionDir } from "../features/git/rpc.js";
// 测试探针：时间格式化（验证列表里的绝对时间精确到秒）
export { fmtDateTime } from "../features/git/rpc.js";
// 测试探针：提交表格的列定义与列宽计算（验证「列可勾选」）
export { COMMIT_COLUMNS, DEFAULT_VISIBLE_COLUMNS, columnsTemplate, toggleRepoSelection, pairHunkLines, readModalSize, writeModalSize, clampModalSize, readModalPos, writeModalPos, clampModalPos, snapToPanel, dockToPanel, readModalDock, writeModalDock, changedLinesOf, readPickedRepos, writePickedRepos, shortRepoLabel } from "../features/git/view.jsx";
// 测试探针：拖动分隔条（验证上下拖动确实改变高度比例）
export { DragSplitter as GitDragSplitter, clampPercent, splitterStep, dragToPercent } from "../features/git/view.jsx";
