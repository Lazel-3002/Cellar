/**
 * Quick clicks: the decision model works toward a goal, one control at a time, until it says the
 * goal is reached or something needs more than picking: it is unsure, a step changes nothing, the
 * step would send, pay or delete, or the goal needs text nobody gave it. The report says who decided
 * what, how sure it was and how long it took.
 */
import { riskOf } from '@shared/computer';
import { decide, DONE_AT, elementOptions, otherOptions, screenSignature, type AskDecision, type DecisionAction } from '@shared/decision';
import { sleep } from '../lib/util';
import type { computer as Computer, ComputerSession } from './controller';

/** The parts of the controller the loop uses (a test hands in its own). */
export type QuickScreen = Pick<typeof Computer, 'checkIn' | 'status' | 'survey' | 'target' | 'click' | 'type' | 'keys' | 'scroll'>;

export interface QuickOptions {
  screen: QuickScreen;
  session: ComputerSession;
  ask: AskDecision;
  goal: string;
  /** Texts it may type. */
  texts: string[];
  maxSteps: number;
  /** Below this probability (0–1) it does not act. */
  minProbability: number;
  signal: AbortSignal;
  onProgress?: (report: string) => void;
  /** Pause after an action for the screen to settle (tests pass 0). */
  settleMs?: number;
}

export type QuickEnd = 'done' | 'unsure' | 'stuck' | 'risky' | 'unchanged' | 'blocked' | 'steps';

export interface QuickResult {
  end: QuickEnd;
  /** One line per decision, then why it stopped. */
  report: string;
  actions: number;
}

const percent = (p: number) => `${Math.round(p * 100)}%`;

function describe(action: DecisionAction): string {
  switch (action.kind) {
    case 'click':
      return `click [${action.element.n}] ${action.element.role} “${action.element.name.slice(0, 60)}”`;
    case 'type':
      return `type “${action.text.slice(0, 60)}”`;
    case 'enter':
      return 'press Enter';
    case 'scroll':
      return `scroll ${action.direction}`;
    case 'wait':
      return 'wait';
    case 'stuck':
      return 'hand back';
  }
}

export async function quickClicks(o: QuickOptions): Promise<QuickResult> {
  const lines: string[] = [];
  const history: string[] = [];
  const seen = new Map<string, number>();
  const unused = [...o.texts];
  let justTyped = false;
  let actions = 0;
  let last = null as { action: string; screen: string } | null;
  const finish = (end: QuickEnd, why: string): QuickResult => ({ end, actions, report: [...lines, why].join('\n') });

  // Waits and take-overs count too, so a screen that keeps loading cannot loop for ever.
  for (let step = 1; step <= o.maxSteps; step++) {
    if (o.signal.aborted) throw o.signal.reason ?? new Error('Stopped');
    if (await o.screen.checkIn(o.session)) {
      lines.push(`${step}. You took over the mouse; looked at the screen again.`);
      last = null;
      continue;
    }
    const view = await o.screen.survey(o.session);
    if (view.blocked) return finish('blocked', `Stopped: ${view.blocked} is in front, which Cellar may not use.`);
    const signature = screenSignature(view.title, view.elements, view.texts);

    o.screen.status('Deciding…');
    const started = Date.now();
    const choice = await decide(
      o.ask,
      { goal: o.goal, window: view.title, text_on_screen: view.texts.slice(0, 40), steps_so_far: history.slice(-8) },
      elementOptions(view.elements, o.session.display),
      otherOptions({ texts: unused, justTyped }),
    );
    const timing = `${Date.now() - started} ms`;
    const { action } = choice.option;
    const what = describe(action);
    const line = `${step}. Decision model: ${what} · ${percent(choice.probability)} sure · goal reached ${percent(choice.done)} · ${timing}`;
    lines.push(line);
    o.onProgress?.(lines.join('\n'));

    if (choice.done >= DONE_AT) return finish('done', 'The decision model says the goal is reached. Check the screen.');
    if (action.kind === 'stuck') return finish('stuck', 'Stopped: nothing it can do here helps (the goal may need new text, a plan, or something not on screen).');
    if (choice.probability < o.minProbability) return finish('unsure', `Stopped without doing that: it was less than ${percent(o.minProbability)} sure.`);

    if (action.kind === 'wait') {
      o.screen.status('Waiting for the screen');
      await sleep(o.settleMs ?? 1500, o.signal);
      history.push(what);
      continue;
    }

    const id = action.kind === 'click' ? `click:${action.element.role}:${action.element.name}` : what;
    // The same step on a screen already seen, or twice in a row with nothing changing: going in circles.
    const repeats = seen.get(`${id}\u0000${signature}`) ?? 0;
    if (repeats > 0 || (last?.action === id && last.screen === signature)) return finish('unchanged', 'Stopped: that step was tried already and the screen is as it was.');

    if (action.kind === 'click') {
      const risk = riskOf({ kind: 'click', target: action.element.name });
      if (risk) return finish('risky', `Stopped before clicking “${action.element.name}”: it ${risk}, which only the user may approve.`);
      const target = await o.screen.target(o.session, { element: action.element.n });
      const liveRisk = riskOf({ kind: 'click', target: target.name });
      if (liveRisk) return finish('risky', `Stopped before clicking “${target.name}”: it ${liveRisk}, which only the user may approve.`);
      o.screen.status(`Clicking ${target.label}`);
      await o.screen.click(o.session, target, { button: 'left', clicks: 1 });
      justTyped = false;
    } else if (action.kind === 'type') {
      const risk = riskOf({ kind: 'type', text: action.text });
      if (risk) return finish('risky', `Stopped before typing: it ${risk}, which only the user may approve.`);
      o.screen.status('Typing');
      await o.screen.type(o.session, action.text, {});
      unused.splice(unused.indexOf(action.text), 1);
      justTyped = true;
    } else if (action.kind === 'enter') {
      o.screen.status('Pressing Enter');
      await o.screen.keys(o.session, 'enter', 1);
      justTyped = false;
    } else {
      o.screen.status(`Scrolling ${action.direction}`);
      await o.screen.scroll(o.session, null, action.direction, 5);
    }
    actions++;
    history.push(what);
    seen.set(`${id}\u0000${signature}`, repeats + 1);
    last = { action: id, screen: signature };
    await sleep(o.settleMs ?? 500, o.signal);
  }
  return finish('steps', `Stopped after ${o.maxSteps} steps.`);
}
