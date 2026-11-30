import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdown } from '../web/markdown.ts';

test('basic Markdown formats emphasis and semantic lists without rendering user HTML', () => {
  assert.equal(renderMarkdown('**待确认**'), '<p><strong>待确认</strong></p>');
  assert.equal(renderMarkdown('- 退款\n- 开票'), '<ul><li>退款</li><li>开票</li></ul>');
  assert.equal(renderMarkdown('1. 核对\n2. 确认'), '<ol><li>核对</li><li>确认</li></ol>');
  const html = renderMarkdown('**<img src=x onerror=alert(1)>**\n<script>alert(2)</script>\n[点击](javascript:alert(3))');
  assert.doesNotMatch(html, /<(?:script|img|a)|href=|onclick=/i);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<strong>&lt;img/);
  assert.match(html, /javascript:alert/);
});
