/**
 * pi 浏览器接管扩展（由 bridge 通过 `pi -e bridge/pi-browser-extension.ts` 加载）
 *
 * 把以下工具注册给 pi：标签页管理、读取页面、点击、填表、滚动、截图。
 * 工具调用经本机 bridge (HTTP /browser/action) 转发到 Chromium 里的扩展侧边栏，
 * 由侧边栏用 chrome.tabs / chrome.scripting / captureVisibleTab 在真实浏览器里执行。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const BRIDGE_URL = (process.env.PI_BRIDGE_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");

async function browserAction(
	action: string,
	params: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<any> {
	let res: Response;
	try {
		res = await fetch(`${BRIDGE_URL}/browser/action`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ action, params }),
			signal,
		});
	} catch (err: any) {
		if (signal?.aborted) throw new Error("已取消浏览器操作");
		throw new Error(`无法连接本地 bridge (${BRIDGE_URL}): ${err?.message || err}`);
	}
	const data: any = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
	if (!res.ok || !data?.ok) {
		throw new Error(data?.error || `浏览器操作失败 (${action})`);
	}
	return data.result;
}

function fmt(value: unknown, max = 12000): string {
	const s = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	return s.length > max ? `${s.slice(0, max)}\n…（已截断，共 ${s.length} 字符）` : s;
}

export default function piBrowserExtension(pi: ExtensionAPI) {
	pi.registerTool({
		name: "browser_list_tabs",
		label: "Browser List Tabs",
		description: "列出浏览器中打开的所有标签页（id、标题、URL、是否当前页）。",
		promptSnippet: "List open browser tabs (id, title, url, active)",
		parameters: Type.Object({}),
		async execute(_id, _params, signal) {
			const tabs = await browserAction("list_tabs", {}, signal);
			return {
				content: [{ type: "text", text: fmt(tabs) }],
				details: { count: Array.isArray(tabs) ? tabs.length : 0 },
			};
		},
	});

	pi.registerTool({
		name: "browser_open_tab",
		label: "Browser Open Tab",
		description: "在浏览器里打开一个新标签页并等待加载完成。",
		promptSnippet: "Open a new browser tab and wait for load",
		parameters: Type.Object({
			url: Type.String({ description: "要打开的 http/https 地址" }),
			active: Type.Optional(Type.Boolean({ description: "是否切到该标签页，默认 true" })),
		}),
		async execute(_id, params, signal) {
			const tab = await browserAction("open_tab", { url: params.url, active: params.active }, signal);
			return { content: [{ type: "text", text: fmt(tab) }], details: tab };
		},
	});

	pi.registerTool({
		name: "browser_activate_tab",
		label: "Browser Activate Tab",
		description: "把指定 tabId 的标签页切换为活动标签页（并聚焦其窗口）。",
		promptSnippet: "Activate a browser tab by id",
		parameters: Type.Object({
			tabId: Type.Number({ description: "标签页 id（来自 browser_list_tabs）" }),
		}),
		async execute(_id, params, signal) {
			const tab = await browserAction("activate_tab", { tabId: params.tabId }, signal);
			return { content: [{ type: "text", text: fmt(tab) }], details: tab };
		},
	});

	pi.registerTool({
		name: "browser_close_tab",
		label: "Browser Close Tab",
		description: "关闭指定 tabId 的标签页。",
		promptSnippet: "Close a browser tab by id",
		parameters: Type.Object({
			tabId: Type.Number({ description: "标签页 id" }),
		}),
		async execute(_id, params, signal) {
			const result = await browserAction("close_tab", { tabId: params.tabId }, signal);
			return { content: [{ type: "text", text: fmt(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "browser_navigate",
		label: "Browser Navigate",
		description: "让指定标签页（默认当前活动标签页）跳转到新 URL，并等待加载完成。",
		promptSnippet: "Navigate a browser tab to a URL",
		parameters: Type.Object({
			url: Type.String({ description: "http/https 地址" }),
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
		}),
		async execute(_id, params, signal) {
			const tab = await browserAction("navigate", { url: params.url, tabId: params.tabId }, signal);
			return { content: [{ type: "text", text: fmt(tab) }], details: tab };
		},
	});

	pi.registerTool({
		name: "browser_read_page",
		label: "Browser Read Page",
		description:
			"读取指定标签页（默认当前活动标签页）的标题、URL、正文文本、选中文本、链接列表和滚动位置。",
		promptSnippet: "Read the current browser page: title, url, text, links, scroll",
		parameters: Type.Object({
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
			maxChars: Type.Optional(Type.Number({ description: "正文最多返回多少字符，默认 8000，最大 30000" })),
			includeLinks: Type.Optional(Type.Boolean({ description: "是否返回链接列表，默认 true" })),
		}),
		async execute(_id, params, signal) {
			const page = await browserAction(
				"read_page",
				{ tabId: params.tabId, maxChars: params.maxChars, includeLinks: params.includeLinks },
				signal,
			);
			return { content: [{ type: "text", text: fmt(page, 16000) }], details: { url: page?.url, title: page?.title } };
		},
	});

	pi.registerTool({
		name: "browser_click",
		label: "Browser Click",
		description:
			"在指定标签页（默认当前活动标签页）里点击元素。可用 CSS selector、可见文本 text（精确匹配优先，其次包含）或 linkIndex（browser_read_page 返回的链接序号）。",
		promptSnippet: "Click an element in the browser page by selector, text, or link index",
		parameters: Type.Object({
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
			selector: Type.Optional(Type.String({ description: "CSS 选择器" })),
			text: Type.Optional(Type.String({ description: "元素的可见文本，如按钮文字或链接文字" })),
			linkIndex: Type.Optional(Type.Number({ description: "链接序号（来自 browser_read_page 的 links）" })),
		}),
		async execute(_id, params, signal) {
			const result = await browserAction(
				"click",
				{ tabId: params.tabId, selector: params.selector, text: params.text, linkIndex: params.linkIndex },
				signal,
			);
			return { content: [{ type: "text", text: fmt(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "browser_fill",
		label: "Browser Fill",
		description:
			"在指定标签页（默认当前活动标签页）的输入框中填入文字（兼容 React/Vue 受控输入）。可用 CSS selector、placeholder 或 label/name 匹配；submit=true 时填完提交表单。",
		promptSnippet: "Fill an input/textarea/contenteditable in the browser page",
		parameters: Type.Object({
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
			selector: Type.Optional(Type.String({ description: "CSS 选择器" })),
			placeholder: Type.Optional(Type.String({ description: "输入框 placeholder 文本" })),
			label: Type.Optional(Type.String({ description: "输入框 label 文本或 name" })),
			value: Type.String({ description: "要填入的文字" }),
			submit: Type.Optional(Type.Boolean({ description: "是否填完后提交（默认 false）" })),
		}),
		async execute(_id, params, signal) {
			const result = await browserAction(
				"fill",
				{
					tabId: params.tabId,
					selector: params.selector,
					placeholder: params.placeholder,
					label: params.label,
					value: params.value,
					submit: params.submit,
				},
				signal,
			);
			return { content: [{ type: "text", text: fmt(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "browser_scroll",
		label: "Browser Scroll",
		description: "滚动指定标签页（默认当前活动标签页），direction 可选 down/up/top/bottom，amount 为像素。",
		promptSnippet: "Scroll the browser page",
		parameters: Type.Object({
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
			direction: Type.Union([Type.Literal("down"), Type.Literal("up"), Type.Literal("top"), Type.Literal("bottom")]),
			amount: Type.Optional(Type.Number({ description: "滚动像素，默认约 0.8 屏" })),
		}),
		async execute(_id, params, signal) {
			const result = await browserAction(
				"scroll",
				{ tabId: params.tabId, direction: params.direction, amount: params.amount },
				signal,
			);
			return { content: [{ type: "text", text: fmt(result) }], details: result };
		},
	});

	pi.registerTool({
		name: "browser_screenshot",
		label: "Browser Screenshot",
		description:
			"截取指定标签页（默认当前活动标签页）当前可见区域的截图并返回图像；如目标标签页不是活动页会先切过去。",
		promptSnippet: "Take a screenshot of the visible browser page",
		parameters: Type.Object({
			tabId: Type.Optional(Type.Number({ description: "标签页 id，默认当前活动标签页" })),
		}),
		async execute(_id, params, signal) {
			const shot = await browserAction("screenshot", { tabId: params.tabId }, signal);
			const content: any[] = [
				{
					type: "text",
					text: `已截取页面：${shot?.title || ""}\n${shot?.url || ""}`,
				},
			];
			if (shot?.data) {
				content.push({
					type: "image",
					data: shot.data,
					mimeType: shot.mimeType || "image/png",
				});
			}
			return {
				content,
				details: { tabId: shot?.tabId, title: shot?.title, url: shot?.url },
			};
		},
	});
}
