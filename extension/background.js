// pi 浏览器助手 - service worker
// 负责：点击图标打开侧边栏、右键菜单注入待处理提问。

chrome.sidePanel
  ?.setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {});

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ask-selection',
      title: '用 pi 询问选中内容',
      contexts: ['selection'],
    });
    chrome.contextMenus.create({
      id: 'ask-page',
      title: '用 pi 总结此页面',
      contexts: ['page'],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    ?.setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
  createMenus();
});

chrome.runtime.onStartup?.addListener(() => {
  createMenus();
});

async function readPage(tabId, wantText) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (withText) => ({
        title: document.title || '',
        url: location.href || '',
        selection: String(window.getSelection ? window.getSelection() : '').slice(0, 30000),
        text: withText ? String(document.body?.innerText || '').slice(0, 30000) : '',
      }),
      args: [!!wantText],
    });
    return res?.result || {};
  } catch (err) {
    return { error: String(err?.message || err) };
  }
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;
  const pending = {
    id: Date.now(),
    kind: info.menuItemId,
    selectionText: info.selectionText || '',
    title: tab.title || '',
    url: tab.url || '',
    ts: Date.now(),
  };
  if (info.menuItemId === 'ask-selection') {
    pending.text = pending.selectionText;
  } else {
    const page = await readPage(tab.id, true);
    pending.text = page.text || '';
    pending.title = page.title || pending.title;
    pending.url = page.url || pending.url;
    if (page.error) pending.error = page.error;
  }
  try {
    await chrome.storage.session.set({ pendingPrompt: pending });
  } catch (e) {
    console.warn('storage.session 不可用:', e);
  }
  try {
    await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (e) {
    console.warn('打开侧边栏失败:', e);
  }
  // 如果侧边栏已经开着，直接通知它
  chrome.runtime.sendMessage({ type: 'pending-prompt', pending }).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'capture-page') {
    chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then(async ([tab]) => {
        if (!tab?.id) throw new Error('没有活动标签页');
        const page = await readPage(tab.id, msg.includeText !== false);
        sendResponse({
          ok: !page.error,
          page: {
            title: page.title || tab.title || '',
            url: page.url || tab.url || '',
            selection: page.selection || '',
            text: page.text || '',
            error: page.error,
          },
        });
      })
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});
