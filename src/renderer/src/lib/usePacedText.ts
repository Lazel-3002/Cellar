import { useEffect, useRef, useState } from 'react';

/** Where the next word ends: past any leading whitespace, then up to the next whitespace. */
function nextWordEnd(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  while (i < text.length && !/\s/.test(text[i])) i++;
  return i;
}

/**
 * Lets streamed text out one word at a time at `wordsPerSecond`, however fast the model
 * sends it, and keeps going after the stream ends until the reply is fully shown.
 * If the backlog grows past ~4s of words it speeds up so it never falls hopelessly behind.
 * Text already complete when mounted (history) shows at once; a falsy pace turns it off.
 */
export function usePacedText(target: string, streaming: boolean, wordsPerSecond: number | null | undefined): { text: string; revealing: boolean } {
  const on = !!wordsPerSecond;
  const shownRef = useRef(on && streaming ? 0 : target.length);
  // Re-renders after each step; a counter, since the position alone can repeat after a reset.
  const [, setStep] = useState(0);
  const targetRef = useRef(target);
  targetRef.current = target;

  // Replaced rather than extended (regenerate, edit): start over.
  if (on && shownRef.current > target.length) shownRef.current = 0;

  const behind = on && shownRef.current < target.length;

  useEffect(() => {
    if (!behind || !wordsPerSecond) return;
    let frame = 0;
    let last = performance.now();
    let carry = 0;
    const tick = (now: number) => {
      const text = targetRef.current;
      carry += ((now - last) / 1000) * wordsPerSecond;
      last = now;
      // Words still waiting, roughly; past ~4s worth, go faster in proportion.
      const waiting = text.slice(shownRef.current).split(/\s+/).length;
      const boost = Math.max(1, waiting / (wordsPerSecond * 4));
      let steps = Math.floor(carry * boost);
      if (steps > 0) {
        carry = 0;
        let i = shownRef.current;
        while (steps-- > 0 && i < text.length) i = nextWordEnd(text, i);
        if (i !== shownRef.current) {
          shownRef.current = i;
          setStep((n) => n + 1);
        }
      }
      // Keep ticking even when caught up: the render that ends this effect (`behind` false) is what
      // stops the loop. Stopping here stalled for good when more text arrived before that render,
      // since `behind` then stayed true and the effect never ran again.
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
    // Not keyed on `target`: the loop reads targetRef, and restarting it on every token threw away
    // the time carried toward the next word, so a fast model stalled the reveal.
  }, [behind, wordsPerSecond]);

  if (!on) return { text: target, revealing: false };
  return { text: target.slice(0, shownRef.current), revealing: behind };
}
