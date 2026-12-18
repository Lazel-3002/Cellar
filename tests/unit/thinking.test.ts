import { describe, expect, it } from 'vitest';
import { thinkingFor } from '../../src/main/bench/runner';
import { detectReasoningStyle, summarizeGguf } from '../../src/main/models/gguf';
import { thinkingBody, withPreservedThinking } from '../../src/main/providers/openai-compat';
import { effectiveThinking, effortLevels, effortValue, offeredEffort, templateEffortValues, thinkingLabel, thinkingOptions } from '../../src/shared/reasoning';
import type { ThinkingLevel } from '../../src/shared/types/chat';
import type { ModelEntry } from '../../src/shared/types/models';

/** The thinking parts of Ternary Bonsai 2.5's template. */
const BONSAI = `{%- if enable_thinking is undefined or enable_thinking is true %}
    {%- set resolved_reasoning_effort = reasoning_effort|default('xhigh') %}
    {%- if resolved_reasoning_effort not in ('xhigh', 'medium', 'low') %}
        {{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported types are xhigh (default), medium, and low.') }}
    {%- endif %}
{%- endif %}
{%- if add_generation_prompt %}{%- if enable_thinking is defined and enable_thinking is false %}{{- '<think>\\n\\n</think>\\n\\n' }}{%- else %}{{- '<think>\\n' }}{%- endif %}{%- endif %}`;

/** The same of Spark X2.6, which ships it on one line. */
const SPARK =
  "{%- set enable_thinking = enable_thinking | default(true) %}{%- if enable_thinking is true %}{%- set resolved_reasoning_effort = reasoning_effort|default('high') %}{%- if resolved_reasoning_effort not in ('high', 'low') %}{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported types are high (default) and low.') }}{%- endif %}{%- endif %}";

/** The thinking checks of Qwen 4's template: no medium, and xhigh above high. */
const QWEN4 = `{%- set enable_thinking = enable_thinking | default(none) -%}
{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
    {{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported efforts are xhigh, high, low and off.') -}}
{%- endif -%}`;

/** gpt-oss: an effort and no way to stop thinking. */
const GPT_OSS = "{%- if reasoning_effort is not defined %}{%- set reasoning_effort = 'medium' %}{%- endif %}{{- 'Reasoning: ' + reasoning_effort }}<|channel|>analysis";

/** What the app knows about a model with this template, the way the llama.cpp provider builds it. */
function modelWith(template: string): Pick<ModelEntry, 'reasoningStyle' | 'effortValues'> {
  const { reasoningStyle, effortValues } = summarizeGguf([{ metadata: { 'general.architecture': 'qwen35', 'tokenizer.chat_template': template }, tensorInfos: [] }]);
  return { reasoningStyle, effortValues };
}

/** One request body per button in the picker, as the llama.cpp engine sends it. */
function bodies(template: string) {
  const model = modelWith(template);
  return thinkingOptions(model).map((o) => [o.label, thinkingBody(model.reasoningStyle, o.value, 'llamacpp', model.effortValues)]);
}

const effortRequest = (effort: string) => ({ reasoning_effort: effort, chat_template_kwargs: { enable_thinking: true, reasoning_effort: effort } });
const OFF_REQUEST = { chat_template_kwargs: { enable_thinking: false } };
const LEVELS: ThinkingLevel[] = ['off', 'on', 'low', 'medium', 'high', 'xhigh'];

describe('templates with both thinking switches', () => {
  it('can be turned off, and are told apart from effort-only and on/off templates', () => {
    expect(detectReasoningStyle(BONSAI)).toBe('effort-off');
    expect(detectReasoningStyle(SPARK)).toBe('effort-off');
    expect(detectReasoningStyle(GPT_OSS)).toBe('effort');
    expect(detectReasoningStyle(`{#- This model has no enable_thinking switch. #}${GPT_OSS}`)).toBe('effort');
    expect(detectReasoningStyle('{% if enable_thinking %}<think>{% endif %}')).toBe('toggle');
  });

  it('reads the efforts a template takes from its own check', () => {
    expect(templateEffortValues(BONSAI)).toEqual(['xhigh', 'medium', 'low']);
    expect(templateEffortValues(SPARK)).toEqual(['high', 'low']);
    expect(templateEffortValues(GPT_OSS)).toBeUndefined();
  });

  it('sends this for each level of a Bonsai-like template', () => {
    expect(bodies(BONSAI)).toEqual([
      ['Off', OFF_REQUEST],
      ['Medium', effortRequest('medium')],
      ['High', effortRequest('xhigh')],
    ]);
  });

  it('never sends a Bonsai-like template "high" or "low", whatever level was saved', () => {
    const model = modelWith(BONSAI);
    for (const flavor of ['llamacpp', 'unsloth', 'generic'] as const) {
      for (const level of LEVELS) {
        // The level as the composer sends it, and as a caller that does not clamp it (scheduler, local API).
        for (const sent of [level, effectiveThinking(model, level)]) {
          const body = thinkingBody(model.reasoningStyle, sent, flavor, model.effortValues);
          expect([undefined, 'medium', 'xhigh']).toContain(body.reasoning_effort);
        }
      }
    }
  });

  it('keeps preserve_thinking beside the switches', () => {
    expect(withPreservedThinking(thinkingBody('effort-off', 'high', 'llamacpp', templateEffortValues(BONSAI))).chat_template_kwargs).toEqual({
      enable_thinking: true,
      reasoning_effort: 'xhigh',
      preserve_thinking: true,
    });
  });

  it('offers Off, Low and High on a template without medium', () => {
    expect(bodies(SPARK)).toEqual([
      ['Off', OFF_REQUEST],
      ['Low', effortRequest('low')],
      ['High', effortRequest('high')],
    ]);
    expect(thinkingBody('effort-off', 'medium', 'llamacpp', templateEffortValues(SPARK))).toEqual(effortRequest('high'));
    expect(thinkingBody('effort-off', 'on', 'llamacpp', templateEffortValues(SPARK))).toEqual(effortRequest('high'));
  });

  it('offers Off, Low, High and XHigh on a Qwen 4 template', () => {
    expect(bodies(QWEN4)).toEqual([
      ['Off', OFF_REQUEST],
      ['Low', effortRequest('low')],
      ['High', effortRequest('high')],
      ['XHigh', effortRequest('xhigh')],
    ]);
    const model = modelWith(QWEN4);
    expect(LEVELS.map((level) => effectiveThinking(model, level))).toEqual(['off', 'high', 'low', 'high', 'high', 'xhigh']);
    expect(thinkingLabel(model, 'xhigh')).toBe('XHigh');
    expect(thinkingLabel(model, 'medium')).toBe('High');
    expect(thinkingFor(model as ModelEntry, 'medium')).toBe('high');
  });

  it('sends xhigh only to a template that takes it', () => {
    expect(effortValue('xhigh', undefined)).toBe('high');
    expect(effortValue('xhigh', templateEffortValues(SPARK))).toBe('high');
    expect(effortValue('xhigh', templateEffortValues(BONSAI))).toBe('xhigh');
    expect(effectiveThinking(modelWith(GPT_OSS), 'xhigh')).toBe('high');
    expect(effectiveThinking(modelWith(BONSAI), 'xhigh')).toBe('high');
  });

  it('leaves effort-only and on/off templates as they were', () => {
    const only = (effort: string) => ({ reasoning_effort: effort, chat_template_kwargs: { reasoning_effort: effort } });
    expect(bodies(GPT_OSS)).toEqual([['Low', only('low')], ['Medium', only('medium')], ['High', only('high')]]);
    expect(thinkingBody('effort', 'off', 'llamacpp')).toEqual(only('low'));
    expect(bodies('{% if enable_thinking %}<think>{% endif %}')).toEqual([['Off', OFF_REQUEST], ['On', { chat_template_kwargs: { enable_thinking: true } }]]);
  });
});

describe('a saved thinking level', () => {
  const shown = (template: string) => LEVELS.map((level) => effectiveThinking(modelWith(template), level));

  it('lands on a button the picker has', () => {
    expect(shown(BONSAI)).toEqual(['off', 'medium', 'medium', 'medium', 'high', 'high']);
    expect(shown(SPARK)).toEqual(['off', 'high', 'low', 'high', 'high', 'high']);
    expect(shown(GPT_OSS)).toEqual(['low', 'medium', 'low', 'medium', 'high', 'high']);
    expect(shown('{% if enable_thinking %}<think>{% endif %}')).toEqual(['off', 'on', 'on', 'on', 'on', 'on']);
    expect(thinkingLabel(modelWith(BONSAI), 'low')).toBe('Medium');
    expect(thinkingLabel(modelWith(BONSAI), 'off')).toBe('Off');
  });

  it('shows what is sent for it', () => {
    for (const template of [BONSAI, SPARK, QWEN4]) {
      const model = modelWith(template);
      for (const level of LEVELS) {
        expect(thinkingBody(model.reasoningStyle, effectiveThinking(model, level), 'llamacpp', model.effortValues)).toEqual(thinkingBody(model.reasoningStyle, level, 'llamacpp', model.effortValues));
      }
    }
    for (const accepted of [undefined, ['xhigh', 'medium', 'low'], ['high', 'low'], ['xhigh', 'high', 'low', 'off']]) {
      for (const level of ['low', 'medium', 'high', 'xhigh'] as const) {
        expect(effortLevels(accepted)).toContain(offeredEffort(level, accepted));
        expect(effortValue(offeredEffort(level, accepted), accepted)).toBe(effortValue(level, accepted));
      }
    }
  });

  it('is recorded by the benchmark as the level the model gets', () => {
    const entry = (template: string) => modelWith(template) as ModelEntry;
    expect(thinkingFor(entry(BONSAI), 'low')).toBe('medium');
    expect(thinkingFor(entry(BONSAI), 'off')).toBe('off');
    expect(thinkingFor(entry(SPARK), 'medium')).toBe('high');
    expect(thinkingFor(entry(SPARK), 'on')).toBe('high');
    expect(thinkingFor(entry(GPT_OSS), 'low')).toBe('low');
  });
});
