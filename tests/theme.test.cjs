const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const babel = require('@babel/core');

const source = babel.transformSync(fs.readFileSync(require.resolve('../src/theme.js'), 'utf8'), {babelrc: false, configFile: false, plugins: ['@babel/plugin-transform-modules-commonjs']}).code;
const module_ = {exports: {}};
vm.runInNewContext(source, {module: module_, exports: module_.exports, require: () => ({useColorScheme: () => 'light'})});
const {themes, contrastRatio, type} = module_.exports;

test('contrast helper matches WCAG reference values', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#FFFFFF') * 10) / 10, 21);
  assert.equal(contrastRatio('#777777', '#777777'), 1);
  assert.ok(Math.abs(contrastRatio('#767676', '#FFFFFF') - 4.54) < 0.01);
});

for (const [name, t] of Object.entries(themes)) {
  test(`${name} theme text meets WCAG AA (4.5:1)`, () => {
    const pairs = [
      ['text', t.text, t.background], ['text on surface', t.text, t.surface],
      ['muted', t.muted, t.background], ['muted on surface', t.muted, t.surface],
      ['section', t.sectionText, t.background], ['link', t.link, t.background],
      ['primary button', t.primaryText, t.primary],
    ];
    for (const kind of Object.keys(t.status)) pairs.push([`status ${kind}`, t.status[kind].fg, t.status[kind].bg]);
    for (const [label, fg, bg] of pairs) assert.ok(contrastRatio(fg, bg) >= 4.5, `${name} ${label}: ${contrastRatio(fg, bg).toFixed(2)}`);
  });
  test(`${name} theme icons and outlines meet 3:1 non-text contrast`, () => {
    for (const [k, c] of Object.entries(t.icon)) assert.ok(contrastRatio(t.onIcon, c) >= 3, `${name} icon ${k}`);
    assert.ok(contrastRatio(t.borderStrong, t.background) >= 3, `${name} borderStrong`);
  });
}

test('type scale keeps body >= 13 and captions >= 12', () => {
  for (const [k, v] of Object.entries(type)) assert.ok(v.fontSize >= (k === 'caption' ? 12 : 13), k);
});
