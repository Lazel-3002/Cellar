import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTINGS_INDEX } from '../../src/shared/settings-index';
import { normalize, prepare, searchSettings, type SettingsIndexEntry } from '../../src/shared/settings-search';

const SECTIONS: Record<string, string> = {
  general: 'General',
  appearance: 'Appearance',
  voice: 'Voice',
  hardware: 'Hardware',
  engines: 'Engines & runtimes',
  shortcuts: 'Shortcuts',
  data: 'Data & privacy',
};
const entries: SettingsIndexEntry[] = [
  ...Object.entries(SECTIONS).map(([id, label]): SettingsIndexEntry => ({ section: id, kind: 'section', label })),
  ...SETTINGS_INDEX,
  { section: 'shortcuts', kind: 'setting', card: 'Keyboard shortcuts', label: 'New chat', description: 'Ctrl+N' },
];
const P = prepare(entries, SECTIONS);
const top = (q: string, n = 1) => searchSettings(q, P).slice(0, n).map((h) => `${h.entry.section}:${h.entry.label}`);

describe('settings index', () => {
  it('is in step with SettingsPage.tsx', () => {
    // Fails when a setting was added or reworded without regenerating: node scripts/gen-settings-index.mjs
    expect(() => execFileSync(process.execPath, [resolve(__dirname, '../../scripts/gen-settings-index.mjs'), '--check'], { stdio: 'pipe' })).not.toThrow();
  });

  it('covers individual settings with their card and section', () => {
    const row = SETTINGS_INDEX.find((e) => e.label === 'Send with Enter');
    expect(row).toMatchObject({ section: 'general', kind: 'setting', card: 'Chat' });
    expect(row?.description).toMatch(/Ctrl\+Enter/);
    expect(SETTINGS_INDEX.length).toBeGreaterThan(80);
  });
});

describe('searchSettings', () => {
  it('returns nothing for an empty query', () => {
    expect(searchSettings('   ', P)).toEqual([]);
  });

  it('finds a setting by its label, ahead of mentions in other descriptions', () => {
    expect(top('send with enter')).toEqual(['general:Send with Enter']);
    expect(top('accent')).toEqual(['appearance:Accent color']);
  });

  it('puts a section first when its name is typed', () => {
    expect(top('voice')).toEqual(['voice:Voice']);
    expect(top('hardware')).toEqual(['hardware:Hardware']);
  });

  it('finds a setting from a word that only appears in its description', () => {
    const hits = searchSettings('ctrl+enter', P);
    expect(hits[0]?.entry.label).toBe('Send with Enter');
    expect(hits[0]?.snippet).toMatch(/Ctrl\+Enter/);
  });

  it('ranks entries matching every word above those matching only some', () => {
    expect(top('smooth streaming')).toEqual(['general:Smooth streaming']);
    const hits = searchSettings('accent zzzzqq', P);
    expect(hits[0]?.entry.label).toBe('Accent color'); // only a partial match, but the only one
    expect(searchSettings('zzzzqq xxxxww', P)).toEqual([]);
  });

  it('ignores filler words in a natural question', () => {
    expect(top('how do I change the accent color')[0]).toBe('appearance:Accent color');
  });

  it('falls back to a partial match when a long question has a word nothing uses', () => {
    const hits = searchSettings('how do I make the gpu faster', P);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.slice(0, 5).some((h) => /gpu/i.test(`${h.entry.label} ${h.entry.description ?? ''}`) || h.entry.section === 'hardware')).toBe(true);
  });

  it('forgives a single typo and ignores accents and case', () => {
    expect(top('acent')[0]).toBe('appearance:Accent color');
    expect(top('ACCENT')[0]).toBe('appearance:Accent color');
    expect(normalize('Çàfé  Dîsplay!')).toBe('cafe display');
  });

  it('understands what people call things', () => {
    expect(searchSettings('dark mode', P).some((h) => h.entry.section === 'appearance')).toBe(true);
    expect(searchSettings('mic', P).some((h) => h.entry.label === 'Microphone')).toBe(true);
    expect(searchSettings('hotkey', P).some((h) => h.entry.section === 'shortcuts')).toBe(true);
  });

  it('reports highlight ranges inside the label', () => {
    const h = searchSettings('enter', P).find((x) => x.entry.label === 'Send with Enter')!;
    expect(h.ranges).toEqual([[10, 15]]);
    expect(h.snippet).toBeUndefined();
  });

  it('caps the result list', () => {
    expect(searchSettings('a', P, 5).length).toBeLessThanOrEqual(5);
  });
});
