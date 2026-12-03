/**
 * MUR - Mini Userscript Runtime (service worker) v2 主世界架构
 *
 * v1 教训：USER_SCRIPT 隔离世界无法访问页面主世界变量（unsafeWindow.attachments、
 * top.currentMedia 等 OCS 大量依赖），且无 CustomElementRegistry。
 * v2 方案：脚本直接注册到 MAIN 世界（变量/customElements 全真实可用），
 * GM API 通过 window.postMessage ↔ relay(content script) ↔ chrome.runtime 桥接。
 */

const SCRIPT_URL = 'http://127.0.0.1:18923/ocs.ai.user.js';
const SCRIPT_NS = 'ocs-ai';

/* ---------------- GM 垫片（注入 MAIN 世界，先于用户脚本执行） ---------------- */

const SHIM_TEMPLATE = `
(function () {
	if (window.__MUR_LOADED__) return;
	window.__MUR_LOADED__ = true;
	var NS = '__NS__';
	var NAME = '__NAME__';
	var VERSION = '__VERSION__';
	var cache = {};
	var listeners = {};
	var pending = {};
	var reqId = 0;
	var relayUp = false;

	window.addEventListener('message', function (ev) {
		var msg = ev.data;
		if (!msg || msg.__mur !== 1) return;
		if (msg.type === 'relay-hello') { relayUp = true; return; }
		if (msg.from !== 'relay') return;
		if (msg.type === 'change') { applyChange(msg.key, msg.newVal, true); return; }
		if (msg.rid && pending[msg.rid]) {
			var p = pending[msg.rid];
			delete pending[msg.rid];
			p(msg.err ? { err: msg.err } : msg);
		}
	});

	function send(m) {
		return new Promise(function (res) {
			var id = 'r' + (++reqId);
			m.rid = id;
			pending[id] = res;
			try { window.postMessage({ __mur: 1, m: m, rid: id }, '*'); }
			catch (e) { delete pending[id]; res(null); }
			setTimeout(function () { if (pending[id]) { delete pending[id]; res(null); } }, 60000);
		});
	}

	function waitRelay(timeout) {
		var start = Date.now();
		return new Promise(function (resolve) {
			var ping = setInterval(function () {
				if (relayUp) { clearInterval(ping); resolve(true); return; }
				if (Date.now() - start > timeout) { clearInterval(ping); resolve(false); return; }
				try { window.postMessage({ __mur: 1, type: 'relay-ping' }, '*'); } catch (e) {}
			}, 150);
		});
	}

	function applyChange(k, nv, remote) {
		var had = k in cache;
		var ov = had ? cache[k] : undefined;
		if (nv === undefined || nv === null) { delete cache[k]; } else { cache[k] = nv; }
		(listeners[k] || []).forEach(function (f) { try { f(k, ov, nv, remote); } catch (e) {} });
	}

	var g = window;
	g.GM_info = { script: { name: NAME, version: VERSION }, scriptHandler: 'MUR', version: '2.0.0' };
	g.GM_getValue = function (k, d) { return k in cache ? cache[k] : d; };
	g.GM_setValue = function (k, v) {
		var ov = cache[k];
		cache[k] = v;
		send({ t: 'set', k: k, v: v });
		(listeners[k] || []).forEach(function (f) { try { f(k, ov, v, false); } catch (e) {} });
	};
	g.GM_deleteValue = function (k) { delete cache[k]; send({ t: 'del', k: k }); };
	g.GM_listValues = function () { return Object.keys(cache); };
	g.GM_addValueChangeListener = function (k, f) {
		(listeners[k] = listeners[k] || []).push(f);
		send({ t: 'listen', k: k });
		return k + ':' + (listeners[k].length - 1);
	};
	g.GM_removeValueChangeListener = function () {};
	g.GM_xmlhttpRequest = function (d) {
		send({ t: 'xhr', d: { url: d.url, method: d.method, headers: d.headers, data: d.data, timeout: d.timeout } })
			.then(function (r) {
				try {
					if (!r || r.err) { d.onerror && d.onerror(new Error((r && r.err) || '无传输通道')); }
					else { d.onload && d.onload({ status: r.status, responseText: r.responseText, responseHeaders: r.headers || '', finalUrl: d.url }); }
				} catch (e) {}
			});
	};
	g.GM_setClipboard = function (t) { try { navigator.clipboard.writeText(String(t)); } catch (e) {} };
	g.GM_notification = function (o, c) { try { new Notification(typeof o === 'string' ? o : (o && (o.text || o.title)) || ''); c && c(); } catch (e) {} };
	g.GM_getTab = function (cb) { send({ t: 'gettab' }).then(function (r) { cb && cb((r && r.tab) || {}); }); };
	g.GM_saveTab = function (d) { send({ t: 'savetab', d: d }); };
	g.GM_getResourceText = function () { return ''; };
	// 主世界：unsafeWindow 就是真实的页面 window（OCS 依赖 unsafeWindow.attachments 等）
	g.unsafeWindow = window;

	// 错误上报（调试）
	try {
		var origErr = console.error;
		console.error = function () {
			try {
				var parts = [];
				for (var i = 0; i < arguments.length; i++) {
					var a = arguments[i];
					try { parts.push(typeof a === 'string' ? a : String((a && a.message) || a)); } catch (e2) { parts.push(String(a)); }
				}
				send({ t: 'worldlog', level: 'error', text: parts.join(' ').substring(0, 300) });
			} catch (e) {}
			return origErr.apply(console, arguments);
		};
	} catch (e) {}

	// 嵌套 iframe 注入修复：Chrome137 userScripts 对动态创建的深层 iframe 不注入，
	// 对作业类子 iframe reload 一次触发注入
	try {
		var WORK_IFRAME_RE = /ananas\\/modules\\/work|mooc-ans\\/work|mooc-ans\\/api\\/work|mooc2\\/work/;
		var scanIframes = function () {
			setTimeout(function () {
				try {
					var ifs = document.querySelectorAll('iframe');
					for (var i = 0; i < ifs.length; i++) {
						var f = ifs[i];
						var src = f.src || '';
						if (!WORK_IFRAME_RE.test(src)) continue;
						var key = 'mur_fr_' + src.substring(src.length - 60);
						try { if (sessionStorage.getItem(key)) continue; sessionStorage.setItem(key, '1'); } catch (e2) { continue; }
						try { f.contentWindow.location.reload(); console.log('[MUR] 已重载作业iframe触发注入:', src.substring(src.length - 40)); } catch (e3) {}
					}
				} catch (e) {}
				setTimeout(scanIframes, 3000);
			}, 2500);
		};
		scanIframes();
	} catch (e) {}

	// v2.1 单脚本：等中继 → 拉初始值缓存 → 再启动应用（应用包在本文件尾部的 __MUR_APP__ 函数体内）
	// 根治 v2.0 双注册的执行顺序问题（mur-app 可能先于本垫片执行 → easy-us 拿到 MemoryStore、配置全默认）
	waitRelay(4000).then(function (ok) {
		if (!ok) console.warn('[MUR] 中继未就绪，GM 存储暂不可用');
		return send({ t: 'ready' });
	}).then(function (r) {
		if (r && r.values) {
			for (var k in r.values) {
				if (!(k in cache)) cache[k] = r.values[k];
			}
		}
		window.dispatchEvent(new CustomEvent('__mur-ready'));
		try {
			if (typeof __MUR_APP__ === 'function') __MUR_APP__();
			else console.error('[MUR] __MUR_APP__ 未定义');
		} catch (e) {
			console.error('[MUR] 用户脚本执行错误:', e && e.message);
			try { send({ t: 'worldlog', level: 'error', text: 'app启动失败: ' + ((e && e.stack) || e).substring(0, 300) }); } catch (e4) {}
		}
	});
})();
`;

/* ---------------- 头部解析 ---------------- */

function parseUserscriptHeader(code) {
	const m = code.match(/\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/);
	const meta = { matches: [], name: 'userscript', version: '0.0.0', runAt: 'document_start' };
	if (!m) return meta;
	for (const line of m[1].split('\n')) {
		const km = line.match(/@(\S+)\s+(.+)/);
		if (!km) continue;
		const [, key, val] = km;
		if (key === 'match') meta.matches.push(val.trim());
		if (key === 'name') meta.name = val.trim();
		if (key === 'version') meta.version = val.trim();
		if (key === 'run-at') {
			meta.runAt = val.trim() === 'document-end' ? 'document_end' : val.trim() === 'document-idle' ? 'document_idle' : 'document_start';
		}
	}
	return meta;
}

/* ---------------- 消息处理（经 relay content script 转发） ---------------- */

async function handleOp(m, respond, sender) {
	try {
		if (m.t === 'ready') {
			respond({ values: await getNamespaced(SCRIPT_NS) });
		} else if (m.t === 'set') {
			await chrome.storage.local.set({ [SCRIPT_NS + '::' + m.k]: m.v });
			broadcastChange(SCRIPT_NS, m.k, m.v);
			respond({ ok: true });
		} else if (m.t === 'del') {
			await chrome.storage.local.remove(SCRIPT_NS + '::' + m.k);
			broadcastChange(SCRIPT_NS, m.k, undefined);
			respond({ ok: true });
		} else if (m.t === 'sync') {
			respond({ values: await getNamespaced(SCRIPT_NS) });
		} else if (m.t === 'listen') {
			respond({ ok: true });
		} else if (m.t === 'xhr') {
			const d = m.d || {};
			const ctrl = new AbortController();
			const timer = setTimeout(() => ctrl.abort(), Math.min(d.timeout || 90000, 120000));
			try {
				const resp = await fetch(d.url, {
					method: d.method || 'GET',
					headers: d.headers || {},
					body: d.data || undefined,
					signal: ctrl.signal
				});
				const text = await resp.text();
				respond({ status: resp.status, responseText: text, headers: [...resp.headers.entries()].map(([k, v]) => k + ': ' + v).join('\r\n') });
			} catch (e) {
				respond({ err: e.message });
			} finally { clearTimeout(timer); }
		} else if (m.t === 'gettab') {
			respond({ tab: {} });
		} else if (m.t === 'savetab') {
			respond({ ok: true });
		} else if (m.t === 'pagelog' || m.t === 'worldlog') {
			respond({ ok: true });
			try {
				const url = (sender && sender.url) || '';
				fetch('http://127.0.0.1:18923/__mur/log', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ url, level: m.level || 'error', text: m.text || '' })
				}).catch(() => {});
			} catch (e) {}
		} else {
			respond({ err: 'unknown op ' + m.t });
		}
	} catch (e) {
		try { respond({ err: e.message }); } catch (_) {}
	}
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
	if (!msg || !msg.__mur) return false;
	handleOp(msg.m || {}, sendResponse, sender);
	return true;
});

async function getNamespaced(ns) {
	const all = await chrome.storage.local.get(null);
	const out = {};
	for (const k of Object.keys(all)) {
		if (k.startsWith(ns + '::')) out[k.slice(ns.length + 2)] = all[k];
	}
	return out;
}

function broadcastChange(ns, key, newVal) {
	chrome.tabs.query({}, (tabs) => {
		for (const tab of tabs) {
			chrome.tabs.sendMessage(tab.id, { __mur: 1, ns, type: 'change', key, newVal, remote: true }, () => void chrome.runtime.lastError);
		}
	});
}

chrome.storage.onChanged.addListener((changes, area) => {
	if (area !== 'local') return;
	for (const key of Object.keys(changes)) {
		const idx = key.indexOf('::');
		if (idx < 0) continue;
		broadcastChange(key.slice(0, idx), key.slice(idx + 2), changes[key].newValue);
	}
});

/* ---------------- 启动：配置 world + 拉脚本 + 主世界双注册 ---------------- */

async function install() {
	try {
		await chrome.userScripts.configureWorld({ messaging: true });
	} catch (e) {
		console.warn('[MUR] configureWorld 失败（需开启"允许运行用户脚本"）:', e.message);
		return;
	}

	let code = null;
	try {
		const resp = await fetch(SCRIPT_URL);
		if (resp.ok) {
			code = await resp.text();
			await chrome.storage.local.set({ mur_last_code: code, mur_last_fetch: Date.now() });
			console.log('[MUR] 已拉取脚本', code.length, 'chars');
		}
	} catch (e) {
		console.warn('[MUR] 拉取失败（用缓存）:', e.message);
	}
	if (!code) code = (await chrome.storage.local.get('mur_last_code')).mur_last_code;
	if (!code) { console.error('[MUR] 无脚本可用'); return; }

	const meta = parseUserscriptHeader(code);
	if (!meta.matches.length) meta.matches = ['<all_urls>'];

	const shim = SHIM_TEMPLATE
		.replace(/__NS__/g, SCRIPT_NS)
		.replace(/__NAME__/g, meta.name.replace(/'/g, "\\'"))
		.replace(/__VERSION__/g, meta.version.replace(/'/g, "\\'"));

	// v2.1 单脚本：垫片 + 应用包一体（应用包包裹在 __MUR_APP__ 函数体内，由垫片在配置缓存就绪后调用）
	const codeWithSuffix = code + '\n;globalThis.OCS = (typeof OCS !== "undefined" ? OCS : undefined);globalThis.__ocsBundleLoaded = true;';
	const full = shim + '\n;function __MUR_APP__() {\n' + codeWithSuffix + '\n}';

	try {
		const existing = await chrome.userScripts.getScripts();
		await chrome.userScripts.unregister({ ids: existing.map((s) => s.id) });
		await chrome.userScripts.register([
			{ id: 'mur-app', matches: meta.matches, js: [{ code: full }], world: 'MAIN', runAt: 'document_start', allFrames: true }
		]);
		console.log('[MUR] v2.1 单脚本注册完成:', meta.name, meta.version, '长度:', full.length);
	} catch (e) {
		console.error('[MUR] 注册失败:', e.message);
	}
}

chrome.runtime.onInstalled.addListener(() => install());
chrome.runtime.onStartup.addListener(() => install());
install();

/* ---------------- 课堂页防冻结心跳（2026-11-16） ----------------
 * Chrome 会把后台窗口的定时器冻结/强节流（Memory Saver + Intensive Throttling），
 * 11-16 实测：课堂标签页后台挂约 10 分钟后脚本 600ms 轮询完全停摆，
 * 老师推题整窗错过（P26）。
 * 本 SW 不受页面节流限制。心跳流程：
 *   1) 课堂页的用户脚本启动时（及每 5s）发 {t:'lesson-hb'} 注册消息，
 *      SW 记下 tabId 并写入 storage.local（扩展重载也不丢，陈旧条目心跳循环自清）
 *   2) SW 每 3s 对已注册标签执行 chrome.scripting.executeScript（MAIN 世界），
 *      调用用户脚本暴露的 window.__ocs_ykt_lesson_tick（检测→AI→回填→提交主循环）。
 *      3s 高频唤醒维持页面事实前台（WebSocket 不断线），老师推题即时送达
 *   3) 注入本身会唤醒冻结的渲染进程；标签页被整页丢弃（discarded）时直接重载回课堂
 */
const LESSON_TABS_KEY = 'mur_lesson_tabs';
const lessonTabs = new Map();

async function loadLessonTabs() {
	try {
		// storage.local：扩展重载/更新后注册表不丢（session 版会被扩展重载清空，
		// 2026-12-03 实测扩展重载后课堂页收不进注册）。陈旧条目由心跳循环自清。
		const st = await chrome.storage.local.get(LESSON_TABS_KEY);
		for (const [id, ts] of Object.entries((st && st[LESSON_TABS_KEY]) || {})) {
			lessonTabs.set(Number(id), ts);
		}
	} catch (e) {}
}
loadLessonTabs();

async function saveLessonTabs() {
	try {
		await chrome.storage.local.set({ [LESSON_TABS_KEY]: Object.fromEntries(lessonTabs) });
	} catch (e) {}
}

chrome.tabs.onRemoved.addListener((tabId) => {
	if (lessonTabs.delete(tabId)) saveLessonTabs();
});

chrome.runtime.onMessage.addListener((msg, sender) => {
	if (msg && msg.__mur === 1 && msg.m && msg.m.t === 'lesson-hb') {
		try {
			if (sender && sender.tab && typeof sender.tab.id === 'number') {
				lessonTabs.set(sender.tab.id, Date.now());
				saveLessonTabs();
			}
		} catch (e) {}
	}
});

/**
 * 看门狗主循环（2026-12-03 重写）：
 * 对每个已注册课堂标签：
 *   a) chrome.tabs.get 失败 = 标签已关 → 清注册
 *   b) discarded = 被浏览器丢弃 → 直接重载回课堂
 *   c) lesson-hb 断流 >20s（正常每 5s 一次）= 页面被整体冻结，
 *      3s 注入救不回来 → tabs.reload 解冻 + 重新同步老师当前画面
 *   d) 其余情况（页面活着）→ 注入调用 tick 主循环
 *
 * 运行载体（双保险，MV3 SW 30s 空闲会被杀，setInterval 不算活动）：
 *   - setInterval 3s：页面清醒时 hb 消息本身会不断续命 SW → 本循环常驻、3s 精度
 *   - chrome.alarms 每 0.5min：SW 被杀后由浏览器强制唤醒再跑看门狗（保底）
 *     （manifest 已加 alarms 权限）
 *
 * 可观测性：每轮往 storage.local 写 mur_wd_beat（计数+时间+注册表大小）。
 * 下节课若再漏题，读它就能定位是 SW 没醒、注册表空、还是 reload 分支没走到。
 */
async function runWatchdog() {
	try {
		await loadLessonTabs(); // 每轮先确保注册表加载完成（修复 alarm 唤醒竞态：
		// SW 冷启动时异步加载未完成、lessonTabs 为空 → 旧代码直接 return 空转）
		if (!lessonTabs.size) {
			try {
				await chrome.storage.local.set({ mur_wd_beat: { n: (await chrome.storage.local.get('mur_wd_beat'))['mur_wd_beat']?.n || 0, empty: true, ts: Date.now() } });
			} catch (e) {}
			return;
		}
		const beat = ((await chrome.storage.local.get('mur_wd_beat'))['mur_wd_beat'] || {});
		const n = (beat.n || 0) + 1;
		try {
			await chrome.storage.local.set({ mur_wd_beat: { n: n, ts: Date.now(), tabs: lessonTabs.size } });
		} catch (e) {}
		const now = Date.now();
		const lastReloadAt = (await chrome.storage.local.get('mur_last_reload'))['mur_last_reload'] || 0;
		for (const tabId of Array.from(lessonTabs.keys())) {
			// 标签真被关闭 → 清注册；冻结期注入偶发失败 → 保留重试
			// （一次注入失败就放弃会永久失去唤醒，回到后台冻结漏题——2026-11-19 P30 教训）
			let tabClosed = false;
			try {
				await chrome.tabs.get(tabId);
			} catch (e) {
				tabClosed = true;
			}
			if (tabClosed) {
				lessonTabs.delete(tabId);
				saveLessonTabs();
				continue;
			}
			try {
				const tab = await chrome.tabs.get(tabId);
				if (tab.discarded) {
					chrome.tabs.reload(tabId);
					continue;
				}
				// 冻结看门狗（2026-12-03）：正常页面每 5s 发一次 lesson-hb；
				// Chrome 把后台页整体冻结时连注入都无法唤醒（hb 断流），
				// 注入重试救不回来 → 直接重载：重载=解冻+重新同步老师当前画面。
				// 20s 阈值：健康页（5s 心跳）永不触发；冻结页 20-25s 内解冻回同步，
				// 赶得上 30s 作答窗口。20s 重载节流防止刷屏。
				const lastHb = lessonTabs.get(tabId) || 0;
				if (now - lastHb > 20000 && now - lastReloadAt > 20000) {
					try {
						await chrome.storage.local.set({ mur_last_reload: now });
					} catch (e) {}
					chrome.tabs.reload(tabId);
					continue;
				}
				await chrome.scripting.executeScript({
					target: { tabId: tabId, allFrames: true },
					world: 'MAIN',
					func: () => {
						try {
							if (typeof window.__ocs_ykt_lesson_tick === 'function') window.__ocs_ykt_lesson_tick();
						} catch (e) {}
					}
				});
			} catch (e) {}
		}
	} catch (e) {}
}

// 快路径：SW 存活期间 3s 一轮（页面清醒时 hb 消息持续为 SW 续命）
setInterval(runWatchdog, 3000);

// 保底路径：MV3 SW 30s 空闲被杀后，alarms 由浏览器强制唤醒 SW 再跑看门狗。
// periodInMinutes 最小 0.5（30s）——冻结页最坏 ~40s 内被 reload 解冻回同步。
chrome.alarms.create('lesson-watchdog', { periodInMinutes: 0.5, delayInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
	if (alarm && alarm.name === 'lesson-watchdog') runWatchdog();
});
