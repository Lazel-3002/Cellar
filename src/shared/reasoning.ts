/**
 * Cellar's thinking levels: what the picker offers a model, and what a chat template is sent for each. Some
 * templates refuse some `reasoning_effort` values (Bonsai 2.5 and Qwen 3.8 take xhigh, medium and low; Spark 2.6
 * takes high and low) and fail the whole request on any other, so Cellar's levels are mapped onto what the
 * template takes, and the picker offers one button per setting it can tell apart. XHigh is its own button only
 * for a template that takes both high and xhigh (Qwen 4).
 */
import type { ThinkingLevel } from './types/chat';
import type { ModelEntry } from './types/models';

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh';

const LEVELS: EffortLevel[] = ['low', 'medium', 'high', 'xhigh'];

/** Whether xhigh is a setting of its own, above high. */
export const hasXHigh = (accepted?: readonly string[]): boolean => !!accepted?.includes('high') && accepted.includes('xhigh');

/** The only values the template takes, read from its own check; undefined when it does not check. */
export function templateEffortValues(template: string): string[] | undefined {
  const list = template.match(/\bnot\s+in\s*[([]([^)\]]*)[)\]]\s*-?%\}\s*\{\{-?\s*raise_exception\(\s*['"]Unexpected reasoning effort/)?.[1];
  const values = [...(list ?? '').matchAll(/['"]([\w-]+)['"]/g)].map((m) => m[1]);
  if (values.length) return values;
  // The same check written another way.
  return /Unexpected reasoning effort/.test(template) && /'xhigh'/.test(template) ? ['xhigh', 'medium', 'low'] : undefined;
}

/** The `reasoning_effort` to send for one of Cellar's levels. */
export function effortValue(level: EffortLevel, accepted?: readonly string[]): string {
  // A model not known to take xhigh gets high, the most the others have.
  if (!accepted?.length) return level === 'xhigh' ? 'high' : level;
  // Tops out at xhigh, with no "high". Its "low" is no real setting (Bonsai's card: it thinks about as long as
  // xhigh), so everything below High is medium.
  if (accepted.includes('xhigh') && !accepted.includes('high')) return level === 'high' || level === 'xhigh' ? 'xhigh' : 'medium';
  if (accepted.includes(level)) return level;
  // No medium (Spark 2.6): high, which is that template's own default.
  return accepted.includes('high') ? 'high' : accepted[0];
}

/** The levels worth offering: Medium and High for an xhigh template, Low and High for a low/high one, Low, High and XHigh for one with both. */
export function effortLevels(accepted?: readonly string[]): EffortLevel[] {
  return LEVELS.filter((level) => {
    if (level === 'xhigh') return hasXHigh(accepted);
    const sent = effortValue(level, accepted);
    return sent === level || sent === 'xhigh';
  });
}

/** The offered level that sends the same value as `level`, so a saved choice shows as what the model really gets. */
export function offeredEffort(level: EffortLevel, accepted?: readonly string[]): EffortLevel {
  const offered = effortLevels(accepted);
  if (offered.includes(level)) return level;
  return offered.find((o) => effortValue(o, accepted) === effortValue(level, accepted)) ?? offered[0];
}

type ThinkingModel = Pick<ModelEntry, 'reasoningStyle' | 'effortValues'>;

const EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' } as const;

export function thinkingOptions({ reasoningStyle: style, effortValues }: ThinkingModel): Array<{ value: ThinkingLevel; label: string }> {
  if (style === 'toggle') return [{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }];
  if (style !== 'effort' && style !== 'effort-off') return [];
  const efforts = effortLevels(effortValues).map((value) => ({ value, label: EFFORT_LABELS[value] }));
  return style === 'effort-off' ? [{ value: 'off', label: 'Off' }, ...efforts] : efforts;
}

/** Clamp the stored thinking level to what the model supports. */
export function effectiveThinking(model: ThinkingModel, level: ThinkingLevel): ThinkingLevel {
  const style = model.reasoningStyle;
  const options = thinkingOptions(model);
  if (options.length === 0) return style === 'always' ? 'on' : 'off';
  if (options.some((o) => o.value === level)) return level;
  if (style === 'toggle') return level === 'off' ? 'off' : 'on';
  // "off" gets this far only for a model that cannot stop thinking: its lowest effort. "on" means medium.
  return offeredEffort(level === 'off' ? 'low' : level === 'on' ? 'medium' : level, model.effortValues);
}

export function thinkingLabel(model: ThinkingModel, level: ThinkingLevel): string {
  const style = model.reasoningStyle;
  if (style === 'none') return '';
  if (style === 'always') return 'Thinking';
  const value = effectiveThinking(model, level);
  if (style === 'toggle') return value === 'off' ? '' : 'Thinking';
  if (value === 'off') return 'Off';
  return value === 'on' ? 'On' : EFFORT_LABELS[value];
}
