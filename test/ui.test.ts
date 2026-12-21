// The dashboard page's own helpers, run against just enough of a document.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const PAGE = fs.readFileSync(path.join(import.meta.dirname, '..', 'ui', 'index.html'), 'utf8');

class FakeNode {
  kids: unknown[] = [];
  text: string;
  constructor(text = '') { this.text = text; }
  append(...kids: unknown[]) { this.kids.push(...kids); }
  replaceChildren(...kids: unknown[]) { this.kids = kids; }
  setAttribute() {}
  addEventListener() {}
  /** As a browser shows it: anything that isn't a node is turned into text. */
  get shown(): string { return this.text + this.kids.map((k) => (k instanceof FakeNode ? k.shown : String(k))).join('|'); }
}

test('the share panel shows the line to copy for every address', () => {
  const from = PAGE.indexOf('const h = ') >= 0 ? PAGE.indexOf('const h = ') : PAGE.indexOf('function h(');
  const helpers = PAGE.slice(from, PAGE.indexOf('\n', PAGE.indexOf('const replaceKids')));
  const start = PAGE.indexOf("replaceKids($('shareinfo')");
  const panel = PAGE.slice(start, PAGE.indexOf("replaceKids($('events')", start));
  const info = new FakeNode();
  const document = { createElement: () => new FakeNode(), createTextNode: (s: string) => new FakeNode(s) };
  const s = { share: { on: true, port: 8765, addresses: [{ address: '192.168.1.5', ifname: 'Wi-Fi' }, { address: '192.168.2.5', ifname: 'Ethernet' }] } };
  new Function('document', 'Node', '$', 's', `${helpers}\n${panel}`)(document, FakeNode, () => info, s);
  assert.doesNotMatch(info.shown, /object/);
  assert.match(info.shown, /click to copy.*Wi-Fi\|curl -fsSL http:\/\/192\.168\.1\.5:8765\/sync \| bash\|Ethernet\|curl -fsSL http:\/\/192\.168\.2\.5:8765\/sync \| bash/);
});
