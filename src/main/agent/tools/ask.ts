/** `ask_user(question, options?)`: stop and let the user decide, instead of guessing. */
import { z } from 'zod';
import { defineTool } from './types';

export const askUserTool = defineTool({
  name: 'ask_user',
  description:
    'Ask the user a question and wait for the answer. Use it when the request is ambiguous or a choice is theirs to make (which of two approaches, whether to delete something, a name or a value only they know) instead of guessing. ' +
    'When the answer is a choice, give 2 to 4 short options; the user can always type something else. Ask one question at a time, and never ask for something you can find out yourself by looking at the files or the web.',
  category: 'plan',
  input: z.object({
    question: z.string().min(1).max(600).describe('The question, in one or two plain sentences.'),
    options: z.array(z.string().min(1).max(120)).max(6).optional().describe('Short answers to pick from (2 to 4 is best).'),
    multiple: z.boolean().optional().describe('Set to true when the user may pick several options (the question says "pick one or more"). Do not add an "all of the above" option then.'),
  }),
  async approval(args) {
    const options = args.options?.filter((o) => o.trim());
    return { kind: 'question', title: args.question, options, ...(args.multiple && options?.length ? { multiple: true } : {}) };
  },
  async run(_args, ctx) {
    const answer = ctx.answer?.trim();
    if (!answer) return 'The user skipped the question. Carry on with your best judgement and say which assumption you made.';
    return `The user answered: ${answer}`;
  },
});
