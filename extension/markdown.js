/* 极简、安全的 Markdown 渲染器（无第三方依赖） */
(function (global) {
  'use strict';

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function escapeAttr(s) {
    return escapeHtml(s).replace(/\n/g, '&#10;');
  }

  function renderInline(escaped) {
    // escaped 中的反引号/星号等都没有被转义，安全；尖括号已被转义
    const parts = escaped.split(/(`+[^`]*?`+)/g);
    let out = '';
    for (const part of parts) {
      if (/^`+[^`]*`+$/.test(part)) {
        const m = part.match(/^(`+)([\s\S]*?)\1$/);
        out += `<code>${m ? m[2] : part}</code>`;
        continue;
      }
      let s = part;
      // 图片 / 链接（仅允许 http/https）
      s = s.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">[图片: $1]</a>');
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      // 裸链接
      s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
      // 强调
      s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
      s = s.replace(/(^|[\s(（])\*([^*\n]+)\*/g, '$1<em>$2</em>');
      s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
      out += s;
    }
    return out;
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function renderMarkdown(text) {
    if (!text) return '';
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    let html = '';
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      // 围栏代码块
      const fence = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)\s*$/);
      if (fence) {
        const marker = fence[1][0];
        const lang = fence[2] || '';
        const code = [];
        i++;
        while (i < lines.length && !new RegExp('^\\s*' + marker + '{3,}\\s*$').test(lines[i])) {
          code.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // 跳过结束围栏
        html += '<div class="codeblock"><div class="codebar">' +
          `<span>${escapeHtml(lang || 'code')}</span>` +
          '<button class="copy-code" type="button">复制</button></div>' +
          `<pre><code>${escapeHtml(code.join('\n'))}</code></pre></div>`;
        continue;
      }

      if (/^\s*$/.test(line)) { i++; continue; }

      // 标题
      const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
      if (h) {
        const lvl = Math.min(h[1].length + 2, 6);
        html += `<h${lvl}>${renderInline(escapeHtml(h[2]))}</h${lvl}>`;
        i++;
        continue;
      }

      // 分隔线
      if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { html += '<hr>'; i++; continue; }

      // 引用
      if (/^\s*>/.test(line)) {
        const q = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          q.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        html += `<blockquote>${renderMarkdown(q.join('\n'))}</blockquote>`;
        continue;
      }

      // 表格
      if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
        const header = splitTableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        html += '<table><thead><tr>' + header.map((c) => `<th>${renderInline(escapeHtml(c))}</th>`).join('') + '</tr></thead><tbody>';
        for (const r of rows) {
          html += '<tr>' + r.map((c) => `<td>${renderInline(escapeHtml(c))}</td>`).join('') + '</tr>';
        }
        html += '</tbody></table>';
        continue;
      }

      // 列表
      if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const items = [];
        while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
          let item = lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, '');
          i++;
          // 续行
          while (
            i < lines.length &&
            lines[i].trim() &&
            !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i]) &&
            !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i])
          ) {
            item += '\n' + lines[i].trim();
            i++;
          }
          items.push(`<li>${renderInline(escapeHtml(item)).replace(/\n/g, '<br>')}</li>`);
        }
        html += ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`;
        continue;
      }

      // 段落
      const para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*(```|~~~|#{1,6}\s|>|([-*+]|\d+[.)])\s+)/.test(lines[i])
      ) {
        para.push(lines[i]);
        i++;
      }
      if (!para.length) { para.push(lines[i]); i++; }
      html += `<p>${renderInline(escapeHtml(para.join('\n'))).replace(/\n/g, '<br>')}</p>`;
    }

    return html;
  }

  global.piMarkdown = { renderMarkdown, escapeHtml, escapeAttr };
})(typeof window !== 'undefined' ? window : globalThis);
