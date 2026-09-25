/**
 * Coding problems: a precise spec, two examples the model sees, and hidden tests with the edge cases. Every
 * test is checked against a reference solution in tests/unit/bench-coding.test.ts, so a wrong expectation fails
 * Cellar's own tests instead of a model.
 */
import type { CodeTest } from '../sandbox';

export interface CodingProblem {
  id: string;
  title: string;
  /** The function the model must write. */
  name: string;
  signature: string;
  spec: string;
  /** Shown in the prompt (indices into tests). */
  examples: number[];
  tests: CodeTest[];
}

const t = (args: unknown[], expect: unknown): CodeTest => ({ args, expect });

/** In the order runs take them; Quick takes the first six. */
export const CODING_PROBLEMS: CodingProblem[] = [
  {
    id: 'roman',
    title: 'Roman numerals to numbers',
    name: 'romanToInt',
    signature: 'romanToInt(s)',
    spec: 'Convert a Roman numeral (I, V, X, L, C, D, M, with the usual subtractive forms such as IV, IX, XL, XC, CD, CM) between 1 and 3999 to a number.',
    examples: [0, 4],
    tests: [t(['III'], 3), t(['IV'], 4), t(['IX'], 9), t(['LVIII'], 58), t(['MCMXCIV'], 1994), t(['MMMCMXCIX'], 3999), t(['XL'], 40), t(['CD'], 400)],
  },
  {
    id: 'duration',
    title: 'Parse a duration like "1h 30m"',
    name: 'parseDuration',
    signature: 'parseDuration(text)',
    spec:
      'Return the number of seconds in a duration written with whole numbers and the units h, m and s, in that order, each at most once, with optional spaces between parts ("1h 30m", "45s", "2h5s", "1h 2m 3s"). Spaces at the start and end are ignored. Anything else — an empty string, another unit, a decimal, a unit twice or out of order — returns null.',
    examples: [0, 2],
    tests: [
      t(['1h 30m'], 5400),
      t(['45s'], 45),
      t(['2h5s'], 7205),
      t(['1h 2m 3s'], 3723),
      t(['0m'], 0),
      t(['  10m  '], 600),
      t([''], null),
      t(['5x'], null),
      t(['30m 1h'], null),
      t(['1h1h'], null),
      t(['1.5h'], null),
    ],
  },
  {
    id: 'merge-intervals',
    title: 'Merge overlapping intervals',
    name: 'mergeIntervals',
    signature: 'mergeIntervals(intervals)',
    spec: 'Given [start, end] pairs in any order, merge every pair that overlaps or touches (e.g. [1,4] and [4,5]) and return the result sorted by start.',
    examples: [0, 1],
    tests: [
      t([[[1, 3], [2, 6], [8, 10], [15, 18]]], [[1, 6], [8, 10], [15, 18]]),
      t([[[1, 4], [4, 5]]], [[1, 5]]),
      t([[]], []),
      t([[[5, 7], [1, 2]]], [[1, 2], [5, 7]]),
      t([[[1, 10], [2, 3], [4, 5]]], [[1, 10]]),
      t([[[1, 2]]], [[1, 2]]),
      t([[[6, 8], [1, 9], [2, 4], [4, 7]]], [[1, 9]]),
    ],
  },
  {
    id: 'rpn',
    title: 'Evaluate reverse Polish notation',
    name: 'evalRPN',
    signature: 'evalRPN(tokens)',
    spec: 'Evaluate an expression in reverse Polish notation given as an array of string tokens: integers (possibly negative) and the operators + - * /. Division truncates toward zero. Return the number.',
    examples: [0, 1],
    tests: [
      t([['2', '1', '+', '3', '*']], 9),
      t([['4', '13', '5', '/', '+']], 6),
      t([['10', '6', '9', '3', '+', '-11', '*', '/', '*', '17', '+', '5', '+']], 22),
      t([['7', '-2', '/']], -3),
      t([['-7', '2', '/']], -3),
      t([['3']], 3),
      t([['0', '3', '-']], -3),
    ],
  },
  {
    id: 'wrap',
    title: 'Wrap text to a width',
    name: 'wrapText',
    signature: 'wrapText(text, width)',
    spec:
      'Split the text into words at runs of whitespace. A word longer than width is first cut into pieces of exactly width characters (the last piece may be shorter), and each piece then counts as a word. Fill lines greedily: words on a line are joined by one space and a line never exceeds width characters. Return the lines as an array (an empty array for text with no words).',
    examples: [0, 4],
    tests: [
      t(['the quick brown fox', 10], ['the quick', 'brown fox']),
      t(['hello', 10], ['hello']),
      t(['', 5], []),
      t(['a b c d', 3], ['a b', 'c d']),
      t(['abcdefg hi', 5], ['abcde', 'fg hi']),
      t(['abcdefghij xy', 4], ['abcd', 'efgh', 'ij', 'xy']),
      t(['  lots   of   space  ', 20], ['lots of space']),
    ],
  },
  {
    id: 'csv',
    title: 'Parse CSV with quotes',
    name: 'parseCSV',
    signature: 'parseCSV(text)',
    spec:
      'Parse CSV text into an array of rows, each an array of strings. Fields are separated by commas and rows by \\n or \\r\\n. A field may be wrapped in double quotes; inside quotes, commas and line breaks are part of the field and "" stands for one ". A line break at the very end does not start another row, and an empty text has no rows.',
    examples: [0, 2],
    tests: [
      t(['a,b,c\n1,2,3'], [['a', 'b', 'c'], ['1', '2', '3']]),
      t(['name,quote\n"Ada","said ""hi"""'], [['name', 'quote'], ['Ada', 'said "hi"']]),
      t(['"a,b",c'], [['a,b', 'c']]),
      t(['"line1\nline2",x\n'], [['line1\nline2', 'x']]),
      t(['a,,c'], [['a', '', 'c']]),
      t(['x\r\ny'], [['x'], ['y']]),
      t([''], []),
      t([','], [['', '']]),
    ],
  },
  {
    id: 'anagrams',
    title: 'Group anagrams',
    name: 'groupAnagrams',
    signature: 'groupAnagrams(words)',
    spec: 'Group words that are anagrams of each other (same letters, case-sensitive). Groups appear in the order their first word appears in the input, and words keep their input order inside a group.',
    examples: [0, 1],
    tests: [
      t([['eat', 'tea', 'tan', 'ate', 'nat', 'bat']], [['eat', 'tea', 'ate'], ['tan', 'nat'], ['bat']]),
      t([[]], []),
      t([['a']], [['a']]),
      t([['ab', 'ba', 'AB']], [['ab', 'ba'], ['AB']]),
      t([['', '']], [['', '']]),
      t([['listen', 'google', 'silent', 'enlist', 'gogole']], [['listen', 'silent', 'enlist'], ['google', 'gogole']]),
    ],
  },
  {
    id: 'semver',
    title: 'Compare semantic versions',
    name: 'compareVersions',
    signature: 'compareVersions(a, b)',
    spec:
      'Compare two semantic versions (MAJOR.MINOR.PATCH, optionally followed by -prerelease and/or +build) and return -1, 0 or 1. Major, minor and patch compare as numbers. Build metadata is ignored. A version with a prerelease is lower than the same version without one. Prereleases compare identifier by identifier (split on "."): numeric identifiers compare as numbers and are lower than alphanumeric ones, alphanumeric ones compare as text, and if all shared identifiers are equal the shorter prerelease is lower.',
    examples: [2, 3],
    tests: [
      t(['1.0.0', '1.0.0'], 0),
      t(['1.0.0', '2.0.0'], -1),
      t(['1.10.0', '1.9.0'], 1),
      t(['1.0.0-alpha', '1.0.0'], -1),
      t(['1.0.0-alpha', '1.0.0-alpha.1'], -1),
      t(['1.0.0-alpha.1', '1.0.0-alpha.beta'], -1),
      t(['1.0.0-beta.2', '1.0.0-beta.11'], -1),
      t(['1.0.0-rc.1', '1.0.0-beta.11'], 1),
      t(['1.0.0+build.5', '1.0.0'], 0),
      t(['2.1.3', '2.1.3-rc.1'], 1),
    ],
  },
  {
    id: 'lru',
    title: 'A least-recently-used cache',
    name: 'createLRU',
    signature: 'createLRU(capacity)',
    spec:
      'Return an object with get(key) and put(key, value). get returns the stored value or -1 and counts as a use. put stores or updates the value and counts as a use; when a new key would exceed capacity, the least recently used key is removed first.',
    examples: [0, 1],
    tests: [
      { args: [2], ops: [['put', 1, 1], ['put', 2, 2], ['get', 1], ['put', 3, 3], ['get', 2], ['put', 4, 4], ['get', 1], ['get', 3], ['get', 4]], expect: [null, null, 1, null, -1, null, -1, 3, 4] },
      { args: [1], ops: [['put', 'a', 1], ['put', 'a', 2], ['get', 'a'], ['put', 'b', 3], ['get', 'a'], ['get', 'b']], expect: [null, null, 2, null, -1, 3] },
      { args: [2], ops: [['put', 1, 1], ['put', 2, 2], ['put', 1, 10], ['put', 3, 3], ['get', 2], ['get', 1]], expect: [null, null, null, null, -1, 10] },
      { args: [3], ops: [['get', 'x'], ['put', 'x', 0], ['get', 'x']], expect: [-1, null, 0] },
    ],
  },
  {
    id: 'topo',
    title: 'Order tasks by their dependencies',
    name: 'topoSort',
    signature: 'topoSort(nodes, edges)',
    spec:
      'nodes is an array of names; each edge [a, b] means a must come before b. Return an order of all nodes that respects every edge; whenever several nodes could come next, take the alphabetically smallest. If the edges form a cycle, return null.',
    examples: [0, 2],
    tests: [
      t([['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]], ['a', 'b', 'c']),
      t([['c', 'b', 'a'], []], ['a', 'b', 'c']),
      t([['shirt', 'tie', 'jacket', 'belt', 'pants'], [['shirt', 'tie'], ['tie', 'jacket'], ['pants', 'belt'], ['belt', 'jacket'], ['shirt', 'belt']]], ['pants', 'shirt', 'belt', 'tie', 'jacket']),
      t([['a', 'b'], [['a', 'b'], ['b', 'a']]], null),
      t([['x'], []], ['x']),
      t([['b', 'a', 'c'], [['c', 'a']]], ['b', 'c', 'a']),
    ],
  },
  {
    id: 'words',
    title: 'Numbers in English words',
    name: 'numberToWords',
    signature: 'numberToWords(n)',
    spec:
      'Write a whole number from 0 to 999999 in lowercase English words: "zero"; tens and units joined by a hyphen ("twenty-one"); "hundred" and "thousand" with no "and" ("one hundred five", "twelve thousand three hundred forty-five"); single spaces between words.',
    examples: [3, 9],
    tests: [
      t([0], 'zero'),
      t([7], 'seven'),
      t([13], 'thirteen'),
      t([21], 'twenty-one'),
      t([40], 'forty'),
      t([100], 'one hundred'),
      t([105], 'one hundred five'),
      t([999], 'nine hundred ninety-nine'),
      t([1001], 'one thousand one'),
      t([12345], 'twelve thousand three hundred forty-five'),
      t([100000], 'one hundred thousand'),
      t([999999], 'nine hundred ninety-nine thousand nine hundred ninety-nine'),
    ],
  },
  {
    id: 'slug',
    title: 'Make a URL slug',
    name: 'slugify',
    signature: 'slugify(title)',
    spec:
      'Turn a title into a URL slug: lowercase; letters with accents or marks become the plain letter (é → e, ş → s, ğ → g, and the Turkish dotless ı → i); every run of characters other than a–z and 0–9 becomes a single "-"; no "-" at the start or end.',
    examples: [0, 1],
    tests: [
      t(['Hello, World!'], 'hello-world'),
      t(['  Crème Brûlée  '], 'creme-brulee'),
      t(['Çığ ve Şimşek'], 'cig-ve-simsek'),
      t(['İstanbul 2026'], 'istanbul-2026'),
      t(['---'], ''),
      t(['a__b'], 'a-b'),
      t(['Already-slug'], 'already-slug'),
    ],
  },
  {
    id: 'min-window',
    title: 'Smallest window containing all characters',
    name: 'minWindow',
    signature: 'minWindow(s, t)',
    spec: 'Return the shortest substring of s that contains every character of t, counting repeats (t = "aa" needs two a’s). If several are equally short, return the leftmost. If there is none, return "".',
    examples: [0, 2],
    tests: [t(['ADOBECODEBANC', 'ABC'], 'BANC'), t(['a', 'a'], 'a'), t(['a', 'aa'], ''), t(['aa', 'aa'], 'aa'), t(['abcabdebac', 'cda'], 'cabd'), t(['bba', 'ab'], 'ba')],
  },
  {
    id: 'stock',
    title: 'Best single buy and sell',
    name: 'maxProfit',
    signature: 'maxProfit(prices)',
    spec: 'prices[i] is a price on day i. Return the largest profit from buying on one day and selling on a later day, or 0 if no profit is possible.',
    examples: [0, 1],
    tests: [t([[7, 1, 5, 3, 6, 4]], 5), t([[7, 6, 4, 3, 1]], 0), t([[]], 0), t([[2, 4, 1]], 2), t([[1, 2]], 1), t([[3, 3]], 0)],
  },
];
