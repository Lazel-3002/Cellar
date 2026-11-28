// Builds src/shared/settings-index.ts — one entry per <Card>/<Field> in SettingsPage.tsx — so the
// search box can find an individual setting, not just a section. Run `node scripts/gen-settings-index.mjs`;
// `--check` exits 1 when the committed file is stale (tests/unit/settings-search.test.ts does the same).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(root, 'src/renderer/src/pages/SettingsPage.tsx');
const OUT = resolve(root, 'src/shared/settings-index.ts');

/** Which section each top-level component renders into. A component missing here fails the run, so new ones can't be forgotten. */
const COMPONENT_SECTION = {
  General: 'general',
  SmoothStreamingControls: 'general',
  ExpertCard: 'general',
  ComputerUseCard: 'general',
  DecisionFields: 'general',
  DesktopCard: 'general',
  Voice: 'voice',
  VoiceAnywhereCard: 'voice',
  VoiceHistoryCard: 'voice',
  SpokenReplies: 'voice',
  Appearance: 'appearance',
  Cowork: 'cowork',
  Code: 'code',
  Models: 'models',
  KvCacheCard: 'models',
  Engines: 'engines',
  ConnectionRow: 'connections',
  Connections: 'connections',
  ApiServerCard: 'connections',
  Hardware: 'hardware',
  DataSection: 'data',
  UpdateStatus: 'about',
  About: 'about',
};
/** Components that wrap Field / Card under another name, with the prop that carries the label. */
const FIELD_LIKE = new Set(['Field', 'KeysField']);

const text = readFileSync(SRC, 'utf8');
const sf = ts.createSourceFile(SRC, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const clean = (s) => s.replace(/\s+/g, ' ').trim();

/** Every human-readable string in an expression/JSX tree (branches of ?: and &&, never their conditions). */
function strings(node) {
  if (!node) return [];
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap((sp) => [sp.literal.text])];
  if (ts.isJsxText(node)) return [node.text];
  if (ts.isJsxExpression(node)) return strings(node.expression);
  if (ts.isParenthesizedExpression(node)) return strings(node.expression);
  if (ts.isConditionalExpression(node)) return [...strings(node.whenTrue), ...strings(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    const k = node.operatorToken.kind;
    if (k === ts.SyntaxKind.AmpersandAmpersandToken) return strings(node.right);
    if (k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.QuestionQuestionToken) return [...strings(node.left), ...strings(node.right)];
    return [];
  }
  if (ts.isJsxElement(node)) return node.children.flatMap(strings);
  if (ts.isJsxFragment(node)) return node.children.flatMap(strings);
  return [];
}

const attr = (el, name) => {
  const a = el.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.text === name);
  if (!a || !a.initializer) return '';
  return clean(strings(a.initializer).join(' '));
};

const entries = [];
const seen = new Set();

function visit(node, ctx) {
  let next = ctx;
  if (ts.isFunctionDeclaration(node) && node.name && !ctx.component) {
    const name = node.name.text;
    if (/^[A-Z]/.test(name) && name !== 'SettingsPage' && name !== 'Card' && !FIELD_LIKE.has(name)) {
      if (!(name in COMPONENT_SECTION)) {
        if (containsFieldOrCard(node)) throw new Error(`Add "${name}" to COMPONENT_SECTION in scripts/gen-settings-index.mjs`);
      } else next = { ...ctx, component: name, section: COMPONENT_SECTION[name] };
    }
  }
  const el = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
  if (el && ctx.section) {
    const tag = el.tagName.getText(sf);
    if (tag === 'Card') {
      const title = attr(el, 'title');
      const description = attr(el, 'description');
      next = { ...next, card: title || next.card };
      if (title) push({ section: ctx.section, card: undefined, label: title, description, kind: 'card' });
    } else if (FIELD_LIKE.has(tag)) {
      const label = attr(el, 'label');
      if (label) push({ section: ctx.section, card: ctx.card, label, description: attr(el, 'description'), kind: 'setting' });
    }
  }
  ts.forEachChild(node, (c) => visit(c, next));
}

function containsFieldOrCard(fn) {
  let found = false;
  const walk = (n) => {
    if (found) return;
    if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && ['Card', 'Field', 'KeysField'].includes(n.tagName.getText(sf))) found = true;
    else ts.forEachChild(n, walk);
  };
  walk(fn);
  return found;
}

function push(e) {
  const key = `${e.section}|${e.card ?? ''}|${e.label}|${e.kind}`;
  if (seen.has(key)) return;
  seen.add(key);
  entries.push(e.description ? e : { ...e, description: undefined });
}

visit(sf, {});

// Stable section order = the order of the SECTIONS array in the page.
const order = [...text.matchAll(/\{ id: '([a-z]+)', label:/g)].map((m) => m[1]);
entries.sort((a, b) => order.indexOf(a.section) - order.indexOf(b.section));

const q = (s) => JSON.stringify(s);
const lines = entries.map((e) => {
  const parts = [`section: ${q(e.section)}`, `kind: ${q(e.kind)}`];
  if (e.card) parts.push(`card: ${q(e.card)}`);
  parts.push(`label: ${q(e.label)}`);
  if (e.description) parts.push(`description: ${q(e.description)}`);
  return `  { ${parts.join(', ')} },`;
});

const out = `// GENERATED by scripts/gen-settings-index.mjs from SettingsPage.tsx — do not edit by hand.
// Regenerate with \`node scripts/gen-settings-index.mjs\` after adding or rewording a setting.
import type { SettingsIndexEntry } from './settings-search';

export const SETTINGS_INDEX: SettingsIndexEntry[] = [
${lines.join('\n')}
];
`;

if (process.argv.includes('--check')) {
  let current = '';
  try {
    current = readFileSync(OUT, 'utf8');
  } catch {}
  if (current.replace(/\r\n/g, '\n') !== out) {
    console.error('settings-index.ts is stale — run: node scripts/gen-settings-index.mjs');
    process.exit(1);
  }
  console.log(`settings-index.ts is up to date (${entries.length} entries)`);
} else {
  writeFileSync(OUT, out);
  console.log(`wrote ${entries.length} entries to ${OUT}`);
}
